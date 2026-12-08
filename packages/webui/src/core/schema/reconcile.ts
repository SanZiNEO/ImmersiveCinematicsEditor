/**
 * 对账：把 `schema.get` 响应（`SchemaExporter.exportAll()` 的形状）转成目录，再与本地目录逐段比对。
 *
 * 远端条目没有源码锚点，`sourceRef` 一律为空字符串；远端 `FieldDef` 不导出取值区间与依赖，
 * 所以 `rangeChanged` / `dependencyChanged` 只在本地确有而远端缺失（或反）时才出现。
 *
 * `catalogFromSchemaGet` 对未知 / 缺失键宽容：取不到就当空，类型不对就当空，不抛错。
 */
import type {
  ClipRegistrationCatalog,
  CurveCapability,
  CurveCatalog,
  CurveParamEntry,
  JudgmentCatalog,
  DriftEntry,
  DriftKind,
  DriftReport,
  FieldCatalog,
  FieldEntry,
  ModelCatalog,
  ScriptStructureCatalog,
  Segment,
  TrackCatalog,
  TriggerCatalog,
} from './types.ts'

export interface DriftMeta {
  gameVersion: string
  modVersion: string
  capturedAt: string
}

/**
 * `catalogFromSchemaGet` 的转换选项。
 *
 * 缺省行为保持对账语义不变：`script_structure` 中带 `fields` 的对象容器被展开，
 * 只有叶子字段进入目录。开发期生成目录时传 `keepObjectContainers: true`，
 * 让 `clips.exit` / `rules.policy` 这类容器也保留为可编辑条目。
 */
export interface SchemaGetOptions {
  keepObjectContainers?: boolean
}

type JsonRecord = Record<string, unknown>

/** 对账的段处理顺序：覆盖全部 `Segment`，逐段独立比对。 */
const SEGMENT_ORDER: Segment[] = ['meta', 'tracks', 'triggers', 'models', 'curveTypes', 'script_structure']

function asObject(value: unknown): JsonRecord | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  return value as JsonRecord
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      return undefined
    }
    out.push(item)
  }
  return out
}

/** `default` 是 `null` / 缺失时视为「无缺省值」。 */
function defaultState(def: JsonRecord): { value: unknown; has: boolean } {
  if (!('default' in def) || def.default === null || def.default === undefined) {
    return { value: null, has: false }
  }
  return { value: def.default, has: true }
}

/**
 * 曲线 `VECTOR` 缺省值在 wire 上是 `Vec3.toString()` 的 `"(x, y, z)"` 文本，
 * 目录类型要求 `{ x, y, z }`。解析失败时原样返回，让 `validateCatalog` 继续报错，
 * 不把无法识别的值静默转换成缺省向量。
 */
function vectorDefault(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as JsonRecord
    const x = asNumber(record.x)
    const y = asNumber(record.y)
    const z = asNumber(record.z)
    return x !== undefined && y !== undefined && z !== undefined ? { x, y, z } : value
  }
  if (typeof value !== 'string') {
    return value
  }
  const match = /^\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)$/.exec(value.trim())
  if (match === null) {
    return value
  }
  const [x, y, z] = match.slice(1).map(Number)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return value
  }
  return { x, y, z }
}

/** `FieldDef` → `FieldEntry`；`id` 由调用方按段规则拼。 */
function entryFromFieldDef(
  segment: Segment,
  scope: string[],
  id: string,
  key: string,
  def: JsonRecord,
  withDoc: boolean,
): FieldEntry {
  const state = defaultState(def)
  const entry: FieldEntry = {
    id,
    segment,
    scope,
    key,
    type: (asString(def.type) ?? 'string') as FieldEntry['type'],
    default: state.value,
    hasDefault: state.has,
    required: def.required === true,
    sourceRef: '',
  }
  const enumValues = asStringArray(def.enumValues)
  if (enumValues !== undefined && enumValues.length > 0) {
    entry.enumValues = enumValues
  }
  const section = asString(def.section)
  if (section !== undefined && section !== '') {
    entry.section = section
  }
  if (withDoc) {
    const doc = asString(def.doc)
    if (doc !== undefined && doc !== '') {
      entry.doc = doc
    }
  }
  return entry
}

