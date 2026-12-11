# ic-editor-mcp

`ic-editor-mcp` 是 Immersive Cinematics 编辑器的本机 MCP stdio 客户端。它把 MCP 工具调用转发到已经运行的编辑器宿主，不启动编辑器，也不实现宿主侧的文档、工作区或保存逻辑。

- 传输固定为 `POST /v1/call`，只连接本机 `127.0.0.1`。
- 默认端口为 `47825`（可用 `IC_EDITOR_PORT` 覆盖）；令牌由宿主生成一次并持久保存，跨启动复用；本包只从环境变量读取，不生成、不打印、不落盘。
- 成功时原样返回宿主的 `result`；失败时以 MCP `isError` 返回 `{code, message, details?}`。
- 不执行命令、不访问网页、不读写宿主工作区文件，也不把宿主错误伪造成成功。

## 前置条件

- Node.js `>=20`。
- 一个正在运行、且已经提供本机调用桥的编辑器实例：
  - Electron 编辑器实例：宿主需在本机回环地址上监听 `POST /v1/call`，实现下表中的方法，并在 `editor_context` 中报告 `host: "electron"`。
  - AUI 编辑器实例：协议相同，`editor_context` 报告 `host: "aui"`；依赖游戏内宿主提供同一套方法与能力表。
- 宿主桥、工作区授权和编辑命令是宿主侧交付物。本包不包含、也不承诺当前宿主版本已经具备这些能力；桥未启动或方法未实现时，调用会以连接错误或宿主错误返回。
- `IC_EDITOR_URL`、`IC_EDITOR_TOKEN` 必须来自目标编辑器实例。令牌随编辑器安装持续有效，无需每次启动重配。

### 环境变量

| 变量 | 要求 |
|---|---|
| `IC_EDITOR_URL` | 只允许 `http://` 或 `https://` 加字面量 `127.0.0.1`，端口可省略（如提供必须是数字端口），可选单个结尾 `/`。原始文本不得包含其他路径、查询或片段（包括空的 `?` 或 `#`），也不得内嵌凭据；不会做 DNS 解析，不接受 `localhost`、`127.1`、IPv6 或其他主机名写法。 |
| `IC_EDITOR_TOKEN` | 非空会话令牌，不能包含空白或控制字符，长度不超过 8192 字节。示例中不要填写真实令牌。 |

进程启动时就会校验这两个变量。缺失或不合法时，服务器向 stderr 写入原因并以非零状态退出；MCP 的 stdout 只用于协议消息。

```jsonc
{
  "mcpServers": {
    "ic-editor": {
      "command": "ic-editor-mcp",
      "env": {
        "IC_EDITOR_URL": "http://127.0.0.1:47825",
        "IC_EDITOR_TOKEN": "<由编辑器实例提供的会话令牌>"
      }
    }
  }
}
```

如果不用全局安装，也可以让 MCP 客户端直接运行入口文件：

```jsonc
{
  "command": "node",
  "args": ["<仓库绝对路径>/tool/mcp/index.js"],
  "env": {
    "IC_EDITOR_URL": "http://127.0.0.1:47825",
    "IC_EDITOR_TOKEN": "<由编辑器实例提供的会话令牌>"
  }
}
```

## 打包、安装与测试

在 `tool/mcp` 目录执行：

```bash
npm install
npm test          # node --test test/forward.test.js test/stdio.test.js
npm pack          # 生成 ic-editor-mcp-0.1.0.tgz
```

从仓库根目录执行 install 与 test 时可以使用 `--prefix`：

```bash
npm --prefix tool/mcp install --no-audit --no-fund
npm --prefix tool/mcp test
```

`pack` 必须在 `tool/mcp` 目录内执行。当前 npm 11 会忽略 `pack` 的 `--prefix` 并从当前目录向上找到仓库根 `package.json`，把整个编辑器打成 `immersive-cinematics-editor-*.tgz`，而不是本包；因此不要用 `npm --prefix tool/mcp pack`。只想查看文件清单时用：

```bash
cd tool/mcp
npm pack --dry-run
```

tarball 只包含显式声明的文件：`index.js`、`forward.js`、`README.md`，以及 npm 自动加入的 `package.json`。`node_modules` 和测试文件不进入包。

从本地 tarball 安装：

```bash
npm install -g ./ic-editor-mcp-0.1.0.tgz
# 之后 MCP 配置中的 command 使用 ic-editor-mcp
```

本包当前不以公共 npm 发布物为前提，不要依赖 `npx ic-editor-mcp` 从 registry 拉取。

## 工具

### 桌面版编辑流程

在「MCP 服务器」对话框勾选「启动编辑器时自动启动 MCP」，下次打开桌面版时生效。仍可手动启停。默认端口和令牌在同一用户数据目录下跨启动复用。

