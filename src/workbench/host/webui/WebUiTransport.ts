/**
 * WebUI 传输适配（04-09）。
 *
 * 同一个 client 同时实现：
 * - 03 的 `DocTransport`（打开/保存/推送/新建/定位/存在性）；
 * - 03 的 `ValidationTransport`（`script.validate`）；
 * - 04 的 `PreviewServicePort`（预览统计、播放状态、二进制帧）。
 *
 * 播放控制有两条并行路径：旧 `editorClock()` / `play()` / `playNow()` 在握手后按
 * 旧协议发送（握手前的 legacy 意图直接丢弃，不排队补发）；
 * 协商 `editor.clock.v2` 后经 `editorClockV2()` 走带 `clock: 'editor-v2'` 与
 * `documentId` / `revision` / `playbackId` / `epoch` 的 v2 控制，命令只认同 `id` 的
 * `editor.ack`，样本无回执。能力协商（`hello_ack`）之前不暴露播放选择。
 *
 * 协议缺口沿用 03 的编辑器侧兜底：
 * - `loadRaw` 用 `script.load` 后 `JSON.stringify(doc)`（服务端不回原文）；
 * - `editor.pushScript` 必须回显 `documentId` + `revision`；缺字段视为模组不支持此同步，
 *   由 `DocIo` 判为失败（这里只如实解析回执，不填补身份）。
 */
