/**
 * WebUI 传输适配（04-09）。
 *
 * 同一个 client 同时实现：
 * - 03 的 `DocTransport`（打开/保存/推送/新建/定位/存在性）；
 * - 03 的 `ValidationTransport`（`script.validate`）；
 * - 04 的 `PreviewServicePort`（预览统计、播放状态、二进制帧）。
 *
 * 协议缺口沿用 03 的编辑器侧兜底：
 * - `loadRaw` 用 `script.load` 后 `JSON.stringify(doc)`（服务端不回原文）；
 * - `editor.pushScript` 必须回显 `documentId` + `revision`；缺字段视为模组不支持此同步，
 *   由 `DocIo` 判为失败（这里只如实解析回执，不填补身份）。
 */
import type { DocTransport, PushScriptResult, PushSyncRequest } from '../../../core/doc/io.ts'
import type { JsonObject, JsonValue } from '../../../core/doc/types.ts'
import type { ServerValidateResult, ValidationTransport } from '../../../core/doc/validate.ts'
import type { EditorPreviewClockPort, PlaybackState, PreviewFrame, PreviewServicePort, PreviewStats } from '../../api/preview.ts'
import { parsePreviewFrame } from '../../api/preview.ts'
import { WebUiClient } from './WebUiClient.ts'
import type { WebUiConnectionInfo } from './WebUiClient.ts'
import type { EditorAckPayload, PushScriptRequest } from './protocol.ts'
import { WEBUI_EDITOR_CLOCK_CAPABILITY, WEBUI_MESSAGE } from './protocol.ts'

export interface WebUiTransportOptions {
  client: WebUiClient
  /** 最近帧时间的时钟（测试注入）。 */
  now?: () => number
}

export class WebUiTransport implements DocTransport, ValidationTransport, PreviewServicePort {
  /** `DocTransport.documentSync`：本通道按身份协议发送 `editor.pushScript`。 */
  readonly documentSync = true

  private readonly client: WebUiClient
  private readonly clock: () => number

  private latestStats: PreviewStats | null = null
  private latestPlayback: PlaybackState = { time: 0, playing: false }
  private lastFrameTime: number | null = null
  /** 服务端已确认（回显匹配）的身份：后续 seek / play / pause / stop 附带。 */
  private confirmedIdentity: { documentId: string; revision: number } | null = null
  private supportsEditorClock = false
  private clockDocumentId: string | null = null

  private readonly listeners = new Set<() => void>()
  private readonly frameListeners = new Set<(frame: PreviewFrame) => void>()
  private readonly unsubscribers: Array<() => void> = []

  constructor(options: WebUiTransportOptions) {
    this.client = options.client
    this.clock = options.now ?? (() => Date.now())

    this.unsubscribers.push(this.client.on(WEBUI_MESSAGE.helloAck, (data) => {
      this.supportsEditorClock = typeof data === 'object' && data !== null
        && 'capabilities' in data && Array.isArray(data.capabilities)
        && data.capabilities.includes(WEBUI_EDITOR_CLOCK_CAPABILITY)
      this.emit()
    }))
    this.unsubscribers.push(this.client.on(WEBUI_MESSAGE.previewStats, (data) => {
      this.latestStats = normalizeStats(data)
      this.emit()
    }))
    this.unsubscribers.push(this.client.on(WEBUI_MESSAGE.playbackState, (data) => {
      this.latestPlayback = normalizePlayback(data, this.latestPlayback)
      this.emit()
    }))
    this.unsubscribers.push(this.client.onFrame((buffer) => {
      const frame = parsePreviewFrame(buffer)
      if (frame === null) return
      this.lastFrameTime = this.clock()
      this.emit()
      for (const listener of [...this.frameListeners]) {
        try {
          listener(frame)
        } catch (error) {
          console.error('[webui] 预览帧监听器抛错', error)
        }
      }
    }))
    this.unsubscribers.push(this.client.subscribe(() => {
      // 断线后旧身份不能继续附在播放命令上；重连重推会重新确认。
      if (!this.client.connected()) {
        this.confirmedIdentity = null
        this.clockDocumentId = null
        this.supportsEditorClock = false
      }
      this.emit()
    }))
  }

  // ── DocTransport ───────────────────────────────────────────

  async load(path: string): Promise<{ path: string; doc: JsonValue }> {
    const result = await this.client.request<unknown>(WEBUI_MESSAGE.scriptLoad, { path })
    return parseLoadResult(result, path)
  }

  /** 服务端不回原文；用语义等价的 `JSON.stringify(doc)` 供 03 的冲突指纹使用。 */
  async loadRaw(path: string): Promise<string> {
    const loaded = await this.load(path)
    return JSON.stringify(loaded.doc)
  }

  async save(path: string, doc: JsonObject): Promise<{ path: string }> {
    const result = await this.client.request<unknown>(WEBUI_MESSAGE.scriptSave, { path, doc })
    if (typeof result === 'object' && result !== null && 'path' in result && typeof result.path === 'string') {
      return { path: result.path }
    }
    return { path }
  }

