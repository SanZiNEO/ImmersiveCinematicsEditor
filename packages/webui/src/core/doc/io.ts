/// <reference lib="es2024.promise" />
/**
 * 打开 / 新建 / 保存 / 推送流水线（03-07）。
 *
 * 核心原则：
 * - 保存与推送都从同一份 `serializeDoc(doc)` 派生（不烘焙、不剥离、不裁剪）；
 * - `dirty` 只在保存成功后清；
 * - 文件被外部改动 → 冲突，不自动覆盖；
 * - 打开只读不改写文档（不写总时长、不补默认值）；
 * - 新建骨架的 meta 默认值来自 02 目录，引导片段只写固定值。
 *
 * 协议缺口（记录在执行报告，不在编辑器侧假装解决）：
 * - `script.save` 没有服务端指纹 / mtime 检查，冲突检测由本模块在保存前用 `script.load` 对比内容 hash；
 * - `editor.pushScript` 带上 `{documentId, revision, mode}`，服务端在 `editor.ack` 里回显
 *   `documentId` + `revision`；只有回显匹配才算 `ready`。回执缺字段说明模组不支持该同步，
 *   前端不宣告成功（`previewSync.status = 'unsupported'`）。
 * - 打开 / 新建后从 0 秒自动播放：push 失败只影响预览（文档仍可编辑 / 保存，
 *   并标记「预览过期」），不把旧预览当成新文档；推送成功后 seek 失败或 play
 *   失败仍如实返回错误。
 */
import type { CatalogIndex } from '../schema/index.ts'
import { sha256Hex } from '../schema/hash.ts'
import { bindDocument } from './binding.ts'
import type { DocBinding } from './binding.ts'
import { cloneJson } from './json.ts'
import { parseDoc } from './parse.ts'
import { serializeDoc, serializeForPreview } from './serialize.ts'
import { contentExtentOf } from './store.ts'
import type { DocStore } from './store.ts'
import type { DocIssue, JsonObject, JsonValue, PreviewSyncState, PreviewSyncStatus } from './types.ts'


/** `editor.pushScript` 身份：每次活跃文档打开时生成，重连 / 编辑沿用同一身份。 */
export interface PushSyncRequest {
  /** 本次活跃文档打开时的唯一身份（不是 `meta.id`）。 */
  documentId: string
  /** 推送时的文档修订号；同一文档单调递增。 */
  revision: number
  /** 首次推送 = 取代当前脚本；同一文档的后续修订 = 保留游戏时间状态。 */
  mode: 'replace' | 'update'
}

/** `editor.pushScript` 回执。 */
export interface PushScriptResult {
  ok: boolean
  reason?: string
  /** 宿主没有可用的游戏通道，此结果由宿主返回。 */
  offline?: true
  /**
   * 服务端回显的身份；缺省 = 服务端不认识身份同步。
   *
   * 支持的通道必须原样回显请求里的 `documentId` + `revision`。
   */
  documentId?: string
  revision?: number
  /** 服务端解析 / 校验问题（仅回执携带时存在）。 */
  issues?: string[]
}

/**
 * 一次成功推送的预览快照。
 *
 * 范围在推送成功时用**实际 payload** 计算一次（含预览裁剪 / 忽略轨道），
 * 后续 v2 开播直接采用，避免用最新编辑草稿或每次播放重新解析。
 */
export interface PreviewScriptSnapshot {
  documentId: string
  revision: number
  /** 实际成功推送内容的有限末端（秒）；无限 / 无有限内容时为 `null`。 */
  contentEnd: number | null
  /** 实际成功推送内容是否无限（宏观循环或永不结束片段）。 */
  infinite: boolean
}

/**
 * 文档工作流承接 v2 预览的端口（由宿主实现，`DocIo` 只调用）。
 *
 * 断开 / 旧模组时宿主决定回退；`start` / `restore` 只在推送成功后调用。
 */
