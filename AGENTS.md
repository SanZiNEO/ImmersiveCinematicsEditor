# AGENTS.md

本文件面向在 **ImmersiveCinematicsEditor（ICE）** 仓库中工作的 AI 编码代理与协作者，提供项目定位、架构约束、构建/验证命令与协作约定。目录地图、结构与数据流、术语表和文档索引见 [`docs/PROJECT_MAP.md`](docs/PROJECT_MAP.md)；面向用户的说明见 [`README.md`](README.md)；字段目录术语见 [`GLOSSARY.md`](GLOSSARY.md)。

## 先读什么

1. 本文档与 [`docs/PROJECT_MAP.md`](docs/PROJECT_MAP.md)。
2. 与任务相关的现行源码和文档。**代码是行为事实的最终依据**；文档滞后或与代码冲突时以代码为准，并在改动中同步修正文档。
3. 涉及字段目录或脚本字段时，先读 [`GLOSSARY.md`](GLOSSARY.md) 与 [`docs/schema-development.md`](docs/schema-development.md)；涉及发布流程时读 [`docs/release-runbook.md`](docs/release-runbook.md) 与 [`.github/workflows/`](.github/workflows/)。
4. 版本与兼容事实不写在本文件里：桌面/WebUI 版本看 [`package.json`](package.json) 与 [`CHANGELOG.md`](CHANGELOG.md)；各 Minecraft 目标的版本、MC/加载器与前置版本范围看对应目标目录的 `gradle.properties`、`build.gradle` 与 `mods.toml`；当前支持形态与兼容关系看 [`README.md`](README.md) 与 [`CHANGELOG.md`](CHANGELOG.md)。

## 项目概览

- ImmersiveCinematicsEditor（ICE）是 Minecraft 过场动画模组 ImmersiveCinematics（IC）的官方可视化时间轴编辑器：用图形界面编排多机位镜头、关键帧、调色参数、覆盖层、触发器与脚本依赖图，并在运行中的 Minecraft 里实时同步预览与飞行取景。
- 仓库是单主干 Monorepo：`packages/webui/` 是唯一编辑器前端与领域核心源码（Vue 3 + TypeScript + Vite）；`hosts/` 下并排放置各自独立的宿主壳（桌面端与游戏内等），共同消费 `packages/webui/dist/`；`hosts/minecraft/common/` 是跨加载器共享的纯 Java 层，每个 MC/加载器目标位于 `hosts/minecraft/targets/<loader>-<mc>/` 独立 Gradle 工程；`tool/mcp/` 是随桌面安装包分发的本机 MCP stdio 工具包。当前存在哪些宿主形态、MC 版本与加载器、兼容关系：看 `README.md`、`hosts/desktop/` 与 `hosts/minecraft/targets/` 下各目标的 `gradle.properties`。
- 字段目录、游戏注册表与静态校验以主模组 IC 为权威（`schema.get` / `registry.query` / `script.validate`）；编辑器不另行定义脚本格式。
- 作者/维护者负责架构、宿主契约与发布决定；编码代理与贡献者在既有契约内实现、验证并同步文档。

## 架构约束（不可破坏）

