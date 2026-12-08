/**
 * 活动字段目录会话（Issue #4）。
 *
 * 这里只有一条发布路径：Schema 页选中的原始六段 JSON → `importSchemaText` 校验 / 转换 /
 * 与内置目录对账 → `overlayCatalog` 以**内置目录为底**合成有效目录 → 重算 hash / 自检 /
 * 建索引 → 最后才 `activate`。失败、取消、候选无法自检或建索引时，活动目录与
 * `DocumentServiceImpl` 的缓存完全不动。
 *
 * `SchemaCatalogSession` 是稳定 facade：`DocumentServiceImpl`、`CATALOG_SERVICE` 与
 * 面板在启动时拿到它，之后所有查询都委托当前索引，不需要 remove / provide 或重建工作台。
 *
 * 本模块不 import 任何 manifest / `.vue` / DOM，可在 Node `--experimental-strip-types`
 * 下直接导入并驱动真实现。
 */
import type { CatalogIndex } from '../../core/schema/index.ts'
import { computeCatalogHash, indexCatalog, sealCatalog } from '../../core/schema/index.ts'
import { importSchemaText, SchemaImportError } from '../../core/schema/import.ts'
import { overlayCatalog } from '../../core/schema/overlay.ts'
import type {
  ClipRegistrationCatalog,
  CurveCatalog,
  FieldCatalog,
  FieldEntry,
  JudgmentCatalog,
  ModelCatalog,
  Segment,
  TrackCatalog,
} from '../../core/schema/types.ts'
import { validateCatalog } from '../../core/schema/validate.ts'
import { metaKeys } from '../../core/doc/keys.ts'
import type { DiagnosticSink } from '../api/diagnostics.ts'
import type {
  CatalogConsumer,
  CatalogSessionPort,
  SchemaApplyResult,
  SchemaFileResult,
  SchemaSessionPort,
} from '../api/schemaSession.ts'

interface ActiveCatalog {
  fieldCatalog: FieldCatalog
  index: CatalogIndex
  metaKeys: readonly string[]
  source: 'builtin' | 'imported'
  path: string | null
  remoteHash: string | null
  activatedAt: string | null
}

/**
 * 稳定的活动目录 facade。
 *
 * 所有 `CatalogIndex` 方法都委托当前索引；`index` 返回 `this`，所以构造
 * `DocumentServiceImpl` 时注入一次即可，后续激活不会产生第二份索引或让面板持有旧对象。
 */
export class SchemaCatalogSession implements CatalogIndex, CatalogSessionPort {
  private current: ActiveCatalog
  private revisionNumber = 0
  private readonly listeners = new Set<() => void>()
  private readonly diagnostics: DiagnosticSink | undefined

  constructor(baseline: FieldCatalog, diagnostics?: DiagnosticSink) {
    this.diagnostics = diagnostics
    const index = indexCatalog(baseline)
    this.current = {
      fieldCatalog: baseline,
      index,
      metaKeys: metaKeys(index),
      source: 'builtin',
      path: null,
      remoteHash: null,
      activatedAt: null,
    }
  }

  get index(): CatalogIndex {
    return this
  }

  get fieldCatalog(): FieldCatalog {
    return this.current.fieldCatalog
  }

  get metaKeys(): readonly string[] {
    return this.current.metaKeys
  }

  get active(): boolean {
    return this.current.source === 'imported'
  }

  get revision(): number {
    return this.revisionNumber
  }

  get source(): 'builtin' | 'imported' {
    return this.current.source
  }

  get remoteHash(): string | null {
    return this.current.remoteHash
  }

  get path(): string | null {
    return this.current.path
  }