export interface DocumentPreviewPort {
  /** 打开 / 新建 / 首推成功后：按快照范围从 `start` 起播（有限空区间不发送 play）。 */
  start(snapshot: PreviewScriptSnapshot): Promise<void>
  /** 连接重推成功后：定位到 `time`，`play` 时按快照开新轮。 */
  restore(snapshot: PreviewScriptSnapshot, time: number, play: boolean): Promise<void>
  /**
   * 定位预览（v2 有活动轮次用轮次身份，否则静态身份）。
   *
   * `documentId` 是发起定位时的活跃文档身份：宿主在握手 / 推送排空后复核，
   * 期间换文档（含同路径重开）时旧定位作废，不得作用到新文档或写入新状态。
   */
  seek(time: number, documentId?: string): Promise<void>
}

/** 传输层能力（与主模组 `script.*` / `editor.*` 消息一一对应）。 */
export interface DocTransport {
  load(path: string): Promise<{ path: string; doc: JsonValue }>
  /** 可选：读原文（冲突检测用；缺失时用 `JSON.stringify(doc)`）。 */
  loadRaw?(path: string): Promise<string>
  save(path: string, doc: JsonObject): Promise<{ path: string; writtenText?: string }>
  validate(doc: JsonObject): Promise<{ ok: boolean; issues: string[] }>
  /**
   * 推送脚本。
   *
   * `sync` 只在 `documentSync === true` 时传入（通道声明支持身份握手，回执必须回显身份）。
   */
  pushScript(script: string, sync?: PushSyncRequest): Promise<PushScriptResult>
  /**
   * 通道是否支持 `documentId` + `revision` 身份握手。
   *
   * 声明后回执缺字段视为「模组不支持此同步」，前端不宣告成功。
   */
  readonly documentSync?: boolean
  /**
   * v2 预览承接（可选）；缺省时打开 / 新建仍走 `seek(0)` + `play()` 旧路径。
   *
   * 端口只在推送成功后由本模块调用；握手、能力选择与旧模组回退由宿主负责。
   */
  readonly previewPort?: DocumentPreviewPort
  newScript(): Promise<{ path: string; doc: JsonValue }>
  /** 可选：开发期示例模板；存在时首次新建优先使用它。 */
  newTemplate?(): Promise<JsonValue>
  seek(time: number): Promise<void>
  /** 可选：开始播放。缺省时视为当前通道不支持自动播放。 */
  play?(): Promise<void> | void
  /** 可选：文件是否存在（首次保存防覆盖用）。 */
  exists?(path: string): Promise<boolean>
}

export interface DocIoOptions {
  transport: DocTransport
  catalog: CatalogIndex
  metaKeys: readonly string[]
  store: DocStore
  /** 推送防抖毫秒（03-07：160ms）。 */
  debounceMs?: number
  /** 内容哈希（测试注入；默认 SHA-256）。 */
  hash?: (text: string) => Promise<string>
  now?: () => number
  /** 预览同步状态变化（供宿主把模组回执与连接状态写入诊断）。 */
  onPreviewSync?: (state: Readonly<PreviewSyncState>) => void
}

/** 打开结果。 */
export interface OpenResult {
  ok: boolean
  issues: DocIssue[]
  error?: string
  /**
   * 文档已可用，但预览未能启动（推送失败 / 未连游戏）的原因。
   *
   * 与 `error` 互斥：有 `previewError` 时 `ok` 仍为 true，调用方以警告呈现。
   */
  previewError?: string
}

/**
 * 一次性新建模板。
 *
 * 外壳在首次新建前注入示例，`DocIo` 在本次新建中消费并清空；
 * 失败/取消不会留下模板，下一次由外壳重新决定是否注入。
 */
let pendingNewTemplate: JsonValue | null = null

export function setPendingNewTemplate(template: JsonValue | null): void {
  pendingNewTemplate = template === null ? null : cloneJson(template)
}

function takePendingNewTemplate(): JsonValue | null {
  const template = pendingNewTemplate
  pendingNewTemplate = null
  return template
}

let documentIdSequence = 0

/**
 * 每次活跃文档打开时生成唯一身份。
 *
 * 不使用 `meta.id`：同一脚本重复打开、不同脚本共用 id 都不能混淆预览回执。
 */
function nextDocumentId(): string {
  documentIdSequence += 1
  const random = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `doc-${random}-${documentIdSequence}`
}

