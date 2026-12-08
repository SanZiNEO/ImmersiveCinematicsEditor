/**
 * 宿主端口（04-09）。
 *
 * 工作台与面板只依赖这些端口，不直接 import `electron`。
 * WebUI 用 Electron 实现；浏览器 dev 用内存 / 无操作实现，不假装有文件系统。
 */
import type { ThemeAppearance, SystemThemeState, ThemeCache } from './theme.ts'
import type { MenuState } from './commands.ts'
import type { UpdateState } from './updates.ts'

/** 窗口端口。 */
export interface WindowPort {
  minimize(): void
  maximize(): void
  close(): void
  isMaximized(): Promise<boolean>
  onMaximizeChange(listener: (maximized: boolean) => void): () => void
  /** 标题栏 / 窗口底色（防白闪）。 */
  setBackground(color: string): void
  /**
   * 用户点了关闭按钮：主进程先发这个事件，渲染进程走 `UnsavedGuard` 后
   * 调 `confirmClose()` 真正关闭（取消则什么都不做）。
   */
  onCloseRequest(listener: () => void): () => void
  /** 放行一次关闭（只在 `UnsavedGuard` 确认后调用）。 */
  confirmClose(): void
  /** 取消本次关闭请求（保留窗口，不退出）。 */
  cancelClose?(): void
}

/** 字幕文件选择结果（路径必须来自本次对话框批准；renderer 不拼路径）。 */
export interface SubtitleFilePicked {
  /** 绝对路径（主进程侧已批准）。 */
  path: string
  /** 文件名（含扩展名，对话框回传）。 */
  name: string
}

/** 字幕文本编码（BOM 探测 / 作者显式选择的结果）。 */
export type SubtitleFileEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030'

/**
 * 字幕文件读取结果。
 *
 * - `ok`：解码成功，`text` 已剥 BOM、保留原文换行；
 * - `canceled`：对话框取消（本次未选文件）；
 * - `rejected`：扩展名 / 大小 / 非文件被主进程拒绝；
 * - `needs-encoding`：无标记严格 UTF-8 解码失败，需要作者显式选 UTF-8 / GB18030；
 * - `decode-failed`：作者选择编码后仍无法解码；
 * - `unavailable`：浏览器 dev 无文件系统（不假成功）。
 */
export type SubtitleFileReadResult =
  | { status: 'ok'; path: string; name: string; text: string; encoding: SubtitleFileEncoding }
  | { status: 'canceled' }
  | { status: 'rejected'; reason: 'extension' | 'size' | 'not-a-file' }
  | { status: 'needs-encoding'; path: string; name: string }
  | { status: 'decode-failed' }
  | { status: 'unavailable' }

/** 文件对话框端口：全部走主进程，renderer 不读文件、不拼路径。 */
export interface FileDialogPort {
  openScript(): Promise<string | null>
  openFolder(): Promise<string | null>
  saveScript(defaultPath?: string): Promise<string | null>
  importTheme(): Promise<string | null>
  confirm(message: string, detail?: string, buttons?: string[]): Promise<number>
  /**
   * 读一个已由对话框选中的文本文件（导入主题用）。
   *
   * 主进程侧限制：只接受 `.json`、≤256 KB、只读；路径必须来自对话框或最近项目，
   * 不接受 renderer 随意拼的任意路径。
   */
  readText(path: string): Promise<string | null>
  /**
   * 选择字幕文件（`.srt` / `.vtt`）；取消返回 `null`。
   *
   * 主进程侧限制：扩展名白名单、大小上限、路径必须来自本次对话框；不接受 renderer
   * 随意拼的任意路径。只回传路径 + 文件名，正文由 `readSubtitleFile` 读取。
   */
  pickSubtitleFile(): Promise<SubtitleFilePicked | null>
  /**
   * 读取一个已批准的字幕文件。
   *
   * `encoding` 缺省：先按 BOM（UTF-8 / UTF-16LE / UTF-16BE）探测，无标记按严格
   * UTF-8 解码；严格解码失败不猜编码，返回 `needs-encoding`。作者显式选择
   * `utf-8` / `gb18030` 后仍失败返回 `decode-failed`。
   */
  readSubtitleFile(path: string, encoding?: 'utf-8' | 'gb18030'): Promise<SubtitleFileReadResult>
}

