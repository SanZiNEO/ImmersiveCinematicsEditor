/**
 * 显式导入主模组 `SchemaExporter.exportAll()` 的原始六段 JSON。
 *
 * 输入就是 `schema.get` / 导出文件里的六段对象（`meta` / `tracks` / `triggers` /
 * `models` / `curveTypes` / `script_structure`），不是编辑器目录、也不是离线快照。
 * 本模块只做三件事：
 *
 * 1. 校验原始导出的容器形状，缺段或明显畸形直接抛 {@link SchemaImportError}；
 * 2. 复用 `catalogFromSchemaGet` 把六段转成远端目录，并计算 `catalogHash`；
 * 3. 复用 `diffCatalog` 与调用方传入的本地目录逐段对账，返回 `DriftReport`。
 *
 * 原始 `exportAll()` 不携带游戏版本 / 模组版本 / 源码提交；这些来源字段用
 * {@link UNKNOWN_SOURCE} 明确标成「未知」，不伪造版本号或提交哈希。导入失败时本函数
 * 不修改 `localCatalog`，也不触碰任何缓存 / 快照 / `schema.get` 会话状态，调用方可以
 * 保留上一份成功结果与现用本地目录。
 */
import type { DriftReport, FieldCatalog, Segment } from './types.ts'
import type { SnapshotSource } from './snapshots.ts'
import { catalogFromSchemaGet, diffCatalog } from './reconcile.ts'
import { computeCatalogHash, sealCatalog } from './index.ts'

/** 原始导出缺少版本 / 提交时使用的明确占位，不冒充真实来源。 */
export const UNKNOWN_SOURCE = '未知'

/** 六个原始段，顺序与 `reconcile.ts` 一致。 */
const SEGMENTS: readonly Segment[] = [
  'meta',
  'tracks',
  'triggers',
  'models',
  'curveTypes',
  'script_structure',
]

/** `SchemaExporter.scriptStructure()` 的四个结构段。 */
const SCRIPT_SECTIONS: readonly string[] = ['clips', 'rules', 'rule_bindings', 'paths']

/** `SchemaExporter.scriptStructure()` 的三组枚举（`condition_fact_types` 是对象表，单独处理）。 */
const SCRIPT_ENUMS: readonly string[] = ['action_types', 'exit_kinds', 'schedule_kinds']

/** 导入失败时的稳定代码；Electron 侧可把它原样作为 IPC 的 `error` 字符串。 */
export type SchemaImportErrorCode =
  | 'empty-input'
  | 'invalid-json'
  | 'invalid-root'
  | 'missing-segment'
  | 'invalid-segment'

/** 可识别的导入错误；`path` 指向出问题的 JSON 位置（顶层段 / 字段 / 参数）。 */
export class SchemaImportError extends Error {
  readonly code: SchemaImportErrorCode
  readonly path: string

  constructor(code: SchemaImportErrorCode, message: string, path = '') {
    super(message)
    this.name = 'SchemaImportError'
    this.code = code
    this.path = path
  }
}

/** 导入结果：远端目录、与本地目录的对账报告、可写进离线快照的来源元数据。 */
export interface SchemaImportResult {
  catalog: FieldCatalog
  diff: DriftReport
  source: SnapshotSource
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalid(path: string, message: string): never {
  throw new SchemaImportError('invalid-segment', `${path}：${message}`, path)
}

function requireRecord(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) {
    invalid(path, '必须是对象')
  }
  return value
}

function requireStringArray(value: unknown, path: string): void {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    invalid(path, '必须是字符串数组')
  }
}

/** `FieldDef` / `ObjectDef`：必须有字符串 `type`；对象类型可带递归 `fields`。 */
function requireFieldDef(value: unknown, path: string): void {
  const def = requireRecord(value, path)
  if (typeof def.type !== 'string' || def.type === '') {
    invalid(`${path}.type`, '字段定义缺少字符串 type')
  }
  if (def.enumValues !== undefined) {
    requireStringArray(def.enumValues, `${path}.enumValues`)
  }
  if (def.appliesTo !== undefined) {
    requireStringArray(def.appliesTo, `${path}.appliesTo`)
  }
  if (def.fields !== undefined) {
    requireFieldMap(def.fields, `${path}.fields`)
  }
}

/** `Record<key, FieldDef>`。空表合法；非对象 / 非字段定义的条目非法。 */
function requireFieldMap(value: unknown, path: string): void {
  const map = requireRecord(value, path)
  for (const [key, def] of Object.entries(map)) {
    requireFieldDef(def, `${path}.${key}`)
  }
}

/** `PathParamDef`：必须有字符串 `kind`；枚举表若存在必须是字符串数组。 */
function requireCurveParam(value: unknown, path: string): void {
  const param = requireRecord(value, path)
  if (typeof param.kind !== 'string' || param.kind === '') {
    invalid(`${path}.kind`, '曲线参数缺少字符串 kind')
  }
  if (param.enumValues !== undefined) {
    requireStringArray(param.enumValues, `${path}.enumValues`)
  }
}

/**
 * 校验原始六段容器。只检查导出契约里稳定的容器形状，不解释字段语义（字段事实仍由
 * `catalogFromSchemaGet` 转换）；空对象是合法导出，缺段不是。
 */
