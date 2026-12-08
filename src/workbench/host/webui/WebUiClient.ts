/// <reference lib="es2024.promise" />
/**
 * WebUI WebSocket 客户端（04-09 / 13 轮硬化）。
 *
 * 协议语义参考旧前端 `legacy/src/store.ts`（不得 import）：
 * - 连接 `ws://127.0.0.1:8765/ws?token=...`；
 * - 每次连接/重连前都重新取 token（支持令牌轮换），token 为空则不发起无意义连接；
 * - 断线按 1500ms 至 15000ms 指数退避。桌面端持续等待本机游戏服务，
 *   其他调用方连续失败 8 次后可用 `retry()` 再试。
 * - 打开后发 `hello`；回执用同一 `id`；错误回执 reject；
 * - 断连 reject 全部 pending；
 * - 二进制消息按原样交给帧监听器（解析在 `WebUiTransport` 唯一一处完成）。
 *
 * 游戏内（`ingame`）宿主不连 8765：传入 `bridge` 后所有信封改走同源 HTTP/SSE 桥，
 * 由宿主负责 `ready` 与重连；本类保留完全相同的 request/send/on/subscribe/close 语义。
 * 桥发送串行化，保证 `hello` 先于紧随其后的请求到达服务端。
 */
import type { ProtocolBridgePort } from '../../api/host.ts'
import {
  WEBUI_DEFAULT_URL,
  WEBUI_MESSAGE,
  WEBUI_RECONNECT_BASE_MS,
  WEBUI_RECONNECT_MAX_ATTEMPTS,
  WEBUI_RECONNECT_MAX_MS,
} from './protocol.ts'
import type { WebUiEnvelope } from './protocol.ts'

export type WebUiConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'no-token'
  | 'stopped'

export interface WebUiConnectionInfo {
  status: WebUiConnectionStatus
  /** 可读原因；无原因时为 `null`。 */
  reason: string | null
}

export interface WebUiClientOptions {
  url?: string
  /** 每次连接/重连前调用；允许返回同步串或 Promise（异步取 token）。 */
  token: () => string | Promise<string>
  /** 持续等待本机游戏服务和启动时生成的令牌。 */
  autoDiscover?: boolean
  /** 游戏内协议桥；提供时完全不创建 WebSocket，令牌也不会被读取。 */
  bridge?: ProtocolBridgePort
  now?: () => number
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  /** 可选：回执外层 `type` 必须匹配（`error` 仍按失败回执处理）；缺省保持旧行为。 */
  expectedType?: string
}

export class WebUiClient {
  private readonly baseUrl: string
  private readonly token: () => string | Promise<string>
  private readonly autoDiscover: boolean
  private readonly bridge: ProtocolBridgePort | undefined
  readonly now: () => number

  /** 桥信封串行链：`hello` 必先于其后的请求离开客户端。 */
  private bridgeSendChain: Promise<void> = Promise.resolve()
  /** 在途桥发送数：实时样本据此跳过，等价于 WebSocket 的 `bufferedAmount > 0`。 */
  private bridgeSending = 0
  private bridgeOpening = false
  /** 桥连接世代：失联 / close / 显式 retry 递增，旧世代尚未发出的信封在运行时丢弃。 */
  private bridgeGeneration = 0

  private socket: WebSocket | null = null
  private reconnectScheduled = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private manualClose = false
  private connectedFlag = false
  private opening = false
  private failureCount = 0
  private status: WebUiConnectionStatus = 'idle'
  private reason: string | null = null
  private nextRequestId = 1

  private readonly pending = new Map<string, PendingRequest>()
  private readonly messageListeners = new Map<string, Set<(data: unknown) => void>>()
  private readonly frameListeners = new Set<(data: ArrayBuffer) => void>()
  private readonly stateListeners = new Set<(connected: boolean) => void>()

  constructor(options: WebUiClientOptions) {
    this.baseUrl = options.url ?? WEBUI_DEFAULT_URL
    this.token = options.token
    this.autoDiscover = options.autoDiscover ?? false
    this.bridge = options.bridge
    this.now = options.now ?? (() => Date.now())
    if (this.bridge !== undefined) {
      // 监听先注册，再 connect（桥的 ready 可能同步/异步到达）。
      this.bridge.onMessage((raw) => this.handleMessage(raw))
      this.bridge.onState((connected) => this.handleBridgeState(connected))
    }
  }

  /** 建立连接；已连接/连接中时幂等。token 异步取到后再握手。 */
  connect(): void {
    this.manualClose = false
    if (this.bridge !== undefined) {
      if (this.connectedFlag || this.bridgeOpening) return
      this.bridgeOpening = true
      this.setStatus('connecting', null)
      this.bridge.connect()
      return
    }
    if (!this.reconnectScheduled) void this.openConnection()
  }

