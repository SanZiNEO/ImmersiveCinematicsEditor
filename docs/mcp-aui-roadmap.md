# 播放头同步、MCP 与 AUI

## 交付 TODO

- [x] WebUI 播放头同步。提交 `91da3bc`，类型检查通过，`verify:06` 248 项通过。真机补帧待测。
- [x] 记录对象编辑和双宿主协议，定位 Forge 1.20.1 / ApricityUI 1.3.1 与主模组前置。
- [x] 在 `tool/` 交付可独立打包的 MCP，接通 Electron 编辑器并实测打包版。
- [x] 在 `1.20.1` 交付 Forge AUI 附属模组，接通同一个 MCP 并构建安装用 JAR。
- [x] 用真实宿主联调 MCP 局部编辑、修订冲突、校验、保存、重开与游戏播放。
- [ ] 手测人工微调与撤销、连续拖动补帧、捕获画面无编辑器 UI，以及纯发行版 Forge 安装启动。

## 分波与文件边界

| 批次 | 工作范围 | 依赖和验收 |
|---|---|---|
| 1 | WebUI 时间轴、预览控制和需要的传输边界 | 先解决标尺拖动。复用模组的 `editor.seek` 消息与回执。 |
| 2 | WebUI 的 `tool/` MCP 包、Electron 和文档适配器 | 批次 1 合入后开始。MCP 包与 Electron 适配器按协议独立派发。 |
| 2 | 主模组的载体、帧租约入口，与编辑器 `1.20.1` 的 AUI 宿主 | 批次 1 合入后开始。主模组与 AUI 可按约定接口并行，合起来验收第一条真实预览。 |
| 3 | AUI 文档竖切、游戏内输入与 MCP 接入 | AUI 先实现关系图到文档、片段编排和属性编辑的真实入口。编辑器业务集中在 common，加载器负责注册与生命周期。 |
| 4 | 双宿主联调、MCP 包与 AUI JAR | MCP 与两个宿主都具备真实调用入口后进行。基于已可播放脚本执行同一个测试流程。 |

## 第一批播放头契约

- 标尺按下、移动、松手是一个定位手势。界面立即更新本地播放头，游戏在线时限频发送全局秒数。待发目标只保留最新值，松手时发送最终时间并处理回执。
- 正在播放时，拖动开始先进入暂停。松手保持暂停，作者可从新位置主动继续。旧的播放状态回包不能把正在拖动的播放头拉回去。
- 离线仍能移动本地播放头。断线、切换文档和销毁面板清理待发定位，连接恢复后按当前文档重新开始。标记、循环区间与预览范围手势各走现有入口。

## MCP 对象操作草案

模型按需读取目标对象的 schema，以工具参数提交局部修改。第一版覆盖工作区打开或初始化、脚本列表和打开或创建、对象定位、对象 schema 查询、应用一组对象修改及显式保存。举例来说，作者说「给片段 34 的位置 X 在 1.5 秒加一个关键帧」，模型读取该片段的 schema，提交片段 ID、明确的字段路径、片内秒数和值。宿主把请求翻译成现有文档命令，界面通过现有订阅显示改动。

- 以脚本中的片段 ID 寻址，标识按原样保留。重复 ID 返回候选作用域，修改前要求明确轨道或返回的作用域标识。
- 写入携带文档标识和预期修订。每组修改要么整体成功并进入一次撤销，要么完整拒绝并返回字段级问题。应用后留在内存按常规流程保存。
- Electron 和 AUI 使用同一份版本化工具语义。MCP 命令独立启动，显式连接本机指定编辑器实例。宿主执行工作区、schema、文档和保存操作，AI 请求不依赖页面、鼠标和选区。
- 保存只输出模组脚本键。阶段验收用同一用例覆盖两种宿主，再在游戏内加载保存结果确认画面。

### 工具和双宿主接口

| 工具 | 请求与结果 |
|---|---|
| `workspace_open` | 使用编辑器已选项目，或提交游戏目录并显式指定是否初始化。返回工作区标识。 |
| `script_list` | 返回当前工作区脚本相对路径，支持查询与分页。 |
| `script_open` | 打开相对路径，或显式创建新脚本。返回 `documentId` 和 `revision`。 |
| `clip_inspect` | 按真实 `clipId` 查询。返回类型、起点、时长、对象摘要和命中的稳定地址。按时间或轨道过滤时可定位多个候选。 |
| `object_schema` | 用片段地址查询该对象允许的字段，包含字段路径、类型、单位、范围、缺省、枚举、是否允许关键帧。返回 `schemaRevision`。 |
| `object_edit` | 指定 `documentId`、`expectedRevision`、`schemaRevision`、`requestId` 和操作列表。支持标准字段写入、移除显式值，以及按片内时间新增或更新关键帧。返回旧值、新值、修改后的版本和诊断。 |
| `script_save` | 保存指定修订，允许明确的首次保存目标。返回路径、校验结果和外部变更冲突。 |

请求经 MCP stdio 到本机编辑器实例。连接参数来自选中的编辑器实例，用回环地址和每实例会话凭证连接。交互宿主负责串行调度编辑与应用。宿主注册自己拥有的能力，回复包含协议版本和宿主类型。可解析的错误包括工作区未授权、脚本含未保存改动、片段地址有歧义、字段不支持、修订冲突和校验失败。