  async validate(doc: JsonObject): Promise<ServerValidateResult> {
    const result = await this.client.request<unknown>(WEBUI_MESSAGE.scriptValidate, { doc })
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      throw new Error('script.validate 回执格式错误')
    }
    const ok = 'ok' in result && result.ok === true
    let issues: string[] = []
    if ('issues' in result && Array.isArray(result.issues)) {
      issues = result.issues.filter((issue): issue is string => typeof issue === 'string')
    }
    return { ok, issues }
  }

  async pushScript(script: string, sync?: PushSyncRequest): Promise<PushScriptResult> {
    // 换文档时先丢掉旧身份：回执没回显时也不能把旧身份附到新文档的播放命令上。
    if (sync !== undefined && sync.documentId !== this.confirmedIdentity?.documentId) {
      this.confirmedIdentity = null
      this.clockDocumentId = null
    }
    // 未声明身份的旧调用方只发 script；工作台实际通道始终走完整身份。
    const payload: PushScriptRequest | { script: string } = sync === undefined
      ? { script }
      : { script, documentId: sync.documentId, revision: sync.revision, mode: sync.mode }
    const result = await this.client.request<unknown>(WEBUI_MESSAGE.editorPushScript, payload)
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      return { ok: false, reason: 'editor.pushScript 回执格式错误' }
    }
    const ack = result as EditorAckPayload
    const ok = ack.ok === true
    const documentId = typeof ack.documentId === 'string' ? ack.documentId : undefined
    const revision = typeof ack.revision === 'number' && Number.isFinite(ack.revision)
      ? ack.revision
      : undefined
    const issues = Array.isArray(ack.issues)
      ? ack.issues.filter((issue): issue is string => typeof issue === 'string')
      : undefined
    if (ok
      && sync !== undefined
      && documentId === sync.documentId
      && revision === sync.revision) {
      this.confirmedIdentity = { documentId, revision }
    }
    return {
      ok,
      ...(typeof ack.reason === 'string' ? { reason: ack.reason } : {}),
      ...(documentId === undefined ? {} : { documentId }),
      ...(revision === undefined ? {} : { revision }),
      ...(issues === undefined ? {} : { issues }),
    }
  }

  async newScript(): Promise<{ path: string; doc: JsonValue }> {
    const result = await this.client.request<unknown>(WEBUI_MESSAGE.scriptNew, {})
    return parseLoadResult(result, '')
  }

  /**
   * 定位（秒）：必须等到同 `id` 的 `editor.ack`。
   *
   * 服务端在 seek 后先推 `playback.state`、再发 ACK，且 ACK 只带 `{op, ok, reason}` 不带位置；
   * 因此调用方以「ACK 成功 + 请求时间」为准，不能用状态推送判断定位是否完成。
   * 失败 ACK（`ok:false`）走正常回执通道，必须在这里上抛，不能当成功。
   */
  async seek(time: number): Promise<void> {
    const result = await this.client.request<unknown>(WEBUI_MESSAGE.editorSeek, {
      time,
      ...this.identityFields(),
    })
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      throw new Error('editor.seek 回执格式错误')
    }
    if (!('ok' in result) || typeof result.ok !== 'boolean') {
      throw new Error('editor.seek 回执缺少 ok')
    }
    if (!result.ok) {
      const reason = 'reason' in result && typeof result.reason === 'string' && result.reason.length > 0
        ? result.reason
        : '服务端拒绝了定位请求'
      throw new Error(`editor.seek 失败：${reason}`)
    }
  }

  /** `script.list`：脚本页唯一扫描入口的第一跳（只列路径，不递归目录）。 */
  async list(): Promise<string[]> {
    const result = await this.client.request<unknown>(WEBUI_MESSAGE.scriptList, {})
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      throw new Error('script.list 回执格式错误')
    }
    if (!('files' in result) || !Array.isArray(result.files)) {
      throw new Error('script.list 回执缺少 files')
    }
    return result.files.filter((file): file is string => typeof file === 'string')
  }

  /** 兼容未声明编辑器时钟能力的播放端。 */
  play(start?: number, end?: number): void {
    this.client.send(WEBUI_MESSAGE.editorPlay, {
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
      ...this.identityFields(),
    })
  }

  /** 可等待的播放请求：用于打开 / 新建后自动播放，失败必须上抛。 */
  async playNow(): Promise<void> {
    await this.requestPlaybackAck(WEBUI_MESSAGE.editorPlay, this.identityFields())
  }

  pause(): void {
    this.client.send(WEBUI_MESSAGE.editorPause, {
      ...this.identityFields(),
    })
  }

  stop(): void {
    this.client.send(WEBUI_MESSAGE.editorStop, {
      ...this.identityFields(),
    })
  }

  editorClock(): EditorPreviewClockPort | null {
    return this.supportsEditorClock ? this.editorClockPort : null
  }

  private readonly editorClockPort: EditorPreviewClockPort = {
    play: async (start) => {
      const identity = this.confirmedIdentity
      if (identity === null) throw new Error('模组尚未确认当前脚本')
      this.clockDocumentId = identity.documentId
      await this.requestPlaybackAck(WEBUI_MESSAGE.editorPlay, { ...identity, clock: 'editor', start })
    },
    sync: (time) => {
      const documentId = this.clockDocumentId
      if (documentId !== null) this.client.sendRealtime(WEBUI_MESSAGE.editorSyncTime, { documentId, time })
    },
    pause: async (time) => {
      const documentId = this.clockDocumentId ?? this.confirmedIdentity?.documentId ?? null
      if (documentId === null) throw new Error('编辑器播放会话已断开或切换脚本')
      await this.requestPlaybackAck(WEBUI_MESSAGE.editorPause, { documentId, time })
    },
  }

  private async requestPlaybackAck(type: string, data: unknown): Promise<void> {
    const result = await this.client.request<unknown>(type, data)
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      throw new Error(`${type} 回执格式错误`)
    }
    if (!('ok' in result) || typeof result.ok !== 'boolean') {
      throw new Error(`${type} 回执缺少 ok`)
    }
    if (!result.ok) {
      const reason = 'reason' in result && typeof result.reason === 'string' && result.reason.length > 0
        ? result.reason
        : '服务端拒绝了请求'
      throw new Error(`${type} 失败：${reason}`)
    }
  }

  /** `script.load` 失败即视为不存在（服务端没有单独的存在性接口）。 */
  async exists(path: string): Promise<boolean> {
    try {
      await this.load(path)
      return true
    } catch {
      return false
    }
  }

  // ── PreviewServicePort ─────────────────────────────────────

  connected(): boolean {
    return this.client.connected()
  }

  /** 只读连接状态与可读原因（13 轮新增；缺失时面板回落到 `connected()`）。 */
  connection(): WebUiConnectionInfo {
    return this.client.connection()
  }

  /** 显式重试连接（退避到上限/缺 token 后由用户触发）。 */
  retry(): void {
    this.client.retry()
  }

  stats(): PreviewStats | null {
    return this.latestStats === null ? null : { ...this.latestStats }
  }

  playback(): PlaybackState {
    return { ...this.latestPlayback }
  }

  lastFrameAt(): number | null {
    return this.lastFrameTime
  }

  onFrame(listener: (frame: PreviewFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => {
      this.frameListeners.delete(listener)
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 触发 `editor.previewConfig`（服务端忽略请求字段，固定回 1080p60 并刷新预览）。 */
  requestRefresh(): void {
    this.client.send(WEBUI_MESSAGE.editorPreviewConfig, {
      mode: '1080p',
      fps: 60,
      keyframeIntervalSeconds: 2,
      encoder: true,
    })
  }

  /** 取消内部订阅（宿主重建传输层时调用）。 */
  dispose(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    this.listeners.clear()
    this.frameListeners.clear()
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[webui] 预览订阅者抛错', error)
      }
    }
  }

  /** 已确认身份（未确认时返回空对象，播放命令保持旧形状）。 */
  private identityFields(): { documentId?: string; revision?: number } {
    const identity = this.confirmedIdentity
    if (identity === null) {
      return {}
    }
    return { documentId: identity.documentId, revision: identity.revision }
  }
}