/** shell 端口（白名单）。 */
export interface ShellPort {
  showItemInFolder(path: string): void
  openExternal(url: string): void
}

/** 主题宿主端口：只改原生 `themeSource` / 窗口底色，读启动缓存与真实系统外观。 */
export interface ThemeHostPort {
  /** `system` = 跟随系统；否则按主题 appearance 固定原生 themeSource。 */
  setSource(source: ThemeAppearance | 'system'): void
  setWindowBackground(color: string): void
  onSystemChange(listener: (state: SystemThemeState) => void): () => void
  /** 读启动缓存（防白闪）；无宿主实现时返回 `null`。 */
  initialTheme(): ThemeCache | null
  /**
   * 启动时真实系统外观快照（不受 manual 固定 `themeSource` 影响）。
   * `system` 模式启动必须用它解析槽位，不能从已渲染主题的缓存外观推断。
   */
  initialSystemState(): SystemThemeState | null
}

/** 草稿摘要（不显示整份脚本正文）。 */
export interface DraftSummary {
  draftId: string
  docId: string
  sourcePath?: string
  capturedAt: string
  docRevision: number
  hash: string
  bytes: number
}

/** 草稿记录（写入用）。 */
export interface DraftRecord {
  version: 1
  draftId: string
  docId: string
  sourcePath?: string
  capturedAt: string
  docRevision: number
  hash: string
  /** 03 序列化的不透明快照（字符串形态，避免跨进程结构体）。 */
  payload: string
}

/** 草稿端口。 */
export interface DraftPort {
  list(): Promise<DraftSummary[]>
  read(draftId: string): Promise<DraftRecord | null>
  write(record: DraftRecord): Promise<void>
  remove(draftId: string): Promise<void>
}

/** 菜单端口。 */
export interface MenuPort {
  sync(items: MenuState[]): void
  onCommand(listener: (commandId: string) => void): () => void
}

/** 存储端口：只允许白名单文件（`preferences.json` / `layout.json` / `window-state.json` / `themes/*`）。 */
export interface StoragePort {
  read(name: string): Promise<string | null>
  /** 原子写（tmp + rename）；不留 `.bak`（版本历史交给 git）。 */
  write(name: string, text: string): Promise<void>
  remove(name: string): Promise<void>
  list(prefix?: string): Promise<string[]>
  /** 读取损坏文件备份（诊断用）。 */
  listCorrupt(prefix: string): Promise<string[]>
  /**
   * 路径是否存在（只读布尔，不返回内容；最近项目的 `missing` 探测用）。
   *
   * 浏览器 dev 无文件系统，返回 `true` 并保持「无法判定」语义。
   */
  exists(path: string): Promise<boolean>
  revealUserData(): void
}

/**
 * 工作区端口：直接读写 `<游戏根目录>/immersive_cinematics/`。
 *
 * 脚本与资源都在这个目录下（`scripts/` 可再分子文件夹），编辑器**自己**读写，
 * 不经过模组的 WebSocket 通道——模组只在推送播放和预览画面时参与。
 */
