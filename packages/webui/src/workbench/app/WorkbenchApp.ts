/**
 * 应用装配（04 全轮）。
 *
 * 这里把「端口 + 服务 + 注册表 + 插件」接成一个可运行的工作台：
 * 1. 宿主端口（Electron / 浏览器 dev）；
 * 2. 诊断、服务注册表、注册表族；
 * 3. 偏好、布局、主题、i18n、状态、选区、文档、命令、快捷键、焦点、弹窗；
 * 4. WebUI 传输（本地脚本 + 预览帧）与离机传输回退；
 * 5. 插件内核 + 内置插件。
 *
 * 工作台其它部分只 depend on `api/`，不在这里之外 new 具体实现。
 */
import type { CatalogIndex } from '../../core/schema/index.ts'
import { buildCatalog } from '../../core/schema/index.ts'
import type { FieldCatalog } from '../../core/schema/types.ts'
import type { DocTransport, DocumentPreviewPort, PreviewScriptSnapshot } from '../../core/doc/io.ts'
import type { JsonValue } from '../../core/doc/types.ts'
import type { ResourceExists } from '../../core/doc/resources.ts'
import { cloneJson } from '../../core/doc/json.ts'
import type { ValidationTransport } from '../../core/doc/validate.ts'
import type { DiagnosticSink } from '../api/diagnostics.ts'
import { CORE_PAGE_IDS } from '../api/ids.ts'
import type { FileDialogPort, HostPort } from '../api/host.ts'
import type { LayoutFile } from '../api/layout.ts'
import type { ServiceRegistry } from '../api/services.ts'
import {
  CATALOG_SERVICE,
  CATALOG_SESSION_SERVICE,
  COMMAND_SERVICE,
  DIAGNOSTICS_SERVICE,
  DIALOG_STACK,
  DOCUMENT_COMMANDS,
  DOCUMENT_SERVICE,
  DRAWER_TAB_REGISTRY,
  FIELD_CATALOG,
  FILE_DIALOG_PORT,
  FOCUS_SERVICE,
  GRAPH_LAYOUT_SERVICE,
  GRAPH_SERVICE,
  HOST_SERVICE,
  I18N_SERVICE,
  KEYBINDING_SERVICE,
  LAYOUT_SERVICE,
  PAGE_REGISTRY,
  PAGE_ROUTER,
  PANEL_REGISTRY,
  PREFERENCES_SERVICE,
  PREVIEW_SERVICE,
  RESOURCE_SERVICE,
  SCHEMA_SESSION_SERVICE,
  SCRIPT_MUTATION_SERVICE,
  SELECTION_SERVICE,
  SETTINGS_REGISTRY,
  SHELL_ACTIONS_SERVICE,
  STATUS_ITEM_REGISTRY,
  STATUS_SERVICE,
  THEME_CONTROLLER,
  THEME_REGISTRY,
  THEME_SERVICE,
  WINDOW_PORT,
} from '../api/tokens.ts'
import { DiagnosticsStore } from '../kernel/DiagnosticsStore.ts'
import { ServiceRegistryImpl } from '../kernel/ServiceRegistryImpl.ts'
import {
  DrawerTabRegistryImpl,
  PageRegistryImpl,
  PanelRegistryImpl,
  SettingsRegistryImpl,
  StatusItemRegistryImpl,
} from '../kernel/CollectionRegistries.ts'
import { PluginRegistry } from '../kernel/PluginRegistry.ts'
import { CommandRegistryImpl } from '../commands/CommandRegistryImpl.ts'
import { KeybindingRegistryImpl } from '../keybindings/KeybindingRegistryImpl.ts'
import { FocusServiceImpl } from '../focus/FocusServiceImpl.ts'
import { LayoutService } from '../layout/LayoutService.ts'
import { LayoutPersistence } from '../layout/persist.ts'
import { buildDefaultTree, createDefaultFile } from '../layout/defaultLayouts.ts'
import { ThemeRegistry } from '../theme/ThemeRegistry.ts'
import { ThemeService } from '../theme/ThemeService.ts'
import { PreferencesStore } from '../preferences/PreferencesStore.ts'
import { I18nService } from '../i18n/index.ts'
import { createHost } from '../host/createHost.ts'
import { WebUiClient } from '../host/webui/WebUiClient.ts'
import { WebUiTransport } from '../host/webui/WebUiTransport.ts'
import { DocumentServiceImpl } from './DocumentServiceImpl.ts'
import { SchemaCatalogSession, SchemaSession } from './schemaSession.ts'
import { ResourceServiceImpl } from './ResourceServiceImpl.ts'
import { SelectionServiceImpl } from './SelectionServiceImpl.ts'
import { StatusServiceImpl } from './StatusServiceImpl.ts'
import { DialogStackImpl } from './DialogStackImpl.ts'
import { PluginHostImpl } from './PluginHostImpl.ts'
import { ScriptGraphService } from './ScriptGraphService.ts'
import { ScriptMutationService } from './ScriptMutationService.ts'
import { isAbsoluteScriptPath, WorkspaceDocTransport } from './WorkspaceDocTransport.ts'
import { WorkspaceScriptSource } from './WorkspaceScriptSource.ts'
import { GraphLayoutStore } from '../../core/graph/layoutStore.ts'
import { ShellActions } from '../shell/actions.ts'
import { WEBUI_MESSAGE } from '../host/webui/protocol.ts'
import {
  parseFlightExitPose,
  parseFlightPose,
  poseBankFor,
  recordFlightExit,
} from '../../features/flight/public.ts'
import { PageRouterImpl } from '../shell/pageRouter.ts'
import { focusElement } from '../shell/focusRegions.ts'
import { hasInAppConfirmHost, requestInAppConfirm } from '../shell/confirmBus.ts'
import { BUILTIN_PLUGINS } from '../../plugins/builtin.ts'
import { ensureTimelineController, peekTimelineController } from '../../plugins/core.timeline/state.ts'
import { startSelectionPanelSync } from './SelectionPanelSync.ts'
import type { PluginManifest } from '../api/contributions.ts'