  get activatedAt(): string | null {
    return this.current.activatedAt
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 只由 `SchemaSession` 在全部校验通过后调用；不自行校验输入。
   *
   * current / revision 先一次性替换，再通知订阅者（post-commit）；单个订阅者抛错
   * 只记诊断，不阻断后续订阅者，也不把已发布结果回退为失败。
   */
  activate(next: {
    fieldCatalog: FieldCatalog
    index: CatalogIndex
    metaKeys: readonly string[]
    path: string | null
    remoteHash: string
    activatedAt: string
  }): void {
    const listeners = [...this.listeners]
    this.current = {
      fieldCatalog: next.fieldCatalog,
      index: next.index,
      metaKeys: next.metaKeys,
      source: 'imported',
      path: next.path,
      remoteHash: next.remoteHash,
      activatedAt: next.activatedAt,
    }
    this.revisionNumber += 1
    for (const listener of listeners) {
      try {
        listener()
      } catch (error) {
        this.diagnostics?.report({
          severity: 'warning',
          source: 'panel',
          message: '目录订阅刷新失败',
          detail: messageOf(error),
        })
      }
    }
  }

  // ── CatalogIndex：全部委托当前索引 ───────────────────────────

  meta(key: string): FieldEntry | undefined {
    return this.current.index.meta(key)
  }

  track(type: string): TrackCatalog | undefined {
    return this.current.index.track(type)
  }

  playControl(type: string, key: string): FieldEntry | undefined {
    return this.current.index.playControl(type, key)
  }

  objectDef(type: string, path: string): FieldEntry | undefined {
    return this.current.index.objectDef(type, path)
  }

  paths(type: string): string[] {
    return this.current.index.paths(type)
  }

  sectionGroups(type: string): Record<string, string[]> {
    return this.current.index.sectionGroups(type)
  }

  availability(
    type: string,
    path: string,
    values: Record<string, unknown>,
  ): { available: boolean; reason?: string } {
    return this.current.index.availability(type, path, values)
  }

  trigger(type: string): FieldEntry[] | undefined {
    return this.current.index.trigger(type)
  }

  triggerField(key: string): FieldEntry | undefined {
    return this.current.index.triggerField(key)
  }

  clipTypes(type: string): readonly ClipRegistrationCatalog[] {
    return this.current.index.clipTypes(type)
  }

  clipType(type: string, id: string): ClipRegistrationCatalog | undefined {
    return this.current.index.clipType(type, id)
  }

  extensions(type: string): readonly ClipRegistrationCatalog[] {
    return this.current.index.extensions(type)
  }

  extension(type: string, id: string): ClipRegistrationCatalog | undefined {
    return this.current.index.extension(type, id)
  }

  clipObjectDef(type: string, registrationId: string, path: string): FieldEntry | undefined {
    return this.current.index.clipObjectDef(type, registrationId, path)
  }

  judgments(): readonly JudgmentCatalog[] {
    return this.current.index.judgments()
  }

  judgment(id: string): JudgmentCatalog | undefined {
    return this.current.index.judgment(id)
  }

  judgmentArg(id: string, path: string): FieldEntry | undefined {
    return this.current.index.judgmentArg(id, path)
  }

  model(type: string): ModelCatalog | undefined {
    return this.current.index.model(type)
  }

  curveType(type: string): CurveCatalog | undefined {
    return this.current.index.curveType(type)
  }

  scriptSection(section: string): FieldEntry[] | undefined {
    return this.current.index.scriptSection(section)
  }

  scriptEnum(name: string): string[] | undefined {
    return this.current.index.scriptEnum(name)
  }

  search(query: { segment?: Segment; scope?: string; key?: string }): FieldEntry[] {
    return this.current.index.search(query)
  }
}

/** 发布会话依赖。图 / 关系写入可缺省（Node 自检只构造文档服务时）。 */
export interface SchemaSessionOptions {
  baseline: FieldCatalog
  catalog: SchemaCatalogSession
  documents: CatalogConsumer
  graph?: CatalogConsumer
  mutations?: CatalogConsumer
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function codeOf(error: unknown): string {
  return error instanceof SchemaImportError ? error.code : 'activation-failed'
}

/**
 * 导入 + 发布。只有 `activate` 之前的全部步骤成功才改变活动目录；
 * 任何失败 / 取消 / 并发调用都保持当前目录与文档缓存。
 */
export class SchemaSession implements SchemaSessionPort {
  private readonly baseline: FieldCatalog
  private readonly catalog: SchemaCatalogSession
  private readonly documents: CatalogConsumer
  private readonly graph: CatalogConsumer | undefined
  private readonly mutations: CatalogConsumer | undefined
  private busy = false

  constructor(options: SchemaSessionOptions) {
    this.baseline = options.baseline
    this.catalog = options.catalog
    this.documents = options.documents
    this.graph = options.graph
    this.mutations = options.mutations
  }

  async applyFile(file: SchemaFileResult): Promise<SchemaApplyResult> {
    if (file.status === 'cancelled') {
      return { status: 'cancelled' }
    }
    if (file.status === 'failed') {
      return { status: 'failed', code: file.code, message: file.message }
    }
    return this.applyText(file.text, file.path)
  }

  async applyText(text: string, path: string | null = null): Promise<SchemaApplyResult> {
    if (this.busy) {
      return { status: 'busy' }
    }
    this.busy = true
    try {
      const imported = await importSchemaText(text, this.baseline)
      const overlay = overlayCatalog(this.baseline, imported.catalog)
      const hash = await computeCatalogHash(overlay.catalog)
      const catalog = sealCatalog(overlay.catalog, hash)

      const issues = validateCatalog(catalog)
      if (issues.length > 0) {
        return {
          status: 'failed',
          code: 'invalid-index',
          message: issues.join('；'),
        }
      }

      let index: CatalogIndex
      try {
        index = indexCatalog(catalog)
      } catch (error) {
        return {
          status: 'failed',
          code: 'invalid-index',
          message: messageOf(error),
          error,
        }
      }
      const keys = metaKeys(index)

      // 预备：所有消费者先用候选目录完成可失败计算（派生 issue / 结构验证等），
      // 期间不改任何活动状态；任一失败都在提交前返回，当前目录与缓存原样保留。
      const consumers = [this.documents, this.graph, this.mutations]
        .filter((consumer): consumer is CatalogConsumer => consumer !== undefined)
      const preparations = consumers.map((consumer) =>
        consumer.prepareCatalog === undefined
          ? undefined
          : consumer.prepareCatalog(index, keys))

      // 提交：同步、不抛错；文档 / 图 / 关系写入一起换目录事实。
      for (const [position, consumer] of consumers.entries()) {
        consumer.applyCatalog(index, keys, preparations[position])
      }

      // 最后一次性发布 facade current / revision。
      this.catalog.activate({
        fieldCatalog: catalog,
        index,
        metaKeys: keys,
        path,
        remoteHash: imported.catalog.catalogHash,
        activatedAt: new Date().toISOString(),
      })

      // 通知是 post-commit：订阅者读到的目录、文档与图版本互相一致；
      // 消费者内部逐个隔离订阅者异常，这里再兜底，避免已发布结果被改写成 failed。
      for (const consumer of consumers) {
        try {
          consumer.publishCatalog?.()
        } catch {
          // 发布后通知失败不改变已提交结果。
        }
      }

      return {
        status: 'activated',
        path,
        imported,
        catalog,
        index,
        hash,
        remoteHash: imported.catalog.catalogHash,
        replaced: overlay.replaced,
        added: overlay.added,
        retained: overlay.retained,
      }
    } catch (error) {
      return {
        status: 'failed',
        code: codeOf(error),
        message: messageOf(error),
        error,
      }
    } finally {
      this.busy = false
    }
  }

}