/** `ObjectDef` → `FieldEntry`；`id` 由段前缀 + 注册作用域 + 路径拼成。 */
function objectEntryFromDef(
  segment: Segment,
  scope: string[],
  idPrefix: string,
  key: string,
  def: JsonRecord,
): FieldEntry {
  const path = asString(def.path) ?? key
  const state = defaultState(def)
  const entry: FieldEntry = {
    id: `${idPrefix}${path}`,
    segment,
    scope,
    key: path,
    type: (asString(def.type) ?? 'float') as FieldEntry['type'],
    default: state.value,
    hasDefault: state.has,
    required: def.required === true,
    sourceRef: '',
  }
  const mode = asString(def.mode)
  if (mode !== undefined) {
    entry.mode = mode as FieldEntry['mode']
  }
  const interp = asString(def.interp)
  if (interp !== undefined) {
    entry.interp = interp as FieldEntry['interp']
  }
  const enumValues = asStringArray(def.enumValues)
  if (enumValues !== undefined && enumValues.length > 0) {
    entry.enumValues = enumValues
  }
  if (def.nullable === true) {
    entry.nullable = true
  }
  const min = asNumber(def.min)
  if (min !== undefined) {
    entry.min = min
  }
  const max = asNumber(def.max)
  if (max !== undefined) {
    entry.max = max
  }
  const requires = asString(def.requires)
  if (requires !== undefined) {
    entry.requires = requires
  }
  const appliesTo = asStringArray(def.appliesTo)
  if (appliesTo !== undefined && appliesTo.length > 0) {
    entry.appliesTo = appliesTo
  }
  const section = asString(def.section)
  if (section !== undefined) {
    entry.section = section
  }
  const group = asString(def.group)
  if (group !== undefined) {
    entry.group = group
  }
  const labelKey = asString(def.labelKey)
  if (labelKey !== undefined) {
    entry.labelKey = labelKey
  }
  const unit = asString(def.unit)
  if (unit !== undefined) {
    entry.unit = unit
  }
  return entry
}

/** 内置轨道 `objects` 的 `ObjectDef` → `FieldEntry`。 */
function trackObjectEntryFromDef(type: string, key: string, def: JsonRecord): FieldEntry {
  return objectEntryFromDef('tracks', [type], `track.${type}.object.`, key, def)
}

type ClipRegistrationContainer = 'clipTypes' | 'extensions'

/**
 * 片段注册（additive）→ 目录条目。缺键按 kind 推断；未知 kind/scope 原样保留（交给校验诊断），
 * 不在这里删除注册。
 */
function clipRegistrationFromDef(
  track: string,
  container: ClipRegistrationContainer,
  id: string,
  value: unknown,
): ClipRegistrationCatalog {
  const def = asObject(value) ?? {}
  const objects: FieldEntry[] = []
  const objectsRecord = asObject(def.objects)
  if (objectsRecord !== undefined) {
    const prefix = `track.${track}.${container === 'clipTypes' ? 'clipType' : 'extension'}.${id}.`
    for (const [key, objectDef] of Object.entries(objectsRecord)) {
      const objectRecord = asObject(objectDef)
      if (objectRecord === undefined) {
        continue
      }
      objects.push(objectEntryFromDef('tracks', [track, id], prefix, key, objectRecord))
    }
  }
  const defaultKind = container === 'clipTypes' ? 'clip_type' : 'extension'
  const defaultScope = container === 'clipTypes' ? 'clip_type' : 'ordinary_clip'
  return {
    id: asString(def.id) ?? id,
    kind: (asString(def.kind) ?? defaultKind) as ClipRegistrationCatalog['kind'],
    scope: (asString(def.scope) ?? defaultScope) as ClipRegistrationCatalog['scope'],
    clipType: 'clipType' in def
      ? (asString(def.clipType) ?? null)
      : (container === 'clipTypes' ? id : null),
    objects,
  }
}

/** 判定注册（`triggers.judgments.<id>` 的 `ObjectDef` 表）→ 目录条目。 */
function judgmentFromDef(id: string, value: unknown): JudgmentCatalog {
  const def = asObject(value)
  const args: FieldEntry[] = []
  if (def !== undefined) {
    for (const [key, argDef] of Object.entries(def)) {
      const argRecord = asObject(argDef)
      if (argRecord === undefined) {
        continue
      }
      args.push(objectEntryFromDef('triggers', [id], `trigger.judgment.${id}.`, key, argRecord))
    }
  }
  return { id, args }
}

