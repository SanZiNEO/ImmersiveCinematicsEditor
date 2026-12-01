# Schema 导入夹具

| 文件 | 用途 | 维护方式 |
|---|---|---|
| `remote-export.json` | 代表性原始导出，覆盖嵌套 `fields`、枚举与多种对账差异 | 手工构造，用于边界与负例 |
| `real-export.json` | 模组客户端命令 `/icinematics_export_schema` 的真实产物 | 原样复制，不手改 |

`real-export.json` 来源：ImmersiveCinematics `main`
`e19ae6a963ed9bea6476fb11ac4f59a97fc1025f`，2026-12-01 从 Fabric run 目录
`immersive_cinematics/exports/schema.json` 复制，224398 字节，
SHA-256 `22b8aa857a1857705f0feb3178d88868c67a4a3b805a2ea5de14e8ac56dc97a2`。

刷新真实夹具时同步更新 `src/core/schema/verify-real-export.ts` 里的哈希与代表性计数，
并保持导出物原样；不要为了测试方便补字段或改默认值。
