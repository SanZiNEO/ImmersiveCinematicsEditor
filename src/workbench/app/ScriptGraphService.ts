/**
 * 05-01 / 05-08 脚本图服务：一次扫描、版本、失效广播与 unchanged 短路。
 *
 * 唯一扫描源：`source.list()` 一次 + 每个路径 `source.load()`。服务不递归目录、
 * 不读本地文件、不维护第二份关系表；图数据由 `buildGraph` 纯函数产出。
 */
import type { CatalogIndex } from '../../core/schema/index.ts'
import { metaKeys } from '../../core/doc/keys.ts'
import { buildGraph, normalizeScriptPath } from '../../core/graph/index.ts'
import { emptyGraph } from '../../core/graph/types.ts'
import type { GraphData, GraphScriptFile } from '../../core/graph/types.ts'
import type {
  GraphInvalidation,
  GraphInvalidationKind,
  GraphServicePort,
  ScriptSource,
} from '../api/graph.ts'
import type { DiagnosticSink } from '../api/diagnostics.ts'
import type { CatalogPreparation } from '../api/schemaSession.ts'

/** 扫描并发度：文件 I/O 为主，16 路足够且不会让事件循环长时间饥饿。 */
const SCAN_CONCURRENCY = 16

/**
 * 有界并发 map：保持输入顺序，最多 `limit` 个任务同时在跑。
 *
 * 不引入第三方依赖；用「共享游标 + N 个 worker」实现，避免一次性
 * `Promise.all` 把 10 万个读请求全部压进内存。
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  const width = Math.max(1, Math.min(limit, items.length))
  let cursor = 0
  const run = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) {
        return
      }
      results[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: width }, () => run()))
  return results
}

export interface ScriptGraphServiceOptions {
  source: ScriptSource
  catalog: CatalogIndex
  now?: () => number
  /** 订阅通知异常的报告出口；缺省静默隔离，后续订阅者仍会收到。 */
  diagnostics?: DiagnosticSink
}

/** 图服务实现。 */
export class ScriptGraphService implements GraphServicePort {
  private source: ScriptSource
  private keys: readonly string[]
  private readonly clock: () => number
  private readonly diagnostics: DiagnosticSink | undefined
  /** 目录发布期间暂存失效事件：等 facade current 更新后再通知。 */
  private pendingInvalidation: GraphInvalidation | null = null

  private data: GraphData | null = null
  private versionNumber = 0
  private staleFlag = true
  private error: string | null = null
  private inflight: Promise<GraphData> | null = null
  private timer: ReturnType<typeof setTimeout> | undefined = undefined
  private readonly listeners = new Set<(event: GraphInvalidation) => void>()

  constructor(options: ScriptGraphServiceOptions) {
    this.source = options.source
    this.keys = metaKeys(options.catalog)
    this.clock = options.now ?? (() => Date.now())
    this.diagnostics = options.diagnostics
  }

  connected(): boolean {
    return this.source.connected?.() ?? true
  }

  current(): GraphData | null {
    return this.data
  }

  version(): number {
    return this.versionNumber
  }

  stale(): boolean {
    return this.staleFlag
  }

  lastError(): string | null {
    return this.error
  }