function metaFromSchemaGet(value: unknown): FieldEntry[] {
  const record = asObject(value)
  if (record === undefined) {
    return []
  }
  const entries: FieldEntry[] = []
  for (const [key, def] of Object.entries(record)) {
    const defRecord = asObject(def)
    if (defRecord === undefined) {
      continue
    }
    entries.push(entryFromFieldDef('meta', [], `meta.${key}`, key, defRecord, false))
  }
  return entries
}

function tracksFromSchemaGet(value: unknown): Record<string, TrackCatalog> {
  const tracks: Record<string, TrackCatalog> = {}
  const record = asObject(value)
  if (record === undefined) {
    return tracks
  }
  // playControl 是七轨共用的同一份声明（`TrackSchemas.PLAY_CONTROL`）：键相同就复用同一
  // `FieldEntry`，否则远端多轨目录会因 `track.playControl.<key>` 重复 id 无法建索引/自检。
  const sharedPlayControl = new Map<string, FieldEntry>()
  for (const [type, track] of Object.entries(record)) {
    const trackRecord = asObject(track)
    if (trackRecord === undefined) {
      continue
    }
    const playControl: FieldEntry[] = []
    const playRecord = asObject(trackRecord.playControl)
    if (playRecord !== undefined) {
      for (const [key, def] of Object.entries(playRecord)) {
        const defRecord = asObject(def)
        if (defRecord === undefined) {
          continue
        }
        const shared = sharedPlayControl.get(key)
          ?? entryFromFieldDef('tracks', [], `track.playControl.${key}`, key, defRecord, false)
        sharedPlayControl.set(key, shared)
        playControl.push(shared)
      }
    }
    const objects: FieldEntry[] = []
    const objectsRecord = asObject(trackRecord.objects)
    if (objectsRecord !== undefined) {
      for (const [key, def] of Object.entries(objectsRecord)) {
        const defRecord = asObject(def)
        if (defRecord === undefined) {
          continue
        }
        objects.push(trackObjectEntryFromDef(type, key, defRecord))
      }
    }
    const clipTypes: Record<string, ClipRegistrationCatalog> = {}
    const clipTypesRecord = asObject(trackRecord.clipTypes)
    if (clipTypesRecord !== undefined) {
      for (const [id, def] of Object.entries(clipTypesRecord)) {
        clipTypes[id] = clipRegistrationFromDef(type, 'clipTypes', id, def)
      }
    }
    const extensions: Record<string, ClipRegistrationCatalog> = {}
    const extensionsRecord = asObject(trackRecord.extensions)
    if (extensionsRecord !== undefined) {
      for (const [id, def] of Object.entries(extensionsRecord)) {
        extensions[id] = clipRegistrationFromDef(type, 'extensions', id, def)
      }
    }
    tracks[type] = { playControl, objects, clipTypes, extensions }
  }
  return tracks
}

function triggersFromSchemaGet(value: unknown): TriggerCatalog {
  const record = asObject(value)
  const conditions: Record<string, FieldEntry[]> = {}
  const conditionsRecord = asObject(record?.conditions)
  if (conditionsRecord !== undefined) {
    for (const [type, group] of Object.entries(conditionsRecord)) {
      const groupRecord = asObject(group)
      if (groupRecord === undefined) {
        continue
      }
      const entries: FieldEntry[] = []
      for (const [key, def] of Object.entries(groupRecord)) {
        const defRecord = asObject(def)
        if (defRecord === undefined) {
          continue
        }
        entries.push(
          entryFromFieldDef('triggers', [type], `trigger.${type}.condition.${key}`, key, defRecord, false),
        )
      }
      conditions[type] = entries
    }
  }
  const triggerFields: FieldEntry[] = []
  const fieldsRecord = asObject(record?.triggerFields)
  if (fieldsRecord !== undefined) {
    for (const [key, def] of Object.entries(fieldsRecord)) {
      const defRecord = asObject(def)
      if (defRecord === undefined) {
        continue
      }
      triggerFields.push(entryFromFieldDef('triggers', [], `trigger.${key}`, key, defRecord, false))
    }
  }
  const judgments: Record<string, JudgmentCatalog> = {}
  const judgmentsRecord = asObject(record?.judgments)
  if (judgmentsRecord !== undefined) {
    for (const [id, params] of Object.entries(judgmentsRecord)) {
      judgments[id] = judgmentFromDef(id, params)
    }
  }
  const types = asStringArray(record?.types) ?? Object.keys(conditions)
  return { types, conditions, triggerFields, judgments }
}

