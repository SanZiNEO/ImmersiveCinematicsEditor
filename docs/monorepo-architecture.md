# ImmersiveCinematicsEditor 单主干 Monorepo 架构设计

> 状态：设计定稿（待按分波计划迁移）  
> 目标仓库：`ImmersiveCinematicsEditor`  
> 参考范式：
> - `resume` 单主干 Monorepo（单一前端/核心源码 + 多载体壳共享资源与根入口脚本）
> - `Tower-of-Sighs/AUI` 单主干多 MC 目标架构（`common/` 共享层 + `targets/<loader>-<mc>/` 独立 Gradle 工程）

---

## 一、重构背景与现状痛点

当前仓库仍沿用早期「桌面 WebUI」与「游戏内纯 Java AUI 编辑器」分头实现时的双分支结构（`webui` 分支与 `1.20.1` 分支各自拥有完全不同的顶层目录树）。在编辑器统一采用 **Route 3（共用一套 Vue 3 WebUI 源码，Electron 与游戏内 ApricityUI WebView2 均作为宿主壳）** 且决定**废弃旧版纯 Java 绘制编辑器**后，双分支结构带来了明显的持续维护成本：

1. **伪多分支分裂**：一次跨端契约改动（例如宿主 RPC、关闭守卫、预览遮挡协议）必须拆分到两个平行分支分别提交，CI 无法在同一个 commit 中完成联调验证。
2. **Git 仓库囤积编译产物**：为了把 `webui` 前端装进 `1.20.1` 模组 jar，当前不得不把 `vite build` 产出的 135 个压缩 JS/CSS 文件复制到 `1.20.1` 的 `assets/immersive_cinematics_editor/webui/` 并提交进 Git，既污染历史又容易漏同步。
3. **旧代码包袱沉重**：`1.20.1` 分支仍保留数千行纯 Java 绘制的旧 AUI 编辑器（`EditorScreen`、`AuiDocumentSession`、`AuiHostBridge`、`AuiClipSchema` 及多套原生 HTML/CSS/JS 模板），已确定不再维护。
4. **多 MC 版本扩展困难**：如果继续按 MC 版本开分支（`1.20.1` / `1.21.1` / `1.21.4`），每次改 WebUI 或跨版本公共逻辑都需要反复 cherry-pick；如果把所有版本硬塞进单个根 Gradle，又会遭遇 ForgeGradle / Fabric Loom / ModDevGradle 与 JDK 17 / JDK 21 的插件与工具链冲突。
5. **历史遗留杂枝**：本地残留 `backup/pre-07-09-squash`、多个 `drill/*` 演练分支以及旧 `legacy/` 目录。

---

## 二、总体目标与架构原则

1. **单主干（`main`）**：仓库合并为单一主干，彻底取消 `webui` 与 `1.20.1` 的长期分支隔离。
2. **1 套核心前端 + 2 类薄宿主壳**：
   - 唯一编辑器界面源码在 `packages/webui/`，100% 与宿主及 MC 版本解耦；
   - 桌面壳（Electron）与游戏内壳（Minecraft + ApricityUI）平级放置在 `hosts/` 下，共同消费 `packages/webui/dist`。
3. **Git 零构建产物**：彻底移除已提交的 `assets/immersive_cinematics_editor/webui/` 编译产物；各 MC 目标在 `processResources` 构建阶段直接将 `packages/webui/dist` 打入 jar。
4. **MC 侧采用 AUI 式 `common/ + targets/<loader>-<mc>/`**：
   - `hosts/minecraft/common/` 存放不依赖具体 MC/Loader 的纯 Java 共享层与共享资源；
   - 每个 `hosts/minecraft/targets/<loader>-<mc>/` 保持独立小 Gradle 工程（自带独立插件与 JDK 工具链），只写极薄的版本适配层。