/** 保存结果。 */
export interface SaveResult {
  ok: boolean
  reason?: 'no-doc' | 'blocked' | 'conflict' | 'needs-path' | 'failed'
  issues?: DocIssue[]
  message?: string
  path?: string
}

/** 推送结果。 */
export interface PushResult {
  ok: boolean
  reason?: string
  /** 本次推送对应的文档身份 / 修订（无文档时为缺省）。 */
  documentId?: string
  revision?: number
  /** 服务端回执携带的 issue 文本。 */
  issues?: string[]
}

/** 推送选项：`force` 重连重推；`mode` 覆盖缺省的 replace / update 判定。 */
export interface PushOptions {
  force?: boolean
  mode?: PushSyncRequest['mode']
}

/** 新建骨架：`meta` 默认值来自 02 目录；7 条内置轨道各带空 `clips`；CAMERA 一条引导片段。 */
export function buildNewDoc(catalog: CatalogIndex): JsonObject {
  const meta: JsonObject = {}
  for (const entry of catalog.search({ segment: 'meta' })) {
    if (!entry.hasDefault) {
      continue
    }
    meta[entry.key] = cloneJson(entry.default as JsonValue)
  }
  if (typeof meta.id !== 'string' || meta.id.length === 0) {
    meta.id = 'untitled'
  }
  if (typeof meta.name !== 'string' || meta.name.length === 0) {
    meta.name = 'Untitled'
  }
  meta.author = ''

  const trackOrder: string[] = []
  for (const entry of catalog.search({ segment: 'tracks' })) {
    const type = entry.scope[0]
    if (type !== undefined && !trackOrder.includes(type)) {
      trackOrder.push(type)
    }
  }

  const guide: JsonObject = {
    start_time: 0,
    duration: 5,
    objects: {
      position_mode: { value: 'relative' },
      position_space: { value: 'world' },
      'position.y': { value: 2 },
      yaw: { value: 0 },
      pitch: { value: 0 },
      roll: { value: 0 },
      fov: { value: 70 },
      zoom: { value: 1 },
      transition: { value: 'cut' },
    },
  }

  const tracks: JsonValue[] = trackOrder.map((type) => ({
    type,
    clips: type === 'CAMERA' ? [guide] : [],
  }))

  return {
    meta,
    timeline: { tracks },
  }
}

/** 内容指纹：优先原文（`loadRaw`），否则语义等价的 `JSON.stringify`。 */
async function fingerprintOf(
  transport: DocTransport,
  path: string,
  hash: (text: string) => Promise<string>,
): Promise<string | null> {
  try {
    if (transport.loadRaw !== undefined) {
      return await hash(await transport.loadRaw(path))
    }
    const loaded = await transport.load(path)
    return await hash(JSON.stringify(loaded.doc))
  } catch {
    return null
  }
}

/** 文档 IO 流水线。 */
export class DocIo {
  private readonly transport: DocTransport
  private catalog: CatalogIndex
  private metaKeys: readonly string[]
  private readonly store: DocStore
  private readonly debounceMs: number
  private readonly hash: (text: string) => Promise<string>
  private readonly now: () => number
  private readonly onPreviewSync: ((state: Readonly<PreviewSyncState>) => void) | undefined

  private binding: DocBinding | null = null
  private fingerprint: string | null = null
  private pushTimer: ReturnType<typeof setTimeout> | undefined = undefined
  private unsubscribe: (() => void) | null = null
  /** 当前活跃文档身份（每次 open / newDocument 生成）。 */
  private documentId: string | null = null
  /** 最近一次服务端确认的身份；未确认 / 已切换时为 `null`。 */
  private pushedIdentity: { documentId: string; revision: number } | null = null
  /** 最近一次成功推送的实际 payload 范围快照（身份切换即清空）。 */
  private pushedSnapshot: PreviewScriptSnapshot | null = null
  /** 会话代际：切换文档后旧推送回执不得再写状态 / seek / play。 */
  private pushGeneration = 0
  /** 打开 / 新建请求序号：最新发起的请求独占发布与预览启动。 */
  private documentRequest = 0
  /** 单飞队列：同一时刻只有一个 `editor.pushScript` 在途，其余等最新修订。 */
  private pushing = false
  private readonly pushQueue: Array<{
    resolve: (result: PushResult) => void
    options: PushOptions
  }> = []