function modelsFromSchemaGet(value: unknown): Record<string, ModelCatalog> {
  const models: Record<string, ModelCatalog> = {}
  const record = asObject(value)
  if (record === undefined) {
    return models
  }
  for (const [type, params] of Object.entries(record)) {
    const paramsRecord = asObject(params)
    const list: FieldEntry[] = []
    if (paramsRecord !== undefined) {
      for (const [key, def] of Object.entries(paramsRecord)) {
        const defRecord = asObject(def)
        if (defRecord === undefined) {
          continue
        }
        list.push(entryFromFieldDef('models', [type], `model.${type}.${key}`, key, defRecord, false))
      }
    }
    models[type] = { params: list, domains: [], maxDepth: 0, maxNodes: 0, fallback: '' }
  }
  return models
}

function curveTypesFromSchemaGet(value: unknown): Record<string, CurveCatalog> {
  const curveTypes: Record<string, CurveCatalog> = {}
  const record = asObject(value)
  if (record === undefined) {
    return curveTypes
  }
  for (const [type, curve] of Object.entries(record)) {
    const curveRecord = asObject(curve)
    const params: CurveParamEntry[] = []
    const paramsRecord = asObject(curveRecord?.params)
    if (paramsRecord !== undefined) {
      for (const [key, def] of Object.entries(paramsRecord)) {
        const defRecord = asObject(def)
        if (defRecord === undefined) {
          continue
        }
        const state = defaultState(defRecord)
        const kind = (asString(defRecord.kind) ?? 'NUMBER') as CurveParamEntry['kind']
        const param: CurveParamEntry = {
          key,
          kind,
          default: kind === 'VECTOR' ? vectorDefault(state.value) : state.value,
          hasDefault: state.has,
          required: defRecord.required === true,
          sourceRef: '',
        }
        const enumValues = asStringArray(defRecord.enumValues)
        if (enumValues !== undefined && enumValues.length > 0) {
          param.enumValues = enumValues
        }
        const doc = asString(defRecord.doc)
        if (doc !== undefined && doc !== '') {
          param.doc = doc
        }
        params.push(param)
      }
    }
    const capabilities = (asStringArray(curveRecord?.capabilities) ?? []) as CurveCapability[]
    curveTypes[type] = { capabilities, params }
  }
  return curveTypes
}

function scriptStructureFromSchemaGet(value: unknown, keepObjectContainers: boolean): ScriptStructureCatalog {
  const sections: Record<string, FieldEntry[]> = {}
  const enums: Record<string, string[]> = {}
  const record = asObject(value)
  if (record === undefined) {
    return { sections, enums }
  }

  const collect = (section: string, fields: JsonRecord): void => {
    for (const [key, def] of Object.entries(fields)) {
      const defRecord = asObject(def)
      if (defRecord === undefined) {
        continue
      }
      const nested = asObject(defRecord.fields)
      if (asString(defRecord.type) === 'object' && nested !== undefined) {
        if (keepObjectContainers) {
          const list = sections[section] ?? []
          list.push(
            entryFromFieldDef('script_structure', [section], `script.${section}.${key}`, key, defRecord, true),
          )
          sections[section] = list
        }
        collect(`${section}.${key}`, nested)
        continue
      }
      const list = sections[section] ?? []
      list.push(
        entryFromFieldDef('script_structure', [section], `script.${section}.${key}`, key, defRecord, true),
      )
      sections[section] = list
    }
  }

  // 段名不写死：导出新增对象段时直接进入 sections，新增字符串数组时进入 enums。
  // `condition_fact_types` 是「事实类型 → 字段表」，单独展开，不当作普通段。
  for (const [name, value] of Object.entries(record)) {
    if (name === 'condition_fact_types') {
      continue
    }
    const sectionRecord = asObject(value)
    if (sectionRecord !== undefined) {
      collect(name, sectionRecord)
      continue
    }
    const enumValues = asStringArray(value)
    if (enumValues !== undefined) {
      enums[name] = enumValues
    }
  }

  const factTypes = asObject(record.condition_fact_types)
  if (factTypes !== undefined) {
    for (const [name, fields] of Object.entries(factTypes)) {
      const fieldsRecord = asObject(fields)
      if (fieldsRecord !== undefined) {
        collect(`condition_fact_types.${name}`, fieldsRecord)
      }
    }
  }

  if (factTypes !== undefined) {
    enums.condition_fact_types = Object.keys(factTypes)
  }

  return { sections, enums }
}

