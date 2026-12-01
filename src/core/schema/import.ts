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

/** `SchemaExporter.scriptStructure()` 的结构段（含 additive 的 `clip_extensions` / `judgment`）。 */
const SCRIPT_SECTIONS: readonly string[] = ['clips', 'rules', 'rule_bindings', 'paths', 'clip_extensions', 'judgment']

/** 片段注册的 kind / scope 取值（`SchemaExporter.exportClipRegistrations`）。 */
const CLIP_REGISTRATION_KINDS: readonly string[] = ['clip_type', 'extension']
const CLIP_REGISTRATION_SCOPES: readonly string[] = ['ordinary_clip', 'clip_type']
/** 片段 / 判定注册 id：`modid:name`（`TrackRegistry.EXTENSION_ID` / `JudgmentRegistry.ID_PATTERN`）。 */
const REGISTRATION_ID_PATTERN = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/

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

/**
 * 校验一条轨道的片段注册集合（`clipTypes` / `extensions`）：结构、id 与键一致、
 * kind / scope / clipType 一致，`scope=clip_type` 的扩展必须引用本轨已声明的片段类型。
 * 整个集合缺失合法（旧 schema）；存在但畸形直接报错。
 */
function requireClipRegistrations(
  track: JsonRecord,
  trackPath: string,
  container: 'clipTypes' | 'extensions',
  declaredClipTypes?: Set<string>,
): Set<string> {
  const ids = new Set<string>()
  if (!Object.prototype.hasOwnProperty.call(track, container)) {
    return ids
  }
  const registrations = requireRecord(track[container], `${trackPath}.${container}`)
  for (const [id, value] of Object.entries(registrations)) {
    const path = `${trackPath}.${container}.${id}`
    const registration = requireRecord(value, path)
    if (!REGISTRATION_ID_PATTERN.test(id)) {
      invalid(`${path}.id`, '注册 id 必须是 modid:name')
    }
    if (typeof registration.id !== 'string' || registration.id === '') {
      invalid(`${path}.id`, '注册缺少字符串 id')
    }
    if (registration.id !== id) {
      invalid(`${path}.id`, `注册 id 与键不一致（${registration.id}）`)
    }
    if (typeof registration.kind !== 'string' || !CLIP_REGISTRATION_KINDS.includes(registration.kind)) {
      invalid(`${path}.kind`, `非法 kind ${String(registration.kind)}（允许 ${CLIP_REGISTRATION_KINDS.join('/')}）`)
    }
    if (typeof registration.scope !== 'string' || !CLIP_REGISTRATION_SCOPES.includes(registration.scope)) {
      invalid(`${path}.scope`, `非法 scope ${String(registration.scope)}（允许 ${CLIP_REGISTRATION_SCOPES.join('/')}）`)
    }
    if (!Object.prototype.hasOwnProperty.call(registration, 'clipType')) {
      invalid(`${path}.clipType`, '注册缺少 clipType（普通片段用 null）')
    }
    if (registration.clipType !== null && (typeof registration.clipType !== 'string' || registration.clipType === '')) {
      invalid(`${path}.clipType`, 'clipType 必须是字符串或 null')
    }

    if (container === 'clipTypes') {
      if (registration.kind !== 'clip_type') {
        invalid(`${path}.kind`, 'clipTypes 只允许 kind=clip_type')
      }
      if (registration.scope !== 'clip_type') {
        invalid(`${path}.scope`, '片段类型的 scope 必须是 clip_type')
      }
      if (registration.clipType !== id) {
        invalid(`${path}.clipType`, '片段类型的 clipType 必须等于自身 id')
      }
      ids.add(id)
    } else {
      if (declaredClipTypes !== undefined && declaredClipTypes.has(id)) {
        invalid(`${path}.id`, '对象扩展 id 与片段类型 id 重复')
      }
      if (registration.kind !== 'extension') {
        invalid(`${path}.kind`, 'extensions 只允许 kind=extension')
      }
      if (registration.scope === 'ordinary_clip' && registration.clipType !== null) {
        invalid(`${path}.clipType`, 'scope=ordinary_clip 的 clipType 必须为 null')
      }
      if (registration.scope === 'clip_type') {
        if (typeof registration.clipType !== 'string' || registration.clipType === '') {
          invalid(`${path}.clipType`, 'scope=clip_type 需要非空 clipType')
        } else if (declaredClipTypes !== undefined && !declaredClipTypes.has(registration.clipType)) {
          invalid(`${path}.clipType`, `引用未知片段类型 ${registration.clipType}`)
        }
      }
    }

    requireFieldMap(registration.objects, `${path}.objects`)
  }
  return ids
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
    const declaredClipTypes = requireClipRegistrations(trackRecord, trackPath, 'clipTypes')
    requireClipRegistrations(trackRecord, trackPath, 'extensions', declaredClipTypes)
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
  if (Object.prototype.hasOwnProperty.call(triggers, 'judgments')) {
    const judgments = requireRecord(triggers.judgments, 'triggers.judgments')
    for (const [id, params] of Object.entries(judgments)) {
      if (!REGISTRATION_ID_PATTERN.test(id)) {
        invalid(`triggers.judgments.${id}`, '判定 id 必须是 modid:name')
      }
      requireFieldMap(params, `triggers.judgments.${id}`)
    }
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