5. **彻底移除旧版纯 Java 绘制编辑器，游戏内 AUI 壳严格跟随 AUI 支持范围**：
   - 删除原 `EditorScreen`、`AuiDocumentSession`、`AuiHostBridge`、原生表单/模板等旧实现；
   - `hosts/minecraft/targets/` **只适配 ApricityUI 官方支持的 MC 版本**（如 `1.20.1`、`1.21.1`、`26.x`）；AUI 不支持的主模组目标版本（如 `1.12.2`）不做游戏内 AUI 编辑器，直接通过主模组 `core/` 的 WebSocket 协议使用独立桌面版 WebUI（`hosts/desktop`）；
   - 当运行环境无 WebView2（非 Windows 或未安装 WebView2 Runtime）时，仅保留极轻量的提示回落（游戏聊天栏提示或单页提示，引导安装 WebView2 或使用独立桌面端）。
   - 主模组侧对应的组合 B 四层多版本架构见 `ImmersiveCinematics/docs/multi-version-architecture.md`。

---

## 三、目标目录结构

```text
ImmersiveCinematicsEditor/               # 单主干 main
├── packages/
│   └── webui/                           # 唯一编辑器前端源码（Vue 3 + TS，宿主无关）
│       ├── src/
│       │   ├── core/                    # 文档模型、Schema、校验、编译
│       │   ├── features/                # 时间轴、轨道、关键帧、特效、属性等业务能力
│       │   ├── plugins/                 # 内置功能插件（core.*）
│       │   └── workbench/               # 工作台外壳、HostPort 契约、应用内弹窗、Electron/Ingame 适配
│       ├── index.html
│       ├── vite.config.ts
│       ├── tsconfig.json
│       └── package.json                 # 输出产物至 packages/webui/dist/（不进 Git）
│
├── hosts/                               # 所有运行载体平级并列
│   ├── desktop/                         # Electron 独立桌面端载体
│   │   ├── electron/                    # main.cjs / preload.cjs / updater.cjs / 图标资源
│   │   ├── build/                       # 打包图标与安装器配置
│   │   ├── e2e-system/                  # Electron 端到端冒烟与系统回归
│   │   ├── electron-builder.yml
│   │   └── package.json                 # 消费 ../../packages/webui/dist
│   │
│   └── minecraft/                       # Minecraft 游戏内 AUI 载体（学 AUI 的 common + targets）
│       ├── common/                      # 跨 MC 版本、跨 Loader 共享层（独立编译 + 纯 JUnit 单测）
│       │   ├── build.gradle
│       │   ├── src/main/java/com/immersivecinematics/editor/
│       │   │   ├── Constants.java
│       │   │   ├── webview/
│       │   │   │   ├── IngameWebServer.java       # 纯 JDK HttpServer + SSE + 静态资源/配置注入
│       │   │   │   ├── IngameHostHandler.java     # 文件系统/草稿/工作区/TinyFileDialogs/RPC 路由
│       │   │   │   ├── PreviewOcclusionMath.java  # 2D 矩形减法裁剪数学
│       │   │   │   └── McClientBridge.java        # 极薄 MC 端桥接接口（可选二期抽离）
│       │   │   └── ...
│       │   ├── src/main/resources/
│       │   │   └── assets/apricityui/apricity/editor/webview.html
│       │   └── src/test/java/...                  # PreviewOcclusionMathTest / IngameHostHandler 等纯单测
│       │
│       └── targets/                     # 每个 MC 版本 × Loader 独立 Gradle 工程（插件与 JDK 互不干扰）
│           ├── forge-1.20.1/            # 首期落地目标（ForgeGradle + JDK 17）
│           │   ├── build.gradle         # processResources 自动注入 ../../../../packages/webui/dist
│           │   ├── settings.gradle      # includeBuild('../../common')
│           │   ├── gradle.properties
│           │   ├── gradlew / gradlew.bat
│           │   └── src/main/
│           │       ├── java/.../
│           │       │   ├── ForgeEditorBootstrap.java
│           │       │   ├── ForgeEditorCarrier.java
│           │       │   ├── WebViewEditorScreen.java   # ApricityScreen 载体、1080p capture-scale、飞控、关闭守卫
│           │       │   └── EditorPreview.java         # <editor-preview> 零拷贝 GPU FBO 渲染
│           │       └── resources/META-INF/mods.toml
│           │
│           ├── fabric-1.20.1/           # 未来扩展（Fabric Loom + JDK 17）
│           └── neoforge-1.21.1/         # 未来扩展（ModDevGradle + JDK 21）
│
├── docs/                                # 统一文档（架构、宿主契约、验收与发布手册）
├── scripts/                             # 统一构建与校验脚本（webui / desktop / mc target）
├── .github/workflows/                   # 统一 CI（同一 commit 验证 webui + desktop + mc targets）
├── package.json                         # 根入口脚本（build:webui / build:desktop / build:mod / verify）
├── pnpm-workspace.yaml (或 npm workspaces)
├── CHANGELOG.md
├── GLOSSARY.md
├── LICENSE
└── README.md
```