/** `schema.get` 响应 → 目录。缺失的段/键留空；`sourceRef` 为空字符串（远端没有源码锚点）。 */
export function catalogFromSchemaGet(
  response: unknown,
  sourceCommit: string,
  options: SchemaGetOptions = {},
): FieldCatalog {
  const root = asObject(response)
  return {
    catalogHash: '',
    sourceCommit,
    meta: metaFromSchemaGet(root?.meta),
    screenLayers: { fixed: [], spaces: {}, valueType: 'bool', dynamic: true },
    tracks: tracksFromSchemaGet(root?.tracks),
    triggers: triggersFromSchemaGet(root?.triggers),
    models: modelsFromSchemaGet(root?.models),
    curveTypes: curveTypesFromSchemaGet(root?.curveTypes),
    scriptStructure: scriptStructureFromSchemaGet(root?.script_structure, options.keepObjectContainers === true),
    discovered: { tracks: [], triggers: [] },
  }
}

/**
 * 对账用的段内条目；`scope` 让同 key 的 playControl / 触发器条件按作用域区分。
 *
 * `registration` / `judgment` 是整条注册的标记条目：注册消失/新增时用它保留完整原数据，
 * 注册内部的对象仍按字段条目逐条对账。
 */
interface SegmentEntry {
  segment: Segment
  scope: string[]
  key: string
  entry: FieldEntry | CurveParamEntry
  registration?: ClipRegistrationCatalog
  judgment?: JudgmentCatalog
}

/** 整条片段注册的标记条目；`key` = 注册 id，`scope` = [轨道类型]。 */
function registrationMarker(trackType: string, registration: ClipRegistrationCatalog): SegmentEntry {
  const prefix = registration.kind === 'clip_type' ? 'clipType' : 'extension'
  return {
    segment: 'tracks',
    scope: [trackType],
    key: registration.id,
    entry: {
      id: `track.${trackType}.${prefix}.${registration.id}`,
      segment: 'tracks',
      scope: [trackType],
      key: registration.id,
      type: 'object',
      default: null,
      hasDefault: false,
      required: false,
      sourceRef: '',
    },
    registration,
  }
}

/** 整条判定注册的标记条目；`key` = 判定 id。 */
function judgmentMarker(judgment: JudgmentCatalog): SegmentEntry {
  return {
    segment: 'triggers',
    scope: [],
    key: judgment.id,
    entry: {
      id: `trigger.judgment.${judgment.id}`,
      segment: 'triggers',
      scope: [],
      key: judgment.id,
      type: 'object',
      default: null,
      hasDefault: false,
      required: false,
      sourceRef: '',
    },
    judgment,
  }
}