/** 离机传输：没有游戏连接时的真实失败回退（不伪造成功）。 */
class OfflineTransport implements DocTransport, ValidationTransport {
  private readonly reason = '未连接游戏 WebUI（8765）：该操作需要游戏内 WebUI 服务'

  async load(): Promise<{ path: string; doc: never }> {
    throw new Error(this.reason)
  }

  async save(): Promise<{ path: string }> {
    throw new Error(this.reason)
  }

  async validate(): Promise<{ ok: boolean; issues: string[] }> {
    throw new Error(this.reason)
  }

  async pushScript(): Promise<{ ok: boolean; reason?: string }> {
    return { ok: false, reason: this.reason }
  }

  async newScript(): Promise<{ path: string; doc: never }> {
    throw new Error(this.reason)
  }

  async seek(): Promise<void> {
    throw new Error(this.reason)
  }

  async exists(): Promise<boolean> {
    return false
  }
}

/** 工作区根比较键：统一分隔符；Windows 盘符/UNC 路径大小写不敏感。 */
function workspacePathKey(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const windows = /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('//')
  return windows ? normalized.toLowerCase() : normalized
}

/** 应用实例。 */
export class WorkbenchApp {
  readonly diagnostics: DiagnosticSink
  readonly services: ServiceRegistry
  readonly host: HostPort
  /** 稳定活动索引：Schema 导入发布后方法委托新目录，对象身份不变。 */
  readonly catalog: CatalogIndex
  /** 活动目录会话（`catalog` 的稳定 facade；提供 `.revision` / `.subscribe`）。 */
  readonly schemaCatalog: SchemaCatalogSession
  /** Schema 导入 / 发布唯一入口（Schema 页与命令面共用）。 */
  readonly schemaSession: SchemaSession
  /** 内置原始字段目录：Schema 对账的只读基线，永远不被导入改写。 */
  readonly fieldCatalog: FieldCatalog
  readonly preferences: PreferencesStore
  readonly themes: ThemeRegistry
  readonly themeService: ThemeService
  readonly i18n: I18nService
  readonly status: StatusServiceImpl
  readonly layout: LayoutService
  readonly layoutPersistence: LayoutPersistence
  readonly commands: CommandRegistryImpl
  readonly keybindings: KeybindingRegistryImpl
  readonly focus: FocusServiceImpl
  readonly dialogs: DialogStackImpl
  readonly router: PageRouterImpl
  readonly documents: DocumentServiceImpl
  readonly selection: SelectionServiceImpl
  /** 选择驱动右栏标签的释放函数（`dispose` 时调用）。 */
  private stopSelectionPanelSync: (() => void) | null = null
  /** 连接层监听（连接状态 / 握手 / 飞控推送）的释放函数。 */
  private readonly stopConnectionListeners: Array<() => void> = []
  readonly graph: ScriptGraphService
  readonly graphLayout: GraphLayoutStore
  readonly mutations: ScriptMutationService
  readonly shellActions: ShellActions
  readonly panels: PanelRegistryImpl
  readonly pageRegistry: PageRegistryImpl
  readonly drawerTabs: DrawerTabRegistryImpl
  readonly statusItems: StatusItemRegistryImpl
  readonly settingsRegistry: SettingsRegistryImpl
  readonly pluginHost: PluginHostImpl
  readonly plugins: PluginRegistry
  readonly transport: WebUiTransport | null
  readonly client: WebUiClient | null
  /** 10 轮：资源列举 / registry 查询。 */
  readonly resources: ResourceServiceImpl
  /** 脚本来源：直接读写工作区（不经模组）。 */
  readonly scriptSource: WorkspaceScriptSource
  /** 文档传输：文件走工作区，预览/播放走模组。 */
  readonly docTransport: DocTransport & ValidationTransport

  private readonly serviceRegistry: ServiceRegistryImpl
  /** 文件端口唯一包装：应用内确认卡片优先，没有挂载宿主（浏览器 dev / 测试）时才回落原生确认。 */
  private readonly fileDialogPort: FileDialogPort