  /** 显式重试：清掉退避计数与待触发定时器，重新取 token 并连接。 */
  retry(): void {
    this.manualClose = false
    this.failureCount = 0
    this.clearReconnectTimer()
    this.reconnectScheduled = false
    if (this.bridge !== undefined) {
      if (this.connectedFlag) return
      // 先失效旧世代：尚未发出的队列项不得再发给新会话之前的旧连接。
      this.bridgeGeneration += 1
      this.rejectAllPending('connection closed')
      // EventSource 自带的自动重连可能已停止；重试时强制换一条流。
      this.bridge.disconnect()
      this.bridgeOpening = true
      this.setStatus('connecting', null)
      this.bridge.connect()
      return
    }
    void this.openConnection()
  }

  connected(): boolean {
    return this.connectedFlag
  }

  /** 只读连接状态与可读原因（13 轮新增；面板可回落到 `connected()`）。 */
  connection(): WebUiConnectionInfo {
    return { status: this.status, reason: this.reason }
  }

  /** 连接状态订阅；返回取消订阅。 */
  subscribe(listener: (connected: boolean) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  /**
   * 发请求；未连接立即 reject，回执按 `id` 匹配。
   * `expectedType` 可选：要求回执外层 `type` 匹配（`error` 仍作为失败回执）。
   */
  request<T>(type: string, data: unknown = {}, expectedType?: string): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    const id = String(this.nextRequestId++)
    this.pending.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
      ...(expectedType === undefined ? {} : { expectedType }),
    })
    try {
      const sending = this.transmit({ type, data, id })
      if (sending !== null) {
        // 异步桥发送失败必须清掉 pending，且不能留下未处理拒绝。
        void sending.catch((error: unknown) => {
          if (!this.pending.has(id)) return
          this.pending.delete(id)
          reject(asError(error))
        })
      }
    } catch (error) {
      this.pending.delete(id)
      reject(asError(error))
    }
    return promise
  }

  /** 无回执发送；未连接时静默丢弃（与旧前端 `send` 一致）。 */
  send(type: string, data: unknown = {}): void {
    if (this.bridge !== undefined) {
      if (!this.connectedFlag || this.manualClose) return
      try {
        const sending = this.transmit({ type, data })
        if (sending !== null) void sending.catch((error: unknown) => {
          console.error('[webui] 发送失败', type, error)
        })
      } catch (error) {
        console.error('[webui] 发送失败', type, error)
      }
      return
    }
    const socket = this.socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return
    try {
      this.transmit({ type, data })
    } catch (error) {
      console.error('[webui] 发送失败', type, error)
    }
  }

  /** 实时样本可以跳过，下次采样会直接给出更新的时间。 */
  sendRealtime(type: string, data: unknown): void {
    if (this.bridge !== undefined) {
      if (!this.connectedFlag || this.manualClose || this.bridgeSending > 0) return
      this.send(type, data)
      return
    }
    const socket = this.socket
    if (socket === null || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 0) return
    this.send(type, data)
  }

  /** 订阅服务端推送（按 `type`）。 */
  on(type: string, listener: (data: unknown) => void): () => void {
    let listeners = this.messageListeners.get(type)
    if (listeners === undefined) {
      listeners = new Set()
      this.messageListeners.set(type, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.messageListeners.get(type)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.messageListeners.delete(type)
    }
  }

  /** 订阅二进制预览帧（原始 ArrayBuffer；解析只在 `WebUiTransport` 做一次）。 */
  onFrame(listener: (data: ArrayBuffer) => void): () => void {
    this.frameListeners.add(listener)
    return () => {
      this.frameListeners.delete(listener)
    }
  }

  /** 主动关闭（不重连）；pending 全部 reject；清掉待触发的重连定时器。 */
  close(): void {
    this.manualClose = true
    this.clearReconnectTimer()
    this.reconnectScheduled = false
    this.failureCount = 0
    this.bridgeOpening = false
    // 先失效桥世代并摘掉旧 socket，再通知监听器/拒绝 pending：
    // 监听器里若调用 send 只能看到「已断开」，不会拿到正在关闭的旧连接。
    this.bridgeGeneration += 1
    const socket = this.socket
    this.socket = null
    this.setConnected(false)
    this.setStatus('idle', null)
    this.rejectAllPending('connection closed')
    if (this.bridge !== undefined) {
      try {
        this.bridge.disconnect()
      } catch {
        // ignore
      }
      return
    }
    if (socket !== null) {
      try {
        socket.close()
      } catch {
        // ignore
      }
    }
  }

  // ── 内部 ──────────────────────────────────────────────────

  private async openConnection(): Promise<void> {
    // 桥模式永远不创建 WebSocket（游戏内不能再独立占 8765 视频端口）。
    if (this.bridge !== undefined) return
    if (this.opening) return
    if (this.socket !== null
      && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return
    }
    this.opening = true
    try {
      // 旧 socket 已不可用（CLOSING/CLOSED）却还挂着：它的 onclose 会因 `this.socket !== socket`
      // 守卫跳过收尾，pending 既不会被拒绝、也不会被新连接回执（id 单调不复用）。
      // 先关闭旧 socket 并清空它的请求，再开始新连接。
      const stale = this.socket
      if (stale !== null) {
        this.socket = null
        // 旧 socket 已不可用：先声明断开，让订阅者看到 false→true 跳变（重连后才会重放文档）。
        this.setConnected(false)
        this.rejectAllPending('connection closed')
        try {
          stale.close()
        } catch {
          // ignore
        }
      }
      let token = ''
      try {
        const raw = await this.token()
        token = typeof raw === 'string' ? raw.trim() : ''
      } catch {
        // 取 token 失败按空处理：不伪造令牌、不发起无意义连接。
        token = ''
      }
      if (this.manualClose) return

      if (token.length === 0) {
        this.socket = null
        this.setConnected(false)
        this.setStatus('no-token', this.autoDiscover
          ? '等待游戏连接'
          : '缺少 WebUI token：未建立连接（请确认游戏已启动并写入 token 文件）')
        if (this.autoDiscover) {
          this.failureCount = 0
          this.scheduleReconnect(WEBUI_RECONNECT_BASE_MS)
        }
        return
      }

      const url = buildUrl(this.baseUrl, token)
      let socket: WebSocket
      try {
        socket = new WebSocket(url)
      } catch (error) {
        console.error('[webui] 无法创建 WebSocket', error)
        this.recordFailure()
        return
      }
      socket.binaryType = 'arraybuffer'
      this.socket = socket
      this.setStatus(this.failureCount > 0 ? 'reconnecting' : 'connecting', null)

      socket.onopen = () => {
        if (this.socket !== socket) return
        this.failureCount = 0
        this.send(WEBUI_MESSAGE.hello, {})
        this.setConnected(true)
        this.setStatus('connected', null)
      }

      socket.onmessage = (event) => {
        if (this.socket !== socket) return
        this.handleMessage(event.data)
      }

      socket.onclose = () => {
        if (this.socket !== socket) return
        this.socket = null
        this.setConnected(false)
        this.rejectAllPending('connection closed')
        if (!this.manualClose) this.recordFailure()
      }

      socket.onerror = () => {
        // 错误后必然触发 close，由 onclose 统一收尾/重连。
      }
    } finally {
      this.opening = false
    }
  }

  /**
   * 桥状态：`ready` = 可收发；断线由宿主 EventSource 自行重连，
   * 重新 ready 时再发一次 `hello`，不自行连 WebSocket。
   */
  private handleBridgeState(connected: boolean): void {
    const bridge = this.bridge
    if (bridge === undefined) return
    this.bridgeOpening = false
    if (connected) {
      if (this.manualClose || this.connectedFlag) return
      this.failureCount = 0
      // 先排队 hello，再通知订阅者：订阅者在 true 回调里发的请求排在 hello 之后。
      void this.enqueueBridgeSend(JSON.stringify({ type: WEBUI_MESSAGE.hello, data: {} }))
        .catch((error: unknown) => {
          console.error('[webui] hello 发送失败', error)
        })
      this.setConnected(true)
      this.setStatus('connected', null)
      return
    }
    // 先失效旧世代，再通知监听器/拒绝 pending：旧队列项此后一律不得发出。
    this.bridgeGeneration += 1
    this.setConnected(false)
    this.rejectAllPending('connection closed')
    this.setStatus(this.manualClose ? 'idle' : 'reconnecting', this.manualClose
      ? null
      : '协议桥已断开，等待游戏服务重连')
  }

  private recordFailure(): void {
    this.failureCount = Math.min(this.failureCount + 1, WEBUI_RECONNECT_MAX_ATTEMPTS)
    if (!this.autoDiscover && this.failureCount >= WEBUI_RECONNECT_MAX_ATTEMPTS) {
      this.setStatus('stopped', `连续失败 ${WEBUI_RECONNECT_MAX_ATTEMPTS} 次，已停止自动重连`)
      return
    }
    const delay = Math.min(WEBUI_RECONNECT_BASE_MS * 2 ** (this.failureCount - 1), WEBUI_RECONNECT_MAX_MS)
    this.setStatus('reconnecting', `将在 ${Math.round(delay / 1000)}s 后重试`)
    this.scheduleReconnect(delay)
  }

  private scheduleReconnect(delay: number): void {
    if (this.manualClose || this.reconnectScheduled) return
    this.reconnectScheduled = true
    this.clearReconnectTimer()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectScheduled = false
      this.reconnectTimer = undefined
      if (!this.manualClose) void this.openConnection()
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private setStatus(status: WebUiConnectionStatus, reason: string | null): void {
    const previous = this.status
    this.status = status
    this.reason = reason
    // 状态码变化也要通知订阅者：未连上时 connectedFlag 恒为 false，只靠连接跳变通知，
    // 「缺少 token」这类可读原因会一直不推给面板（13-06 合同要求状态区给出可读原因）。
    if (previous === status) return
    for (const listener of [...this.stateListeners]) {
      try {
        listener(this.connectedFlag)
      } catch {
        // 单个订阅者异常不影响其它订阅者
      }
    }
  }

  /**
   * 发送一个信封：WebSocket 同步发；桥返回串行化后的 Promise。
   * 同步失败（未连接 / socket 抛错）由调用方立即处理。
   */
  private transmit(envelope: WebUiEnvelope): Promise<void> | null {
    if (this.bridge !== undefined) {
      if (!this.connectedFlag || this.manualClose) throw new Error('not connected')
      return this.enqueueBridgeSend(JSON.stringify(envelope))
    }
    const socket = this.socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) throw new Error('not connected')
    socket.send(JSON.stringify(envelope))
    return null
  }

  /** 串行排队：前一条（尤其 hello）完成后才发下一条，链本身吞错以继续后续发送。 */
  private enqueueBridgeSend(raw: string): Promise<void> {
    const bridge = this.bridge
    if (bridge === undefined) return Promise.reject(new Error('not connected'))
    this.bridgeSending += 1
    const generation = this.bridgeGeneration
    const sending = this.bridgeSendChain.then(() => {
      // 失联 / close / retry 后旧世代的信封不再离开客户端；已交给 fetch 的 POST 不在此列。
      if (generation !== this.bridgeGeneration) throw new Error('connection closed')
      return bridge.send(raw)
    })
    this.bridgeSendChain = sending.then(() => undefined, () => undefined)
    const settle = (): void => {
      this.bridgeSending -= 1
    }
    sending.then(settle, settle)
    return sending
  }

  private setConnected(next: boolean): void {
    if (this.connectedFlag === next) return
    this.connectedFlag = next
    for (const listener of [...this.stateListeners]) {
      try {
        listener(next)
      } catch (error) {
        console.error('[webui] 连接状态监听器抛错', error)
      }
    }
  }

  private handleMessage(raw: unknown): void {
    if (typeof raw === 'string') {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return
      }
      if (!isEnvelope(parsed)) return
      if (parsed.id !== undefined) {
        const pending = this.pending.get(parsed.id)
        if (pending !== undefined) {
          this.pending.delete(parsed.id)
          if (parsed.type === WEBUI_MESSAGE.error) pending.reject(new Error(errorText(parsed.data)))
          else if (pending.expectedType !== undefined && parsed.type !== pending.expectedType) {
            pending.reject(new Error(`webui 回执类型错误：期望 ${pending.expectedType}，收到 ${parsed.type}`))
          } else pending.resolve(parsed.data)
        }
      }
      this.dispatch(parsed.type, parsed.data)
      return
    }
    if (raw instanceof ArrayBuffer) {
      for (const listener of [...this.frameListeners]) {
        try {
          listener(raw)
        } catch (error) {
          console.error('[webui] 帧监听器抛错', error)
        }
      }
    }
    // binaryType 已固定 'arraybuffer'；Blob 理论上不会出现，丢弃。
  }

  private dispatch(type: string, data: unknown): void {
    const listeners = this.messageListeners.get(type)
    if (listeners === undefined) return
    for (const listener of [...listeners]) {
      try {
        listener(data)
      } catch (error) {
        console.error(`[webui] ${type} 监听器抛错`, error)
      }
    }
  }

  private rejectAllPending(reason: string): void {
    if (this.pending.size === 0) return
    const error = new Error(reason)
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function buildUrl(base: string, token: string): string {
  const url = new URL(base)
  if (token.length > 0) url.searchParams.set('token', token)
  else url.searchParams.delete('token')
  return url.toString()
}

function isEnvelope(value: unknown): value is WebUiEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (!('type' in value)) return false
  return typeof value.type === 'string'
}

function errorText(data: unknown): string {
  if (typeof data === 'string' && data.length > 0) return data
  if (typeof data === 'object' && data !== null && 'error' in data) {
    const error = data.error
    if (typeof error === 'string' && error.length > 0) return error
  }
  return 'webui error'
}