1. 用 `script_open` 打开脚本，或从 `editor_context` 获取当前文档的 `documentId`。
2. 用 `script_read` 选择 `timeline`、`meta`、`triggers` 或 `clip`。时间线返回轨道 ID 和片段目标。匿名或重名片段使用回执里的 `clipTarget`。
3. 用 `script_edit` 批量修改轨道、片段、meta 和触发器。可用操作是 `track.add`、`track.update`、`track.remove`、`clip.add`、`clip.update`、`clip.remove`、`meta.set`、`meta.unset`、`trigger.add`、`trigger.update`、`trigger.remove`。创建结果返回新 ID。非空轨道须先清空再删除。
4. 用 `field_schema` 按需查询单个字段，例如 `{"domain":"object","trackType":"CAMERA","field":"yaw"}`。用 `object_edit` 按片段目标批量修改静态值、整组替换关键帧，或用 `patch` 单独增改删关键帧。关键帧的时间从片段起点算起。
5. 用最后一次编辑返回的 `revision` 调用 `script_save`。编辑修改内存中的文档，保存才写入脚本文件。为避免覆盖读取后发生的编辑，可以把读取返回的修订传给写入工具的 `expectedRevision`。

`object_edit` 示例，使用实际文档和片段 ID 替换示例中的值。

```json
{
  "documentId": "intro",
  "clipId": "clip_1",
  "objects": [
    { "path": "position.y", "value": 2 },
    { "path": "yaw", "keyframes": { "mode": "replace", "frames": [{ "time": 0, "value": 0 }, { "time": 5, "value": 90 }] } }
  ]
}
```

`registry_search` 支持按 `kind`、`namespace` 和 `query` 筛选。用 `mode: "namespaces"` 查询命名空间及匹配数量，或直接用 `mode: "ids"` 查询按命名空间分组的短 ID。使用 `limit` 和 `offset` 翻页。`player_state` 从连接的游戏读取玩家维度和脚底坐标，不返回朝向。

`pose_calculate` 接收一组 `operations`，支持 `look_at`（`from`、`to`）、`direction`（`yaw`、`pitch`）及 `offset`（`pose`、`forward`、`right`、`up`）。角度单位为度，偏移使用水平基准轴，向上为世界 +Y。

所有工具参数都由 Zod 严格校验：顶层和嵌套的未知字段会被拒绝，参数序列化后不得超过 1 MiB。校验失败返回 `invalid_params` 及字段级问题，不会发往宿主。

| 工具 | 参数 | 说明 |
|---|---|---|
| `editor_context` | 无 | 返回宿主类型 `electron` \| `aui`、可用方法列表、当前工作区和文档。客户端会校验 `host`、`methods`（只能是本包已知的方法名且不得重复）以及 `workspace` / `document`（必须存在，值为 `null` 或对象）。 |
| `workspace_open` | `directory?`、`create?` | 使用编辑器已选工作区，或打开提交的游戏目录；`create` 表示目录不存在时是否允许初始化。 |
| `script_list` | `query?`、`limit?`、`offset?` | 列出工作区相对路径；`limit` 为不小于 1 的整数，`offset` 为不小于 0 的整数。 |
| `script_open` | `path`、`create?` | 按工作区相对路径打开脚本；`create` 表示文件不存在时显式新建。返回中的 `documentId` 和版本号由宿主给出。 |
| `clip_inspect` | `documentId`，且 `clipId` / `clipRef` 二选一 | 按脚本中字面保存的 `clipId` 查找，或按上次查询返回的文档级 `clipRef` 定位。返回类型、起点、时长、对象摘要和命中的稳定地址；同一字面 ID 有歧义时宿主返回候选地址。 |
| `object_schema` | `documentId`、`clipRef` | 查询该片段允许编辑的字段路径、类型、范围、枚举和关键帧能力，返回 `schemaRevision`。 |
| `schema_query` | `trackType`、`objectName?`、`clipType?`、`extensionId?`、`fieldPath?` | 只读查询随当前编辑器版本发布的内置 Schema 目录；不需要打开文档、脚本或连接游戏。`trackType` 必填；`objectName` 为脚本 `objects` 中的准确对象键，命中单个字段；`clipType` 纳入对应片段类型注册的字段；`fieldPath` 是路径分段数组（与 `object_schema` 一致），`extensionId` 或完整 `fieldPath` 用于不同扩展之间或扩展与内置字段的同名消歧。返回 `source: "builtin"`、`sourceCommit`、`trackType` 与字段列表；单字段查询在同一回执顶层返回该字段。详见下文“内置 Schema 查询”。 |
| `object_edit` | `documentId`、`clipRef`、`expectedRevision`、`schemaRevision`、`operations` | 按期望文档版本提交一组原子修改。字段路径必须来自 `object_schema`；`schemaRevision` 是字符串，不能自行拼造。 |
| `script_save` | `documentId`、`expectedRevision` | 按期望修订保存当前文档。当前参数集不提供单独的首次保存目标参数；首次保存位置由宿主按其工作区规则处理。 |
| `registry_query` | `kind`、`query?`、`limit?` | 只读查询游戏 registry 快照。`kind` 为 `item` / `block` / `entity_type` / `sound` / `biome` / `dimension` / `structure` / `advancement`；`limit` 为 1..100 的整数，默认 20。返回 `{kind, matches}`。 |
| `nearby_entities` | `radius?`、`typeId?`、`query?`、`limit?` | 只读查询玩家附近实体。`radius` 为 1..128 的数，默认 32；`typeId` 是 namespaced id（如 `minecraft:zombie`）；`limit` 为 1..100 的整数，默认 20。返回 `{dimension, origin, matches, truncated}`，每项含 `uuid`、`typeId`、`name`、坐标、`distance` 与命令 `selector`。 |

