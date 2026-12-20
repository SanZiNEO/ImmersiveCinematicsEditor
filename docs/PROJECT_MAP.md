# ImmersiveCinematicsEditor 项目地图

本文件是 ImmersiveCinematicsEditor（ICE）仓库的目录地图、结构与数据流、术语表、文档索引与扩展指引，面向 AI 编码代理与新贡献者。协作约束与命令速查见 [`AGENTS.md`](../AGENTS.md)；用户向介绍见 [`README.md`](../README.md)；字段目录术语见 [`GLOSSARY.md`](../GLOSSARY.md)；版本与兼容关系以 [`package.json`](../package.json)、各目标 `gradle.properties`、[`CHANGELOG.md`](../CHANGELOG.md) 与 [`README.md`](../README.md) 为准。

## 目录地图

| 路径 | 职责 |
|---|---|
| `packages/webui/` | 唯一编辑器前端与领域核心源码（Vue 3 + TypeScript + Vite）。`index.html`、`vite.config.ts`（以 `packages/webui` 为根，产物输出到 `dist/`，`base: './'`）、`tsconfig.json`。 |
| `packages/webui/src/app/` | 应用入口（`main.ts` 挂载 Vue、应用启动主题缓存并创建 `WorkbenchApp` / `WorkspaceShell`）与全局样式。 |
| `packages/webui/src/config/` | 编辑期配置（`authoring-groups.json` 定义位置 XYZ、朝向 YPR 等成组控件）。 |
| `packages/webui/src/core/doc/` | 脚本文档模型、JSON 解析/序列化、稳定路径、编辑命令、校验、资源与问题模型（纯逻辑，无宿主依赖）。 |
| `packages/webui/src/core/schema/` | 字段目录体系：`types.ts`、`index.ts`（`buildCatalog` / 查询索引 / 字段可用性）、`import.ts`、`reconcile.ts`（与 `schema.get` 对账）、`validate.ts`（V1–V12 自检）、`hash.ts`、`generated/catalog.json`（主模组导出生成物）、`catalog/*.ts`（导出物缺失的编辑期元数据补充）、`fixtures/` 与 `verify*.ts`。 |
| `packages/webui/src/core/graph/` | 脚本关系图：依赖/引用提取、布局、布局持久化与校验。 |
| `packages/webui/src/core/paths/` | 路径与曲线：模型、形状生成、采样、几何与预览核。 |
| `packages/webui/src/core/timeline/` | 时间轴几何与片段编辑纯函数。 |
| `packages/webui/src/features/` | 业务能力与界面模型：`authoring`、`behavior`（触发器/规则/事实/事件）、`camera`（lanes/playback/transition/continuity/editors/inspect/player/fieldSurface）、`effects`（关键帧/值/结构编辑）、`flight`、`generation`（脚本生成与校验诊断）、`geometry`、`migration`（旧 V3 转换）、`overlay`、`paths`、`subtitles`、`templates`。 |
| `packages/webui/src/plugins/` | 功能插件：`core.*` 为内置插件（workbench、script-graph、timeline、clip-effects、selection-properties、behavior、transition-panel、camera-inspect、paths、overlay、audio、templates、flight、geometry、subtitles），`demo.*` 仅测试用；`builtin.ts` 是生产插件清单唯一入口。 |
| `packages/webui/src/workbench/` | 工作台外壳与内核：`api/`（HostPort、贡献点、命令、文档/选择/布局/主题/资源/诊断等服务接口与 token）、`app/`（WorkbenchApp 装配、PluginHost、DocumentService、Selection/Status 服务、SchemaSession、ScriptGraph/ScriptMutation、Workspace 脚本源与自动化查询工具）、`host/`（`createHost` 分流；`electron/`、`ingame/`、`browser/` 宿主实现；`webui/` 协议客户端、传输与协议定义）、`kernel/`（插件/服务/集合注册表与诊断）、`layout/`、`dock/`、`shell/`、`drawer/`、`focus/`、`commands/`、`keybindings/`、`theme/`、`preferences/`、`i18n/`、`settings/`、`shared/`、宿主渲染组件、`guard/`（G1–G6 守卫与豁免表）、`fixtures/`、`verify*.ts` 与 `verify12/`（自检）。 |
| `hosts/desktop/` | Electron 桌面宿主：`electron/main.cjs`（主进程、窗口、IPC、工作区读写与越界检查、存储/草稿、Schema 与字幕导入、主题、shell、MCP 服务控制、更新器装配）、`preload.cjs`（contextBridge 暴露 `window.workbench`）、`automationTransport.cjs`（本机 MCP 回环 HTTP 传输与页面回执）、`updater.cjs`（electron-updater 状态机与日志）、`legacyV3Fs.cjs`（旧 V3 脚本扫描/备份/写回的文件边界）、`electron-builder.yml`（Windows x64 NSIS 打包，`tool/mcp` 作为 extraResources）、`build/`（打包图标）、`e2e-system/`（配置驱动系统 E2E：`src/` CLI/配置/运行器/报告/冒烟、`plugins/` electron-host/fake-webui/live-webui/icdev-driver/evidence、`config/` 默认配置、模板、场景与套件）。 |
| `hosts/minecraft/common/` | 跨加载器共享的 Minecraft 侧代码（不依赖 MC/加载器类）：`Constants`、`EditorCommon`、`platform/` 服务接口、`host/AuiEndpoint`（把主模组 `EditorEndpoint` 通道接到游戏内桥）、`webview/IngameWebServer`（回环 HTTP 静态资源 + 宿主 RPC + 协议 SSE + 预览布局）、`webview/IngameHostHandler`、`webview/PreviewOcclusionMath`、共享资源（`assets/apricityui/apricity/editor/webview.html`、`pack.mcmeta`、Mixin 配置）与 JUnit 测试。 |
| `hosts/minecraft/targets/forge-1.20.1/` | 当前 Forge 目标（独立 Gradle 工程）：`build.gradle`（ForgeGradle + Mixin；`sourceSets` 挂接 `common` 的 main/test 源码与资源；校验 `-PicModJar`；依赖 ApricityUI 与主模组；`processResources` 动态注入 `packages/webui/dist` 并在缺失时报错）、`gradle.properties`（目标版本与 MC/前置版本范围）、`settings.gradle`、Gradle Wrapper、`src/main/java`（`EditorMod`、`ForgeEditorBootstrap`、`ForgeEditorCarrier`、`WebViewEditorScreen`、`EditorPreview`、`ForgePlatformHelper`）、`src/main/resources`（`META-INF/mods.toml`、平台服务注册、Mixin 配置）。 |
| `tool/mcp/` | `ic-editor-mcp` 本机 MCP stdio 客户端包：`index.js`（工具定义与 Zod 严格校验）、`forward.js`（回环 HTTP 传输、令牌/URL/信封/尺寸校验）、`package.json`、`test/`、`README.md`。随桌面安装包放到 `resources/mcp`。 |
| `scripts/` | `sync-schema-catalog.mjs`（`schema.json` → 生成目录，支持 `--check`）、`verify-all.mjs`（聚合自检与守卫）、`verify-release-assets.mjs`（发布三件套断言）、`ensure-mcp-deps.cjs`（打包前补齐 `tool/mcp` 依赖）。 |
| `.github/workflows/`、`.github/scripts/` | `ci.yml`（PR/手动：类型检查、verify:all、离线 E2E、构建、打包、产物冒烟）；`release.yml`（手动触发的 guard → verify → package → release 草稿优先流程，含 `AUTO_PUBLISH`/转正/失败清理与演练钩子）；`scripts/` 放版本与发布判定脚本（`next-version.mjs`、`resolve-gate.mjs`、`latest-make.mjs`）。 |
| `docs/` | 架构、Schema、发布、验收、E2E、设计与调研文档及发布证据（见下文“文档索引”）。 |
| `plan/complete/` | 01–14 轮设计文档归档与索引（[`README.md`](../plan/complete/README.md)）；实现与验收以现行代码与 `docs/` 记录为准。 |
| `legacy/` | 0.3.6 之前的旧 WebUI 前端源码，仅作旧 → 新迁移参考；当前构建入口在 `packages/webui/`，新代码不得 import `legacy/`。 |
| `example/demo.json` | 示例脚本，随桌面打包进应用（`electron-builder.yml` 的 `files`）。 |
| 根文件 | `package.json`（脚本、依赖、Electron 入口、当前编辑器版本）、`package-lock.json`、`.nvmrc`、`.gitignore`、`README.md`、`CHANGELOG.md`、`GLOSSARY.md`、`LICENSE`、`AGENTS.md`。 |