/** 把目录拆成「段 → 条目列表」，不复制也不排序目录自身的数组。 */
function collectSegments(catalog: FieldCatalog): SegmentEntry[] {
  const out: SegmentEntry[] = []
  for (const entry of catalog.meta) {
    out.push({ segment: 'meta', scope: [], key: entry.key, entry })
  }
  for (const [type, track] of Object.entries(catalog.tracks)) {
    for (const entry of track.playControl) {
      out.push({ segment: 'tracks', scope: [type], key: entry.key, entry })
    }
    for (const entry of track.objects) {
      out.push({ segment: 'tracks', scope: [type], key: entry.key, entry })
    }
    for (const registration of Object.values(track.clipTypes ?? {})) {
      out.push(registrationMarker(type, registration))
      for (const entry of registration.objects) {
        out.push({ segment: 'tracks', scope: [type, registration.id], key: entry.key, entry })
      }
    }
    for (const registration of Object.values(track.extensions ?? {})) {
      out.push(registrationMarker(type, registration))
      for (const entry of registration.objects) {
        out.push({ segment: 'tracks', scope: [type, registration.id], key: entry.key, entry })
      }
    }
  }
  for (const [type, group] of Object.entries(catalog.triggers.conditions)) {
    for (const entry of group) {
      out.push({ segment: 'triggers', scope: [type], key: entry.key, entry })
    }
  }
  for (const entry of catalog.triggers.triggerFields) {
    out.push({ segment: 'triggers', scope: [], key: entry.key, entry })
  }
  for (const judgment of Object.values(catalog.triggers.judgments ?? {})) {
    out.push(judgmentMarker(judgment))
    for (const entry of judgment.args) {
      out.push({ segment: 'triggers', scope: [judgment.id], key: entry.key, entry })
    }
  }
  for (const [type, model] of Object.entries(catalog.models)) {
    for (const entry of model.params) {
      out.push({ segment: 'models', scope: [type], key: entry.key, entry })
    }
  }
  for (const [type, curve] of Object.entries(catalog.curveTypes)) {
    for (const param of curve.params) {
      out.push({ segment: 'curveTypes', scope: [type], key: param.key, entry: param })
    }
  }
  for (const [section, fields] of Object.entries(catalog.scriptStructure.sections)) {
    for (const entry of fields) {
      out.push({ segment: 'script_structure', scope: [section], key: entry.key, entry })
    }
  }
  return out
}

function entryType(entry: FieldEntry | CurveParamEntry): string {
  return 'kind' in entry ? entry.kind : entry.type
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** 段内条目的原数据：注册标记给完整注册，字段条目给字段定义。 */
function segmentPayload(item: SegmentEntry): unknown {
  return item.registration ?? item.judgment ?? item.entry
}

/** 整条片段注册的比对：kind → typeChanged，scope/clipType → dependencyChanged。 */
function compareRegistrations(localItem: SegmentEntry, remoteItem: SegmentEntry): DriftEntry[] {
  const localRegistration = localItem.registration
  const remoteRegistration = remoteItem.registration
  if (localRegistration === undefined || remoteRegistration === undefined) {
    return []
  }
  const drifts: DriftEntry[] = []
  const push = (kind: DriftKind, localValue: unknown, remoteValue: unknown): void => {
    drifts.push({
      segment: 'tracks',
      scope: [...localItem.scope],
      key: localItem.key,
      kind,
      local: localValue,
      remote: remoteValue,
    })
  }
  if (localRegistration.kind !== remoteRegistration.kind) {
    push('typeChanged', localRegistration.kind, remoteRegistration.kind)
  }
  if (
    localRegistration.scope !== remoteRegistration.scope
    || localRegistration.clipType !== remoteRegistration.clipType
  ) {
    push(
      'dependencyChanged',
      { scope: localRegistration.scope, clipType: localRegistration.clipType },
      { scope: remoteRegistration.scope, clipType: remoteRegistration.clipType },
    )
  }
  return drifts
}

/** 共有键逐项比对；同一键可以同时产生多条不同 kind。 */
function compareEntries(segment: Segment, localItem: SegmentEntry, remoteItem: SegmentEntry): DriftEntry[] {
  if (localItem.registration !== undefined || remoteItem.registration !== undefined) {
    return compareRegistrations(localItem, remoteItem)
  }
  // 判定注册的 id 由键保证；参数差异由字段条目逐条报告。
  if (localItem.judgment !== undefined || remoteItem.judgment !== undefined) {
    return []
  }
  const localEntry = localItem.entry
  const remoteEntry = remoteItem.entry
  const drifts: DriftEntry[] = []

  const push = (kind: DriftKind, localValue: unknown, remoteValue: unknown): void => {
    const drift: DriftEntry = {
      segment,
      scope: [...localItem.scope],
      key: localItem.key,
      kind,
      local: localValue,
      remote: remoteValue,
    }
    if (localEntry.sourceRef !== '') {
      drift.sourceRef = localEntry.sourceRef
    }
    drifts.push(drift)
  }

  const localType = entryType(localEntry)
  const remoteType = entryType(remoteEntry)
  if (localType !== remoteType) {
    push('typeChanged', localType, remoteType)
  }

  if (!sameJson(localEntry.enumValues, remoteEntry.enumValues)) {
    push('enumChanged', localEntry.enumValues ?? null, remoteEntry.enumValues ?? null)
  }

  if (localEntry.hasDefault !== remoteEntry.hasDefault || !sameJson(localEntry.default, remoteEntry.default)) {
    push(
      'defaultChanged',
      { default: localEntry.default, hasDefault: localEntry.hasDefault },
      { default: remoteEntry.default, hasDefault: remoteEntry.hasDefault },
    )
  }

  const localRange: { min?: number; max?: number } = 'segment' in localEntry
    ? { min: localEntry.min, max: localEntry.max }
    : {}
  const remoteRange: { min?: number; max?: number } = 'segment' in remoteEntry
    ? { min: remoteEntry.min, max: remoteEntry.max }
    : {}
  if (localRange.min !== remoteRange.min || localRange.max !== remoteRange.max) {
    push('rangeChanged', localRange, remoteRange)
  }

  const localDependencies: { requires?: string; appliesTo?: string[] } = 'segment' in localEntry
    ? { requires: localEntry.requires, appliesTo: localEntry.appliesTo }
    : {}
  const remoteDependencies: { requires?: string; appliesTo?: string[] } = 'segment' in remoteEntry
    ? { requires: remoteEntry.requires, appliesTo: remoteEntry.appliesTo }
    : {}
  if (
    !sameJson(localDependencies.requires, remoteDependencies.requires)
    || !sameJson(localDependencies.appliesTo, remoteDependencies.appliesTo)
  ) {
    push('dependencyChanged', localDependencies, remoteDependencies)
  }

  return drifts
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1
  }
  if (left > right) {
    return 1
  }
  return 0
}