  constructor(options: DocIoOptions) {
    this.transport = options.transport
    this.catalog = options.catalog
    this.metaKeys = options.metaKeys
    this.store = options.store
    this.debounceMs = options.debounceMs ?? 160
    this.hash = options.hash ?? sha256Hex
    this.now = options.now ?? (() => Date.now())
    this.onPreviewSync = options.onPreviewSync
    this.unsubscribe = this.store.subscribe((event) => {
      if (event === 'commit' || event === 'undo' || event === 'redo' || event === 'external') {
        this.schedulePush()
      }
    })
  }

  /**
   * 切换活动目录（会话内导入发布）：只改后续打开 / 新建使用的字段事实，
   * 不重载当前文档、不重建绑定、不改指纹与脏标记。
   */
  setCatalog(catalog: CatalogIndex, metaKeys: readonly string[]): void {
    this.catalog = catalog
    this.metaKeys = metaKeys
  }

  /** 当前目录绑定（打开 / 重绑后非空）。 */
  currentBinding(): DocBinding | null {
    return this.binding
  }

  /** 当前活跃文档身份（未打开为 `null`）。 */
  currentDocumentId(): string | null {
    return this.documentId
  }

  /** 最近一次成功推送的快照（含按实际 payload 算出的本轮范围）；切换文档后为 `null`。 */
  previewSnapshot(): PreviewScriptSnapshot | null {
    return this.pushedSnapshot === null ? null : { ...this.pushedSnapshot }
  }

  /** 打开：load → parseDoc → 绑定 → 指纹 → 推送 → seek(0) → play。 */
  async open(path: string): Promise<OpenResult> {
    return this.openInternal(path, ++this.documentRequest)
  }