> `packages/webui/dist/`、`release/`、`hosts/minecraft/**/build/`、`.gradle/` 与 E2E artifacts 均为构建/运行产物，被 `.gitignore` 忽略，不入库。

## 结构与数据流

### 分层与依赖方向

| 层 | 路径 | 依赖边界 | 跨宿主/版本差异 |
|---|---|---|---|
| 前端与领域核心 | `packages/webui/` | Vue 3 + 标准 Web API + `HostPort`；不得直接依赖 Electron / Java / Minecraft | 无 |
| 桌面宿主 | `hosts/desktop/` | Electron / Node 主进程；加载 `packages/webui/dist` | 无（Windows x64 打包） |
| MC 共享层 | `hosts/minecraft/common/` | 纯 JDK + Gson + 主模组 `api/editor` 契约；不依赖 Minecraft 混淆类或加载器 | 无 |
| MC 目标层 | `hosts/minecraft/targets/<loader>-<mc>/` | 对应版本的 Minecraft、加载器、ApricityUI 与主模组 JAR | 薄适配层 |
| MCP stdio 客户端 | `tool/mcp/` | Node.js stdio（MCP SDK + Zod）+ 回环 HTTP；不持有宿主逻辑 | 无 |
| 工程与发布工具 | `scripts/`、`.github/`、`hosts/desktop/e2e-system/` | Node.js；构建、校验、E2E 与发布 | Windows 为主 |