  constructor(options: { host?: HostPort; plugins?: PluginManifest[] } = {}) {
    this.serviceRegistry = new ServiceRegistryImpl()
    this.services = this.serviceRegistry
    this.diagnostics = new DiagnosticsStore()
    this.host = options.host ?? createHost()
    this.fileDialogPort = {
      openScript: () => this.host.files.openScript(),
      openFolder: () => this.host.files.openFolder(),
      saveScript: (defaultPath) => this.host.files.saveScript(defaultPath),
      importTheme: () => this.host.files.importTheme(),
      confirm: (message, detail, buttons) =>
        hasInAppConfirmHost()
          ? requestInAppConfirm(message, detail, buttons)
          : this.host.files.confirm(message, detail, buttons),
      readText: (path) => this.host.files.readText(path),
      pickSubtitleFile: () => this.host.files.pickSubtitleFile(),
      readSubtitleFile: (path, encoding) => this.host.files.readSubtitleFile(path, encoding),
    }
    this.fieldCatalog = buildCatalog()
    // 稳定 facade：DocumentServiceImpl / CATALOG_SERVICE / 面板都拿同一个对象，
    // Schema 导入只在 facade 内替换当前索引，不 remove / re-provide、不重建工作台。
    this.schemaCatalog = new SchemaCatalogSession(this.fieldCatalog, this.diagnostics)
    this.catalog = this.schemaCatalog.index

    this.preferences = new PreferencesStore({
      storage: this.host.storage,
      diagnostics: this.diagnostics,
    })

    this.i18n = new I18nService({
      locale: () => this.preferences.get().language,
      // 语言以偏好为唯一来源：偏好变了就同步 i18n（模板随之重渲染）。
      onChange: (setLocale) => {
        this.preferences.subscribe((next) => {
          setLocale(next.language)
        })
        setLocale(this.preferences.get().language)
      },
      diagnostics: this.diagnostics,
    })

    this.themes = new ThemeRegistry({ diagnostics: this.diagnostics })
    this.themeService = new ThemeService({
      registry: this.themes,
      host: this.host.theme,
      preferences: this.preferences,
      diagnostics: this.diagnostics,
    })

    this.status = new StatusServiceImpl(this.diagnostics)
    this.dialogs = new DialogStackImpl()
    this.router = new PageRouterImpl('project')

    this.panels = new PanelRegistryImpl((kind, id, first, second) => {
      this.diagnostics.report({
        severity: 'error',
        source: 'plugin',
        message: `${kind} ID 重复: ${id}`,
        detail: `${first} 与 ${second}`,
      })
    })
    this.pageRegistry = new PageRegistryImpl()
    this.drawerTabs = new DrawerTabRegistryImpl()
    this.statusItems = new StatusItemRegistryImpl()
    this.settingsRegistry = new SettingsRegistryImpl()

    this.layout = new LayoutService({
      panels: this.panels,
      diagnostics: this.diagnostics,
      // 默认树按「已注册面板」生成：没有面板的槽位就是空组，不用核心面板占位。
      defaults: (pageId) => buildDefaultTree(pageId, this.panels),
      // 侧栏中的标签既可以由面板插件贡献，也可以由旧抽屉插件贡献。
      registered: (ref) =>
        this.panels.has(ref) || this.drawerTabs.get(ref.panelId)?.pluginId === ref.pluginId,
      drawerPanels: {
        list: () => this.drawerTabs.list().map((entry) => ({
          ref: { pluginId: entry.pluginId, panelId: entry.contribution.tabId },
          order: entry.contribution.order,
          minHeight: entry.contribution.minHeight,
        })),
      },
      isDrawerTab: (ref) =>
        this.drawerTabs.get(ref.panelId)?.pluginId === ref.pluginId,
    })
    this.layoutPersistence = new LayoutPersistence({
      storage: this.host.storage,
      diagnostics: this.diagnostics,
    })

    this.commands = new CommandRegistryImpl({ diagnostics: this.diagnostics })
    this.keybindings = new KeybindingRegistryImpl({
      diagnostics: this.diagnostics,
      platform: this.host.platform === 'web' ? 'win32' : this.host.platform,
    })
    this.focus = new FocusServiceImpl({
      onFocus: (regionId) => {
        focusElement(document.querySelector<HTMLElement>(`[data-focus-scope="${CSS.escape(regionId)}"]`))
      },
    })

    // 游戏内：协议消息走同源 HTTP/SSE 桥，绝不另连 8765（预览由 Java 原生 FBO 叠加）。
    // 桌面宿主可持续读取本机游戏启动时生成的令牌；浏览器 dev 走 URL 查询串。
    const ingame = this.host.kind === 'ingame'
    const client = ingame
      ? new WebUiClient({ token: () => '', bridge: this.host.protocolBridge })
      : new WebUiClient({ token: readWebuiToken, autoDiscover: this.host.kind === 'electron' })
    this.client = client
    const webUiTransport = new WebUiTransport({ client })
    this.transport = webUiTransport
    this.resources = new ResourceServiceImpl({ client })
    // 脚本读写直接走工作区（`<gameDir>/immersive_cinematics/scripts`），不经模组：
    // 一次目录扫描 + mtime 增量，10 万脚本也不必等 N 次往返。
    const scriptSource = new WorkspaceScriptSource({ workspace: this.host.workspace })
    this.scriptSource = scriptSource

    this.graphLayout = new GraphLayoutStore({ storage: this.host.storage })
    this.graph = new ScriptGraphService({
      source: scriptSource,
      catalog: this.catalog,
      diagnostics: this.diagnostics,
    })

    // 文档 IO：文件走工作区，播放/预览走模组（游戏没运行就只读写文件）。
    let previewSeekTime = 0
    const timeline = (): ReturnType<typeof ensureTimelineController> =>
      ensureTimelineController(this.services)
    /**
     * 文档工作流先等 hello_ack 再选 v2 / v1 / legacy：握手前不把排队的旧命令
     * 发到 v2 连接上；等待期间文档代际变了就放弃这次旧请求。
     */
    const startDocumentPreview = async (
      snapshot: PreviewScriptSnapshot,
      time: number,
      play: boolean,
    ): Promise<void> => {
      const pathBefore = this.documents.summary().path
      // 当前活跃文档身份（每次打开 / 新建唯一）：握手与 seek ACK 前后都必须仍是它。
      const sameDocument = (): boolean =>
        this.documents.io.currentDocumentId() === snapshot.documentId
      if (!sameDocument()) {
        return
      }
      await webUiTransport.waitForHelloAck()
      if (webUiTransport.playbackReady?.() === false) {
        throw new Error('播放能力尚未协商完成')
      }
      // 握手期间换文档（含同路径重开）：旧快照不得启动 / 定位新文档。
      if (!sameDocument()) {
        return
      }
      const current = this.documents.previewSnapshot()
      if (current === null
        || current.documentId !== snapshot.documentId
        || this.documents.summary().path !== pathBefore) {
        return
      }
      const v2 = webUiTransport.editorClockV2?.() ?? null
      if (v2 !== null) {
        await timeline().startDocumentPreview({
          documentId: snapshot.documentId,
          revision: snapshot.revision,
          contentEnd: snapshot.contentEnd,
          infinite: snapshot.infinite,
          start: time,
          play,
        })
        return
      }
      peekTimelineController()?.interruptEditorPlayback()
      await webUiTransport.seek(time)
      // seek ACK 回来时文档可能已换：旧时刻不得写入新状态，也不得据此开播。
      if (!sameDocument()) {
        return
      }
      previewSeekTime = time
      if (!play) {
        return
      }
      if (webUiTransport.editorClock() !== null) {
        await timeline().playFromPreview(time)
      } else {
        await webUiTransport.playNow()
      }
    }
    const previewPort: DocumentPreviewPort = {
      start: (snapshot) => startDocumentPreview(snapshot, 0, true),
      restore: (snapshot, time, play) => startDocumentPreview(snapshot, time, play),
      seek: async (time, expectedDocumentId) => {
        // 旧能力 / 飞行直接调用方不传身份时，退回路径 + docId 对比。
        const sameDocument = (): boolean => expectedDocumentId === undefined
          || this.documents.io.currentDocumentId() === expectedDocumentId
        const before = this.documents.summary()
        if (!sameDocument()) {
          return
        }
        await webUiTransport.waitForHelloAck()
        if (webUiTransport.playbackReady?.() === false) {
          throw new Error('播放能力尚未协商完成')
        }
        // 握手期间换文档：旧定位作废。
        if (!sameDocument()) {
          return
        }
        const current = this.documents.summary()
        if (before.path !== null
          && (current.path !== before.path || current.docId !== before.docId)) {
          return
        }
        const v2 = webUiTransport.editorClockV2?.() ?? null
        if (v2 !== null) {
          // v2：时间线队列自己排空推送并使用最近成功身份（拒收修订不阻断定位）。
          await timeline().seekDocumentPreview(time)
          return
        }
        // 旧模组：定位前先排空待发修订，避免定位落在旧脚本上。
        const flush = this.documents.flushPreview()
        if (flush !== null) {
          const result = await flush
          if (!sameDocument()) {
            return
          }
          if (!result.ok && this.documents.previewConnected()) {
            throw new Error(`定位前推送修订失败：${result.reason ?? '未知原因'}`)
          }
        }
        if (!sameDocument()) {
          return
        }
        peekTimelineController()?.interruptEditorPlayback()
        await webUiTransport.seek(time)
        if (!sameDocument()) {
          return
        }
        previewSeekTime = time
      },
    }
    const liveTransport: DocTransport & ValidationTransport = new WorkspaceDocTransport({
      workspace: this.host.workspace,
      files: this.host.files,
      preview: {
        documentSync: webUiTransport.documentSync,
        pushScript: (script, sync) => webUiTransport.pushScript(script, sync),
        seek: async (time) => {
          peekTimelineController()?.interruptEditorPlayback()
          await webUiTransport.seek(time)
          previewSeekTime = time
        },
        play: () => webUiTransport.editorClock() === null
          ? webUiTransport.playNow()
          : ensureTimelineController(this.services).playFromPreview(previewSeekTime),
        validate: (doc) => webUiTransport.validate(doc),
      },
      previewPort,
    })
    this.docTransport = liveTransport
    this.documents = new DocumentServiceImpl({
      catalog: this.catalog,
      transport: liveTransport,
      diagnostics: this.diagnostics,
      onDirty: (payload, revision) => {
        void this.writeDraft(payload, revision)
      },
      onSaved: () => {
        const path = this.documents.summary().path
        if (path !== null) {
          this.graph.invalidate('save', [path])
        }
        void this.clearDrafts()
      },
    })
    this.bindResourceCheck()

    this.mutations = new ScriptMutationService({
      source: scriptSource,
      graph: this.graph,
      documents: this.documents,
      catalog: this.catalog,
    })

    this.selection = new SelectionServiceImpl(this.documents.store)
    // 选择域驱动右栏标签（对齐剪辑软件：点空白→脚本属性，点片段→片段属性）。
    this.stopSelectionPanelSync = startSelectionPanelSync({
      pageId: 'document',
      layout: this.layout,
      selection: this.selection,
      documents: { subscribe: (listener) => this.documents.subscribe(listener) },
      report: (text) => {
        this.diagnostics.report({ severity: 'warning', source: 'layout', message: text })
      },
    })
    this.shellActions = new ShellActions({
      documents: this.documents,
      files: this.fileDialogPort,
      host: this.host,
      router: this.router,
      preferences: this.preferences,
      status: this.status,
      i18n: this.i18n,
      onWorkspaceChanged: async () => {
        await this.refreshWorkspace()
      },
    })
    this.pluginHost = new PluginHostImpl({
      diagnostics: this.diagnostics,
      services: this.serviceRegistry,
      panels: this.panels,
      pages: this.pageRegistry,
      drawerTabs: this.drawerTabs,
      statusItems: this.statusItems,
      settings: this.settingsRegistry,
      themes: this.themes,
      commands: this.commands,
      i18n: this.i18n,
      focus: this.focus,
      dialogs: this.dialogs,
      documentCommands: this.documents,
    })
    this.plugins = new PluginRegistry({
      diagnostics: this.diagnostics,
      host: this.pluginHost,
    })

    this.schemaSession = new SchemaSession({
      baseline: this.fieldCatalog,
      catalog: this.schemaCatalog,
      documents: this.documents,
      graph: this.graph,
      mutations: this.mutations,
    })

    void options
    this.provideServices()
  }

