# Schema 开发流程

编辑器的字段目录不再手工抄写。运行期目录由主模组客户端命令导出的
`SchemaExporter.exportAll()` JSON 生成，提交在 `src/core/schema/generated/catalog.json`。
本文说明如何取得真实导出、重新生成目录、哪些内容仍由本地补充，以及如何跑真实导出回归。

## 1. 从游戏导出

1. 用带编辑器支持的主模组启动 Fabric / Forge 客户端，进入任意世界。
2. 在聊天栏执行客户端命令：

   ```text
   /icinematics_export_schema
   ```

3. 模组把完整 schema 原子写入：

   ```text
   <游戏目录>/immersive_cinematics/exports/schema.json
   ```

开发环境的 Fabric run 目录通常就是：

```text
ImmersiveCinematics/fabric/run/immersive_cinematics/exports/schema.json
```

导出文件有六个顶层段：`meta` / `tracks` / `triggers` / `models` /
`curveTypes` / `script_structure`。它不携带游戏版本、模组版本或源码提交；
这些来源字段由生成器或导入方另行标注，不能从导出内容中猜。

## 2. 生成本地目录

在编辑器仓库执行：

```sh
npm run schema:sync -- "D:/path/to/immersive_cinematics/exports/schema.json" --source-commit <主模组完整 40 位 commit>
```

等价于直接运行
`node --experimental-strip-types scripts/sync-schema-catalog.mjs ...`。

默认输出：

```text
src/core/schema/generated/catalog.json
```

参数：

| 参数 | 说明 |
|---|---|
| `--export <path>` | 导出文件路径；也可作为第一个位置参数，或设 `IC_SCHEMA_EXPORT` |
| `--source-commit <sha>` | 导出对应的主模组提交；不传时从导出文件所在目录的 `git HEAD` 读取，读不到写 `unknown` |
| `--out <path>` | 改输出路径；只用于一次性比对，不作为提交物 |
| `--check` | 只生成到内存并与现有输出逐字节比较，不写文件 |

`--source-commit` 应显式传入。游戏目录通常不是 git 工作区，自动探测会失败；
把提交号写进生成物，才能让 `sourceCommit` 真正可追溯。

生成后提交 `generated/catalog.json`。需要确认生成物没有落后于导出时运行：

```sh
npm run schema:check -- "D:/path/to/immersive_cinematics/exports/schema.json" --source-commit <同一个 commit>
```

`--check` 通过的条件是生成结果与仓库内文件逐字节一致；失败时直接打印第一处差异。

生成链路自身的回归用 `npm run verify:generated`。

## 3. 导出物与本地补充的边界

导出物是字段结构的唯一来源：字段是否存在、类型、缺省值、枚举、范围、依赖、
轨道与触发器注册、片段扩展与判定注册，都以 `schema.json` 为准。

生成器会从 `src/core/schema/catalog/*.ts` 读取导出物没有的编辑期元数据，按字段
`id` 合并：

- `sourceRef`、`doc`、`min` / `max`、`requires`、`appliesTo`、`group`、
  `labelKey`、`unit`、`section`、`nullable`、`mode`、`interp`；
- `screenLayers` 键域；
- 数学模型运行时常量 `domains` / `maxDepth` / `maxNodes` / `fallback`；
- `ScriptParser` 的 parse-only meta 键 `triggers` 与 `trigger_poll_interval`。

因此：

- 新增字段只改主模组并重新导出，不需要在 `catalog/*.ts` 再抄一份声明；
- 导出物里删掉的普通字段与注册项会从生成目录消失；`meta` 只额外追加旧补充目录里的
  parse-only 键（当前为 `triggers` / `trigger_poll_interval`）；
- parse-only meta 与对象容器会在与原始导出对账时显示为本地 `missing`，这是预期差异，
  不是导出丢失；
- `meta.skip_vote_ratio` 的范围由本地补充，导出物本身没有 `min` / `max`，对账会出现
  `rangeChanged`。

不要手改 `generated/catalog.json`。字段事实有问题时改生成规则或主模组，再重新生成。

## 4. 运行期怎么用

`buildCatalog(sourceCommit?)` 复制生成目录，恢复共享的 `playControl` 声明，跑索引与
自检后深冻结。`sourceCommit` 缺省取生成物记录的提交；工作台或自检可传会话标签覆盖它。

工作台的 Schema 页仍然导入“原始六段 JSON”，不是生成目录：

- 选择 `<游戏目录>/immersive_cinematics/exports/schema.json`；
- 导入后与当前活动目录逐字段对账，展示 `DriftReport`；
- 刷新只重读主进程记住的上一次成功选择；
- 读取 / 解析 / 自检失败保留上一份可用目录，不静默替换。

文件导入只接受 `.json`，上限 32 MiB。原始导出没有版本与提交，导入结果把
`gameVersion` / `modVersion` / `sourceCommit` 标为“未知”。

## 5. 真实导出回归

`src/core/schema/fixtures/import/real-export.json` 是从 Fabric run 目录原样复制的真实
导出（主模组 `e19ae6a963ed9bea6476fb11ac4f59a97fc1025f`）。夹具用 SHA-256 钉死，
防止被手工改写成“看起来像”的样本。

运行：

```sh
npm run verify:real-export
```

覆盖：

- 六段容器与代表性事实：七轨（含 `ADJUST`）、28 种触发器、`meta.camera_handoff`、
  EVENT 新命令模型、`clip_extensions` / `judgment`；
- 导入来源标记：无版本 / 提交时全部为“未知”，不得伪造；
- 转换后的远端目录可自检、可建索引；
- 与生成目录对账：导出条目不得出现 `added`、类型 / 缺省 / 范围 / 依赖变更，只允许
  本地补充的 parse-only meta、对象容器与补充范围；
- 叠加、重复导入 hash 稳定、临时快照往返。

刷新夹具时必须同步更新 `src/core/schema/verify-real-export.ts` 里的 `FIXTURE_SHA256`
与代表性计数，并在提交里写明来源主模组 commit。不要把真实导出的绝对路径写进测试；
测试只读仓库内夹具。

## 6. 常见失败

| 现象 | 原因 | 处理 |
|---|---|---|
| 生成器报 `default 与 kind=VECTOR 不匹配` | 导出把 `Vec3` 写成 `"(x, y, z)"` 文本，转换没有还原成 `{x,y,z}` | 修 `catalogFromSchemaGet` 的 VECTOR 归一化，不要改导出物 |
| `--check FAIL：生成物与导出物不一致` | 主模组已变，生成物没更新 | 重新运行同步并提交 `generated/catalog.json` |
| 对账出现本地 `missing` | parse-only meta 或对象容器只存在于本地补充 | 预期差异；不要为了清零伪造导出字段 |
| 导入显示版本 / 提交“未知” | 原始导出不带来源元数据 | 正常；需要精确来源时用 `--source-commit` 生成目录或离线快照 |
| 生成物自检失败 | 导出结构变化，补充目录或索引规则未跟上 | 先修生成规则，再重新生成；不要手改 JSON 绕过自检 |