### 前端工作台

- `src/app/main.ts` 启动并挂载 `WorkbenchApp` / `WorkspaceShell`。工作台通过 `workbench/host/createHost.ts` 选择宿主：Electron（preload 暴露 `window.workbench`）→ ingame（Java 注入 `window.__IC_INGAME_HOST__`）→ 浏览器 dev（内存宿主，无文件系统、不持久化）。除白名单外，渲染代码与插件只依赖 `HostPort`（`workbench/api/host.ts`）。
- 工作台内核（`workbench/kernel/`）管理插件、服务、集合注册表与诊断；生产插件清单由 `plugins/builtin.ts` 静态汇总，每个 manifest 声明 panel / page / drawerTab / command / statusItem / settings / theme 七类贡献之一或多项，面板组件懒加载。
- 领域核心在 `core/`：`core/doc` 负责脚本文档模型与编辑命令，`core/schema` 提供字段目录与校验，`core/graph`、`core/paths`、`core/timeline` 提供纯逻辑能力；`features/` 在其上组织业务模型与编辑流程；`plugins/` 把能力装配成面板、命令与页面；`workbench/` 负责布局、停靠、命令、快捷键、主题、设置、国际化与状态栏。
- 编辑链路：打开工作区脚本 → `core/doc` 解析为文档 → `core/schema` 目录驱动动态表单、字段可用性与校验 → 编辑命令/关键帧操作修改文档 → 诊断/关系图/触发与规则视图给出反馈 → 通过 WebUI 协议同步游戏预览 → 显式保存写回工作区（桌面宿主另存草稿用于恢复）。字段目录由主模组导出 `schema.json` 生成；Schema 页导入原始六段 JSON 时与当前目录对账并展示 `DriftReport`，失败保留上一份目录。

### 宿主与通信