- **唯一 WebUI 源码**：`packages/webui/` 与宿主及 MC 版本解耦，禁止为桌面或某个 MC 版本复制、分叉 WebUI；所有宿主消费同一份 `packages/webui/dist/`，构建产物不入库。渲染层不得直接依赖 `electron`、Java、Minecraft，也不得直接使用 `node:fs` / `path`；文件、存储、主题、对话框等一律通过 `packages/webui/src/workbench/api/host.ts` 的 `HostPort` 抽象访问。
- **宿主分流与边界**：宿主实现与选择顺序以 `packages/webui/src/workbench/host/createHost.ts` 为准。`window.workbench` 直连只允许白名单条目（G4，`workbench/guard/host-boundary.ts`），新增直连必须说明理由并登记，不得按整文件放行；浏览器 dev 宿主只在内存中工作，不持久化、不假装有文件系统。
- **插件编译期注册**：内置插件清单唯一入口是 `packages/webui/src/plugins/builtin.ts`，只允许静态 import；禁止运行时扫描目录、读取插件文件夹或从网络拉 manifest。`demo.*` 仅用于测试，不登记进生产清单。插件贡献分为 panel / page / drawerTab / command / statusItem / settings / theme 七类（`workbench/api/contributions.ts`）。插件目录与清单、命令 handler、页面 ID、core 覆盖与豁免由守卫 G1–G6 强制（`workbench/guard/`）；豁免必须登记在 `guard/exemptions.ts` 并写明非空理由。
- **字段目录单一来源**：字段结构与注册项的唯一来源是主模组导出的 `schema.json`（游戏内 `/icinematics_export_schema` 产生，六段结构），由 `scripts/sync-schema-catalog.mjs` 生成 `packages/webui/src/core/schema/generated/catalog.json`；禁止手改生成目录，禁止在静态文件里补字段声明。`packages/webui/src/core/schema/catalog/*.ts` 只补充导出物没有的编辑期元数据（`sourceRef` / `doc` / 范围 / `requires` / `appliesTo` / 分组 / 标签等）。`buildCatalog` 加载时会复制、执行声明自检（V1–V12）、建立索引并深冻结；失败必须报错，不得静默降级为旧目录。工作台的 Schema 页导入的是主模组原始六段 JSON，导入失败时保留上一份可用目录。
- **脚本迁移与旧前端**：`packages/webui/src/features/migration/legacyV3.ts` 负责旧 V3 脚本到当前字段模型的纯转换，无法证明等价时明确报错，不静默丢弃。`legacy/` 只保存 0.3.6 之前的旧 WebUI 前端作参考，`packages/webui/src/` 与宿主新代码不得 import 其中的模块。
- **特权操作留在宿主**：Electron 主进程（`hosts/desktop/electron/main.cjs`）负责窗口、IPC、工作区文件读写（默认 `<游戏目录>/immersive_cinematics`，脚本位于 `scripts/` 下，脚本写入不生成 `.bak`）、路径规范化与越界检查、存储白名单、草稿、主题、字幕与 Schema 导入、shell 白名单、本机 MCP 传输与更新器；渲染层只能通过 preload 暴露的桥调用，不得削弱路径与白名单校验。桌面端可离线工作；实时预览连接游戏内主模组的本机 WebSocket（`ws://127.0.0.1:8765/ws`，带令牌），协议常量与类型在 `packages/webui/src/workbench/host/webui/protocol.ts`，消息语义以主模组协议为准。
- **Minecraft 共享层与目标工程**：`hosts/minecraft/common/` 必须保持不依赖 Minecraft / 加载器类（纯 JDK + Gson + 主模组 `api/editor` 契约），负责跨加载器共享的回环 HTTP/SSE 服务（`IngameWebServer`）、宿主 RPC 与文件处理（`IngameHostHandler`）、端点适配（`AuiEndpoint`）、预览遮挡数学与共享资源。每个目标位于 `hosts/minecraft/targets/<loader>-<mc>/`，是独立 Gradle 工程，只写加载器/版本胶水（Mod 入口、`EditorCarrier` 注册、ApricityUI 界面载体、预览元素、平台服务），通过 `sourceSets` 挂接 `common` 源码与测试，不复制共享源码；不得为单个版本改动共享层来迁就它。`processResources` 在构建时把 `packages/webui/dist/` 打入 JAR 的 `assets/immersive_cinematics_editor/webui/`，缺少 `dist/index.html` 必须立即失败；主模组 JAR 通过 `-PicModJar=<绝对路径>` 传入，IC 与 ApricityUI 是外部前置，绝不打包进附属模组 JAR。游戏内协议的发送与接收走同源 HTTP/SSE 桥，不额外占用 8765 端口。WebView2 不可用时只向玩家输出中文提示并返回，不回落原生 AUI 编辑器。
- **本机 MCP 边界**：`tool/mcp/` 的 stdio 包只把工具调用转发给正在运行的编辑器宿主（固定回环 `POST /v1/call`，默认端口 47825，可由 `IC_EDITOR_PORT` 覆盖；令牌只从环境变量读取）；它不启动编辑器、不实现文档/工作区/保存逻辑，不伪造成功。编辑操作携带修订号（`expectedRevision` / `schemaRevision`），且只在显式 `script_save` 时落盘；修订冲突、超时或连接失败按失败返回，不自动重试。宿主侧传输实现见 `hosts/desktop/electron/automationTransport.cjs`。
- **事实源与版本**：桌面/WebUI 版本在根 `package.json`；Minecraft 目标的版本、MC/加载器与前置版本范围在各自 `gradle.properties` 与 `mods.toml`；发布命名与兼容约定见 `README.md` 与 `CHANGELOG.md`。不要在本文档或源码注释里复制一套会过期的版本或目标清单。
- **验证与守卫不可绕过**：`npm run verify:all` 聚合自检与守卫（清单见 `scripts/verify-all.mjs`）；结果四态为 PASS / FAIL / BLOCKED / NOT RUN（退出码 0 / 1 / 2），禁止用 SKIP 冒充通过。豁免只能按 `docs/acceptance-criteria.md` 的规则登记在 `guard/exemptions.ts` 并写非空理由。新增或修改插件、命令、页面、宿主直连、core 模块时先确认受影响的守卫（`packages/webui/src/workbench/guard/`）。