  /** 启动：偏好 → 主题 → 布局 → 插件 → 连接 → 快捷键。 */
  async start(): Promise<void> {
    const preferenceIssues = await this.preferences.load()
    for (const issue of preferenceIssues.issues) {
      this.diagnostics.report({ severity: 'warning', source: 'preferences', message: issue })
    }

    // 主题水合必须在偏好加载之后：manual 保留保存的主题，system 继续跟随系统。
    this.themeService.start()

    // 先激活插件再建默认布局：默认树按「已注册面板」生成（04-02），
    // 反过来的话首启会是空布局（面板注册表还没填）。
    await this.startPlugins()
    // 插件激活期间新注册的主题已由注册表订阅恢复；仍未注册的启动偏好在这里按真实缺失收尾。
    this.themeService.settleStartup()
    const restoredLayout = await this.loadLayout()
    this.layout.pruneLegacyDocumentPanels()
    this.layout.migrateDocumentDrawer()
    this.layout.ensureDocumentDrawerPanels()
    // 已落盘的旧 layout.json 里没有后来新增的面板；补进它们声明的槽位，只补不改。
    for (const pageId of CORE_PAGE_IDS) {
      this.layout.ensureSlotPanels(pageId, this.panels)
    }
    // 只在从磁盘恢复旧布局时清掉仅测试用 demo 的贡献；首启默认布局不动。
    if (restoredLayout) this.layout.removeDemoLayoutContributions()
    this.installKeybindings()
    this.wireConnection()
    this.client?.connect()
  }