### 内置 Schema 查询

`schema_query` 读取开发期从主模组导出、随编辑器版本提交的生成目录。它不是 `object_schema` 的替代：

- `object_schema` 查询某个已打开片段在当前活动目录下的可编辑视图，需要 `documentId` 和 `clipRef`。
- `schema_query` 只读查询版本内置目录，可在编辑器已启动、游戏未连接、尚未打开任何脚本时使用。它仍经同一个本机调用桥，因此需要一个运行中的编辑器实例；但不需要文档、片段或工作区。
- 查询来源固定为随版本发布的生成目录，回执中的 `source` 恒为 `"builtin"`，`sourceCommit` 来自该生成物记录的源提交。Schema 页导入的覆盖目录不改变这里的查询来源。
- 字段列表回执形状为 `{source: "builtin", sourceCommit, trackType, fields: [...]}`。每项给出 `fieldPath`（与 `object_schema` / `object_edit` 相同的路径分段）、脚本 `objects` 中的准确对象键 `objectKey`（如 `position.x`）、`type`、`default` / `enum` / `min` / `max`、`requires` / `appliesTo` 等约束和关键帧能力。每项约束只在目录声明时返回，未声明的属性不补造；结构体也只暴露目录已声明的成员，不推断。
- 只给 `trackType`（及可选 `clipType`）返回字段列表，例如 `{"trackType":"CAMERA"}`；用 `objectName`（准确对象键）或 `fieldPath` 收窄到单项，例如 `{"trackType":"CAMERA","fieldPath":["position","x"]}`。省略 `clipType` 表示普通片段；`clipType` 纳入该片段类型注册的字段。
- 不同扩展的字段彼此同名，或扩展字段与内置字段同名时，用 `extensionId` 或完整 `fieldPath` 消歧；仅给 `extensionId` 时过滤该扩展注册的字段。扩展字段的 `fieldPath` 形如 `["extensions", <extensionId>, ...key]`。
- 单字段查询在同一回执顶层返回该字段的信息（包括 `fieldPath` 与 `objectKey`），并按声明提供可复制的示例：
  - `fixedExample`：仅当该字段支持设置固定值（写入 `setValue`），且目录声明了缺省值或该字段是声明枚举时给出；枚举取目录声明的代表值。无缺省值且非枚举的普通字段不伪造值，例如 `AUDIO.sound` 不会给出空串。
  - `keyframesExample`：仅当字段声明支持关键帧时给出；代表值按声明的类型、枚举和范围选择，不要求该字段有缺省值。声明支持关键帧的事件字符串字段同样给出，空串只演示示例格式，例如 `EVENT.command`。
  - `struct` 字段不构造示例；事件字段不提供 `fixedExample`（固定值示例仍需 `setValue`），事件记录在没有可用声明值时也不构造 `keyframesExample`。

固定值示例保持脚本中的单个对象键（`position.x` 的目录缺省值为 `0`）：

```json
{ "objects": { "position.x": { "value": 0 } } }
```

可关键帧的字段同时给出关键帧形状，关键帧数组沿用脚本的 `time` / `value` 表示：

```json
{ "objects": { "position.x": { "keyframes": [{ "time": 0, "value": 0 }] } } }
```

### 编辑操作

`object_edit.operations` 至少一项，每项只能是以下三种形状之一：

```jsonc
{ "kind": "setValue", "fieldPath": ["position", "x"], "value": 12.5 }
{ "kind": "unsetValue", "fieldPath": ["position", "x"] }
{ "kind": "upsertKeyframe", "fieldPath": ["position", "x"], "value": 12.5, "atSeconds": 1.5 }
```