---

## 四、核心分层与职责边界

| 层级 | 目录 | 依赖边界 | 跨 MC 版本差异 |
|---|---|---|---|
| **前端核心** | `packages/webui` | 仅依赖标准 Web API 与 `HostPort` 抽象，禁止直接依赖 Electron 或 Java | **0%** |
| **桌面壳** | `hosts/desktop` | 依赖 Electron 主进程 API，加载 `packages/webui/dist` | **0%** |
| **MC 公共后端** | `hosts/minecraft/common` | 纯 JDK + Gson + 主模组 `api/editor` 契约，不依赖 Minecraft 混淆类或具体 Loader | **0%** |
| **MC 目标壳** | `hosts/minecraft/targets/<loader>-<mc>` | 依赖对应版本的 Minecraft、Loader、ApricityUI 与主模组 jar | **极薄（~4 个类）** |

### 关于 `WebViewEditorScreen` 的进一步瘦身（可选二期）
由于 ApricityUI 自身也是跨版本统一 API（`ApricityScreen`、`Document`、`Element`、`Iframe`、`AuiServices.webView()` 在 1.20.1 / 1.21.1 上几乎一致），未来新增第二个 MC target 时，可将 `WebViewEditorScreen` 里的纯业务状态机（HTTP/SSE 启动与释放、预览布局合并去重、关闭守卫状态机、飞控切换、`capture-scale` 1080p 面积计算）继续下沉到 `common`，让每个 `target` 真正只保留：
- Mod 入口注册与元数据（`Bootstrap` / `Carrier` / `mods.toml`）；
- `EditorPreview` 的 Blaze3D/Vertex 渲染适配；
- `Screen` 的极薄生命周期委托。

---

## 五、构建与产物联动契约

1. **前端构建唯一入口**：
   - `npm run build:webui` → 输出 `packages/webui/dist/`（`.gitignore` 忽略，不入库）。
2. **桌面端打包**：
   - `npm run build:desktop` → 依赖 `packages/webui/dist/`，在 `hosts/desktop/` 下产出 `release/win-unpacked/` 与安装包。
3. **Minecraft 模组打包**：
   - `hosts/minecraft/targets/forge-1.20.1/build.gradle` 在 `processResources` 中显式读取 `../../../../packages/webui/dist`（允许通过 `-PwebuiDist=<dir>` 覆盖），将其打包到 jar 内 `assets/immersive_cinematics_editor/webui/`；
   - 若 `packages/webui/dist/index.html` 不存在，Gradle 在配置/打包期**立即明确报错**，提示先执行 `npm run build:webui`（杜绝打出一个缺前端的空 jar）。
4. **版本号与发布策略**：
   - 同一主干、同一 commit 可同时校验和产出桌面版与任意 MC 目标版；
   - 若桌面端与 MC 模组需要不同发布节奏，可按 tag 前缀区分（如 `v0.x.y` 同步全量发版，或 `desktop-v*` / `mod-1.20.1-v*` 独立发版），源码始终保持单主干同步。

---

## 六、删除旧版纯 Java 绘制编辑器清单

