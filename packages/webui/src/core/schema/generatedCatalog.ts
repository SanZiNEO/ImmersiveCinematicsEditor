/**
 * 开发期生成目录的合并规则。
 *
 * 输入是 `SchemaExporter.exportAll()` 的六段转换结果；导出物负责字段结构、类型、
 * 缺省值、枚举与范围。导出物不包含的内容由补充目录提供：
 * - `screenLayers`：`ScreenLayer` 枚举，不是 schema 段；
 * - 模型运行时常量：`ValueDomain` / `maxDepth` / `maxNodes` / fallback；
 * - `ScriptParser` 的 parse-only meta 键（`triggers` / `trigger_poll_interval`）；
 * - `sourceRef` / `doc` 等编辑期元数据。
 *
 * 补充目录按字段 id 匹配；导出物新增的字段直接进入结果，缺失的元数据留空后由
 * 生成器补上 `SchemaExporter#exportAll` 来源标记，不阻塞新字段接入。
 */
import type {
  CurveParamEntry,
  FieldCatalog,
  FieldEntry,
  ModelCatalog,
} from './types.ts'

const FALLBACK_SOURCE_REF = 'SchemaExporter#exportAll'

type OverlayKey =
  | 'sourceRef'
  | 'doc'
  | 'min'
  | 'max'
  | 'requires'
  | 'appliesTo'
  | 'group'
  | 'labelKey'
  | 'unit'
  | 'section'
  | 'nullable'
  | 'mode'
  | 'interp'

const OVERLAY_KEYS: readonly OverlayKey[] = [
  'sourceRef',
  'doc',
  'min',
  'max',
  'requires',
  'appliesTo',
  'group',
  'labelKey',
  'unit',
  'section',
  'nullable',
  'mode',
  'interp',
]

function fieldKey(entry: FieldEntry): string {
  return entry.id
}

function curveKey(type: string, param: CurveParamEntry): string {
  return `curve.${type}.${param.key}`
}

/** 收集目录里所有字段与曲线参数的元数据；结构字段不复制。 */
function metadataIndex(catalog: FieldCatalog): Map<string, Partial<FieldEntry>> {
  const index = new Map<string, Partial<FieldEntry>>()
  const add = (entry: FieldEntry): void => {
    const patch: Partial<FieldEntry> = {}
    for (const key of OVERLAY_KEYS) {
      const value = entry[key]
      if (value !== undefined) {
        (patch as Record<string, unknown>)[key] = value
      }
    }
    index.set(fieldKey(entry), patch)
  }
  catalog.meta.forEach(add)
  for (const track of Object.values(catalog.tracks)) {
    track.playControl.forEach(add)
    track.objects.forEach(add)
    for (const registration of Object.values(track.clipTypes ?? {})) {
      registration.objects.forEach(add)
    }
    for (const registration of Object.values(track.extensions ?? {})) {
      registration.objects.forEach(add)
    }
  }
  for (const group of Object.values(catalog.triggers.conditions)) {
    group.forEach(add)
  }
  catalog.triggers.triggerFields.forEach(add)
  for (const judgment of Object.values(catalog.triggers.judgments ?? {})) {
    judgment.args.forEach(add)
  }
  for (const model of Object.values(catalog.models)) {
    model.params.forEach(add)
  }
  for (const section of Object.values(catalog.scriptStructure.sections)) {
    section.forEach(add)
  }
  return index
}

/** 曲线参数没有 id，用 `curve.<type>.<key>` 作稳定键。 */
function curveMetadataIndex(catalog: FieldCatalog): Map<string, Partial<CurveParamEntry>> {
  const index = new Map<string, Partial<CurveParamEntry>>()
  for (const [type, curve] of Object.entries(catalog.curveTypes)) {
    for (const param of curve.params) {
      const patch: Partial<CurveParamEntry> = {}
      for (const key of ['sourceRef', 'doc', 'enumValues'] as const) {
        const value = param[key]
        if (value !== undefined) {
          (patch as Record<string, unknown>)[key] = value
        }
      }
      index.set(curveKey(type, param), patch)
    }
  }
  return index
}

function applyFieldMetadata(
  entry: FieldEntry,
  patches: readonly (Partial<FieldEntry> | undefined)[],
): void {
  for (const patch of patches) {
    if (patch === undefined) {
      continue
    }
    for (const key of OVERLAY_KEYS) {
      const current = entry[key]
      const value = patch[key]
      const missing = key === 'sourceRef'
        ? current === undefined || current === '' || current === FALLBACK_SOURCE_REF
        : key === 'doc'
          ? current === undefined || current === ''
          : current === undefined
      if (missing && value !== undefined) {
        (entry as unknown as Record<string, unknown>)[key] = value
      }
    }
  }
  const supplementDoc = patches[0]?.doc
  if (supplementDoc !== undefined && supplementDoc !== '') {
    entry.doc = supplementDoc
  }
  if (entry.sourceRef === '') {
    entry.sourceRef = FALLBACK_SOURCE_REF
  }
}

