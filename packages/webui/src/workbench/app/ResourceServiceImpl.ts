/**
 * WebUI 资源服务实现（10 轮接线）。
 *
 * - `resource.list`：09 已定义的 `ResourceServicePort`（图片/视频/语言/all）；
 *   本实现同时接受 `audio`（Java `ResourceFileService` 支持，09 的 UI 类型未包含）。
 * - `registry.query`：声音 id 查询（`RegistryService`，既有消息）。
 *
 * 不新增消息类型；不读取资源文件内容（10-07/10-08 边界）；所有失败都转成可显示的错误，
 * 不返回假数据。
 */
import type { JsonValue } from '../../core/doc/types.ts'
import type { MediaResourceServicePort, ResourceServicePort } from '../api/resources.ts'
import {
  parseResourceList,
  type ResourceFileList,
  type ResourceListResult,
  type ResourceKind,
} from '../../features/overlay/media.ts'
import type { WebUiClient } from '../host/webui/WebUiClient.ts'

/** 09 类型之外的 audio / all（服务端支持）。 */
export type ExtendedResourceKind = ResourceKind | 'audio' | 'all'

/** 10 轮扩展端口：在 09 的 `ResourceServicePort` 上追加只读查询。 */
export interface MediaResourceExtras {
  queryRegistry(kind: string, query: string, limit?: number): Promise<string[]>
  available(): boolean
  unavailableReason(): string
}

export interface ResourceServiceImplOptions {
  client: WebUiClient
}

const SNAPSHOT_KINDS = [
  'item',
  'block',
  'entity_type',
  'sound',
  'biome',
  'dimension',
  'structure',
  'advancement',
] as const

export class ResourceServiceImpl implements ResourceServicePort, MediaResourceServicePort, MediaResourceExtras {
  private readonly client: WebUiClient
  private readonly registrySnapshot = new Map<string, readonly string[]>()
  private readonly registrySnapshotListeners = new Set<() => void>()
  private registryRevision = 0
  private registrySnapshotReceived = false

  constructor(options: ResourceServiceImplOptions) {
    this.client = options.client
    this.client.on('registry.snapshot', (data) => this.acceptRegistrySnapshot(data))
    this.client.subscribe((connected) => {
      if (!connected) this.clearRegistrySnapshot()
    })
  }

  available(): boolean {
    return this.client.connected()
  }

  unavailableReason(): string {
    return '游戏未运行或 WebUI 未连接：资源清单不可用（不据此判定文件缺失）。'
  }

  async list(kind: ExtendedResourceKind, dir?: string): Promise<ResourceListResult> {
    if (!this.client.connected()) {
      throw new Error(this.unavailableReason())
    }
    const raw = await this.client.request<JsonValue>('resource.list', {
      kind,
      dir: dir ?? '',
    })
    const parsed = parseResourceList(raw, kind as ResourceKind)
    if (parsed === null) {
      throw new Error(`resource.list 回执形状不符（kind=${kind}）`)
    }
    return parsed
  }

  /** 列出 audio（09 的联合类型未包含；服务端支持）。 */
  async listAudio(dir?: string): Promise<ResourceFileList> {
    const result = await this.list('audio', dir)
    if (result.kind === 'lang' || !('files' in result)) {
      throw new Error('resource.list 返回了语言形态，预期文件列表')
    }
    return result
  }