function parseLoadResult(result: unknown, fallbackPath: string): { path: string; doc: JsonValue } {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new Error('script.load 回执格式错误')
  }
  if (!('doc' in result) || result.doc === undefined) {
    throw new Error('script.load 回执缺少 doc')
  }
  const path = 'path' in result && typeof result.path === 'string' ? result.path : fallbackPath
  // doc 的完整校验由 03 的 parseDoc 负责；这里只保证是 JSON 值。
  return { path, doc: result.doc as JsonValue }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function normalizeStats(data: unknown): PreviewStats {
  const stats: PreviewStats = {}
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return stats
  if ('mode' in data && typeof data.mode === 'string') stats.mode = data.mode
  if ('encoder' in data && typeof data.encoder === 'string') stats.encoder = data.encoder
  if ('width' in data && isFiniteNumber(data.width)) stats.width = data.width
  if ('height' in data && isFiniteNumber(data.height)) stats.height = data.height
  if ('fps' in data && isFiniteNumber(data.fps)) stats.fps = data.fps
  if ('sent' in data && isFiniteNumber(data.sent)) stats.sent = data.sent
  if ('dropped' in data && isFiniteNumber(data.dropped)) stats.dropped = data.dropped
  if ('inputDropped' in data && isFiniteNumber(data.inputDropped)) stats.inputDropped = data.inputDropped
  if ('encoderDropped' in data && isFiniteNumber(data.encoderDropped)) stats.encoderDropped = data.encoderDropped
  if ('captured' in data && isFiniteNumber(data.captured)) stats.captured = data.captured
  return stats
}

function normalizePlayback(data: unknown, previous: PlaybackState): PlaybackState {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return previous
  const time = 'time' in data && isFiniteNumber(data.time) ? data.time : previous.time
  const playing = 'playing' in data && typeof data.playing === 'boolean' ? data.playing : previous.playing
  return { time, playing }
}