传输固定为本机 `POST /v1/call`，实例配置使用 `IC_EDITOR_URL` 和 `IC_EDITOR_TOKEN`。超时和断连向调用方说明结果可能未知，重复写请求沿用同一个请求 ID。

- 请求结构为 `{version:1, requestId, method, params}`，正文为 JSON，Authorization 为 Bearer 会话令牌。
- 成功返回 `{version:1, requestId, ok:true, result}`，失败返回 `{version:1, requestId, ok:false, error:{code,message,details?}}`。
- `editor_context` 返回 `host`、`methods`、当前工作区、文档和可用状态。宿主类型用 `electron` 或 `aui`，工具桥按能力显示支持的动作。
- `clip_inspect` 返回候选地址和当前对象值。`object_edit` 的每个操作为 `{kind,fieldPath,value?,atSeconds?}`，`kind` 使用 `setValue`、`unsetValue` 或 `upsertKeyframe`。版本和地址均从宿主查询结果获取。

工具字段 `fieldPath` 使用查询返回的路径分段。`clipId` 是脚本的标识，`clipRef` 是查询返回的文档级地址。工具不能用编辑器内部数组序号猜测位置。`atSeconds` 使用片内秒数。`setValue` 与 `upsertKeyframe` 映射到不同的宿主编辑命令。关键帧冲突依据同一字段和同一时间判定，结果返回实际替换项。

## AUI 依赖与构建

- 用单独 worktree 开发本地分支 `1.20.1`，起点 `52aab14`。首个交付目标沿用项目的 Forge 1.20.1、Java 17、ApricityUI 1.3.1，Fabric 可继续维持加载器骨架。
- 主模组 `188814e` 提供 `EditorHostApi` 的游戏内载体注册与 GPU 帧租约。AUI 联调使用该提交的主模组和编辑器 `1.20.1` 的 `b1afd39`。
- AUI 用 Screen 宿主呈现三面板和底部时间轴，通过游戏线程协调文档与播放。画面由现有游戏捕获链路提供。退出时清理输入和释放帧租约。读取和写入脚本时使用工作区文件接口。
- 本机 1.3.1 源码确认 `ApricityScreen` 和 Java DOM 绑定可用。页面 JS 依赖可选运行时，基础交互使用 Java 绑定。帧源的 OpenGL 纹理租约由 AUI 自定义预览元素消费，普通资源纹理标签使用的是游戏的资源纹理注册表。
- 使用 Java 17 和 `.\gradlew.bat :forge:build --offline -PicModJar=<主模组 Forge JAR 绝对路径>` 得到重映射 JAR。将 `release/forge-1.20.1/` 中的主模组与编辑器 JAR，以及 ApricityUI 1.3.1 的 Forge JAR 放入 Forge 47.4.16 的 `mods/`。进世界后按 `F6` 打开编辑器。
- 启动游戏前设置 `IC_EDITOR_AUTOMATION=1` 可启用 MCP 桥。打开编辑器后，从游戏目录下 `config/immersivecinematics-editor/aui-instance.json` 读取 `url` 和 `token`，分别配置 MCP 客户端的 `IC_EDITOR_URL` 与 `IC_EDITOR_TOKEN`。本地安装包位于 `release/ic-editor-mcp-0.1.0.tgz`。

开发资料见 [AUI 迁移档案](../plan/complete/14/README.md)、[ApricityUI Screen](https://doc.sighs.cc/ApricityUI/guide/apricityscreen) 和 [ApricityUI 二次开发](https://doc.sighs.cc/ApricityUI/guide/secondary-development)。

## 验收记录

- WebUI 带通道回执的拖动回归。覆盖在线暂停定位、限频、松手位置和离线本地拖动。
- 两个宿主使用同一脚本夹具执行 MCP 局部编辑。人工微调、撤销和拖动补帧保留为独立验收项。
- 自动化测试使用隔离工作区，记录实际构建版本和通过的步骤。需要真机观察的项目单列实测结果。
- 2026-12-03，使用 `0f362ba` 的打包桌面版和独立安装的 MCP 包联调。通过 stdio 发现宿主的八个方法，打开隔离工作区中的真实脚本，读取镜头片段 `34` 的 schema。修订冲突会被拒绝，显式保存前磁盘视场角保持 `70`，保存后为 `67`。离线保存返回的校验来源为缓存。
- 同日在 Forge 开发客户端从空 AUI 工作台通过同一套 MCP 检查。片段 `34` 的视场角从 `70` 改为 `67`，主模组校验无错误和警告，显式保存后落盘。按 `Esc` 关闭会移除实例描述文件，按 `F6` 重开后能读到 `67`。模拟 `F6` 关闭工作台未通过，实际按键关闭待复核。游戏内 `F2` 截图保存在 `release/forge-1.20.1/evidence/aui-workbench.png`。
- 主模组重载后，通过文件名播放保存后的脚本。仅保留已保存镜头轨的脚本在游戏中正常开始并结束。七轨夹具也走到播放结束，其中 `minecraft:ambient.cave` 音频轨启动时报路径解析错误。
- `tool/mcp/test/host-check.mjs` 接收已安装的 MCP 入口、宿主实例描述文件、宿主名和隔离工作区路径。夹具文件为 `scripts/mcp-acceptance.json`，其中镜头片段 `34` 的初始 `objects.fov.value` 为 `70`。