  async queryRegistry(kind: string, query: string, limit = 60): Promise<string[]> {
    const snapshot = this.registrySnapshotMatches(kind, query, limit)
    if (snapshot !== null) return snapshot
    if (!this.client.connected()) {
      throw new Error(this.unavailableReason())
    }
    const raw = await this.client.request<JsonValue>('registry.query', { kind, query, limit })
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('registry.query 回执不是对象')
    }
    const matches = (raw as Record<string, JsonValue>).matches
    if (!Array.isArray(matches)) {
      throw new Error('registry.query 回执缺少 matches')
    }
    return matches.filter((item): item is string => typeof item === 'string')
  }

  /**
   * 当前连接的注册表快照本地匹配。
   *
   * `null` = 类别不在本连接的快照里；`[]` = 类别可用但没有匹配。
   */
  registrySnapshotMatches(kind: string, query: string, limit = 100): string[] | null {
    const ids = this.snapshotIds(kind)
    if (ids === null) return null
    return matchSnapshot(ids, query, limit)
  }

  /**
   * 当前连接的完整 registry 快照（只读）。
   *
   * `null` = 类别不在本连接的快照里。查询方必须自己在完整列表上过滤后再分页，
   * 不能复用 `registrySnapshotMatches` 的截断结果。
   */
  registrySnapshotIds(kind: string): readonly string[] | null {
    return this.snapshotIds(kind)
  }

  /** 快照替换 / 断线清空时通知；返回取消订阅。 */
  subscribeRegistrySnapshot(listener: () => void): () => void {
    if (typeof listener !== 'function') return () => undefined
    this.registrySnapshotListeners.add(listener)
    return () => {
      this.registrySnapshotListeners.delete(listener)
    }
  }

  /** 快照版本号；Vue 侧订阅时递增触发重算。 */
  registrySnapshotRevision(): number {
    return this.registryRevision
  }

  private snapshotIds(kind: string): readonly string[] | null {
    const normalized = kind.trim().toLowerCase()
    if (normalized === 'target') {
      const blocks = this.registrySnapshot.get('block')
      const entities = this.registrySnapshot.get('entity_type')
      if (blocks === undefined && entities === undefined) return null
      return [...new Set([...(blocks ?? []), ...(entities ?? [])])].sort()
    }
    const key = snapshotKind(normalized)
    return key === null ? null : (this.registrySnapshot.get(key) ?? null)
  }

  private acceptRegistrySnapshot(data: unknown): void {
    const parsed = parseRegistrySnapshot(data)
    if (parsed === null) return
    this.registrySnapshot.clear()
    for (const [kind, ids] of parsed) {
      this.registrySnapshot.set(kind, ids)
    }
    this.registrySnapshotReceived = true
    this.notifyRegistrySnapshot()
  }

  private clearRegistrySnapshot(): void {
    if (!this.registrySnapshotReceived && this.registrySnapshot.size === 0) return
    this.registrySnapshot.clear()
    this.registrySnapshotReceived = false
    this.notifyRegistrySnapshot()
  }

  private notifyRegistrySnapshot(): void {
    this.registryRevision++
    for (const listener of [...this.registrySnapshotListeners]) {
      try {
        listener()
      } catch {
        // 单个 UI 订阅者异常不影响快照状态
      }
    }
  }
}

function snapshotKind(kind: string): string | null {
  switch (kind) {
    case 'item':
    case 'items':
      return 'item'
    case 'block':
      return 'block'
    case 'entity':
    case 'entity_type':
      return 'entity_type'
    case 'sound':
      return 'sound'
    case 'biome':
      return 'biome'
    case 'dimension':
    case 'from_dimension':
      return 'dimension'
    case 'structure':
      return 'structure'
    case 'advancement':
      return 'advancement'
    default:
      return null
  }
}

function parseRegistrySnapshot(data: unknown): Map<string, readonly string[]> | null {
  if (!isRecord(data)) return null
  const ids = data.ids
  if (!isRecord(ids)) return null

  const parsed = new Map<string, readonly string[]>()
  for (const kind of SNAPSHOT_KINDS) {
    if (!Object.prototype.hasOwnProperty.call(ids, kind)) continue
    const raw = ids[kind]
    if (!Array.isArray(raw)) continue
    const values = raw.filter((value): value is string => typeof value === 'string')
    parsed.set(kind, [...new Set(values)].sort())
  }
  return parsed
}

function matchSnapshot(ids: readonly string[], query: string, limit: number): string[] {
  const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 100
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return ids.slice(0, max)

  const matches = needle.includes('*')
    ? wildcardMatcher(needle)
    : (id: string) => id.includes(needle)
  const result: string[] = []
  for (const id of ids) {
    if (!matches(id.toLowerCase())) continue
    result.push(id)
    if (result.length >= max) break
  }
  return result
}

function wildcardMatcher(pattern: string): (id: string) => boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  const regex = new RegExp(`^${source}$`)
  return (id) => regex.test(id)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