  /**
   * 设置工作区根并复用「打开文件夹」的完整刷新路径。
   *
   * `create` 透传给宿主：省略 = 既有菜单行为；自动化显式 `false` 时目标目录必须已存在。
   * 工作区文档的路径是工作区相对的，换根后不能留下旧根的 working copy：
   * - 脏文档拒绝切换（自动化入口先给出 `document_dirty`；这里再挡一次 await 期间的变脏）；
   * - 请求根与当前根不同（含父目录别名）时，先关闭干净的相对路径文档，
   *   避免 `setRoot` 期间 clean→dirty 后被保留；绝对路径文档指向显式文件，不动；
   * - 根确认变化后再清一次 `setRoot` 期间 UI 新开的干净相对文档。
   * 请求根与当前根写法等价（大小写/分隔符）时直接复用，不调 `setRoot`
   * （固定根环境会拒绝任何 set-root）；父目录别名无法在不触发文件系统的情况下确认，按换根保守处理。
   */
  async applyWorkspaceRoot(path: string, create?: boolean): Promise<string> {
    let previous: string | null = null
    try {
      previous = await this.host.workspace.root()
    } catch {
      previous = null
    }
    // 请求就是当前根（含大小写/分隔符写法差异）：直接复用，不调 setRoot。
    // 固定根（IC_EDITOR_WORKSPACE）下主进程会拒绝任何 set-root，这里必须先短路。
    if (previous !== null && workspacePathKey(previous) === workspacePathKey(path)) {
      return previous
    }
    const summary = this.documents.summary()
    if (summary.path !== null && summary.dirty) {
      throw new Error('当前脚本有未保存改动；请先保存再切换工作区')
    }
    this.closeWorkspaceDocument()
    const applied = await this.host.workspace.setRoot(path, create)
    const root = await this.host.workspace.root()
    // 例如 `IC_EDITOR_WORKSPACE` 固定了根：setRoot 写成功但 root() 不变，
    // 不能把请求的路径当成已生效的工作区返回给自动化。
    if (root === null || workspacePathKey(root) !== workspacePathKey(applied)) {
      throw new Error(`工作区根未能切换：当前仍为 ${root ?? '未设置'}`)
    }
    // setRoot 的 await 期间 UI 仍可能打开脚本；若根实际变化，干净的相对文档同样不能跨根保留。
    if (previous === null || workspacePathKey(previous) !== workspacePathKey(root)) {
      this.closeWorkspaceDocument()
    }
    await this.refreshWorkspace()
    this.status.notify(this.i18n.t('project.workspaceSet', { path: root }))
    return root
  }