迁移至 `hosts/minecraft/` 时，原 `1.20.1` 分支中以下旧实现**不再迁入**：
- 旧 `EditorScreen.java`（原纯 Java 原生 AUI 主界面）及全部旧 `ui/`、`host/`、`automation/` 下的原生面板、文档会话（`AuiDocumentSession`、`AuiHostBridge`、`AuiClipSchema`、`AuiFieldControlRegistry`、`AuiEffectSectionRegistry` 等）；
- 旧 `assets/apricityui/apricity/editor/` 下除 `webview.html` 以外的全部原生 HTML/CSS/JS 模板；
- 原 `common/src/main/resources/assets/immersive_cinematics_editor/webui/` 下已提交进 Git 的 135 个打包产物文件。

**WebView2 不可用时的降级策略**：
- `ForgeEditorCarrier.open(EditorHostApi host)` 仅调用 `WebViewEditorScreen.open(host)`；
- 当 `AuiServices.webView().isAvailable()` 为 `false`（非 Windows x64 或未安装 WebView2 Runtime）时，在客户端聊天栏给出一条清晰提示（包含 `unavailableReason()` 并提示可安装 WebView2 Runtime 或使用独立桌面端），直接返回 `false`。

---

## 七、分波迁移计划（推荐按波次外包执行）

迁移前先保留原 `webui` / `1.20.1` 的只读归档 tag（如 `archive/pre-monorepo-webui`、`archive/pre-monorepo-1.20.1`），确保任何旧代码随时可回溯。

### 第 1 波：建单主干骨架 & 迁入 `packages/webui` 与 `hosts/desktop`
- 从当前 `webui` 最新基线拉出 `main` 分支；
- 将前端源码、配置与校验脚本整理至 `packages/webui/`，Electron 壳与 E2E 整理至 `hosts/desktop/`；
- 更新根 `package.json`、`vite.config.ts`、`tsconfig.json`、`electron-builder.yml`、`scripts/` 中的相对路径；
- **验收门禁**：`npm run typecheck`、`npm run verify`、`npm run build:webui`、`npm run build:desktop`（含 `verify-release-assets` 与 `e2e:system:smoke`）全部通过。

### 第 2 波：迁入 `hosts/minecraft/`（精简掉旧 Java 编辑器 + 接通动态打包 `dist/`）
- 在 `hosts/minecraft/common/` 落地纯 Java 共享层（`IngameWebServer`、`IngameHostHandler`、`PreviewOcclusionMath`、`webview.html` 及单测）；
- 在 `hosts/minecraft/targets/forge-1.20.1/` 落地独立 Gradle 工程（`ForgeEditorBootstrap`、`ForgeEditorCarrier`、`WebViewEditorScreen`、`EditorPreview`），通过 `includeBuild('../../common')` 共享 `common`；
- 在 `targets/forge-1.20.1/build.gradle` 配置 `processResources` 自动打包 `../../../../packages/webui/dist`（缺失即报错）；
- 实现无 WebView2 时的轻量聊天栏提示回落，不再迁入旧 Java 编辑器；
- **验收门禁**：
  - `hosts/minecraft/common` 纯 JUnit 单测通过；
  - `hosts/minecraft/targets/forge-1.20.1` 执行 `.\gradlew.bat test build -PicModJar=<主模组jar>` 通过；
  - 检查产出 jar 内包含 `assets/immersive_cinematics_editor/webui/index.html` 且不含旧原生编辑器残留；
  - 实机 Forge 1.20.1 + Oculus + ApricityUI 验证：打开编辑、3D FBO 预览、应用内确认弹窗关闭、2K 1080p 流畅交互全部正常。

### 第 3 波：统一 CI、文档与分支清理
- 合并并更新 `.github/workflows/`，同一 commit 并行跑 `webui` / `desktop` / `mc-forge-1.20.1`；
- 更新根目录 `README.md` 与 `docs/release-runbook.md`；
- 确认稳定后，将默认分支切至 `main`，清理本地历史 `drill/*`、`backup/*` 与旧 `legacy/` 目录（保留归档 tag）。