## 工作方式

- 先读相关源码与文档再动手；结论基于代码或可复现证据，不猜测实现细节；信息不足或需求、文档与代码冲突时先向维护者确认。
- 目标与条件分开：只依据已确认的需求与查实的条件实现，不把未经确认的假设、额外限制当作必需条件。
- 只做被要求的事：不顺手重构无关代码，不扩大测试/验证范围，不修改无关文件；只要求报告或调研时不要改代码。
- 复杂任务可以拆分并行，但先对齐共享接口、契约与文件边界；每个子任务只改自己负责的范围，整合与终审由主控负责。
- 完整交付：不留桩代码、占位符、TODO、假回退或假成功；遇到阻塞或无法验证的事项要明确说明并请维护者决定。
- 兼容与可扩展：主题、面板、分组、按键、对象与插件结构保持可配置、可扩展；沿用仓库既有目录结构与术语，命名清晰准确。
- 文档写作：只保留最终有效设计与结论；README 面向首次接触项目的用户，先说明项目解决什么问题，最短可运行路径放在首屏，命令完整可复制且与仓库现实一致。文档改动要同步核对路径、命令与链接。

## 构建、运行与验证

环境要求：Node.js 版本见根目录 `.nvmrc`（CI 使用同一文件）；另需 npm。Minecraft 目标所需的 JDK、MC/加载器版本与前置版本范围见对应目标的 `gradle.properties`、`build.gradle` 与 `mods.toml`；构建还需该目标对应的主模组 JAR。

以下命令在仓库根目录执行（另有说明除外）：

- `npm ci` — 按锁文件安装根依赖；开发时可用 `npm install`。
- `npm run dev` — 启动 Vite 前端开发服务（项目根为 `packages/webui`）。
- `npm run electron:dev` — 启动 Electron 桌面窗口；默认加载 `packages/webui/dist`，改动前端后需先构建（或按宿主支持方式指向开发服务）。
- `npm run typecheck` — 用 `vue-tsc` 检查 `packages/webui/tsconfig.json` 覆盖的 TypeScript 与 Vue 模板。
- `npm run build` / `npm run build:webui` — 构建唯一前端产物到 `packages/webui/dist/`。
- `npm run build:desktop` — 构建 WebUI 后用 electron-builder 产出 Windows NSIS 安装包与 `release/` 产物（配置见 `hosts/desktop/electron-builder.yml`）。
- Minecraft 目标构建与测试：先 `npm run build:webui`，再进入 `hosts/minecraft/targets/<loader>-<mc>/` 执行该目标的 Gradle Wrapper：`./gradlew test build -PicModJar=<主模组对应 JAR 的绝对路径>`（Windows 用 `gradlew.bat`）。该命令运行共享层 JUnit 测试并构建目标 JAR；`-PicModJar` 必须是相应版本主模组的 Forge 产物。根 `package.json` 的 `build:mod:*` 脚本是当前目标的命令入口，目标相关参数以该目标 `build.gradle` 和 `README.md` 为准。
- Schema 同步：`npm run schema:sync -- "<主模组导出 schema.json 的路径>" --source-commit <主模组完整 40 位 commit>` 重新生成目录；`npm run schema:check -- <同样参数>` 只比对不写盘；`npm run verify:generated` 与 `npm run verify:real-export` 回归生成链与真实导出夹具。说明见 `docs/schema-development.md`。
- `npm run verify:all` — 聚合自检与守卫，逐项输出 PASS / FAIL / BLOCKED / NOT RUN。`verify-09` 需要本地主模组仓库（环境变量 `IC_MODULE_ROOT`）；缺失时输出 NOT RUN 并以 2 退出。设 `VERIFY_ALLOW_NOT_RUN=1` 只让 NOT RUN 不拉红整体（CI 使用此设置），BLOCKED 仍算失败。
- 单项自检/守卫：单项 `verify*` 脚本见根 `package.json` 的 `scripts`；守卫可用 `node --experimental-strip-types packages/webui/src/workbench/guard/<name>.ts` 单独运行。
- 系统 E2E（`hosts/desktop/e2e-system/`，配置驱动：套件/场景/模板/插件）：
  - `npm run e2e:system:list` — 列出套件、场景、模板与插件能力；
  - `npm run e2e:system:dry -- --suite offline [--scenario <id>]` — 预演步骤；
  - `npm run e2e:system:run -- --suite offline` — 离线回归（真 Electron + 假 WebUI，不依赖游戏）；
  - `npm run e2e:system:review [-- --fixture <脚本绝对路径>]` — 启动隔离交互走查窗口；
  - `npm run e2e:system:smoke -- --exe release/win-unpacked/ImmersiveCinematicsEditor.exe --hold 3000` — 冒烟已打包产物；
  - `live` / `live-forge` / `live-forge-probe` 套件需要真实游戏客户端、主模组与 `icdev` 驱动，路径见 `hosts/desktop/e2e-system/config/default.json`（可由环境变量覆盖）；运行产物落在 `hosts/desktop/e2e-system/artifacts/<runId>/`（git 忽略）。契约见 `docs/13-e2e-system.md`。