  /** 根切换前放弃旧根文档：只处理干净的工作区相对路径（绝对路径文档指向显式文件）。 */
  private closeWorkspaceDocument(): void {
    const summary = this.documents.summary()
    if (summary.path === null || summary.dirty) {
      return
    }
    if (isAbsoluteScriptPath(summary.path)) {
      return
    }
    this.shellActions.closeDocument()
  }

  /** 换工作区后：清缓存、重新探测、通知图控制器失效，再主动重扫整图。 */
  private async refreshWorkspace(): Promise<void> {
    // 先探活再失效：控制器拿到的事件里 connected 已是新工作区的状态。
    this.scriptSource.clear()
    await this.scriptSource.probe()
    await this.graphLayout.resetLayout().catch(() => undefined)
    this.graph.invalidate('workspace')
    await this.graph.refresh()
  }

  /**
   * 开发/端到端夹具：用内存脚本集合替换图来源（真实索引、真实布局、真实写回路径）。
   *
   * 只在 `import.meta.env.DEV` 的调试钩子上可触达；生产 UI 没有入口。
   */
  debugUseGraphFiles(files: Record<string, JsonValue>): void {
    const store = new Map(Object.entries(files).map(([path, doc]) => [path, cloneJson(doc)]))
    this.graph.setSource({
      connected: () => true,
      list: async () => [...store.keys()].sort(),
      load: async (path) => {
        const doc = store.get(path)
        if (doc === undefined) {
          throw new Error(`脚本不存在：${path}`)
        }
        return cloneJson(doc)
      },
      save: async (path, doc) => {
        store.set(path, cloneJson(doc))
      },
    })
    this.graph.invalidate('manual')
    void this.graph.refresh().catch(() => undefined)
  }

  async dispose(): Promise<void> {
    await this.saveLayout()
    this.stopSelectionPanelSync?.()
    this.stopSelectionPanelSync = null
    for (const stop of this.stopConnectionListeners.splice(0)) {
      stop()
    }
    this.plugins.dispose()
    this.documents.dispose()
    this.selection.dispose()
    this.themeService.dispose()
    this.client?.close()
  }