- **桌面宿主的进程与文件**：`hosts/desktop/electron/main.cjs` 是特权侧，负责窗口与 IPC、工作区根（默认 `<游戏目录>/immersive_cinematics`，脚本位于 `scripts/`）、路径规范化与越界检查、存储白名单、草稿、主题、字幕与 Schema 导入、shell 白名单、更新器与本机 MCP 服务控制；`preload.cjs` 通过 `contextBridge` 暴露 `window.workbench`。渲染层不直接读文件，也不使用 `node:fs` / `node:path`。
- **桌面端与游戏的实时链路**：`workbench/host/webui/WebUiClient.ts` 连接 `ws://127.0.0.1:8765/ws?token=...`（游戏内主模组提供的本机服务），协议常量与消息形状在 `workbench/host/webui/protocol.ts`，参照主模组 `webui/WebSocketSession.java` / `PreviewProtocol.java`；断线按退避重连，未连接游戏时桌面端仍可离线工作。
- **游戏内宿主（Minecraft 目标）**：主模组通过 `EditorCarrier` / `EditorHostApi` 打开 `WebViewEditorScreen`（ApricityScreen，内含 WebView2 iframe 与 `<editor-preview>` 元素）。`IngameWebServer` 只在 `127.0.0.1` 的随机端口监听，提供静态资源、宿主 RPC（`/api/host/<method>`）、协议桥（`/api/protocol/send` 与 SSE `/api/protocol/events`）与预览布局上报（`/api/preview/layout`）；每个实例使用随机令牌并校验 `Host`，不发送 CORS 头。`IngameHostHandler` 负责存储/工作区/草稿/文件对话框等宿主方法。游戏内协议复用与桌面相同的信封语义，但经同源 HTTP/SSE 桥传递，不创建 8765 WebSocket；预览画面由主模组 `EditorHostApi#frames()` 提供，经 `EditorPreview` 以 GPU FBO 绘制，遮挡裁剪由 `PreviewOcclusionMath` 计算。WebView2 不可用时载体在客户端聊天栏给出原因并返回 `false`，不回落旧式原生 AUI 编辑器。
- **MCP 链路**：外部 MCP 客户端启动 `tool/mcp/index.js`（stdio），由 `forward.js` 转发到正在运行的编辑器宿主（默认 `http://127.0.0.1:47825/v1/call`，可由 `IC_EDITOR_PORT` 覆盖；`IC_EDITOR_URL` / `IC_EDITOR_TOKEN` 来自环境变量）。桌面主进程的 `automationTransport.cjs` 在回环地址接收 Bearer 请求，经 preload 送到页面自动化处理器，再把结果按同一 `requestId` 返回；超时、修订冲突、连接失败均返回结构化错误且不自动重试。编辑动作（`object_edit`）依赖 `object_schema` 返回的 `schemaRevision` 与当前 `expectedRevision`，`script_save` 才写入文件。

### 构建、打包与发布数据流

- 前端：`npm run build:webui`（Vite，根 `packages/webui`）输出到 `packages/webui/dist/`。
- 桌面打包：`npm run build:desktop` 先构建 WebUI，再由 electron-builder 按 `hosts/desktop/electron-builder.yml` 把 `packages/webui/dist`、`example/demo.json`、`hosts/desktop/electron`、`package.json` 与 `tool/mcp`（extraResources）打进 Windows NSIS 产物 `release/`；`beforePack` 运行 `scripts/ensure-mcp-deps.cjs`。`npm run release:local` 追加 `scripts/verify-release-assets.mjs` 的三件套校验与打包产物冒烟。
- Minecraft 目标：先构建 `packages/webui/dist`；目标 Gradle 的 `processResources` 读取 `../../../../packages/webui/dist`（可用 `-PwebuiDist` 覆盖）并打入 JAR 的 `assets/immersive_cinematics_editor/webui/`，缺少 `index.html` 立即失败。构建依赖主模组 JAR（`-PicModJar=<绝对路径>`）与 ApricityUI 依赖，但两者不打包进本模组 JAR；`sourceSets` 直接挂接 `hosts/minecraft/common` 的 main/test 源码与资源，共享层 JUnit 测试随 `test` 任务运行。
- CI/发布：`.github/workflows/ci.yml` 在 `windows-latest` 执行 `npm ci`、`typecheck`、`verify:all`（`VERIFY_ALLOW_NOT_RUN=1`）、离线 E2E、构建、`--publish never` 打包与打包产物冒烟；`.github/workflows/release.yml` 当前只由 `workflow_dispatch` 触发（文件内注释保留了待恢复的 push 触发段），流程为 guard 计算版本与发布判定 → verify 质量闸门 → package 产出并校验资产 → release 创建草稿，`AUTO_PUBLISH` 默认关闭，转正/失败清理/演练钩子均在 workflow 内实现；发布操作细节见 [`docs/release-runbook.md`](release-runbook.md)，以 workflow 实际配置为准。
- E2E：`hosts/desktop/e2e-system/` 中场景是数据（JSON），由模板加参数展开，套件选择插件与场景，插件声明能力；缺能力记为 BLOCKED。离线套件在 CI 运行，`live` / `live-forge` 等套件依赖本机游戏客户端、主模组与 `icdev` 工具路径（`config/default.json`，可用环境变量覆盖）。产物与报告落在 `hosts/desktop/e2e-system/artifacts/<runId>/`。