function applyCurveMetadata(
  param: CurveParamEntry,
  patches: readonly (Partial<CurveParamEntry> | undefined)[],
): void {
  for (const patch of patches) {
    if (patch === undefined) {
      continue
    }
    for (const key of ['sourceRef', 'doc', 'enumValues'] as const) {
      const current = param[key]
      const value = patch[key]
      const missing = key === 'sourceRef'
        ? current === undefined || current === '' || current === FALLBACK_SOURCE_REF
        : key === 'doc'
          ? current === undefined || current === ''
          : current === undefined
      if (missing && value !== undefined) {
        (param as unknown as Record<string, unknown>)[key] = value
      }
    }
  }
  const supplementDoc = patches[0]?.doc
  if (supplementDoc !== undefined && supplementDoc !== '') {
    param.doc = supplementDoc
  }
  if (param.sourceRef === '') {
    param.sourceRef = FALLBACK_SOURCE_REF
  }
}

function fillModelRuntime(model: ModelCatalog, supplement: ModelCatalog | undefined): void {
  if (supplement === undefined) {
    return
  }
  if (model.domains.length === 0) {
    model.domains = [...supplement.domains]
  }
  if (model.maxDepth === 0) {
    model.maxDepth = supplement.maxDepth
  }
  if (model.maxNodes === 0) {
    model.maxNodes = supplement.maxNodes
  }
  if (model.fallback === '') {
    model.fallback = supplement.fallback
  }
}

/**
 * 合并导出转换结果与补充目录，返回可序列化的完整目录。
 *
 * `previous` 是上一次生成的目录；补充目录没有覆盖到的字段从上次结果继承元数据，
 * 这样手工补过的 `sourceRef` 不会在下一次生成时丢失。
 */
export function mergeGeneratedCatalog(
  base: FieldCatalog,
  supplement: FieldCatalog,
  previous?: FieldCatalog,
): FieldCatalog {
  const catalog = structuredClone(base)
  const supplementFields = metadataIndex(supplement)
  const supplementCurves = curveMetadataIndex(supplement)
  const previousFields = previous === undefined ? new Map() : metadataIndex(previous)
  const previousCurves = previous === undefined ? new Map() : curveMetadataIndex(previous)

  const extraMeta = supplement.meta.filter((entry) => (
    entry.section === 'parse-only'
    && !catalog.meta.some((item) => item.key === entry.key)
  ))
  catalog.meta.push(...structuredClone(extraMeta))
  for (const entry of catalog.meta) {
    applyFieldMetadata(entry, [
      supplementFields.get(fieldKey(entry)),
      previousFields.get(fieldKey(entry)),
    ])
  }

  catalog.screenLayers = structuredClone(supplement.screenLayers)

  const sharedPlayControl = new Map<string, FieldEntry>()
  for (const track of Object.values(catalog.tracks)) {
    track.playControl = track.playControl.map((entry) => {
      const shared = sharedPlayControl.get(entry.key)
      if (shared !== undefined) {
        return shared
      }
      applyFieldMetadata(entry, [
        supplementFields.get(fieldKey(entry)),
        previousFields.get(fieldKey(entry)),
      ])
      sharedPlayControl.set(entry.key, entry)
      return entry
    })
    for (const entry of track.objects) {
      applyFieldMetadata(entry, [
        supplementFields.get(fieldKey(entry)),
        previousFields.get(fieldKey(entry)),
      ])
    }
    for (const registration of [
      ...Object.values(track.clipTypes ?? {}),
      ...Object.values(track.extensions ?? {}),
    ]) {
      for (const entry of registration.objects) {
        applyFieldMetadata(entry, [
          supplementFields.get(fieldKey(entry)),
          previousFields.get(fieldKey(entry)),
        ])
      }
    }
  }

  for (const group of Object.values(catalog.triggers.conditions)) {
    for (const entry of group) {
      applyFieldMetadata(entry, [
        supplementFields.get(fieldKey(entry)),
        previousFields.get(fieldKey(entry)),
      ])
    }
  }
  for (const entry of catalog.triggers.triggerFields) {
    applyFieldMetadata(entry, [
      supplementFields.get(fieldKey(entry)),
      previousFields.get(fieldKey(entry)),
    ])
  }
  for (const judgment of Object.values(catalog.triggers.judgments ?? {})) {
    for (const entry of judgment.args) {
      applyFieldMetadata(entry, [
        supplementFields.get(fieldKey(entry)),
        previousFields.get(fieldKey(entry)),
      ])
    }
  }

  for (const [type, model] of Object.entries(catalog.models)) {
    fillModelRuntime(model, supplement.models[type])
    for (const entry of model.params) {
      applyFieldMetadata(entry, [
        supplementFields.get(fieldKey(entry)),
        previousFields.get(fieldKey(entry)),
      ])
    }
  }

  for (const [type, curve] of Object.entries(catalog.curveTypes)) {
    for (const param of curve.params) {
      applyCurveMetadata(param, [
        supplementCurves.get(curveKey(type, param)),
        previousCurves.get(curveKey(type, param)),
      ])
    }
  }

  for (const section of Object.values(catalog.scriptStructure.sections)) {
    for (const entry of section) {
      applyFieldMetadata(entry, [
        supplementFields.get(fieldKey(entry)),
        previousFields.get(fieldKey(entry)),
      ])
    }
  }

  catalog.catalogHash = ''
  catalog.discovered = { tracks: [], triggers: [] }
  return catalog
}