import type { DocTransport, PushScriptResult, PushSyncRequest } from '../../../core/doc/io.ts'
import type { JsonObject, JsonValue } from '../../../core/doc/types.ts'
import type { ServerValidateResult, ValidationTransport } from '../../../core/doc/validate.ts'
import type {
  EditorPlaybackState,
  EditorPreviewClockPort,
  EditorPreviewClockV2Port,
  PlaybackState,
  PreviewFrame,
  PreviewServicePort,
  PreviewStats,
} from '../../api/preview.ts'
import { parsePreviewFrame } from '../../api/preview.ts'
import { WebUiClient } from './WebUiClient.ts'
import type { WebUiConnectionInfo } from './WebUiClient.ts'
import type { EditorAckPayload, PushScriptRequest } from './protocol.ts'
import {
  WEBUI_CLOCK_EDITOR,
  WEBUI_CLOCK_EDITOR_V2,
  WEBUI_EDITOR_CLOCK_CAPABILITY,
  WEBUI_EDITOR_CLOCK_V2_CAPABILITY,
  WEBUI_MESSAGE,
} from './protocol.ts'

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
  /** 服务端已确认（回显匹配）的最近成功身份；不因在途/失败的推送而清空。 */
  private confirmedIdentity: { documentId: string; revision: number } | null = null
  /** 最近一次身份推送意图所属的文档；用于 legacy 命令不回附旧文档身份。 */
  private intendedDocumentId: string | null = null
  /** 本轮文档意图下是否已有成功回执（legacy 暴露条件，保持旧行为差异）。 */
  private identityConfirmedForIntent = false
  /** 身份推送意图序号：迟到 ACK 不得回退已成功的新状态。 */
  private identityPushSequence = 0
  /** 已接受身份对应的意图序号：更晚的成功不能被更早的迟到 ACK 覆盖。 */
  private lastAcceptedIdentitySequence = 0
  /** 连接代际：断线后旧连接的迟到回执不得写入新连接状态。 */
  private connectionGeneration = 0
  private supportsEditorClock = false
  private supportsEditorClockV2 = false
  private clockDocumentId: string | null = null
  /** 本轮连接是否已收到 `hello_ack`；在此之前不发送任何播放控制。 */
  private helloAcked = false
  private disposed = false
  private readonly helloWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = []

  private readonly listeners = new Set<() => void>()
  private readonly frameListeners = new Set<(frame: PreviewFrame) => void>()
  private readonly v2StateListeners = new Set<(state: EditorPlaybackState) => void>()
  private readonly unsubscribers: Array<() => void> = []

  constructor(options: WebUiTransportOptions) {
    this.client = options.client
    this.clock = options.now ?? (() => Date.now())

    this.unsubscribers.push(this.client.on(WEBUI_MESSAGE.helloAck, (data) => {
      const capabilities = typeof data === 'object' && data !== null
        && 'capabilities' in data && Array.isArray(data.capabilities)
        ? data.capabilities
        : []
      this.supportsEditorClock = capabilities.includes(WEBUI_EDITOR_CLOCK_CAPABILITY)
      this.supportsEditorClockV2 = capabilities.includes(WEBUI_EDITOR_CLOCK_V2_CAPABILITY)
      // 播放选择只在 hello_ack 之后发生；握手前的 legacy 控制已丢弃，绝不在这里补发，
      // 否则旧意图会落到本次（可能是 v2）会话上。
      this.helloAcked = true
      for (const waiter of this.helloWaiters.splice(0)) waiter.resolve()
      this.emit()
    }))
    this.unsubscribers.push(this.client.on(WEBUI_MESSAGE.previewStats, (data) => {
      this.latestStats = normalizeStats(data)
      this.emit()
    }))
    this.unsubscribers.push(this.client.on(WEBUI_MESSAGE.playbackState, (data) => {
      this.latestPlayback = normalizePlayback(data, this.latestPlayback)
      this.emit()
      // 状态订阅只认协商后的 v2 `playback.state`；不能拿常规帧/状态变化当命令 ACK，
      // 也不能把 v1 或无能力连接的状态分发给 v2 监听者。
      if (!this.helloAcked || !this.supportsEditorClockV2 || this.disposed) return
      const state = parseEditorPlaybackState(data)
      if (state !== null) this.emitV2State(state)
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
      if (!this.client.connected()) {
        // 断线后旧身份不能继续附在播放命令上；重连重推会重新确认。
        this.connectionGeneration += 1
        this.confirmedIdentity = null
        this.intendedDocumentId = null
        this.identityConfirmedForIntent = false
        this.clockDocumentId = null
        this.supportsEditorClock = false
        this.supportsEditorClockV2 = false
        this.helloAcked = false
        const error = new Error('connection closed')
        for (const waiter of this.helloWaiters.splice(0)) waiter.reject(error)
      } else {
        // 新连接刚 open，`hello_ack` 尚未到达：能力未知，播放选择继续挂起。
        this.helloAcked = false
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
    const generation = this.connectionGeneration
    if (sync !== undefined) {
      if (sync.documentId !== this.intendedDocumentId) {
        // 换文档只收起 legacy 身份暴露与旧播放会话；已成功的精确身份保留，
        // 等新文档成功回执再替换（未被 v2 使用）。
        this.intendedDocumentId = sync.documentId
        this.identityConfirmedForIntent = false
        this.clockDocumentId = null
      }
      this.identityPushSequence += 1
    }
    const sequence = this.identityPushSequence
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
      && revision === sync.revision
      && generation === this.connectionGeneration
      && sequence > this.lastAcceptedIdentitySequence) {
      // 只接受比已接受身份更新的成功回执：旧连接的迟到 ACK 与更早的成功都不能回退。
      this.confirmedIdentity = { documentId, revision }
      this.lastAcceptedIdentitySequence = sequence
      // legacy 暴露仍只跟随最新意图成功后置位；迟到旧成功不改变当前文档暴露。
      if (sequence === this.identityPushSequence) {
        this.identityConfirmedForIntent = true
      }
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
    this.sendLegacyControl(() => this.client.send(WEBUI_MESSAGE.editorPlay, {
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
      ...this.identityFields(),
    }))
  }

  /**
   * 可等待的播放请求：用于打开 / 新建后自动播放，失败必须上抛；握手后才发。
   *
   * 这是 legacy 路径。若握手协商出 v2，调用前对能力的猜测（没有 `playbackId` /
   * `epoch`）不能升级成 v2 正式播放指令；自动工作流应改用 `waitForHelloAck()` 后
   * 选择 `editorClockV2()`，这里 fail closed。
   */
  async playNow(): Promise<void> {
    await this.waitForHelloAck()
    if (this.supportsEditorClockV2) {
      throw new Error('编辑器时钟 v2 已协商：legacy 自动播放不可用，请改用 v2 端口')
    }
    await this.requestPlaybackAck(WEBUI_MESSAGE.editorPlay, this.identityFields())
  }

  pause(): void {
    this.sendLegacyControl(() => this.client.send(WEBUI_MESSAGE.editorPause, {
      ...this.identityFields(),
    }))
  }

  stop(): void {
    this.sendLegacyControl(() => this.client.send(WEBUI_MESSAGE.editorStop, {
      ...this.identityFields(),
    }))
  }

  /**
   * `hello_ack` 之前不发送播放控制：能力未知时不能误选旧协议。
   *
   * 这里直接丢弃握手前的 legacy 意图而不是排队补发：排队操作可能已过时，
   * 补发还会把旧控制落到刚协商出的（可能是 v2 的）会话上。
   */
  private sendLegacyControl(send: () => void): void {
    if (!this.helloAcked || this.disposed) return
    send()
  }

  /** 等当前连接完成 `hello_ack`；自动工作流据此在握手后再选播放端口。 */
  waitForHelloAck(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('transport disposed'))
    if (this.helloAcked && this.client.connected()) return Promise.resolve()
    if (!this.client.connected()) return Promise.reject(new Error('WebUI 尚未连接'))
    return new Promise<void>((resolve, reject) => {
      this.helloWaiters.push({ resolve: () => resolve(), reject })
    })
  }

  editorClock(): EditorPreviewClockPort | null {
    return this.helloAcked && this.supportsEditorClock ? this.editorClockPort : null
  }

  editorClockV2(): EditorPreviewClockV2Port | null {
    return this.helloAcked && this.supportsEditorClockV2 ? this.editorClockV2Port : null
  }

  private readonly editorClockPort: EditorPreviewClockPort = {
    play: async (start) => {
      const identity = this.currentIdentity()
      if (identity === null) throw new Error('模组尚未确认当前脚本')
      this.clockDocumentId = identity.documentId
      await this.requestPlaybackAck(WEBUI_MESSAGE.editorPlay, { ...identity, clock: WEBUI_CLOCK_EDITOR, start })
    },
    sync: (time) => {
      const documentId = this.clockDocumentId
      if (documentId !== null) this.client.sendRealtime(WEBUI_MESSAGE.editorSyncTime, { documentId, time })
    },
    pause: async (time) => {
      const documentId = this.clockDocumentId ?? this.currentIdentity()?.documentId ?? null
      if (documentId === null) throw new Error('编辑器播放会话已断开或切换脚本')
      await this.requestPlaybackAck(WEBUI_MESSAGE.editorPause, { documentId, time })
    },
  }

  /**
   * v2 控制：线上固定带 `clock: 'editor-v2'` 与文档身份；命令只认同 `id` 的
   * `editor.ack`（`error` 由 client 作为失败回执 reject）。非 stop 回执必须保持
   * 请求的 `playbackId`，`epoch` 以回执为准；stop 允许清除轮次标识。
   */
  private readonly editorClockV2Port: EditorPreviewClockV2Port = {
    start: async (request) => {
      // 校验与发送之间不能有 await：否则已成功的推送/文档变更会插到命令前面。
      this.requireEditorClockV2()
      if (!Number.isFinite(request.start)) throw new Error('editor.play start 不是有限数')
      if (request.end !== null && !Number.isFinite(request.end)) throw new Error('editor.play end 不是有限数')
      const state = await this.requestEditorAck('play', WEBUI_MESSAGE.editorPlay, {
        clock: WEBUI_CLOCK_EDITOR_V2,
        documentId: request.documentId,
        revision: request.revision,
        mode: 'start',
        playbackId: request.playbackId,
        start: request.start,
        end: request.end,
      }, request.documentId, request.revision, request.playbackId)
      // 开播轮次由编辑器生成；ACK 必须回同一轮且从 epoch 0 的 playing 开始。
      if (state.epoch !== 0 || state.state !== 'playing') {
        throw new Error('editor.play 开播回执必须为 epoch 0 且 state 为 playing')
      }
      return state
    },
    resume: async (round) => {
      this.requireEditorClockV2()
      const documentId = round.documentId
      const revision = round.revision
      return this.requestEditorAck('play', WEBUI_MESSAGE.editorPlay, {
        clock: WEBUI_CLOCK_EDITOR_V2,
        documentId,
        revision,
        mode: 'resume',
        playbackId: round.playbackId,
        epoch: round.epoch,
      }, documentId, revision, round.playbackId)
    },
    pause: async (round) => {
      this.requireEditorClockV2()
      const documentId = round.documentId
      const revision = round.revision
      return this.requestEditorAck('pause', WEBUI_MESSAGE.editorPause, {
        clock: WEBUI_CLOCK_EDITOR_V2,
        documentId,
        revision,
        playbackId: round.playbackId,
        epoch: round.epoch,
      }, documentId, revision, round.playbackId)
    },
    seek: async (position) => {
      this.requireEditorClockV2()
      if (!Number.isFinite(position.time)) throw new Error('editor.seek time 不是有限数')
      const documentId = position.documentId
      const revision = position.revision
      return this.requestEditorAck('seek', WEBUI_MESSAGE.editorSeek, {
        clock: WEBUI_CLOCK_EDITOR_V2,
        documentId,
        revision,
        playbackId: position.playbackId,
        epoch: position.epoch,
        time: position.time,
      }, documentId, revision, position.playbackId)
    },
    stop: async (round) => {
      this.requireEditorClockV2()
      const documentId = round.documentId
      const revision = round.revision
      return this.requestEditorAck('stop', WEBUI_MESSAGE.editorStop, {
        clock: WEBUI_CLOCK_EDITOR_V2,
        documentId,
        revision,
        playbackId: round.playbackId,
        epoch: round.epoch,
      }, documentId, revision, round.playbackId)
    },
    sync: (sample) => {
      // 未协商/已断线时样本直接丢弃，不补发。
      if (this.disposed || !this.client.connected()
        || !this.helloAcked || !this.supportsEditorClockV2) return
      this.client.sendRealtime(WEBUI_MESSAGE.editorSyncTime, {
        clock: WEBUI_CLOCK_EDITOR_V2,
        documentId: sample.documentId,
        revision: sample.revision,
        playbackId: sample.playbackId,
        epoch: sample.epoch,
        time: sample.time,
      })
    },
    subscribe: (listener) => {
      this.v2StateListeners.add(listener)
      return () => {
        this.v2StateListeners.delete(listener)
      }
    },
  }

  /**
   * 缓存的 v2 端口只在当前连接已握手且协商 v2 时可用；否则立即失败，
   * 绝不等待下一次连接（调用方的身份/决策可能已经过时）。
   */
  private requireEditorClockV2(): void {
    if (this.disposed) throw new Error('transport disposed')
    if (!this.client.connected()) throw new Error('WebUI 尚未连接')
    if (!this.helloAcked || !this.supportsEditorClockV2) throw new Error('编辑器时钟 v2 尚未协商')
  }

  private async requestEditorAck(
    op: EditorPlaybackOp,
    type: string,
    data: unknown,
    documentId: string,
    revision: number,
    expectedPlaybackId: string | null,
  ): Promise<EditorPlaybackState> {
    // 先同步发出请求（client.request 内部同步写 socket），再等回执。
    const result = this.client.request<unknown>(type, data, WEBUI_MESSAGE.editorAck)
    const state = parseEditorAck(await result, op, documentId, revision)
    // 非 stop 的活动轮次 ACK 不能把标识换成另一轮；epoch 以回执为准。
    // stop 允许清除标识（回执可为空），但也不接受另一轮。
    if (op === 'stop') {
      if (state.playbackId !== null && state.playbackId !== expectedPlaybackId) {
        throw new Error('editor.ack（stop）轮次标识不匹配')
      }
    } else if (state.playbackId !== expectedPlaybackId) {
      throw new Error(`editor.ack（${op}）轮次标识不匹配`)
    }
    return state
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

  /** 当前连接已完成 `hello_ack`；播放/同步门控在此之前不得选择端口。 */
  playbackReady(): boolean {
    return !this.disposed && this.helloAcked && this.client.connected()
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
    this.disposed = true
    this.helloAcked = false
    this.supportsEditorClock = false
    this.supportsEditorClockV2 = false
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    this.listeners.clear()
    this.frameListeners.clear()
    this.v2StateListeners.clear()
    const error = new Error('transport disposed')
    for (const waiter of this.helloWaiters.splice(0)) waiter.reject(error)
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

  private emitV2State(state: EditorPlaybackState): void {
    for (const listener of [...this.v2StateListeners]) {
      try {
        listener(state)
      } catch (error) {
        console.error('[webui] 编辑器时钟 v2 状态监听器抛错', error)
      }
    }
  }

  /**
   * 当前文档意图下已成功确认的精确身份；没有时返回 `null`。
   * 旧文档的成功记录继续保留（供 v2/迟到 ACK 语义），但不会回附到新文档的 legacy 命令。
   */
  private currentIdentity(): { documentId: string; revision: number } | null {
    const identity = this.confirmedIdentity
    if (identity === null) return null
    if (!this.identityConfirmedForIntent) return null
    if (identity.documentId !== this.intendedDocumentId) return null
    return identity
  }

  /** 已确认身份（未确认时返回空对象，播放命令保持旧形状）。 */
  private identityFields(): { documentId?: string; revision?: number } {
    const identity = this.currentIdentity()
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

type EditorPlaybackOp = 'play' | 'pause' | 'seek' | 'stop'

const EDITOR_PLAYBACK_STATES: readonly EditorPlaybackState['state'][] = ['idle', 'playing', 'paused', 'ended']

function isEditorPlaybackStateName(value: unknown): value is EditorPlaybackState['state'] {
  return typeof value === 'string' && (EDITOR_PLAYBACK_STATES as readonly string[]).includes(value)
}

/** 只接受非负安全整数；其它（含缺省）返回 `null`。 */
function readSafeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * 解析 v2 `editor.ack`：外层类型/请求 id 由 `WebUiClient.request(..., 'editor.ack')` 配对；
 * 这里校验 op、成败、文档身份与状态形状。`playbackId` / `epoch` 由服务端所有：
 * 非 stop 的轮次标识必须仍是请求那一轮，epoch 可能更新（以回执为准）；
 * 终止允许清除标识。
 */
function parseEditorAck(
  data: unknown,
  op: EditorPlaybackOp,
  documentId: string,
  revision: number,
): EditorPlaybackState {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error(`editor.ack（${op}）格式错误`)
  }
  const ack = data as EditorAckPayload
  if (typeof ack.ok !== 'boolean') {
    throw new Error(`editor.ack（${op}）缺少 ok`)
  }
  if (!ack.ok) {
    const reason = typeof ack.reason === 'string' && ack.reason.length > 0 ? ack.reason : '服务端拒绝了请求'
    throw new Error(`editor.${op} 失败：${reason}`)
  }
  if (ack.op !== op) {
    const actual = typeof ack.op === 'string' ? ack.op : '缺少'
    throw new Error(`editor.ack 操作不匹配：期望 ${op}，收到 ${actual}`)
  }
  if (ack.documentId !== documentId || ack.revision !== revision) {
    throw new Error(`editor.ack（${op}）身份不匹配`)
  }
  const replyPlaybackId = ack.playbackId
  if (replyPlaybackId !== null && typeof replyPlaybackId !== 'string') {
    throw new Error(`editor.ack（${op}）缺少 playbackId`)
  }
  const epoch = readSafeInteger(ack.epoch)
  if (ack.epoch !== null && epoch === null) {
    throw new Error(`editor.ack（${op}）epoch 非法`)
  }
  const time = ack.time
  if (!isFiniteNumber(time)) {
    throw new Error(`editor.ack（${op}）缺少 time`)
  }
  const state = ack.state
  if (!isEditorPlaybackStateName(state)) {
    throw new Error(`editor.ack（${op}）缺少 state`)
  }
  return {
    documentId,
    revision,
    playbackId: replyPlaybackId ?? null,
    epoch,
    time,
    state,
  }
}

/** v2 所有者状态：只认带完整 v2 形状的 `playback.state`（v1 只有 time/playing）。 */
function parseEditorPlaybackState(data: unknown): EditorPlaybackState | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  if (typeof record.clock === 'string' && record.clock !== WEBUI_CLOCK_EDITOR_V2) return null
  const documentId = record.documentId
  if (typeof documentId !== 'string') return null
  const revision = readSafeInteger(record.revision)
  if (revision === null) return null
  const playbackId = record.playbackId
  if (playbackId !== null && typeof playbackId !== 'string') return null
  const epoch = readSafeInteger(record.epoch)
  if (record.epoch !== null && epoch === null) return null
  const time = record.time
  const state = record.state
  if (!isFiniteNumber(time) || !isEditorPlaybackStateName(state)) return null
  return {
    documentId,
    revision,
    playbackId: playbackId ?? null,
    epoch,
    time,
    state,
  }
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
