# ImmersiveCinematicsEditor

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.1.1%20for%20IC%200.4.0-blue.svg)](CHANGELOG.md)
[![Platform](https://img.shields.io/badge/hosts-Desktop%20WebUI%20%7C%20Forge%201.20.1-orange.svg)](docs/monorepo-architecture.md)

[ImmersiveCinematics](https://github.com/SanZiNEO/ImmersiveCinematics) 的官方可视化时间轴编辑器，采用单主干 Monorepo 架构，基于同一套 Vue 3 WebUI 源码同时构建**独立桌面版应用（Electron）**与**游戏内 WebView2 附属模组（基于 ApricityUI）**。你可以用图形界面编排多机位镜头、关键帧、调色参数、覆盖层、触发器与脚本依赖图，并在运行中的 Minecraft 里实时同步预览与飞行取景。

---

## 目录

- [两种宿主形态](#两种宿主形态)
- [与主模组的关系与版本约定](#与主模组的关系与版本约定)
- [环境要求](#环境要求)
- [安装与使用](#安装与使用)
- [项目结构](#项目结构)
- [开发与构建](#开发与构建)
- [Schema 同步与质量验证](#schema-同步与质量验证)
- [常见问题](#常见问题)
- [许可证](#许可证)

## 两种宿主形态

两种宿主共用 `packages/webui/` 下的同一份编辑器代码、动态表单与协议模型，按你的使用环境选择其一即可：

| 宿主形态 | 发布命名口径 | 适用场景 | 通信方式 |
|---|---|---|---|
| **独立桌面版（推荐）** | `ICE 0.1.1 for IC 0.4.0` | 全 MC 版本通用（包括没有 ApricityUI 的版本），独立窗口、性能更流畅，也支持离线演示模式 | 游戏内按 **F6** 启动主模组本机 WebSocket（`127.0.0.1:8765/ws`） |
| **游戏内附属模组（可选）** | `ICE-forge-1.20.1 0.1.1 for IC 0.4.0` | 仅限 ApricityUI 支持的版本（当前为 Forge 1.20.1），直接在游戏窗口内呼出完整 WebUI 工作台 | 通过主模组进程内 `EditorHostApi` / `EditorCarrier` 宿主接口直连 |

## 与主模组的关系与版本约定

- **权威在主模组**：脚本字段目录、游戏注册表项与静态校验全部以主模组回答为准（`schema.get` / `registry.query` / `script.validate`），编辑器本身不另行定义脚本格式。
- **版本命名规则**：
  - 独立桌面版：`ICE <编辑器版本> for IC <主模组版本>`（当前：`ICE 0.1.1 for IC 0.4.0`）；
  - 游戏内附属模组：在编辑器后附加加载器与 MC 版本，如 `ICE-forge-1.20.1 0.1.1 for IC 0.4.0`（对应 `mods.toml` 显示名 `ImmersiveCinematics Editor 0.1.1-forge-for IC-0.4.0`）。
- **前置依赖**：游戏内 Forge 1.20.1 附属模组仅声明对 `immersive_cinematics`（`[0.4.0,0.5)`）与 `apricityui`（`[1.3.1,1.4)`）的外部依赖，不会将前置模组打包进 JAR。
- **不绑定主模组 JAR**：编辑器桌面包与附属模组均由本仓库独立维护和分发。

## 环境要求

### 运行环境

- **独立桌面版**：Windows 10 / 11 x64。如需连机实时预览，游戏端安装对应版本的 [ImmersiveCinematics](https://github.com/SanZiNEO/ImmersiveCinematics)（当前为 `0.4.0`）。
- **游戏内附属模组（Forge 1.20.1）**：
  - Windows x64 且已安装 **Microsoft Edge WebView2 Runtime**；
  - Minecraft `1.20.1`、Java `17+`、Forge `47.x+`；
  - 外部前置模组：`ImmersiveCinematics` `0.4.x` 与 `ApricityUI` `1.3.1+`（`<1.4`）。
  - 如果运行在非 Windows 平台或缺少 WebView2 Runtime，游戏内会提示不可用，直接改用独立桌面版即可。

### 开发构建环境

- **前端与桌面端**：Node.js `20` 及以上（与 npm）。
- **Minecraft 附属模组**：JDK `17`，以及主模组对应版本的 Forge JAR（通过 `-PicModJar=<绝对路径>` 传入）。

## 安装与使用

### 使用独立桌面版

1. 下载并安装 `ImmersiveCinematicsEditor-Setup-0.1.1-x64.exe`。
2. 在游戏内进入世界后按 **F6**（可在「控制 → 按键绑定」修改）启动主模组本机 WebSocket 预览服务，桌面编辑器会自动连接并同步实时画面与脚本列表；未连接游戏时，桌面端以离线演示模式启动，可直接浏览工作台界面。
3. 编排镜头时在游戏内或编辑器触发 **F7** 进入飞行取景，用 `=` / `-`、`]` / `[`、`Q` / `E`、`R` / `C` 微调光学参数。

### 使用游戏内附属模组（Forge 1.20.1）

1. 将 `immersive_cinematics_editor-forge-1.20.1-0.1.1.jar`、主模组 `ImmersiveCinematics-forge-1.20.1-0.4.0.jar` 与 `ApricityUI` `1.3.1+` 一起放入客户端 `mods/` 目录（附属模组标记 `clientSideOnly = true`，无需放入专用服务端）。
2. 进入世界后按 **F6** 直接在游戏内打开 WebUI 编辑器。

## 项目结构

```text
ImmersiveCinematicsEditor/
├── packages/
│   └── webui/                       唯一前端与领域核心源码（Vue 3 + TypeScript + Vite）
│       ├── src/core/schema/         模组导出 Schema 解析、生成目录与校验夹具
│       ├── src/workbench/           工作台状态、时间轴、动态表单与宿主抽象
│       ├── src/plugins/             核心功能插件（音频、关键帧、架构图等）
│       └── vite.config.ts           前端构建配置，产物统一输出至 packages/webui/dist/
├── hosts/
│   ├── desktop/                     Windows Electron 桌面宿主（主进程、preload、图标、打包与 E2E）
│   └── minecraft/
│       ├── common/                  跨加载器共享的进程内桥接、本地 HTTP/SSE 服务与纯 Java 单测
│       └── targets/
│           └── forge-1.20.1/        独立 Forge 1.20.1 Gradle 工程（动态打包 packages/webui/dist/）
├── tool/mcp/                        随桌面安装包分发的本机 MCP stdio 工具包
├── scripts/                         Schema 同步、资产校验与综合验证脚本
└── docs/                            单主干架构、Schema 开发与发布手册
```

## 开发与构建

### 前端与桌面端

```text
npm install
npm run dev              # 启动 Vite 前端开发服务
npm run electron:dev     # 启动 Electron 桌面窗口
npm run build:webui      # 构建前端产物至 packages/webui/dist/
npm run build:desktop    # 构建前端并产出 Windows NSIS 安装包至 release/
npm run release:local    # 本地全链路发布验证（构建 → 打包 → 5 项资产断言 → 打包产物冒烟）
```

### 游戏内 Forge 1.20.1 附属模组

附属模组构建时会自动把 `packages/webui/dist/` 打包进 JAR 的 `assets/immersive_cinematics_editor/webui/`（缺少 `dist/index.html` 会直接报错提示先构建前端）：

```text
npm run build:webui
cd hosts/minecraft/targets/forge-1.20.1
./gradlew test build -PicModJar="<主模组 ImmersiveCinematics-forge-1.20.1-0.4.0.jar 绝对路径>"
```

Windows PowerShell 示例：

```text
$env:JAVA_HOME = 'C:\Program Files\Java\jdk-17'
npm.cmd run build:webui
Set-Location hosts/minecraft/targets/forge-1.20.1
.\gradlew.bat test build "-PicModJar=E:\Documents\GitHub\ImmersiveCinematics\dist\ImmersiveCinematics-forge-1.20.1-0.4.0.jar"
```

产出 JAR 位于 `hosts/minecraft/targets/forge-1.20.1/build/libs/immersive_cinematics_editor-forge-1.20.1-0.1.1.jar`。

## Schema 同步与质量验证

### Schema 同步

字段目录以主模组导出的 `schema.json` 为唯一来源，运行期读取 `packages/webui/src/core/schema/generated/catalog.json`。主模组字段变更后，先在游戏内执行 `/icinematics_export_schema`，再运行同步命令并提交生成物：

```text
npm run schema:sync -- "D:/path/to/immersive_cinematics/exports/schema.json" --source-commit <主模组完整 commit>
npm run schema:check
```

不要手改生成目录，也不要在静态文件里补字段声明。完整说明见 [`docs/schema-development.md`](docs/schema-development.md)。

### 类型检查、生成物回归与交互走查

```text
npm run typecheck                                            # TypeScript 与 Vue 模板类型检查
npm run verify:generated                                     # 生成目录与夹具回归校验
npm run e2e:system:run -- --suite offline                    # 离线 E2E 回归套件（不依赖真实游戏）
npm run e2e:system:review                                    # 启动隔离交互走查窗口（默认夹具 seven-tracks.json）
npm run e2e:system:review -- --fixture "D:\path\script.json" # 指定自定义脚本走查
```

交互走查终端打印 `REVIEW_READY` 与产物目录（`hosts/desktop/e2e-system/artifacts/review-*/`）后即可在窗口内操作；关闭窗口或按 **Ctrl+C** 会自动回收本次会话的 Electron 与 Vite 进程。

## 常见问题

| 问题 | 原因 | 解决方法 |
|---|---|---|
| 游戏内按 **F6** 提示 WebUI 编辑器无法打开 | 缺少 WebView2 Runtime、非 Windows x64 环境，或 ApricityUI 后端初始化失败。 | 安装 Microsoft Edge WebView2 Runtime，或直接改用独立桌面版编辑器。 |
| 构建 Forge 附属模组时报缺少 `packages/webui/dist/index.html` | 尚未构建前端静态资源。 | 先在仓库根目录运行 `npm run build:webui`，再执行 Gradle 构建。 |
| 构建 Forge 附属模组时报缺少 `EditorCarrier` / `EditorHostApi` | 未通过 `-PicModJar` 传入主模组 Forge JAR 路径。 | 按「开发与构建」传入主模组 `0.4.0` Forge JAR 的绝对路径。 |
| `release:local` 在校验阶段提示 `release/` 存在多份 exe | 目录中残留了上一版本的安装包。 | 清理 `release/` 下旧版本 `.exe`、`.blockmap` 与 `latest.yml` 后重新运行。 |
| 桌面端连上游戏后字段或校验与预期不符 | 编辑器版本与主模组版本不匹配（当前协议仅握手透传版本号，不做强阻断）。 | 核对版本匹配（`ICE 0.1.1` 对应 `IC 0.4.0`），或重新执行 `schema:sync`。 |

## 许可证

MIT License，详见 [`LICENSE`](LICENSE)。
