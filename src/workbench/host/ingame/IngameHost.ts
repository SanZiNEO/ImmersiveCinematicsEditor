/**
 * 游戏内宿主（04-09）。
 *
 * Java HTTP 服务在 `/__ic_host_config.js` 注入 `window.__IC_INGAME_HOST__`，
 * 并在同源提供 Host RPC、模组协议 SSE、预览覆盖层几何上报。这里只做：
 * - 按共享契约把端口映射到 `POST /api/host/<method>`；
 * - 预览几何单飞行上报（只保留最新一帧）；
 * - `EventSource` 协议桥接（`ready` 才算连通，断线交给 EventSource 重连）；
 * - 窗口关闭请求的本地监听，确认后再调 `window.confirmClose`。
 *
 * 不持久化、不读文件、不 import Electron。RPC 失败按契约抛 `Error`。
 */
import type {
  AppInfoPort,
  ClipboardPort,
  DraftPort,
  DraftRecord,
  DraftSummary,
  FileDialogPort,
  HostPort,
  IngameFlightPort,
  IngameHostConfig,
  MenuPort,
  PreviewOverlayPort,
  PreviewOverlayState,
  ProtocolBridgePort,
  ShellPort,
  StoragePort,
  SubtitleFilePicked,
  SubtitleFileReadResult,
  ThemeHostPort,
  UpdatesPort,
  WindowPort,
  WorkspacePort,
} from '../../api/host.ts'
import type { MenuState } from '../../api/commands.ts'
import type { SystemThemeState, ThemeAppearance, ThemeCache } from '../../api/theme.ts'
import type { UpdateState } from '../../api/updates.ts'

const HOST_RPC_PREFIX = '/api/host'
const PREVIEW_LAYOUT_URL = '/api/preview/layout'
const PROTOCOL_EVENTS_URL = '/api/protocol/events'
const PROTOCOL_SEND_URL = '/api/protocol/send'

type HostParams = Record<string, unknown>