function validateExport(value: unknown): JsonRecord {
  if (!isRecord(value)) {
    throw new SchemaImportError('invalid-root', '原始 schema 的根必须是对象', '')
  }
  for (const segment of SEGMENTS) {
    if (!Object.prototype.hasOwnProperty.call(value, segment)) {
      throw new SchemaImportError('missing-segment', `原始 schema 缺少 ${segment} 段`, segment)
    }
  }

  requireFieldMap(value.meta, 'meta')

  const tracks = requireRecord(value.tracks, 'tracks')
  for (const [type, track] of Object.entries(tracks)) {
    const trackPath = `tracks.${type}`
    const trackRecord = requireRecord(track, trackPath)
    if (Object.prototype.hasOwnProperty.call(trackRecord, 'playControl')) {
      requireFieldMap(trackRecord.playControl, `${trackPath}.playControl`)
    }
    if (Object.prototype.hasOwnProperty.call(trackRecord, 'objects')) {
      requireFieldMap(trackRecord.objects, `${trackPath}.objects`)
    }
  }

  const triggers = requireRecord(value.triggers, 'triggers')
  if (Object.prototype.hasOwnProperty.call(triggers, 'types')) {
    requireStringArray(triggers.types, 'triggers.types')
  }
  if (Object.prototype.hasOwnProperty.call(triggers, 'conditions')) {
    const conditions = requireRecord(triggers.conditions, 'triggers.conditions')
    for (const [type, group] of Object.entries(conditions)) {
      requireFieldMap(group, `triggers.conditions.${type}`)
    }
  }
  if (Object.prototype.hasOwnProperty.call(triggers, 'triggerFields')) {
    requireFieldMap(triggers.triggerFields, 'triggers.triggerFields')
  }

  const models = requireRecord(value.models, 'models')
  for (const [type, params] of Object.entries(models)) {
    requireFieldMap(params, `models.${type}`)
  }

  const curveTypes = requireRecord(value.curveTypes, 'curveTypes')
  for (const [type, curve] of Object.entries(curveTypes)) {
    const curvePath = `curveTypes.${type}`
    const curveRecord = requireRecord(curve, curvePath)
    if (Object.prototype.hasOwnProperty.call(curveRecord, 'capabilities')) {
      requireStringArray(curveRecord.capabilities, `${curvePath}.capabilities`)
    }
    if (Object.prototype.hasOwnProperty.call(curveRecord, 'params')) {
      const params = requireRecord(curveRecord.params, `${curvePath}.params`)
      for (const [key, param] of Object.entries(params)) {
        requireCurveParam(param, `${curvePath}.params.${key}`)
      }
    }
  }

  const script = requireRecord(value.script_structure, 'script_structure')
  for (const section of SCRIPT_SECTIONS) {
    if (Object.prototype.hasOwnProperty.call(script, section)) {
      requireFieldMap(script[section], `script_structure.${section}`)
    }
  }
  if (Object.prototype.hasOwnProperty.call(script, 'condition_fact_types')) {
    const facts = requireRecord(script.condition_fact_types, 'script_structure.condition_fact_types')
    for (const [name, fields] of Object.entries(facts)) {
      requireFieldMap(fields, `script_structure.condition_fact_types.${name}`)
    }
  }
  for (const name of SCRIPT_ENUMS) {
    if (Object.prototype.hasOwnProperty.call(script, name)) {
      requireStringArray(script[name], `script_structure.${name}`)
    }
  }

  return value
}

/**
 * 导入一份原始 `SchemaExporter.exportAll()` 六段 JSON，并与 `localCatalog` 对账。
 *
 * - 六个顶层段必须都存在；段存在但为空对象是合法数据（对账会给出 `segmentMissing`）。
 * - 明显畸形（根不是对象、段不是对象、`FieldDef` 缺 `type`、曲线参数缺 `kind` 等）抛
 *   {@link SchemaImportError}，不会把残缺输入当成成功导入。
 * - 返回的 `catalog` 是远端目录（已封 hash、深冻结），不是本地目录；`localCatalog` 只读。
 * - `source.capturedAt` 是本次导入时刻；版本 / 提交缺失时用 {@link UNKNOWN_SOURCE}。
 */
export async function importSchemaText(
  text: string,
  localCatalog: FieldCatalog,
): Promise<SchemaImportResult> {
  const normalized = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : ''
  if (normalized.trim() === '') {
    throw new SchemaImportError('empty-input', '导入内容为空', '')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(normalized) as unknown
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new SchemaImportError('invalid-json', `不是合法 JSON：${detail}`, '')
  }

  const root = validateExport(parsed)
  const capturedAt = new Date().toISOString()
  const remote = catalogFromSchemaGet(root, UNKNOWN_SOURCE)
  const catalogHash = await computeCatalogHash(remote)
  const catalog = sealCatalog(remote, catalogHash)
  const source: SnapshotSource = {
    gameVersion: UNKNOWN_SOURCE,
    modVersion: UNKNOWN_SOURCE,
    capturedAt,
    sourceCommit: UNKNOWN_SOURCE,
    catalogHash,
  }
  const diff = diffCatalog(localCatalog, catalog, {
    gameVersion: source.gameVersion,
    modVersion: source.modVersion,
    capturedAt: source.capturedAt,
  })

  return { catalog, diff, source }
}