export interface WorkspacePort {
  /** 当前工作区根（`.../immersive_cinematics`）；未设置时为 `null`。 */
  root(): Promise<string | null>
  /**
   * 记住工作区根（用户选目录后调用）；返回归一化后的根（`.../immersive_cinematics`）。
   *
   * `create` 只决定「目标目录不存在时是否初始化」：省略 = 既有菜单行为（允许初始化）；
   * `false` = 目标必须已存在，只补齐 / 读取其 `scripts/`；缺失时失败。
   */
  setRoot(path: string, create?: boolean): Promise<string>
  /**
   * 递归列出 `scripts/` 下的脚本相对路径（`/` 分隔，相对 `scripts/`）。
   *
   * 一次扫描拿到全部路径：10 万脚本也只有一次 I/O 往返。
   */
  listScripts(): Promise<string[]>
  /** 读脚本原文 + 指纹（`mtime:size`）；不存在返回 `null`。 */
  readScript(path: string): Promise<{ text: string; stamp: string } | null>
  /** 原子写脚本（tmp + rename），必要时建父目录。 */
  writeScript(path: string, text: string): Promise<void>
  /** 删除脚本；不存在不报错。 */
  removeScript(path: string): Promise<void>
  /**
   * 文件指纹（mtime + size），增量扫描用：没变就不重解析。
   *
   * 返回 `path → "mtime:size"`；实现可以只返回已存在的文件。
   */
  scriptStamps(): Promise<Record<string, string>>
  /** 脚本是否已存在（新建防覆盖）。 */
  scriptExists(path: string): Promise<boolean>
}

/** 旧版脚本扫描结果：原文交给渲染进程做纯转换，主进程只负责文件。 */
export interface LegacyMigrationScan {
  root: string
  backupRoot: string
  files: Array<{ path: string; text: string }>
}

/** 旧版脚本转换入参：text 已是转换后的 JSON。 */
export interface LegacyMigrationConvertItem {
  path: string
  text: string
}

export interface LegacyMigrationConvertResult {
  ok: boolean
  converted: string[]
  backupRoot: string
  errors: Array<{ path: string; error: string }>
}

/** 旧版脚本转换端口（Electron 专用；浏览器宿主没有）。 */
export interface LegacyMigrationPort {
  scan(): Promise<LegacyMigrationScan>
  convert(items: readonly LegacyMigrationConvertItem[]): Promise<LegacyMigrationConvertResult>
}

/** 应用信息端口：版本只来自主进程 `app.getVersion()`。 */
export interface AppInfoPort {
  /** 应用版本：dev 读 `package.json`，打包后读构建时注入值。 */
  version(): Promise<string>
}

/** 更新端口：版本复用 `app:version` 通道；检查 / 安装 / 状态订阅走更新通道。 */
export interface UpdatesPort {
  /** 应用版本：走 01 的 `app:version`，不新开第二条版本通道。 */
  version(): Promise<string>
  /** 主动检查更新，返回最新状态；浏览器宿主 / 未打包恒为 `unavailable`。 */
  check(): Promise<UpdateState>
  /** 安装已下载的更新；非 `downloaded` 返回 `{ ok: false, reason }`。 */
  install(): Promise<{ ok: boolean; reason?: string }>
  /** 订阅状态推送；返回取消函数。 */
  onState(listener: (state: UpdateState) => void): () => void
}

/**
 * 本机 MCP 自动化端口（preload 注入；Web / AUI 没有这一层）。
 *
 * 只做信封转发与独占创建，不 import 业务类型，避免 host ↔ automation 的类型环。
 */
export interface AutomationHostPort {
  /** 安装业务 handler（接收 v1 请求信封，返回响应信封，允许 Promise）；返回卸载函数。 */
  install(handler: (envelope: unknown) => unknown): () => void
  /**
   * 当前工作区 `scripts/` 下独占创建：`true` = 已创建；`false` = 目标已存在；
   * 其他失败直接 reject。缺省表示宿主不支持显式创建。
   */
  createScript?(path: string, text: string): Promise<boolean>
}

/** 本机 MCP 服务运行状态。 */
export type McpState = 'stopped' | 'starting' | 'running' | 'error'

/**
 * 本机 MCP 服务快照。
 *
 * `host` / `port` / `pid` 来自实际 listener（未监听时为 `null`）；`ready` 只表示
 * 当前 renderer 已完成 automation 就绪握手，不根据 listener 是否存在推断。
 */
export interface McpStatus {
  state: McpState
  host: string | null
  port: number | null
  pid: number | null
  ready: boolean
  error?: string
}