function authHeaders(token: string): Record<string, string> {
  return {
    'X-IC-Token': token,
    'Content-Type': 'application/json',
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 调用 Host RPC。
 *
 * 响应体：`{ ok: true, result }` 或 `{ ok: false, error }`；`ok === false`
 * 一律抛 `Error(error)`。HTTP / JSON 异常同样抛出可读错误，不伪造成功。
 */
async function callHost<T>(
  config: IngameHostConfig,
  method: string,
  params: HostParams = {},
): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${HOST_RPC_PREFIX}/${method}`, {
      method: 'POST',
      headers: authHeaders(config.token),
      body: JSON.stringify(params),
    })
  } catch (error) {
    throw new Error(`宿主 RPC 无法连接（${method}）：${messageOf(error)}`)
  }

  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (isRecord(payload)) {
    if (payload.ok === false) {
      const message = typeof payload.error === 'string' && payload.error.length > 0
        ? payload.error
        : `宿主 RPC 失败（${method}）`
      throw new Error(message)
    }
    if (payload.ok === true) {
      return payload.result as T
    }
  }

  if (!response.ok) {
    throw new Error(`宿主 RPC 失败（${method}）：HTTP ${response.status}`)
  }
  throw new Error(`宿主 RPC 响应缺少 ok 字段（${method}）`)
}

/** 窗口 / shell 这类无返回值的端口：失败只记录，不阻塞调用方。 */
function sendInBackground(
  config: IngameHostConfig,
  method: string,
  params: HostParams,
  label: string,
): void {
  void callHost(config, method, params).catch((error: unknown) => {
    console.warn(`[ingame] ${label}失败：${messageOf(error)}`)
  })
}

function mediaQuery(query: string): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
  return window.matchMedia(query)
}

function readSystemTheme(): SystemThemeState | null {
  const dark = mediaQuery('(prefers-color-scheme: dark)')
  const contrast = mediaQuery('(forced-colors: active)')
  if (dark === null && contrast === null) return null
  return {
    dark: dark?.matches ?? false,
    highContrast: contrast?.matches ?? false,
  }
}

/** 游戏通常跑在 Windows；仍按浏览器真实平台推断，未知时按 win32 处理。 */
function detectPlatform(): HostPort['platform'] {
  if (typeof navigator === 'undefined') return 'win32'
  const hint = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
  if (/mac/i.test(hint)) return 'darwin'
  if (/linux|android|bsd/i.test(hint)) return 'linux'
  return 'win32'
}

/** 关闭请求广播：SSE `close_request` → `WindowPort.onCloseRequest` 监听器。 */
class CloseRequestBus {
  private readonly listeners = new Set<() => void>()

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[ingame] 关闭请求监听器抛错', error)
      }
    }
  }
}

class IngameAppInfo implements AppInfoPort {
  constructor(private readonly config: IngameHostConfig) {}

  version(): Promise<string> {
    // 版本以 RPC 为准；`ok:false` / 网络失败都按契约抛错，不拿注入值伪装成功。
    return callHost(this.config, 'app.version')
  }
}

class IngameUpdates implements UpdatesPort {
  constructor(private readonly app: AppInfoPort) {}

  version(): Promise<string> {
    return this.app.version()
  }

  async check(): Promise<UpdateState> {
    return { status: 'unavailable' }
  }

  async install(): Promise<{ ok: boolean; reason?: string }> {
    return { ok: false, reason: 'unavailable' }
  }

  onState(listener: (state: UpdateState) => void): () => void {
    // 游戏内没有 updater：订阅时如实告知不可用，避免界面停在 idle。
    queueMicrotask(() => {
      listener({ status: 'unavailable' })
    })
    return () => undefined
  }
}

class IngameWindow implements WindowPort {
  constructor(
    private readonly config: IngameHostConfig,
    private readonly closeRequests: CloseRequestBus,
  ) {}

  minimize(): void {
    // 游戏窗口由 Java 客户端管理，WebUI 没有最小化通道。
  }

  maximize(): void {
    // 同上：没有最大化通道，AppTopBar 也不会在 ingame 显示窗口按钮。
  }

  close(): void {
    sendInBackground(this.config, 'window.close', {}, '关闭窗口')
  }

  async isMaximized(): Promise<boolean> {
    return false
  }

  onMaximizeChange(_listener: (maximized: boolean) => void): () => void {
    return () => undefined
  }

  setBackground(color: string): void {
    sendInBackground(this.config, 'window.setBackground', { color }, '设置窗口底色')
  }

  onCloseRequest(listener: () => void): () => void {
    return this.closeRequests.subscribe(listener)
  }

  confirmClose(): void {
    sendInBackground(this.config, 'window.confirmClose', {}, '确认关闭')
  }
}

class IngameFiles implements FileDialogPort {
  constructor(private readonly config: IngameHostConfig) {}

  openScript(): Promise<string | null> {
    return callHost(this.config, 'files.openScript')
  }

  openFolder(): Promise<string | null> {
    return callHost(this.config, 'files.openFolder')
  }

  saveScript(defaultPath?: string): Promise<string | null> {
    return callHost(
      this.config,
      'files.saveScript',
      defaultPath === undefined ? {} : { defaultPath },
    )
  }

  importTheme(): Promise<string | null> {
    return callHost(this.config, 'files.importTheme')
  }

  /**
   * 游戏内没有阻塞 OS 原生对话框。
   *
   * 两键 / 缺省用 `window.confirm`：确认 = 0，取消 = -1。-1 不是任何按钮索引，
   * 现有调用方（未保存守卫、重载确认）都把它当取消处理。
   *
   * 三键以上无法用二键确认表达：逐项询问，只有显式确认才返回该索引；任何一次
   * 取消都返回 -1。绝不把「取消」解释成保存 / 丢弃，也不猜测按钮顺序。
   */
  async confirm(message: string, detail?: string, buttons?: string[]): Promise<number> {
    const text = detail === undefined ? message : `${message}\n\n${detail}`
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return -1
    const options = buttons ?? []
    if (options.length <= 2) return window.confirm(text) ? 0 : -1
    for (let index = 0; index < options.length; index += 1) {
      const label = options[index]
      const prompt = `${text}\n\n[确定] ${label}\n[取消] 继续询问`
      if (window.confirm(prompt)) return index
    }
    return -1
  }

  readText(path: string): Promise<string | null> {
    return callHost(this.config, 'files.readText', { path })
  }

  pickSubtitleFile(): Promise<SubtitleFilePicked | null> {
    return callHost(this.config, 'files.pickSubtitleFile')
  }

  readSubtitleFile(
    path: string,
    encoding?: 'utf-8' | 'gb18030',
  ): Promise<SubtitleFileReadResult> {
    return callHost(
      this.config,
      'files.readSubtitleFile',
      encoding === undefined ? { path } : { path, encoding },
    )
  }
}

class IngameShell implements ShellPort {
  constructor(private readonly config: IngameHostConfig) {}

  showItemInFolder(path: string): void {
    sendInBackground(this.config, 'shell.showItemInFolder', { path }, '在文件夹中显示')
  }

  openExternal(url: string): void {
    sendInBackground(this.config, 'shell.openExternal', { url }, '打开外部链接')
  }
}

class IngameTheme implements ThemeHostPort {
  constructor(private readonly config: IngameHostConfig) {}

  setSource(_source: ThemeAppearance | 'system'): void {
    // 游戏内没有原生 themeSource 通道；页面主题由 ThemeService 自己应用。
  }

  setWindowBackground(color: string): void {
    sendInBackground(this.config, 'window.setBackground', { color }, '设置主题底色')
  }

  onSystemChange(listener: (state: SystemThemeState) => void): () => void {
    const dark = mediaQuery('(prefers-color-scheme: dark)')
    const contrast = mediaQuery('(forced-colors: active)')
    if (dark === null && contrast === null) return () => undefined
    const notify = (): void => {
      listener({
        dark: dark?.matches ?? false,
        highContrast: contrast?.matches ?? false,
      })
    }
    dark?.addEventListener('change', notify)
    contrast?.addEventListener('change', notify)
    return () => {
      dark?.removeEventListener('change', notify)
      contrast?.removeEventListener('change', notify)
    }
  }

  initialTheme(): ThemeCache | null {
    // 没有启动缓存通道；首帧由 Java 覆盖层与页面背景共同处理。
    return null
  }

  initialSystemState(): SystemThemeState | null {
    return readSystemTheme()
  }
}

class IngameDrafts implements DraftPort {
  constructor(private readonly config: IngameHostConfig) {}

  list(): Promise<DraftSummary[]> {
    return callHost(this.config, 'drafts.list')
  }

  read(draftId: string): Promise<DraftRecord | null> {
    return callHost(this.config, 'drafts.read', { draftId })
  }

  write(record: DraftRecord): Promise<void> {
    return callHost(this.config, 'drafts.write', { record })
  }

  remove(draftId: string): Promise<void> {
    return callHost(this.config, 'drafts.remove', { draftId })
  }
}

class IngameMenu implements MenuPort {
  sync(_items: MenuState[]): void {
    // 游戏内菜单由页面 AppTopBar 渲染，没有 Java 原生菜单同步通道。
  }

  onCommand(_listener: (commandId: string) => void): () => void {
    return () => undefined
  }
}

class IngameStorage implements StoragePort {
  constructor(private readonly config: IngameHostConfig) {}

  read(name: string): Promise<string | null> {
    return callHost(this.config, 'storage.read', { name })
  }

  write(name: string, text: string): Promise<void> {
    return callHost(this.config, 'storage.write', { name, text })
  }

  remove(name: string): Promise<void> {
    return callHost(this.config, 'storage.remove', { name })
  }

  list(prefix?: string): Promise<string[]> {
    return callHost(this.config, 'storage.list', prefix === undefined ? {} : { prefix })
  }

  listCorrupt(prefix: string): Promise<string[]> {
    return callHost(this.config, 'storage.listCorrupt', { prefix })
  }

  exists(path: string): Promise<boolean> {
    return callHost(this.config, 'storage.exists', { path })
  }

  revealUserData(): void {
    sendInBackground(this.config, 'storage.revealUserData', {}, '打开用户数据目录')
  }
}

class IngameWorkspace implements WorkspacePort {
  constructor(private readonly config: IngameHostConfig) {}

  root(): Promise<string | null> {
    return callHost(this.config, 'workspace.root')
  }

  setRoot(path: string, create?: boolean): Promise<string> {
    return callHost(
      this.config,
      'workspace.setRoot',
      create === undefined ? { path } : { path, create },
    )
  }

  listScripts(): Promise<string[]> {
    return callHost(this.config, 'workspace.listScripts')
  }

  readScript(path: string): Promise<{ text: string; stamp: string } | null> {
    return callHost(this.config, 'workspace.readScript', { path })
  }

  writeScript(path: string, text: string): Promise<void> {
    return callHost(this.config, 'workspace.writeScript', { path, text })
  }

  removeScript(path: string): Promise<void> {
    return callHost(this.config, 'workspace.removeScript', { path })
  }

  scriptStamps(): Promise<Record<string, string>> {
    return callHost(this.config, 'workspace.scriptStamps')
  }

  scriptExists(path: string): Promise<boolean> {
    return callHost(this.config, 'workspace.scriptExists', { path })
  }
}

class IngameClipboard implements ClipboardPort {
  constructor(private readonly config: IngameHostConfig) {}

  writeText(text: string): Promise<void> {
    return callHost(this.config, 'clipboard.writeText', { text })
  }
}

/** 原生覆盖层几何：单飞行，最多一个请求在途；等待中的更新只保留最新一帧。 */
class IngamePreviewOverlay implements PreviewOverlayPort {
  private pending: PreviewOverlayState | null = null
  private sending = false

  constructor(private readonly config: IngameHostConfig) {}

  update(state: PreviewOverlayState): void {
    this.pending = state
    if (this.sending) return
    void this.flush()
  }

  private async flush(): Promise<void> {
    if (this.sending) return
    const state = this.pending
    if (state === null) return
    this.pending = null
    this.sending = true
    try {
      await fetch(PREVIEW_LAYOUT_URL, {
        method: 'POST',
        headers: authHeaders(this.config.token),
        body: JSON.stringify(state),
        keepalive: true,
      })
      // 上报是尽力而为：HTTP 失败不重试，下一帧会覆盖；也不让异常冒到渲染循环。
    } catch {
      // 同源服务短暂不可用时保持安静；下一帧继续尝试。
    } finally {
      this.sending = false
      if (this.pending !== null) void this.flush()
    }
  }
}

/**
 * 模组协议桥接（SSE）。
 *
 * - `ready` 才把 `connected` 置 true；HTTP 流打开不等于就绪；
 * - `msg` 原样交给监听器；`close_request` 走本地关闭请求广播；
 * - `error` 先通知断线，`EventSource` 自己重连；重新 `ready` 会再次通知 true；
 * - `disconnect` 先摘掉引用再关闭，旧连接后续事件全部丢弃。
 */
class IngameProtocolBridge implements ProtocolBridgePort {
  private source: EventSource | null = null
  private connected = false
  private readonly messageListeners = new Set<(raw: string) => void>()
  private readonly stateListeners = new Set<(connected: boolean) => void>()

  constructor(
    private readonly config: IngameHostConfig,
    private readonly closeRequests: CloseRequestBus,
  ) {}

  connect(): void {
    if (this.source !== null) return
    if (typeof EventSource === 'undefined') {
      // 环境不支持 SSE：保持未连接，不假装 ready。
      return
    }
    const source = new EventSource(`${PROTOCOL_EVENTS_URL}?token=${encodeURIComponent(this.config.token)}`)
    this.source = source

    source.addEventListener('ready', () => {
      if (this.source !== source) return
      this.setConnected(true)
    })
    source.addEventListener('msg', (event) => {
      if (this.source !== source) return
      const data = (event as MessageEvent).data
      if (typeof data !== 'string') return
      this.emitMessage(data)
    })
    source.addEventListener('close_request', () => {
      if (this.source !== source) return
      this.closeRequests.notify()
    })
    source.onerror = () => {
      if (this.source !== source) return
      this.setConnected(false)
      // 服务端明确关闭流时 EventSource 不再自动重连：摘掉引用，允许显式 connect。
      if (source.readyState === EventSource.CLOSED) this.source = null
    }
  }

  disconnect(): void {
    const source = this.source
    this.source = null
    this.setConnected(false)
    if (source === null) return
    try {
      source.close()
    } catch {
      // 已关闭 / 已失效：忽略。
    }
  }

  async send(raw: string): Promise<void> {
    let response: Response
    try {
      response = await fetch(PROTOCOL_SEND_URL, {
        method: 'POST',
        headers: authHeaders(this.config.token),
        body: raw,
      })
    } catch (error) {
      throw new Error(`发送模组协议失败：${messageOf(error)}`)
    }
    if (!response.ok) {
      let detail = ''
      try {
        detail = (await response.text()).trim()
      } catch {
        detail = ''
      }
      throw new Error(
        detail.length > 0
          ? `发送模组协议失败：${detail}`
          : `发送模组协议失败：HTTP ${response.status}`,
      )
    }
  }

  onMessage(listener: (raw: string) => void): () => void {
    this.messageListeners.add(listener)
    return () => {
      this.messageListeners.delete(listener)
    }
  }

  onState(listener: (connected: boolean) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return
    this.connected = next
    for (const listener of [...this.stateListeners]) {
      try {
        listener(next)
      } catch (error) {
        console.error('[ingame] 协议状态监听器抛错', error)
      }
    }
  }

  private emitMessage(raw: string): void {
    for (const listener of [...this.messageListeners]) {
      try {
        listener(raw)
      } catch (error) {
        console.error('[ingame] 协议消息监听器抛错', error)
      }
    }
  }
}

class IngameFlight implements IngameFlightPort {
  constructor(private readonly config: IngameHostConfig) {}

  async toggle(): Promise<{ active: boolean }> {
    const result = await callHost<unknown>(this.config, 'flight.toggle')
    if (!isRecord(result) || typeof result.active !== 'boolean') {
      throw new Error('flight.toggle 返回无效状态')
    }
    return { active: result.active }
  }
}

/** 游戏内宿主：所有能力走 Java HTTP 服务，同一份 dist 直接复用。 */
export class IngameHost implements HostPort {
  readonly kind = 'ingame' as const
  readonly platform = detectPlatform()
  readonly app: AppInfoPort
  readonly updates: UpdatesPort
  readonly window: WindowPort
  readonly files: FileDialogPort
  readonly shell: ShellPort
  readonly theme: ThemeHostPort
  readonly drafts: DraftPort
  readonly menu: MenuPort
  readonly storage: StoragePort
  readonly workspace: WorkspacePort
  readonly clipboard: ClipboardPort
  readonly previewOverlay: PreviewOverlayPort
  readonly protocolBridge: ProtocolBridgePort
  readonly flight: IngameFlightPort

  constructor(config: IngameHostConfig) {
    const closeRequests = new CloseRequestBus()
    this.app = new IngameAppInfo(config)
    this.updates = new IngameUpdates(this.app)
    this.window = new IngameWindow(config, closeRequests)
    this.files = new IngameFiles(config)
    this.shell = new IngameShell(config)
    this.theme = new IngameTheme(config)
    this.drafts = new IngameDrafts(config)
    this.menu = new IngameMenu()
    this.storage = new IngameStorage(config)
    this.workspace = new IngameWorkspace(config)
    this.clipboard = new IngameClipboard(config)
    this.previewOverlay = new IngamePreviewOverlay(config)
    this.protocolBridge = new IngameProtocolBridge(config, closeRequests)
    this.flight = new IngameFlight(config)
  }
}

export function createIngameHost(config: IngameHostConfig): HostPort {
  return new IngameHost(config)
}
