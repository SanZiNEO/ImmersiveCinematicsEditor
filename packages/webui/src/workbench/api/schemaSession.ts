/**
 * 活动字段目录会话端口（Issue #4）。
 *
 * 外壳 / Schema 页 / 面板只通过这里理解「当前活动目录」与「导入并发布」，
 * 不接触 `DocStore`、`DocIo` 或合成实现。真正的合成 / 校验 / 发布在
 * `workbench/app/schemaSession.ts`，Node 自检可直接导入该模块。
 */
import type { CatalogIndex } from '../../core/schema/index.ts'
import type { SchemaImportResult } from '../../core/schema/import.ts'
import type { FieldCatalog } from '../../core/schema/types.ts'

/** 当前活动目录的可订阅只读视图。 */
export interface CatalogSessionPort {
  /** 稳定身份：始终返回同一 facade，方法委托当前索引。 */
  readonly index: CatalogIndex
  /** 当前生效目录（初始为内置目录）。 */
  readonly fieldCatalog: FieldCatalog
  readonly metaKeys: readonly string[]
  /** 首次成功发布后为 `true`。 */
  readonly active: boolean
  /** 每次成功发布 +1；初始 0。 */
  readonly revision: number
  readonly source: 'builtin' | 'imported'
  readonly remoteHash: string | null
  subscribe(listener: () => void): () => void
}

/** 预备阶段的结果：同步执行、不抛错的目录提交。 */
export interface CatalogPreparation {
  commit(): void
}

/**
 * 目录激活后的消费者（文档 / 图 / 关系写入）；只换目录缓存，不碰文档状态。
 *
 * 两阶段：`prepareCatalog` 用候选目录完成所有可失败计算（派生 issue、结构验证等），
 * 期间不得改动任何活动状态；`applyCatalog` 是提交入口，只执行该预备结果（缺省预备时
 * 直接替换目录事实）。提交同步且不抛错。
 *
 * `publishCatalog` 在所有提交且 facade current / revision 更新后调用，只发通知；
 * 订阅者异常由消费者按诊断约定隔离，不得让已发布的结果回退为失败。
 */
export interface CatalogConsumer {
  prepareCatalog?(catalog: CatalogIndex, metaKeys: readonly string[]): CatalogPreparation
  applyCatalog(catalog: CatalogIndex, metaKeys: readonly string[], preparation?: CatalogPreparation): void
  publishCatalog?(): void
}

/** Schema 页从文件桥拿到的结果；取消 / 读取失败原样保留当前目录。 */
export type SchemaFileResult =
  | { status: 'cancelled' }
  | { status: 'failed'; code: string; message: string }
  | { status: 'text'; path: string | null; text: string }

/** 一次导入 + 发布的结果。只有 `activated` 会改变活动目录与文档缓存。 */
export type SchemaApplyResult =
  | {
    status: 'activated'
    path: string | null
    imported: SchemaImportResult
    /** 合成后的有效目录（已 seal）。 */
    catalog: FieldCatalog
    index: CatalogIndex
    /** 合成有效目录的 hash（会话绑定用）。 */
    hash: string
    /** 导入 wire 自身的 hash（对账报告用，不与有效目录 hash 互换）。 */
    remoteHash: string
    replaced: number
    added: number
    retained: number
  }
  | { status: 'failed'; code: string; message: string; error?: unknown }
  | { status: 'cancelled' }
  | { status: 'busy' }

/** Schema 页 / 命令面使用的导入会话。 */
export interface SchemaSessionPort {
  applyText(text: string, path?: string | null): Promise<SchemaApplyResult>
  applyFile(file: SchemaFileResult): Promise<SchemaApplyResult>
}