- `fieldPath` 是至少一段的非空字符串数组，必须与 `object_schema` 返回的分段完全一致；不能用编辑器内部数组序号猜位置。
- `setValue` 写入普通字段；`unsetValue` 移除显式值；`upsertKeyframe` 在片内秒数 `atSeconds` 上新增或更新关键帧。
- `value` 可以是字段允许的任意 JSON 值；`atSeconds` 是大于等于 0 的有限数。
- 一组操作按宿主的原子语义整体成功并进入一次撤销，或整体拒绝。客户端不做分步提交，也不会把宿主的部分结果包装成成功。
- 同一个 MCP 进程内，所有宿主调用经同一客户端按到达顺序串行执行（不限于 `object_edit`）；编辑失败会释放队列，不会阻塞后续调用。

## 失败与重试

MCP 工具失败时 `isError: true`，内容为一段 JSON：

```json
{ "code": "revision_conflict", "message": "...", "details": {} }
```

客户端可能产生的主要错误码：

| 错误码 | 含义 |
|---|---|
| `invalid_params` | 工具参数未通过严格校验。 |
| `unknown_tool` | MCP 客户端调用了本包未声明的工具。 |
| `invalid_url` / `invalid_token` / `invalid_options` | 配置或客户端选项不合法。 |
| `invalid_request` | 方法名未知、参数不是 JSON 对象或请求 ID 不合法。 |
| `request_too_large` / `response_too_large` | 请求或响应超过 1 MiB / 4 MiB 限制。 |
| `timeout` | 15 秒内没有收到宿主响应；请求可能已经被应用，结果未知。 |
| `connection_failed` | 无法连接、连接中断或响应未读完；写请求结果可能未知。 |
| `http_error` | 宿主返回非 2xx，且响应不是合法的失败信封。 |
| `protocol_error` | 响应不是合法信封、版本或 `requestId` 不匹配、成功/失败字段不完整，或 `editor_context` 结构不合法。 |

宿主错误（例如工作区未授权、脚本含未保存改动、片段地址有歧义、字段不支持、修订冲突、校验失败）会保留宿主自己的 `code`、`message` 和可选 `details`，客户端不改写为成功。

- 工具调用不做自动重试。每个 MCP 调用生成一个新的信封 `requestId`；该 ID 只在客户端内部用于严格匹配响应，不作为工具参数传给宿主。
- 遇到 `timeout` 或 `connection_failed` 时，先重新读取 `editor_context`、文档版本或片段状态，确认写请求是否已生效，再决定是否重发；不要假定失败即未写入。
- 客户端只校验 `editor_context` 的结构和宿主身份，其他结果按宿主返回原样转发；字段级合法性、字段是否存在和修订是否匹配由宿主裁决。

## clipRef 与修订的生命周期

`clipId` 是脚本里的业务标识，`clipRef` 是宿主为当前文档生成的稳定地址。两者都不是永久主键：

1. `script_open` 得到 `documentId` 与当前文档修订。
2. `clip_inspect` 用字面 `clipId`（或已知 `clipRef`）定位片段，必要时从候选地址中选择。
3. 把返回的 `clipRef` 用于 `object_schema` 和 `object_edit`；`clipRef` 不写入脚本，不应跨文档、跨重开或跨会话复用。
4. 文档编辑、撤销、重新加载或重新打开后，重新查询 `clip_inspect` / `editor_context`，不要继续使用旧地址或旧修订。
5. `object_edit` / `script_save` 的 `expectedRevision` 必须来自宿主当前返回；`schemaRevision` 必须来自 `object_schema`。版本冲突应重新查询，而不是伪造成功或跳过期检查。
6. 同一字面 `clipId` 出现多次时，宿主返回候选作用域；修改前必须明确轨道或使用返回的地址，不能按内部数组位置猜测。

## 协议附录

```http
POST /v1/call
Authorization: Bearer <IC_EDITOR_TOKEN>
Content-Type: application/json

{"version":1,"requestId":"<uuid>","method":"script_list","params":{}}
```

成功与失败响应：

```json
{"version":1,"requestId":"<uuid>","ok":true,"result":{}}
{"version":1,"requestId":"<uuid>","ok":false,"error":{"code":"revision_conflict","message":"...","details":{}}}
```

客户端只接受指向字面量 `127.0.0.1` 的 HTTP(S) 源（可选数字端口和单个结尾 `/`）、固定 `/v1/call`、Bearer 鉴权，不跟随重定向，也不会向其他主机发送令牌。编辑能力由宿主通过 `editor_context.methods` 声明；未声明的方法可能由宿主拒绝，调用前应先读取能力表。