  subscribe(listener: (event: GraphInvalidation) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async snapshot(sinceVersion?: number): Promise<GraphData> {
    if (this.data !== null && !this.staleFlag) {
      if (sinceVersion === this.versionNumber) {
        return {
          ...this.data,
          unchanged: true,
          nodes: [],
          edges: [],
          folders: [],
          warnings: [],
        }
      }
      return this.data
    }
    return this.refresh()
  }

  async refresh(): Promise<GraphData> {
    if (this.inflight !== null) {
      return this.inflight
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const run = this.runRefresh()
    this.inflight = run
    try {
      return await run
    } finally {
      if (this.inflight === run) {
        this.inflight = null
      }
    }
  }

  private async runRefresh(): Promise<GraphData> {
    for (;;) {
      const start = this.clock()
      // 扫描期间来源可能已失效（切换工作区、目录重建）：以开始时的版本为准，
      // 结束后版本变了就丢弃这一批，按新状态重扫，避免旧结果覆盖新结果。
      const baseVersion = this.versionNumber
      try {
        const paths = await this.source.list()
        const normalized = [...new Set(paths
          .map((path) => normalizeScriptPath(path))
          .filter((path): path is string => path !== null))]
          .sort((left, right) => left.localeCompare(right))

        // 有界并发：文件读取是 I/O，串行会随脚本数线性变慢
        // （10 万脚本 × 单次往返 ≈ 分钟级）。并发 16 足够打满磁盘而不会压垮事件循环。
        const files = await mapWithConcurrency(normalized, SCAN_CONCURRENCY, async (path) => {
          try {
            return { path, doc: await this.source.load(path) } as GraphScriptFile
          } catch (error) {
            return {
              path,
              error: error instanceof Error ? error.message : String(error),
            } as GraphScriptFile
          }
        })

        if (baseVersion !== this.versionNumber) {
          continue
        }

        const data = buildGraph(files, {
          version: baseVersion + 1,
          metaKeys: this.keys,
          scanMillis: Math.max(0, this.clock() - start),
        })
        this.versionNumber = data.version
        this.data = data
        this.staleFlag = false
        this.error = null
        return data
      } catch (error) {
        if (baseVersion !== this.versionNumber) {
          continue
        }
        this.staleFlag = true
        this.error = error instanceof Error ? error.message : String(error)
        throw error instanceof Error ? error : new Error(this.error)
      }
    }
  }

  /**
   * 切换活动目录（Issue #4）：只更新 meta 键并失效已有图快照。
   * 不主动重扫；下一次 `snapshot` / `refresh` 用新键重建（目录派生视图失效而非重开）。
   *
   * 失效（版本 + stale）在提交阶段完成，通知留到 facade current 更新后的
   * `publishCatalog`，订阅者不会读到旧目录 facade + 新 meta 键的混合状态。
   */
  prepareCatalog(_catalog: CatalogIndex, metaKeys: readonly string[]): CatalogPreparation {
    return {
      commit: () => {
        this.keys = metaKeys
        this.pendingInvalidation = this.bumpInvalidation('manual')
      },
    }
  }

  /** 提交入口：有预备结果时只执行它；直接调用（无预备）时立即失效并通知。 */
  applyCatalog(
    _catalog: CatalogIndex,
    metaKeys: readonly string[],
    preparation?: CatalogPreparation,
  ): void {
    if (preparation !== undefined) {
      preparation.commit()
      return
    }
    this.keys = metaKeys
    this.invalidate('manual')
  }

  /** facade 发布后发送暂存的失效事件（订阅者异常逐个隔离）。 */
  publishCatalog(): void {
    const event = this.pendingInvalidation
    this.pendingInvalidation = null
    if (event !== null) {
      this.notify(event)
    }
  }

  invalidate(kind: GraphInvalidationKind, paths?: readonly string[]): void {
    this.notify(this.bumpInvalidation(kind, paths))
  }

  private bumpInvalidation(kind: GraphInvalidationKind, paths?: readonly string[]): GraphInvalidation {
    this.versionNumber += 1
    this.staleFlag = true
    return {
      version: this.versionNumber,
      kind,
      ...(paths === undefined ? {} : { paths: [...paths] }),
    }
  }

  private notify(event: GraphInvalidation): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error) {
        this.diagnostics?.report({
          severity: 'warning',
          source: 'panel',
          message: '图订阅刷新失败',
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  scheduleRefresh(delayMs = 1000): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.refresh().catch(() => undefined)
    }, delayMs)
  }

  /** 切换来源（宿主重连/诊断；清空缓存与版本）。 */
  setSource(source: ScriptSource): void {
    this.source = source
    this.data = null
    this.staleFlag = true
    this.error = null
    this.versionNumber += 1
  }

  /** 空图（断连且从未成功时面板可用；不冒充扫描结果）。 */
  empty(): GraphData {
    return emptyGraph(this.versionNumber)
  }
}