/** `segment` → `scope.join('.')` → `key` → `kind` 升序。 */
function compareDrift(left: DriftEntry, right: DriftEntry): number {
  const bySegment = compareText(left.segment, right.segment)
  if (bySegment !== 0) {
    return bySegment
  }
  const byScope = compareText(left.scope.join('.'), right.scope.join('.'))
  if (byScope !== 0) {
    return byScope
  }
  const byKey = compareText(left.key, right.key)
  if (byKey !== 0) {
    return byKey
  }
  return compareText(left.kind, right.kind)
}

/** 逐段对账；只读，不修改 `local`。`entries` 按 segment + scope + key 稳定排序。 */
export function diffCatalog(local: FieldCatalog, remote: FieldCatalog, meta: DriftMeta): DriftReport {
  const localEntries = collectSegments(local)
  const remoteEntries = collectSegments(remote)
  const entries: DriftEntry[] = []

  for (const segment of SEGMENT_ORDER) {
    const localSegment = localEntries.filter((item) => item.segment === segment)
    const remoteSegment = remoteEntries.filter((item) => item.segment === segment)

    if (localSegment.length > 0 && remoteSegment.length === 0) {
      entries.push({
        segment,
        scope: [],
        key: '',
        kind: 'segmentMissing',
        local: localSegment.length,
        remote: 0,
      })
      continue
    }

    const remoteByKey = new Map<string, SegmentEntry>()
    for (const item of remoteSegment) {
      remoteByKey.set(`${item.scope.join('/')}|${item.key}`, item)
    }

    const localKeys = new Set<string>()
    for (const item of localSegment) {
      const key = `${item.scope.join('/')}|${item.key}`
      localKeys.add(key)
      const counterpart = remoteByKey.get(key)
      if (counterpart === undefined) {
        const drift: DriftEntry = {
          segment,
          scope: [...item.scope],
          key: item.key,
          kind: 'missing',
          local: segmentPayload(item),
        }
        if (item.entry.sourceRef !== '') {
          drift.sourceRef = item.entry.sourceRef
        }
        entries.push(drift)
        continue
      }
      entries.push(...compareEntries(segment, item, counterpart))
    }

    for (const item of remoteSegment) {
      if (localKeys.has(`${item.scope.join('/')}|${item.key}`)) {
        continue
      }
      entries.push({
        segment,
        scope: [...item.scope],
        key: item.key,
        kind: 'added',
        remote: segmentPayload(item),
      })
    }
  }

  entries.sort(compareDrift)

  return {
    catalogHashLocal: local.catalogHash,
    catalogHashRemote: remote.catalogHash,
    gameVersion: meta.gameVersion,
    modVersion: meta.modVersion,
    capturedAt: meta.capturedAt,
    entries,
  }
}