- `npm --prefix tool/mcp install --no-audit --no-fund` 与 `npm --prefix tool/mcp test` — 安装并测试 MCP stdio 包；打包须在 `tool/mcp` 目录内执行（详见 `tool/mcp/README.md`）。
- `npm run release:local` — 本地发布全链路验证：构建 → Electron 打包 → `scripts/verify-release-assets.mjs` 资产断言 → 打包产物冒烟。发布流水线判定、草稿与转正流程见 `.github/workflows/release.yml` 与 `docs/release-runbook.md`。

验证要求：

- 行为改动按对应真实链路验证：前端/桌面用类型检查、相关自检、守卫与对应 E2E；插件/命令/页面改动跑 `npm run verify:all`；游戏内改动在对应 Minecraft 目标执行 Gradle `test build`，必要时实机验证打开编辑器、预览与关闭流程；MCP 改动跑 `tool/mcp` 测试。仅编译通过不能代替行为验证。
- 新测试必须覆盖消费者可见的行为；验证报告遵循 `docs/acceptance-criteria.md` 的四态语义：记录 HEAD、完整命令、输出与证据位置，未跑项写明原因，不得无原因 SKIP。
- 无法运行或环境不满足的项目如实记为 BLOCKED / NOT RUN，不要用猜测或伪通过代替；不要为无关改动扩大测试范围。
- CI（`.github/workflows/ci.yml`）在 `pull_request` 与 `workflow_dispatch` 的 `windows-latest` 上执行：`npm ci`、`typecheck`、`verify:all`（`VERIFY_ALLOW_NOT_RUN=1`）、离线 E2E、构建、Electron 打包（`--publish never`）与打包产物冒烟，并上传失败证据。Minecraft 目标构建/单测与实机 E2E 目前不在该 workflow 内，按本地命令验证。

## 文档与计划

- [`docs/PROJECT_MAP.md`](docs/PROJECT_MAP.md)：目录地图、结构与数据流、术语表、文档索引、扩展指引。
- 现行文档：`README.md`（用户向）、`GLOSSARY.md`（字段目录术语）、`docs/schema-development.md`（Schema 同步与回归）、`docs/monorepo-architecture.md`（单主干架构设计）、`docs/release-runbook.md`（发布操作手册）、`docs/acceptance-criteria.md`（质量闸门与四态）、`docs/13-e2e-system.md`（E2E 系统契约）、`tool/mcp/README.md`（MCP 包与工具说明）。其余 `docs/` 文件与 `plan/complete/` 为历史轮次设计、验收/发布记录与证据，阅读时以现行代码与 `docs/PROJECT_MAP.md` 的索引说明为准。
- 改动影响字段目录、脚本格式、宿主契约、构建/验证命令、发布流程或用户可见行为时，同步更新对应文档；文档与代码不一致时以代码为准并修正文档。
- 轮次设计文档归档在 `plan/complete/<轮次>/`，索引见 `plan/complete/README.md`；不要在 `docs/` 新增草稿式计划或与现行代码冲突的快照。验收与发布证据可放在 `docs/release-evidence/<版本>/` 或对应轮次记录中。

## Git、PR 与发布

- 从 `main` 拉工作分支；PR 写清改动范围、影响与验证方式（命令、退出码、证据位置）。大型架构、宿主契约、MCP 协议或字段消费方式改动先开 Issue 对齐契约。
- 只提交本任务相关的源码、测试与文档；清理临时文件、构建产物与旧测试残留（`packages/webui/dist/`、`release/`、E2E artifacts、Gradle `build/` 均不入库）。
- 提交说明清晰简洁，仓库历史以中文摘要为主。
- 除非明确要求，不要自动 `commit` / `push`、改写历史、删除分支或操作远端仓库；不要触碰凭据与 token。是否发布由维护者决定，不能把“计划 / 实现 / 构建通过”当成发布授权；发布流程保持草稿优先，转正只在 `.github/workflows/release.yml` 的 `AUTO_PUBLISH` 或 `workflow_dispatch` 显式开启时发生。