## 术语表（Glossary）

| 术语 | 含义 |
|---|---|
| ICE | ImmersiveCinematicsEditor，本仓库；IC 的官方可视化时间轴编辑器。 |
| IC | ImmersiveCinematics，Minecraft 过场动画主模组；是字段目录、注册表与静态校验的权威。本仓库不定义脚本格式。 |
| WebUI | `packages/webui/` 中的唯一编辑器前端与领域核心，独立于宿主与 MC 版本。 |
| 宿主（Host） | 运行 WebUI 的外壳及其系统能力提供者；当前为 Electron 桌面宿主、游戏内（Minecraft + ApricityUI/WebView2）宿主与浏览器 dev 宿主。 |
| `HostPort` | `workbench/api/host.ts` 定义的宿主端口接口集合（窗口、文件、存储、草稿、主题、工作区、自动化等）；工作台与插件只依赖它。 |
| 工作区（workspace） | 编辑器打开的目录；桌面端默认 `<游戏目录>/immersive_cinematics`，脚本在 `scripts/` 下，包含脚本与相关资源。 |
| 脚本（script） | 交给主模组播放的 JSON 文件；编辑器通过文档模型读写，字段含义由主模组 Schema 与校验决定。 |
| 字段目录（field catalog） | 编辑器查询字段事实的唯一目录；六段结构（`meta` / `tracks` / `triggers` / `models` / `curveTypes` / `script_structure`），由主模组导出 `schema.json` 生成，详见 [`GLOSSARY.md`](../GLOSSARY.md)。 |
| 真实导出 / `schema.json` | 游戏内 `/icinematics_export_schema` 写出的六段 JSON，不携带版本与源码提交信息。 |
| 生成目录 / `catalog.json` | `scripts/sync-schema-catalog.mjs` 从真实导出和 `catalog/*.ts` 编辑期补充生成的 `packages/webui/src/core/schema/generated/catalog.json`；禁止手改。 |
| 文档模型（doc） | `packages/webui/src/core/doc/` 中的脚本文档表示、解析/序列化、命令与校验；撤销与编辑围绕它进行。 |
| 插件（plugin）/ manifest | 通过 `manifest.ts` 静态声明贡献的模块；内置插件登记在 `plugins/builtin.ts`。 |
| 贡献点（contributions） | 插件可提供的七类扩展：panel、page、drawerTab、command、statusItem、settings、theme（`workbench/api/contributions.ts`）。 |
| 工作台（workbench） | `packages/webui/src/workbench/` 中的外壳与内核：布局、停靠、命令、快捷键、主题、设置、状态栏、宿主适配与守卫。 |
| 内核（kernel） | 工作台插件/服务/集合注册表与诊断存储；只认 `pluginId` 与声明的贡献。 |
| 守卫 G1–G6 | `workbench/guard/` 中的静态检查：G1 插件目录 ↔ `builtin.ts` 清单、G2 命令 handler、G3 页面 ID、G4 `window.workbench` 直连白名单、G5 core 模块覆盖、G6 豁免表有效性。 |
| 豁免（exemption） | `workbench/guard/exemptions.ts` 中带非空理由的条目，格式为 `<规则编号>: <对象> — <理由>`，由 G6 反查是否已过期。 |
| 四态 | `verify:all` 与 E2E 使用的状态语义：PASS（0）、FAIL（1）、BLOCKED（2，环境不满足）与 NOT RUN（未执行并写明原因）；禁止用 SKIP 冒充通过。 |
| `verify-kit` | 自检公共断言实现（`workbench/verify-kit.ts`），失败行带 `文件:行` 定位。 |
| 系统 E2E（`e2e-system`） | `hosts/desktop/e2e-system/` 的配置驱动自动化：套件（suite）、场景（scenario）、模板（template）、插件能力（plugin capabilities）；报告落 `artifacts/<runId>/`。 |
| `icdev` | 主模组仓库的实机测试驱动工具；`icdev-driver` 插件通过它驱动真实游戏，路径在 `config/default.json` 配置。 |
| MCP / `ic-editor-mcp` | `tool/mcp/` 的本机 MCP stdio 包，把工具调用转发给运行中的编辑器宿主；不实现文档/工作区/保存逻辑。 |
| `clipRef` / `documentId` / 修订（revision） | 宿主返回的临时片段地址与文档修订；`expectedRevision` / `schemaRevision` 用于原子编辑与保存的并发保护，不可跨重开或伪造。 |
| 草稿（draft） | 桌面宿主保存在用户数据目录的未保存文档快照；与工作区脚本文件分离。 |
| 游戏内载体（carrier） | 实现主模组 `EditorCarrier` 的附属模组入口（如 `ForgeEditorCarrier`）；把打开请求委托给 WebView 界面并上报可用性。 |
| `EditorHostApi` / `EditorEndpoint` | 主模组向编辑器暴露的稳定宿主契约（帧源、会话、端点等）；由主模组提供，本仓库只消费。 |
| ApricityUI / WebView2 | 游戏内界面库与 Windows WebView2 运行时；游戏内宿主只在 AUI WebView 后端可用时启用。 |
| 共享层（common） | `hosts/minecraft/common/`，跨加载器/版本的纯 Java 层；不依赖 MC 或加载器类。 |
| 目标（target） | `hosts/minecraft/targets/<loader>-<mc>/` 下的独立 Gradle 工程，只包含该加载器/版本的薄适配。 |
| 外部前置 | 本模组 JAR 不打包的依赖（主模组与 ApricityUI）；游戏内运行由用户另行安装。 |
| 草稿优先（draft-first） | 发布流水线先创建草稿 Release，再由 `AUTO_PUBLISH` 或手动/`workflow_dispatch` 转正。 |
| 发布 guard | `release.yml` 的判定作业（版本计算、发布与否、转正开关）；脚本在 `.github/scripts/`。 |
| legacy / 旧 V3 转换 | `legacy/` 为 0.3.6 前旧前端参考；`features/migration/legacyV3.ts` 负责旧脚本格式到当前格式的纯转换。 |