  private async openInternal(path: string, request: number): Promise<OpenResult> {
    if (!this.isCurrentRequest(request)) {
      return this.supersededResult()
    }
    let loaded: { path: string; doc: JsonValue }
    try {
      loaded = await this.transport.load(path)
    } catch (error) {
      return {
        ok: false,
        issues: [],
        error: `script.load 失败: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (!this.isCurrentRequest(request)) {
      return this.supersededResult()
    }
    const parsed = parseDoc(loaded.doc, { metaKeys: this.metaKeys })
    if (!parsed.ok) {
      return { ok: false, issues: parsed.issues, error: '文档无法进入编辑器（parseDoc 失败）' }
    }

    this.store.open(parsed.doc, loaded.path)
    this.startSession()
    const generation = this.pushGeneration
    const documentId = this.documentId
    this.binding = bindDocument(parsed.doc, this.catalog, this.catalogHash(), this.store.registry)
    this.store.setCatalogHash(this.binding.catalogHash)
    this.store.setCatalogIssues([])
    this.store.recomputeDerived()
    const fingerprint = await fingerprintOf(this.transport, loaded.path, this.hash)
    if (!this.isCurrentRequest(request) || !this.isLive(generation, documentId)) {
      return this.supersededResult()
    }
    this.fingerprint = fingerprint

    const issues: DocIssue[] = [...parsed.issues, ...this.store.derived.localIssues]
    const started = await this.startPreview(request, generation, documentId)
    if (!started.ok && !started.unavailable) {
      return { ok: false, issues, error: started.error }
    }
    return started.ok
      ? { ok: true, issues }
      : { ok: true, issues, previewError: `脚本推送失败，未开始播放: ${started.reason}` }
  }

  /** 新建：由宿主预留路径，使用编辑器模板或骨架；新建即脏，不自动保存。 */
  async newDocument(): Promise<OpenResult> {
    const request = ++this.documentRequest
    let created: { path: string; doc: JsonValue }
    try {
      created = await this.transport.newScript()
    } catch (error) {
      return {
        ok: false,
        issues: [],
        error: `script.new 失败: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (!this.isCurrentRequest(request)) {
      return this.supersededResult()
    }
    let template: JsonValue | null
    try {
      template = this.transport.newTemplate !== undefined
        ? await this.transport.newTemplate()
        : takePendingNewTemplate()
    } catch (error) {
      return {
        ok: false,
        issues: [],
        error: `示例脚本加载失败: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (!this.isCurrentRequest(request)) {
      return this.supersededResult()
    }
    const skeleton = buildNewDoc(this.catalog)
    const merged: JsonObject = template !== null
      ? cloneJson(template as JsonObject)
      : {
          ...cloneJson(created.doc as JsonObject),
          meta: skeleton.meta,
          timeline: skeleton.timeline,
        }
    const parsed = parseDoc(merged, { metaKeys: this.metaKeys })
    if (!parsed.ok) {
      return { ok: false, issues: parsed.issues, error: '新建骨架无法解析（02 目录默认值异常）' }
    }

    this.store.open(parsed.doc, created.path)
    this.startSession()
    const generation = this.pushGeneration
    const documentId = this.documentId
    this.binding = bindDocument(parsed.doc, this.catalog, this.catalogHash(), this.store.registry)
    this.store.setCatalogHash(this.binding.catalogHash)
    this.store.markDirty()
    this.fingerprint = null
    this.store.recomputeDerived()

    const issues: DocIssue[] = [...this.store.derived.localIssues]
    const started = await this.startPreview(request, generation, documentId)
    if (!started.ok && !started.unavailable) {
      return { ok: false, issues, error: started.error }
    }
    return started.ok
      ? { ok: true, issues }
      : { ok: true, issues, previewError: `脚本推送失败，未开始播放: ${started.reason}` }
  }

  /**
   * 显式创建：按 02 目录生成骨架并在目标路径独占新建，然后走正常 `open`。
   *
   * `createScript` 由宿主注入：返回 `false` 表示目标已存在（绝不覆盖）。
   * 本模块不直接写文件，也不在创建后二次保存。
   */
  async createAt(
    path: string,
    createScript: (path: string, text: string) => Promise<boolean>,
  ): Promise<OpenResult> {
    const request = ++this.documentRequest
    const skeleton = buildNewDoc(this.catalog)
    const parsed = parseDoc(skeleton, { metaKeys: this.metaKeys })
    if (!parsed.ok) {
      return { ok: false, issues: parsed.issues, error: '新建骨架无法解析（02 目录默认值异常）' }
    }
    const text = `${JSON.stringify(serializeDoc(parsed.doc), null, 2)}\n`
    let created: boolean
    try {
      created = await createScript(path, text)
    } catch (error) {
      return {
        ok: false,
        issues: [],
        error: `脚本创建失败: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (!this.isCurrentRequest(request)) {
      return this.supersededResult()
    }
    if (!created) {
      return { ok: false, issues: [], error: `目标脚本已存在，未覆盖: ${path}` }
    }
    return this.openInternal(path, request)
  }

  /**
   * 保存：block 中止 → serializeDoc → 指纹冲突检测 → script.save。
   *
   * @param pathOverride 首次保存时作者输入的新路径（不得覆盖已有文件）
   */
  async save(pathOverride?: string): Promise<SaveResult> {
    const doc = this.store.doc
    if (doc === null) {
      return { ok: false, reason: 'no-doc' }
    }
    this.store.recomputeDerived()
    const blocking = this.store.derived.localIssues.filter((issue) => issue.severity === 'block')
    if (blocking.length > 0) {
      return { ok: false, reason: 'blocked', issues: blocking }
    }

    const path = pathOverride ?? this.store.session.currentPath
    if (path === null || path.length === 0) {
      return { ok: false, reason: 'needs-path', message: '首次保存需要作者输入路径' }
    }

    if (pathOverride !== undefined && pathOverride !== this.store.session.currentPath) {
      const exists = await this.exists(pathOverride)
      if (exists) {
        return { ok: false, reason: 'needs-path', message: `目标文件已存在，不能覆盖: ${pathOverride}` }
      }
    }

    // 首次保存（本次会话尚未落盘）且目标已存在：不得覆盖，要求作者改名。
    if (this.fingerprint === null && await this.exists(path)) {
      return {
        ok: false,
        reason: 'needs-path',
        message: `目标文件已存在，首次保存不能覆盖: ${path}（请另存为新路径）`,
      }
    }

    if (this.fingerprint !== null) {
      const current = await fingerprintOf(this.transport, path, this.hash)
      if (current !== null && current !== this.fingerprint) {
        return {
          ok: false,
          reason: 'conflict',
          message: '文件已被外部改动；请选择覆盖 / 另存 / 放弃（编辑器不自动合并）',
        }
      }
    }

    const payload = serializeDoc(doc)
    try {
      const saved = await this.transport.save(path, payload)
      this.store.session.currentPath = saved.path
      this.fingerprint = await this.hash(saved.writtenText ?? JSON.stringify(payload))
      this.store.markSaved()
      return { ok: true, path: saved.path }
    } catch (error) {
      return {
        ok: false,
        reason: 'failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** 160ms 防抖：多次 commit 只推最新一份。 */
  schedulePush(): void {
    clearTimeout(this.pushTimer)
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined
      void this.push()
    }, this.debounceMs)
  }

  /**
   * 推送预览：`serializeForPreview`（静音 AUDIO 轨裁剪），失败标「预览过期」。
   *
   * 单飞队列：同一时刻只有一个请求在途；排队期间的新修订合并成一次「只推最新」。
   * 切换文档后旧回执被丢弃，不再写状态。
   */
  async push(options: PushOptions = {}): Promise<PushResult> {
    const doc = this.store.doc
    if (doc === null || this.documentId === null) {
      return { ok: false, reason: 'no-doc' }
    }
    const { promise, resolve } = Promise.withResolvers<PushResult>()
    this.pushQueue.push({ resolve, options })
    void this.runPushLoop()
    return promise
  }

  /** 是否有待推修订（防抖未触发 / 在途 / 已排队 / 与最近确认修订不同）。 */
  hasPendingPush(): boolean {
    if (this.store.doc === null || this.documentId === null) {
      return false
    }
    if (this.pushTimer !== undefined || this.pushing || this.pushQueue.length > 0) {
      return true
    }
    return this.pushedIdentity === null
      || this.pushedIdentity.documentId !== this.documentId
      || this.pushedIdentity.revision !== this.store.revision
  }

  /** 先停掉防抖，再推送当前最新修订（定位 / 播放前调用）。 */
  async flushPendingPush(): Promise<PushResult> {
    clearTimeout(this.pushTimer)
    this.pushTimer = undefined
    if (!this.hasPendingPush()) {
      return {
        ok: true,
        ...(this.pushedIdentity === null ? {} : {
          documentId: this.pushedIdentity.documentId,
          revision: this.pushedIdentity.revision,
        }),
      }
    }
    return this.push()
  }

  /** 当前是否有活动文档（连接重放判定用）。 */
  hasDocument(): boolean {
    return this.store.doc !== null && this.store.session.currentPath !== null
  }

  /** 从 0 秒开始播放当前已推送文档；seek 失败或播放失败都上抛。 */
  async playFromZero(): Promise<void> {
    await this.transport.seek(0)
    await this.transport.play?.()
  }

  /** 定位预览到指定时刻（秒）；失败上抛。 */
  async seekTo(time: number): Promise<void> {
    await this.transport.seek(Math.max(0, time))
  }

  /** 开始播放当前已推送文档。 */
  async play(): Promise<void> {
    await this.transport.play?.()
  }

  /**
   * 关闭当前会话：取消排队推送，旧回执不再生效。
   *
   * 由文档服务在 `close()` 时调用；`open` / `newDocument` 内部会自动切换会话。
   */
  closeSession(): void {
    this.documentRequest += 1
    this.pushGeneration += 1
    clearTimeout(this.pushTimer)
    this.pushTimer = undefined
    this.documentId = null
    this.pushedIdentity = null
    this.pushedSnapshot = null
    this.store.derived.previewSync = null
    const queued = this.pushQueue.splice(0)
    for (const entry of queued) {
      entry.resolve({ ok: false, reason: '文档已关闭，待发推送已取消' })
    }
  }

  /**
   * 打开 / 新建后的预览启动：推送 → seek(0) → play。
   *
   * 推送失败（离线、回执不受支持或模组拒收）时，文档保持可用；
   * 推送成功后 seek / play 失败仍是真错误，交给调用方如实返回。
   */
  private async startPreview(
    request: number,
    generation: number,
    documentId: string | null,
  ): Promise<
    | { ok: true }
    | { ok: false; unavailable: true; reason: string }
    | { ok: false; unavailable: false; error: string }
  > {
    if (!this.isCurrentRequest(request) || !this.isLive(generation, documentId)) {
      return { ok: false, unavailable: true, reason: '文档已切换，旧预览启动已取消' }
    }
    const pushed = await this.push()
    if (!this.isCurrentRequest(request) || !this.isLive(generation, documentId)) {
      return { ok: false, unavailable: true, reason: '文档已切换，旧预览启动已取消' }
    }
    if (!pushed.ok) {
      return { ok: false, unavailable: true, reason: pushed.reason ?? 'unknown' }
    }
    const previewPort = this.transport.previewPort
    if (previewPort !== undefined) {
      const snapshot = this.pushedSnapshot
      // 推送已换文档 / 快照失效：不得回退到旧 transport.seek/play 作用到新文档。
      if (snapshot === null || snapshot.documentId !== documentId) {
        return { ok: false, unavailable: true, reason: '文档已切换，旧预览启动已取消' }
      }
      try {
        await previewPort.start(snapshot)
      } catch (error) {
        return {
          ok: false,
          unavailable: false,
          error: `自动播放失败: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      // 端口内部已按最新成功快照承接；期间同文档 update 成功不算预览启动失败。
      if (!this.isCurrentRequest(request) || !this.isLive(generation, documentId)) {
        return { ok: false, unavailable: true, reason: '文档已切换，旧预览启动已取消' }
      }
      return { ok: true }
    }
    try {
      await this.transport.seek(0)
    } catch (error) {
      return {
        ok: false,
        unavailable: false,
        error: `定位到 0 秒失败，未开始播放: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (!this.isCurrentRequest(request) || !this.isLive(generation, documentId)) {
      return { ok: false, unavailable: true, reason: '文档已切换，旧预览启动已取消' }
    }
    try {
      await this.transport.play?.()
    } catch (error) {
      return {
        ok: false,
        unavailable: false,
        error: `自动播放失败: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return { ok: true }
  }

  /** 释放订阅与定时器。 */
  dispose(): void {
    this.closeSession()
    clearTimeout(this.pushTimer)
    this.pushTimer = undefined
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  /** 新会话：换代、清队列、丢弃旧身份。 */
  private startSession(): void {
    this.pushGeneration += 1
    clearTimeout(this.pushTimer)
    this.pushTimer = undefined
    this.documentId = nextDocumentId()
    this.pushedIdentity = null
    this.pushedSnapshot = null
    this.store.derived.previewSync = null
    const queued = this.pushQueue.splice(0)
    for (const entry of queued) {
      entry.resolve({ ok: false, reason: '文档已切换，待发推送已取消' })
    }
  }

  private isLive(generation: number, documentId: string | null): boolean {
    return generation === this.pushGeneration
      && documentId !== null
      && documentId === this.documentId
      && this.store.doc !== null
  }

  private isCurrentRequest(request: number): boolean {
    return request === this.documentRequest
  }

  private supersededResult(): OpenResult {
    return {
      ok: false,
      issues: [],
      error: '文档请求已被更新的打开或新建请求取代',
    }
  }

  /** 单飞循环：每次处理队列里的一批等待者，只发最新修订。 */
  private async runPushLoop(): Promise<void> {
    if (this.pushing) {
      return
    }
    this.pushing = true
    try {
      while (this.pushQueue.length > 0) {
        const batch = this.pushQueue.splice(0)
        const options: PushOptions = {}
        for (const entry of batch) {
          if (entry.options.force === true) {
            options.force = true
          }
          if (entry.options.mode !== undefined) {
            options.mode = entry.options.mode
          }
        }
        let result: PushResult
        try {
          result = await this.pushLatest(options)
        } catch (error) {
          result = { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
        for (const entry of batch) {
          entry.resolve(result)
        }
      }
    } finally {
      this.pushing = false
    }
  }

  private async pushLatest(options: PushOptions): Promise<PushResult> {
    const doc = this.store.doc
    const documentId = this.documentId
    if (doc === null || documentId === null) {
      return { ok: false, reason: 'no-doc' }
    }
    const revision = this.store.revision
    const sameDocument = this.pushedIdentity?.documentId === documentId
    const mode: PushSyncRequest['mode'] = options.mode
      ?? (sameDocument ? 'update' : 'replace')
    if (options.force !== true
      && mode === 'update'
      && sameDocument
      && this.pushedIdentity?.revision === revision) {
      return { ok: true, documentId, revision }
    }

    const generation = this.pushGeneration
    const payload = serializeForPreview(doc, (_track, index) => this.store.isAudioMuted(index))
    const sync: PushSyncRequest | undefined = this.transport.documentSync === true
      ? { documentId, revision, mode }
      : undefined
    this.recordSync(documentId, revision, 'pending')

    let result: PushScriptResult
    try {
      result = await this.transport.pushScript(JSON.stringify(payload), sync)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (this.isLive(generation, documentId)) {
        this.store.markPreviewStale()
        this.recordSync(documentId, revision, 'offline', reason)
      }
      return { ok: false, reason, documentId, revision }
    }

    if (!this.isLive(generation, documentId)) {
      return { ok: false, reason: '文档已切换，旧推送回执已忽略', documentId, revision }
    }

    if (result.offline === true) {
      const reason = result.reason ?? '未连接游戏'
      this.store.markPreviewStale()
      this.recordSync(documentId, revision, 'offline', reason)
      return { ok: false, reason, documentId, revision }
    }

    if (sync !== undefined) {
      const echoedId = result.documentId
      const echoedRevision = result.revision
      if (typeof echoedId !== 'string' || typeof echoedRevision !== 'number') {
        const reason = '模组不支持此同步：editor.ack 未回显 documentId / revision'
        this.store.markPreviewStale()
        this.recordSync(documentId, revision, 'unsupported', reason, result.issues)
        return { ok: false, reason, documentId, revision, ...(result.issues === undefined ? {} : { issues: result.issues }) }
      }
      if (echoedId !== documentId || echoedRevision !== revision) {
        const reason = `回执身份不匹配：期望 ${documentId}@${revision}，收到 ${echoedId}@${echoedRevision}`
        this.store.markPreviewStale()
        this.recordSync(documentId, revision, 'rejected', reason, result.issues)
        return { ok: false, reason, documentId, revision, ...(result.issues === undefined ? {} : { issues: result.issues }) }
      }
    }

    if (!result.ok) {
      this.store.markPreviewStale()
      const reason = result.reason ?? 'push-failed'
      this.recordSync(documentId, revision, 'rejected', reason, result.issues)
      return {
        ok: false,
        reason,
        documentId,
        revision,
        ...(result.issues === undefined ? {} : { issues: result.issues }),
      }
    }

    const extent = contentExtentOf(payload)
    this.pushedIdentity = { documentId, revision }
    this.pushedSnapshot = { documentId, revision, ...extent }
    this.store.markPreviewPushed(this.now())
    this.recordSync(documentId, revision, 'ready', undefined, result.issues)
    return {
      ok: true,
      documentId,
      revision,
      ...(result.issues === undefined ? {} : { issues: result.issues }),
    }
  }

  /** 记录预览同步状态（面板据此显示 ready / 拒绝原因 / issues）。 */
  private recordSync(
    documentId: string,
    revision: number,
    status: PreviewSyncStatus,
    reason?: string,
    issues?: readonly string[],
  ): void {
    const state: PreviewSyncState = {
      documentId,
      revision,
      status,
      ...(reason === undefined ? {} : { reason }),
      issues: issues === undefined ? [] : [...issues],
    }
    this.store.derived.previewSync = state
    this.onPreviewSync?.(state)
  }

  private catalogHash(): string {
    return this.store.session.catalogHash ?? ''
  }

  private async exists(path: string): Promise<boolean> {
    if (this.transport.exists !== undefined) {
      return this.transport.exists(path)
    }
    try {
      await this.transport.load(path)
      return true
    } catch {
      return false
    }
  }
}