  private provideServices(): void {
    this.serviceRegistry.provide(DIAGNOSTICS_SERVICE, this.diagnostics)
    this.serviceRegistry.provide(HOST_SERVICE, this.host)
    this.serviceRegistry.provide(WINDOW_PORT, this.host.window)
    this.serviceRegistry.provide(FILE_DIALOG_PORT, this.fileDialogPort)
    this.serviceRegistry.provide(PREFERENCES_SERVICE, this.preferences)
    this.serviceRegistry.provide(I18N_SERVICE, this.i18n)
    this.serviceRegistry.provide(THEME_REGISTRY, this.themes)
    this.serviceRegistry.provide(THEME_SERVICE, this.themeService)
    this.serviceRegistry.provide(THEME_CONTROLLER, this.themeService)
    this.serviceRegistry.provide(STATUS_SERVICE, this.status)
    this.serviceRegistry.provide(DIALOG_STACK, this.dialogs)
    this.serviceRegistry.provide(PAGE_ROUTER, this.router)
    this.serviceRegistry.provide(PANEL_REGISTRY, this.panels)
    this.serviceRegistry.provide(PAGE_REGISTRY, this.pageRegistry)
    this.serviceRegistry.provide(DRAWER_TAB_REGISTRY, this.drawerTabs)
    this.serviceRegistry.provide(STATUS_ITEM_REGISTRY, this.statusItems)
    this.serviceRegistry.provide(SETTINGS_REGISTRY, this.settingsRegistry)
    this.serviceRegistry.provide(LAYOUT_SERVICE, this.layout)
    this.serviceRegistry.provide(COMMAND_SERVICE, this.commands)
    this.serviceRegistry.provide(KEYBINDING_SERVICE, this.keybindings)
    this.serviceRegistry.provide(FOCUS_SERVICE, this.focus)
    this.serviceRegistry.provide(DOCUMENT_SERVICE, this.documents)
    this.serviceRegistry.provide(DOCUMENT_COMMANDS, this.documents)
    this.serviceRegistry.provide(SELECTION_SERVICE, this.selection)
    this.serviceRegistry.provide(CATALOG_SERVICE, this.catalog)
    this.serviceRegistry.provide(CATALOG_SESSION_SERVICE, this.schemaCatalog)
    this.serviceRegistry.provide(SCHEMA_SESSION_SERVICE, this.schemaSession)
    this.serviceRegistry.provide(FIELD_CATALOG, this.fieldCatalog)
    this.serviceRegistry.provide(RESOURCE_SERVICE, this.resources)
    this.serviceRegistry.provide(GRAPH_SERVICE, this.graph)
    this.serviceRegistry.provide(GRAPH_LAYOUT_SERVICE, this.graphLayout)
    this.serviceRegistry.provide(SCRIPT_MUTATION_SERVICE, this.mutations)
    this.serviceRegistry.provide(SHELL_ACTIONS_SERVICE, this.shellActions)
    if (this.transport !== null) {
      this.serviceRegistry.provide(PREVIEW_SERVICE, this.transport)
    }
  }

  /** @returns 是否从磁盘恢复了旧 `layout.json`（首启默认布局返回 false）。 */
  private async loadLayout(): Promise<boolean> {
    const text = await this.host.storage.read('layout.json')
    this.layout.load(text ?? JSON.stringify(createDefaultFile(this.panels)))
    return text !== null
  }