## 文档索引

| 文档 | 内容 |
|---|---|
| [`README.md`](../README.md) | 用户向：两种宿主形态、与主模组的关系与版本约定、环境要求、安装使用、项目结构、开发构建、Schema 同步与常见问题。 |
| [`AGENTS.md`](../AGENTS.md) | 面向 AI 代理与协作者的定位、架构约束、命令、协作规范。 |
| [`GLOSSARY.md`](../GLOSSARY.md) | 字段目录术语表（字段条目、`sourceRef`、`catalogHash`、`sourceCommit`、`mode`、`interp`、`requires`、`appliesTo`、声明自检 V1–V12 等），定义以主模组源码与 `src/core/schema` 实现为准。 |
| [`CHANGELOG.md`](../CHANGELOG.md) | 版本变更记录与兼容说明。 |
| [`docs/schema-development.md`](schema-development.md) | 从主模组导出 `schema.json`、生成本地目录、`--check`、本地补充与导出物边界、运行期使用、真实导出回归与常见失败。 |
| [`docs/monorepo-architecture.md`](monorepo-architecture.md) | 单主干 Monorepo 架构设计：分层职责、目标目录结构、构建与产物联动契约、迁移波次（设计期文档；当前目录与构建细节以本仓库实际文件及本文件目录地图为准）。 |
| [`docs/acceptance-criteria.md`](acceptance-criteria.md) | 质量闸门验收四态、A1–A5 规则、六条通用口径、本仓守卫约定与报告自检清单。 |
| [`docs/13-e2e-system.md`](13-e2e-system.md) | 13 轮 E2E 系统契约：配置格式、执行模型、插件能力、状态与报告（当前实现位于 `hosts/desktop/e2e-system/`，历史收口说明见文首）。 |
| [`docs/release-runbook.md`](release-runbook.md) | 发布操作手册：谁能发布、guard 判定、手动/自动转正、失败处理、回滚、演练与证据落盘（发布触发与判定以 `.github/workflows/release.yml` 为准）。 |
| [`docs/mcp-aui-roadmap.md`](mcp-aui-roadmap.md) | 播放头同步、MCP 与 AUI 的路线与交付记录。 |
| [`docs/13-acceptance.md`](13-acceptance.md) | 13 轮 WebUI 验收记录（含历史证据路径的收口说明）。 |
| [`docs/06-delivery.md`](06-delivery.md) | 06 轮交付记录、实际实现与偏差、验收证据。 |
| [`docs/06-slice-contract.md`](06-slice-contract.md) | 06 轮并行切片契约（共享接口冻结说明）。 |
| [`docs/05-acceptance.md`](05-acceptance.md) | 05 轮脚本关系图交付记录与偏差。 |
| [`docs/04-acceptance.md`](04-acceptance.md) | 04 轮插件化工作台骨架验收记录。 |
| [`docs/inspector-design.md`](inspector-design.md) | 右侧属性面板设计稿（选中对象、可改字段、静态值与关键帧）。 |
| [`docs/inspector-editing-inventory.md`](inspector-editing-inventory.md) | 右侧属性面板现状盘点：编辑能力、入口与限制。 |
| [`docs/inspector-field-catalog.md`](inspector-field-catalog.md) | Inspector 字段事实目录；文首标明为手写目录时期的历史快照，当前事实以生成目录与源码为准。 |
| [`docs/position-coordinate-runtime-research.md`](position-coordinate-runtime-research.md) | 相机位置/朝向配置的主模组运行时语义研究报告（只读调研）。 |
| [`docs/round-11/facts-triggers.md`](round-11/facts-triggers.md)、[`facts-rules.md`](round-11/facts-rules.md)、[`facts-events.md`](round-11/facts-events.md) | 11 轮触发器域的主模组 Java 事实清单（交付证据）。 |
| [`docs/release-evidence/0.1.0/README.md`](release-evidence/0.1.0/README.md)、[`update-local.md`](release-evidence/0.1.0/update-local.md) | 0.1.0 发布相关记录与本地更新验证。 |
| [`docs/release-evidence/0.1.1/README.md`](release-evidence/0.1.1/README.md)、[`failure-drills.md`](release-evidence/0.1.1/failure-drills.md) | 0.1.1 发布演练记录与失败演练证据。 |
| [`tool/mcp/README.md`](../tool/mcp/README.md) | `ic-editor-mcp` 的前置条件、环境变量、打包测试、工具说明、失败重试、`clipRef`/修订生命周期与协议附录。 |
| [`plan/complete/README.md`](../plan/complete/README.md) | 01–14 轮设计文档归档索引与阅读顺序（设计资料，非现行契约）。 |