/**
 * 本机 MCP 服务器端口（preload 注入；独立于 `automation`）。
 *
 * 只暴露服务生命周期与客户端配置，不暴露 listener / 令牌本身；`clientConfig`
 * 成功返回 JSON 字符串，失败 reject `Error`。
 */
export interface McpHostPort {
  status(): Promise<McpStatus>
  start(): Promise<McpStatus>
  stop(): Promise<McpStatus>
  clientConfig(): Promise<string>
}

/** 宿主剪贴板端口：只提供纯文本写入，不暴露系统剪贴板读取。 */
export interface ClipboardPort {
  writeText(text: string): Promise<void>
}

/**
 * 游戏内宿主配置。
 *
 * 由 Java HTTP 服务通过 `/__ic_host_config.js` 注入到 `window.__IC_INGAME_HOST__`；
 * 前端只读，不写回、不落盘。
 */
export interface IngameHostConfig {
  readonly token: string
  readonly version: string
  readonly workspaceRoot: string
}

declare global {
  interface Window {
    /** Java HTTP 服务注入的游戏内宿主配置；只有 ingame 页面存在。 */
    __IC_INGAME_HOST__?: IngameHostConfig
  }
}

/** 覆盖层矩形（CSS 像素，或相对 `rect` 归一化后的 `[0, 1]` 值）。 */
export interface PreviewOverlayRect {
  x: number
  y: number
  width: number
  height: number
}

/** 原生覆盖层几何状态。 */
export interface PreviewOverlayState {
  visible: boolean
  /** `.preview-surface` 的 `getBoundingClientRect()`。 */
  rect: PreviewOverlayRect
  /** 相对 `rect` 归一化到 `[0, 1]` 的遮挡矩形列表。 */
  occluders: PreviewOverlayRect[]
}

/** 原生覆盖层几何上报端口。 */
export interface PreviewOverlayPort {
  /** 尽力上报最新一帧；内部合并并发请求，只保留最新状态。 */
  update(state: PreviewOverlayState): void
}

/**
 * 模组协议桥接端口（ingame 专用）。
 *
 * SSE 的 `ready` 才是连接就绪；断线由 `EventSource` 自动重连，重新 `ready`
 * 后调用方需要重新 `hello`。监听器应先注册再 `connect()`。
 */
export interface ProtocolBridgePort {
  connect(): void
  /** 关闭 SSE；关闭后不再派发旧连接的过期事件。 */
  disconnect(): void
  /** 把 `WebUiClient` 的 envelope 原文 POST 给主模组。 */
  send(raw: string): Promise<void>
  onMessage(listener: (raw: string) => void): () => void
  onState(listener: (connected: boolean) => void): () => void
}

/** 游戏内飞行模式端口。 */
export interface IngameFlightPort {
  toggle(): Promise<{ active: boolean }>
}

/** 宿主能力集合。 */
export interface HostPort {
  readonly kind: 'electron' | 'ingame' | 'browser'
  readonly platform: 'win32' | 'darwin' | 'linux' | 'web'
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
  /** 游戏内原生覆盖层几何上报；只有 ingame 宿主提供。 */
  readonly previewOverlay?: PreviewOverlayPort
  /** 游戏内模组协议桥接；只有 ingame 宿主提供。 */
  readonly protocolBridge?: ProtocolBridgePort
  /** 游戏内飞行模式；只有 ingame 宿主提供。 */
  readonly flight?: IngameFlightPort
  readonly automation?: AutomationHostPort
  readonly legacy?: LegacyMigrationPort
  readonly mcp?: McpHostPort
}

/** preload 暴露的桥（`window.workbench`）；渲染进程只能看到这些字段。 */
export interface WorkbenchBridge extends HostPort {
  /** WebUI 握手 token（由主进程异步读 token 文件；不落盘、不写偏好；每次连接前重新取）。 */
  webuiToken(): Promise<string>
}