  private async saveLayout(): Promise<void> {
    try {
      const parsed = JSON.parse(this.layout.serialize()) as LayoutFile
      await this.layoutPersistence.save({
        version: 1,
        currentPageId: this.router.currentPageId,
        pages: parsed.pages,
      })
    } catch (error) {
      this.diagnostics.report({
        severity: 'warning',
        source: 'layout',
        message: '布局写盘失败',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async startPlugins(): Promise<void> {
    this.plugins.load(BUILTIN_PLUGINS.map((manifest) => ({ manifest, source: `builtin:${manifest.id}` })))
    await this.plugins.activateAll()
    const states = this.plugins.states()
    const failed = states.filter((state) => state.status === 'failed' || state.status === 'skipped')
    if (failed.length > 0) {
      this.status.notify(`插件加载失败：${failed.map((state) => state.id).join('、')}`, 'error')
    }
  }

  private installKeybindings(): void {
    this.keybindings.registerFromCommands(
      this.commands.list().map((entry) => ({
        ...entry.definition,
      })),
    )
    for (const [commandId, chord] of Object.entries(this.preferences.get().shortcuts)) {
      void commandId
      void chord
    }
    for (const override of this.preferences.get().shortcuts) {
      try {
        this.keybindings.setOverride(
          override.commandId,
          override.chord === '' ? null : override.chord,
        )
      } catch (error) {
        this.diagnostics.report({
          severity: 'warning',
          source: 'preferences',
          message: `快捷键覆盖被拒绝：${override.commandId}`,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private wireConnection(): void {
    const client = this.client
    if (client === null) {
      return
    }
    let wasConnected = client.connected()
    this.stopConnectionListeners.push(client.subscribe((connected) => {
      if (connected === wasConnected) return
      wasConnected = connected
      this.documents.setConnected(connected)
      this.graph.invalidate('reconnect')
      if (connected) {
        void this.graph.refresh().catch(() => undefined)
      }
      this.status.notify(connected ? '已连接游戏 WebUI' : '与游戏 WebUI 断开', connected ? 'info' : 'warning')
    }))
    this.stopConnectionListeners.push(client.on(WEBUI_MESSAGE.helloAck, () => {
      void this.replayActiveDocument()
    }))
    this.stopConnectionListeners.push(client.on(WEBUI_MESSAGE.scriptGraphInvalidated, (data) => {
      if (typeof data !== 'object' || data === null) {
        this.graph.invalidate('manual')
        return
      }
      const kind = 'kind' in data && typeof data.kind === 'string' ? data.kind : 'save'
      const paths = 'paths' in data && Array.isArray(data.paths)
        ? data.paths.filter((path): path is string => typeof path === 'string')
        : undefined
      const mapped = kind === 'save' || kind === 'delete' || kind === 'new' || kind === 'refactor' || kind === 'requires'
        ? kind
        : 'manual'
      this.graph.invalidate(mapped, paths)
    }))
    // 飞控进入 / 10Hz 状态只更新最近姿态；保存退出先解析，取消退出（cancelled）不写。
    this.stopConnectionListeners.push(client.on(WEBUI_MESSAGE.flightEnter, (data) => {
      this.captureFlightPose(data)
    }))
    this.stopConnectionListeners.push(client.on(WEBUI_MESSAGE.flightState, (data) => {
      this.captureFlightPose(data)
    }))
    this.stopConnectionListeners.push(client.on(WEBUI_MESSAGE.flightExit, (data) => {
      this.captureFlightExit(data)
    }))
  }

  /** 线上扁平姿态 → 最近姿态；非法数据静默忽略（不伪造姿态）。 */
  private captureFlightPose(data: unknown): void {
    const pose = parseFlightPose(data)
    if (pose === null) {
      return
    }
    poseBankFor(this.documents.store).setLatest(pose)
  }

  /** 保存退出：最近姿态 + 首个空槽；九槽已满时只更新最近姿态并提示。 */
  private captureFlightExit(data: unknown): void {
    const pose = parseFlightExitPose(data)
    if (pose === null) {
      return
    }
    const index = recordFlightExit(poseBankFor(this.documents.store), pose)
    if (index === null) {
      this.status.notify(this.i18n.t('flight.notify.slotsFull'), 'info')
      return
    }
    this.status.notify(this.i18n.t('flight.notify.exitSaved', { index: index + 1 }), 'info')
  }

  /**
   * 握手后重推当前文档；编辑器时钟断线时已停止，重连仅恢复本地位置。
   */
  private async replayActiveDocument(): Promise<void> {
    const playback = this.transport?.playback() ?? { time: 0, playing: false }
    const editorClock = this.transport?.editorClock() != null
    try {
      await this.documents.replayAfterReconnect({
        resumePlaying: !editorClock && playback.playing,
        time: editorClock ? this.documents.sessionView().playhead : playback.time,
      })
    } catch (error) {
      this.status.notify(
        `连接后重推当前脚本失败: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      )
    }
  }

  /**
   * 绑定资源存在性检查（13 轮）：工作区根 → `<root>/resource`；
   * 存在性解析器由资源清单（`resource.list('all')`）填充。根未设置或清单不可用
   * （游戏未连接）时，store 派生层如实跳过、不判定缺失。
   */
  private bindResourceCheck(): void {
    void (async () => {
      let root: string | null = null
      try {
        root = await this.host.workspace.root()
      } catch {
        root = null
      }
      if (root === null) {
        this.documents.store.setResourceCheck(null, null)
        return
      }
      let exists: ResourceExists | null = null
      try {
        const all = await this.resources.list('all')
        if ('files' in all) {
          const files = new Set(
            all.files.map((file) => file.replace(/\\/g, '/').toLowerCase()),
          )
          exists = (relative) => files.has(relative.replace(/\\/g, '/').toLowerCase())
        }
      } catch {
        exists = null
      }
      this.documents.store.setResourceCheck(exists === null ? null : `${root}/resource`, exists)
    })()
  }

  private async writeDraft(payload: string, revision: number): Promise<void> {
    const summary = this.documents.summary()
    if (summary.docId === null) {
      return
    }
    try {
      await this.host.drafts.write({
        version: 1,
        draftId: summary.docId,
        docId: summary.docId,
        ...(summary.path === null ? {} : { sourcePath: summary.path }),
        capturedAt: new Date().toISOString(),
        docRevision: revision,
        hash: String(payload.length),
        payload,
      })
    } catch (error) {
      this.status.notify(`草稿未保存：${error instanceof Error ? error.message : String(error)}`, 'warning')
    }
  }

  private async clearDrafts(): Promise<void> {
    const summary = this.documents.summary()
    if (summary.docId === null) {
      return
    }
    try {
      await this.host.drafts.remove(summary.docId)
    } catch {
      // 草稿删除失败不阻塞保存结果。
    }
  }
}

/**
 * 每次连接/重连前重新取 token：
 * Electron 走 preload 桥（异步读 token 文件，支持轮换）；浏览器 dev 回落到 URL 查询串。
 * 取不到返回空串，由客户端如实显示「缺少 token」，不伪造令牌。
 */
async function readWebuiToken(): Promise<string> {
  const bridge = typeof window !== 'undefined' ? window.workbench : undefined
  if (bridge?.webuiToken !== undefined) {
    try {
      const value = await bridge.webuiToken()
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    } catch {
      // 落到 URL 查询串；仍为空则按无 token 处理。
    }
  }
  if (typeof window === 'undefined') return ''
  const params = new URLSearchParams(window.location.search)
  return params.get('token') ?? ''
}