## 扩展指引

- **新增或修改字段（Schema）**：先改主模组并重新导出 `schema.json`；在编辑器仓库执行 `npm run schema:sync -- "<schema.json>" --source-commit <完整 commit>` 生成 `packages/webui/src/core/schema/generated/catalog.json`。导出物没有的编辑期元数据（`sourceRef`、`doc`、范围、`requires`、`appliesTo`、分组、标签等）补在 `src/core/schema/catalog/*.ts`，不要手改生成目录或在前端静态补字段。运行 `npm run schema:check -- ...`、`npm run verify:generated` 与 `npm run verify:real-export` 回归；必要时同步 `GLOSSARY.md` 与 `docs/schema-development.md`。
- **新增插件、面板、页面或命令**：在 `packages/webui/src/plugins/core.<name>/` 下新增 `manifest.ts` 与实现，`manifest.ts` 声明对应贡献；把 manifest 静态加入 `packages/webui/src/plugins/builtin.ts` 并保持数组与 import 一致。面板组件按贡献懒加载，业务操作走工作台服务与 `HostPort`，不直接访问 `window.workbench`、Electron 或 Java。新增命令需有登记来源；新增页面/面板 ID 需符合 G3 登记规则；core 模块改动需有 verify 映射（G5）或带理由豁免。完成后运行 `npm run verify:all`、`npm run typecheck` 与相关 E2E。
- **新增文档编辑能力**：把纯逻辑放进 `core/doc`（或对应 `core/*` 模块）并配 verify/守卫覆盖；在 `features/*` 组织业务模型与编辑流程；由插件贡献界面。涉及字段显示/可用性时使用 `core/schema` 目录与 `requires`/`appliesTo` 规则，不在插件里硬编码字段表。关键帧、事件记录、结构编辑等应复用 `features/effects` 的既有能力。
- **新增宿主**：在 `packages/webui/src/workbench/host/` 实现 `HostPort` 适配并在 `createHost.ts` 中按检测顺序接入；宿主未提供的能力必须明确不可用（不要伪造成功）。特权能力留在宿主进程并保持路径、令牌、来源与白名单校验；同步检查 `workbench/guard/host-boundary.ts` 的白名单（G4）与渲染层无 Node API 的约束。
- **新增 Minecraft 目标**：在 `hosts/minecraft/targets/` 下新建独立的 `<loader>-<mc>/` Gradle 工程，参考现有目标的 `build.gradle`、`settings.gradle`、Wrapper、`gradle.properties`、`src/main/resources/META-INF/mods.toml` 与平台服务注册；用 `sourceSets` 挂接 `hosts/minecraft/common` 的 main/test 源码与资源，只写加载器/版本胶水，不复制共享源码、不修改 `common` 来迁就单一版本。`processResources` 必须继续从 `packages/webui/dist` 动态注入前端并在缺失时失败；主模组以 `-PicModJar=<绝对路径>` 作为开发期依赖，IC 与 ApricityUI 声明为外部前置且不打包。只能为 ApricityUI 支持的 MC 版本新增游戏内载体；AUI 不支持的版本不提供游戏内编辑器，桌面版通过主模组 WebSocket 使用。实测命令、产物路径与兼容说明同步到 `README.md` 与 `CHANGELOG.md`。
- **扩展本机 MCP 工具**：在 `tool/mcp/index.js` 中增加带 Zod 严格校验的工具定义，在 `tool/mcp/forward.js` 的允许方法列表中加入方法名，并在宿主侧（`hosts/desktop/electron/automationTransport.cjs`、preload 与页面自动化处理器/工作台服务）实现对应方法与错误语义；保持“只转发、不实现宿主逻辑、不伪造成功、不自动重试”的边界，修订号与错误码按 `tool/mcp/README.md` 的协议约定处理，并跑 `tool/mcp` 测试与宿主侧 E2E。
- **扩展系统 E2E**：在 `hosts/desktop/e2e-system/config/templates/`、`scenarios/`、`suites/` 中以 JSON 增加模板、场景或套件；需要新能力时在 `plugins/` 新增插件并声明能力与 ops。缺能力场景应得到 BLOCKED 而非伪通过；报告写入 `artifacts/<runId>/`，契约见 `docs/13-e2e-system.md`。离线套件保持可在 CI 运行，真实游戏套件依赖 `config/default.json` 的路径或环境变量。
- **改版本号或发布**：WebUI/桌面版本同步根 `package.json`、`package-lock.json` 与 `CHANGELOG.md`；Minecraft 目标版本与依赖范围改对应 `gradle.properties`/`mods.toml` 模板，并同步 `README.md` 的命名与依赖说明。发布由 `.github/workflows/release.yml` 与 `docs/release-runbook.md` 约束：流水线停在草稿，转正仅在 `AUTO_PUBLISH` 或 `workflow_dispatch` 显式开启时发生，不要手动绕过流水线或把计划/实现当成发布授权。
