/**
 * 随编辑器版本发布的内置 Schema 目录（`schema_query` 的只读来源）。
 *
 * `schema_query` 面向“尚未打开脚本、也没连游戏”的 AI 脚本编写场景，因此不能读取
 * `CatalogIndex` 的活动目录：Schema 页导入的覆盖目录只是编辑会话状态，不改变
 * 随版本发布的字段事实。这里直接从开发期生成的 `generated/catalog.json` 构建
 * 独立索引，并保留生成物记录的 `sourceCommit`。
 *
 * 生成目录整份深冻结且自检通过，构建一次即可复用；惰性构建避免给不需要
 * `schema_query` 的启动路径增加额外开销。
 */
import type { CatalogIndex } from '../../../core/schema/index.ts'
import { buildCatalog, indexCatalog } from '../../../core/schema/index.ts'
import type { FieldCatalog } from '../../../core/schema/types.ts'

export interface BuiltinSchemaCatalog {
  catalog: FieldCatalog
  index: CatalogIndex
}

let cached: BuiltinSchemaCatalog | undefined

/** 返回随版本发布的内置目录；失败（生成物损坏）由调用方映射为错误回执。 */
export function builtinSchemaCatalog(): BuiltinSchemaCatalog {
  if (cached === undefined) {
    const catalog = buildCatalog()
    cached = { catalog, index: indexCatalog(catalog) }
  }
  return cached
}
