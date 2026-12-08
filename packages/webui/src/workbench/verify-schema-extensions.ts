/**
 * Issue #4 独立验收：第三方片段类型 / 对象扩展 / 触发器与规则共用 judgment。
 *
 * 运行：`node --experimental-strip-types packages/webui/src/workbench/verify-schema-extensions.ts`
 *
 * 覆盖真实公开入口：
 * - Schema：`SchemaExporter.exportAll()` 新 wire（`tracks.<id>.clipTypes / extensions`、
 *   `triggers.judgments`、`script_structure.clip_extensions / judgment`）→ `catalogFromSchemaGet`；
 *   `CatalogIndex` 的 clipTypes / extensions / clipObjectDef / judgments / judgmentArg 与
 *   `resolveClipType` / `resolveClipExtension` / `resolveJudgment`；
 * - Hash：新字段参与 hash、对象键顺序无关、值变化敏感；旧 schema（缺扩展键）hash 稳定；
 * - 对账：片段类型 / 扩展 / 判定注册消失与新增可观察，原注册数据保留不吞；
 * - 文档：`readClip` / `readClipAttachments` 的 scope、未知 id、载荷约束与原文保留；
 * - 编辑：`clip.setClipType` / `extension.*` 命令、撤销 / 重做、保存重开；
 * - 行为：`validateJudgmentData` 静态参数（拒绝关键帧）、触发器顶层 / all_of / any 与规则
 *   条件树任意合法组合器层共用、未知 id 诊断且原文保留；
 * - 旧脚本：无 `clip_type` / `extensions` 的脚本行为不变；
 * - 活动会话：稳定 `CATALOG_SERVICE` facade、首次 / 二次发布替换注册、文档原始数据 /
 *   clipKey / dirty / 撤销重做 / 选区 / 播放头 / 编辑草稿保留，取消 / 读取失败 / 转换失败 /
 *   目录自检失败不改变最后成功状态。
 */
import {
  buildCatalog,
  computeCatalogHash,
  indexCatalog,
  resolveClipExtension,
  resolveClipType,
  resolveJudgment,
  sealCatalog,
} from '../core/schema/index.ts'
import type { CatalogIndex } from '../core/schema/index.ts'
import { importSchemaText } from '../core/schema/import.ts'
import { catalogFromSchemaGet, diffCatalog } from '../core/schema/reconcile.ts'
import type { FieldCatalog, FieldEntry } from '../core/schema/types.ts'
import { validateCatalog } from '../core/schema/validate.ts'
import { readClip } from '../core/doc/clip.ts'
import { readClipAttachments } from '../core/doc/extensions.ts'
import type { DocTransport } from '../core/doc/io.ts'
import type { ValidationTransport } from '../core/doc/validate.ts'
import { ClipRegistry } from '../core/doc/identity.ts'
import { cloneJson, isJsonObject, sameJson } from '../core/doc/json.ts'
import { metaKeys } from '../core/doc/keys.ts'
import { parseDoc } from '../core/doc/parse.ts'
import { serializeDoc } from '../core/doc/serialize.ts'
import { DocStore } from '../core/doc/store.ts'
import { validateStructure } from '../core/doc/structural.ts'
import type { DocIssue, JsonObject, JsonValue, ScriptDoc } from '../core/doc/types.ts'
import { JUDGMENT_TYPE, validateJudgmentData } from '../features/behavior/judgment.ts'
import { parseTriggerNode } from '../features/behavior/trigger.ts'
import { readConditionChildren, validateTriggerConditions } from '../features/behavior/triggerConditions.ts'
import { validateRuleCondition } from '../features/behavior/ruleConditions.ts'
import { DocumentServiceImpl } from './app/DocumentServiceImpl.ts'
import { SchemaCatalogSession, SchemaSession } from './app/schemaSession.ts'
import { ScriptGraphService } from './app/ScriptGraphService.ts'
import type { CatalogConsumer } from './api/schemaSession.ts'
import { SelectionServiceImpl } from './app/SelectionServiceImpl.ts'
import { DiagnosticsStore } from './kernel/DiagnosticsStore.ts'
import { ServiceRegistryImpl } from './kernel/ServiceRegistryImpl.ts'
import { CATALOG_SERVICE, FIELD_CATALOG } from './api/tokens.ts'
import { check, exitCode, summaryLine } from './verify-kit.ts'

const SOURCE_COMMIT = 'schema-extensions'
const TRACK = 'CAMERA'
const HANDHELD = 'testmod:handheld'
const STATIC_TYPE = 'testmod:static'
const SHAKE = 'testmod:shake'
const HANDHELD_SHAKE = 'testmod:handheld_shake'
const NEW_EXTENSION = 'testmod:new'
const JUDGMENT_ID = 'testmod:time_window'
const UNKNOWN_ID = 'testmod:missing'
const DURATION = 5
/** 真实第三方轨道（`<modid>:<name>`）：注册、片段与判定都走通用 catalog 路径。 */
const ORBIT_TRACK = 'testmod:orbit'
const ORBIT_ARC = 'testmod:arc'
const ORBIT_TAG = 'testmod:orbit_tag'
const REPLACEMENT_TYPE = 'testmod:static_v2'
const REPLACEMENT_JUDGMENT = 'testmod:time_window_v2'

// ── JSON / wire 构造 ────────────────────────────────────────────────────────

/** `undefined` 不是 JSON 值；wire 里的缺省值一律落成 `null`。 */
function toJsonValue(value: unknown): JsonValue {
  if (value === undefined) {
    return null
  }
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

/** 目录 `FieldEntry` → exporter `FieldDef`（`SchemaExporter.exportFields`）。 */
function wireField(entry: FieldEntry): JsonObject {
  return {
    type: entry.type,
    default: entry.hasDefault ? toJsonValue(entry.default) : null,
    required: entry.required,
    enumValues: [...(entry.enumValues ?? [])],
    section: entry.section ?? '',
    doc: entry.doc ?? '',
  }
}

/** 目录 `FieldEntry`（ObjectDef）→ exporter `ObjectDef`。 */
function wireObject(entry: FieldEntry): JsonObject {
  return {
    path: entry.key,
    mode: entry.mode ?? 'value',
    type: entry.type,
    interp: entry.interp ?? 'none',
    default: entry.hasDefault ? toJsonValue(entry.default) : null,
    required: entry.required,
    enumValues: [...(entry.enumValues ?? [])],
    nullable: entry.nullable === true,
    min: entry.min ?? null,
    max: entry.max ?? null,
    requires: entry.requires ?? null,
    section: entry.section ?? null,
    group: entry.group ?? null,
    appliesTo: [...(entry.appliesTo ?? [])],
    labelKey: entry.labelKey ?? null,
    unit: entry.unit ?? null,
  }
}

function wireFields(entries: readonly FieldEntry[]): JsonObject {
  const out: JsonObject = {}
  for (const entry of entries) {
    out[entry.key] = wireField(entry)
  }
  return out
}

function wireObjects(entries: readonly FieldEntry[]): JsonObject {
  const out: JsonObject = {}
  for (const entry of entries) {
    out[entry.key] = wireObject(entry)
  }
  return out
}

interface CustomObjectOptions {
  mode?: string
  type?: string
  interp?: string
  default?: JsonValue
  required?: boolean
  enumValues?: string[]
  min?: number | null
  max?: number | null
  requires?: string | null
  section?: string | null
}

/** 新注册对象用的 `ObjectDef`；约束口径与内置轨道一致。 */
function customObject(path: string, options: CustomObjectOptions = {}): JsonObject {
  return {
    path,
    mode: options.mode ?? 'animated',
    type: options.type ?? 'float',
    interp: options.interp ?? 'linear',
    default: options.default ?? null,
    required: options.required === true,
    enumValues: options.enumValues ?? [],
    nullable: false,
    min: options.min ?? null,
    max: options.max ?? null,
    requires: options.requires ?? null,
    section: options.section ?? 'extension',
    group: null,
    appliesTo: [],
    labelKey: null,
    unit: null,
  }
}

/** `script_structure`：把目录的扁平 section 表还原成 exporter 的嵌套 `fields` 形态。 */
function wireScriptStructure(structure: FieldCatalog['scriptStructure']): JsonObject {
  const sections = structure.sections
  const root: JsonObject = {}
  for (const name of Object.keys(sections)) {
    if (name.includes('.')) {
      continue
    }
    if (name === 'condition_fact_types') {
      continue
    }
    const fields: JsonObject = {}
    for (const entry of sections[name] ?? []) {
      const nested = sections[`${name}.${entry.key}`]
      if (nested !== undefined && nested.length > 0) {
        fields[entry.key] = { ...wireField(entry), fields: wireFields(nested) }
      } else {
        fields[entry.key] = wireField(entry)
      }
    }
    root[name] = fields
  }

  const factTypes: JsonObject = {}
  for (const [name, entries] of Object.entries(sections)) {
    const prefix = 'condition_fact_types.'
    if (!name.startsWith(prefix) || name.slice(prefix.length).includes('.')) {
      continue
    }
    factTypes[name.slice(prefix.length)] = wireFields(entries)
  }
  root.condition_fact_types = factTypes

  for (const [name, values] of Object.entries(structure.enums)) {
    if (name === 'condition_fact_types') {
      continue
    }
    root[name] = [...values]
  }
  return root
}

/** 由内置目录生成一份真实 exporter wire（新字段留待 `withExtensions` 追加）。 */
function baseWire(): JsonObject {
  const built = buildCatalog(SOURCE_COMMIT)
  const meta: JsonObject = {}
  for (const key of ['id', 'name', 'author', 'triggers', 'trigger_poll_interval']) {
    const entry = built.meta.find((candidate) => candidate.key === key)
    if (entry !== undefined) {
      meta[key] = wireField(entry)
    }
  }

  const tracks: JsonObject = {}
  for (const [type, track] of Object.entries(built.tracks)) {
    tracks[type] = {
      playControl: wireFields(track.playControl),
      objects: wireObjects(track.objects),
    }
  }

  const conditions: JsonObject = {}
  for (const [type, fields] of Object.entries(built.triggers.conditions)) {
    conditions[type] = wireFields(fields)
  }

  const models: JsonObject = {}
  for (const [type, model] of Object.entries(built.models)) {
    models[type] = wireFields(model.params)
  }

  const curveTypes: JsonObject = {}
  for (const [type, curve] of Object.entries(built.curveTypes)) {
    const params: JsonObject = {}
    for (const param of curve.params) {
      params[param.key] = {
        kind: param.kind,
        default: param.hasDefault ? toJsonValue(param.default) : null,
        required: param.required,
        enumValues: [...(param.enumValues ?? [])],
        doc: param.doc ?? '',
      }
    }
    curveTypes[type] = { capabilities: [...curve.capabilities], params }
  }

  return {
    meta,
    tracks,
    triggers: {
      types: [...built.triggers.types],
      conditions,
      triggerFields: wireFields(built.triggers.triggerFields),
      judgments: {},
    },
    models,
    curveTypes,
    script_structure: wireScriptStructure(built.scriptStructure),
  }
}

function cameraTrack(wire: JsonObject): JsonObject {
  const tracks = wire.tracks
  if (!isJsonObject(tracks) || !isJsonObject(tracks[TRACK])) {
    throw new Error('wire 缺少 CAMERA 轨道')
  }
  return tracks[TRACK]
}

function triggersOf(wire: JsonObject): JsonObject {
  if (!isJsonObject(wire.triggers)) {
    throw new Error('wire 缺少 triggers')
  }
  return wire.triggers
}

/** 在真实 wire 上追加 Issue #4 的片段类型 / 对象扩展 / 判定注册。 */
function withExtensions(wire: JsonObject): JsonObject {
  const camera = cameraTrack(wire)
  camera.clipTypes = {
    [HANDHELD]: {
      id: HANDHELD,
      kind: 'clip_type',
      scope: 'clip_type',
      clipType: HANDHELD,
      objects: {
        shake: customObject('shake', { default: 0.25, min: 0, max: 1, section: 'extension' }),
        mode: customObject('mode', {
          mode: 'value',
          type: 'enum',
          interp: 'none',
          required: true,
          enumValues: ['soft', 'hard'],
          section: 'extension',
        }),
        gain: customObject('gain', { default: 0.5, min: 0, max: 2, requires: 'mode=hard', section: 'extension' }),
      },
    },
    [STATIC_TYPE]: {
      id: STATIC_TYPE,
      kind: 'clip_type',
      scope: 'clip_type',
      clipType: STATIC_TYPE,
      objects: {
        strength: customObject('strength', { default: 1, min: 0, max: 4, section: 'extension' }),
      },
    },
  }
  camera.extensions = {
    [SHAKE]: {
      id: SHAKE,
      kind: 'extension',
      scope: 'ordinary_clip',
      clipType: null,
      objects: { shake: customObject('shake', { default: 0.2, min: 0, max: 1, section: 'extension' }) },
    },
    [HANDHELD_SHAKE]: {
      id: HANDHELD_SHAKE,
      kind: 'extension',
      scope: 'clip_type',
      clipType: HANDHELD,
      objects: { shake: customObject('shake', { default: 0.1, min: 0, max: 1, section: 'extension' }) },
    },
  }

  const triggers = triggersOf(wire)
  triggers.judgments = {
    [JUDGMENT_ID]: {
      min: customObject('min', {
        mode: 'value', interp: 'none', default: 0, min: 0, max: 100, section: 'judgment',
      }),
      max: customObject('max', {
        mode: 'value', interp: 'none', default: 10, min: 0, max: 100, section: 'judgment',
      }),
      enabled: customObject('enabled', {
        mode: 'value', type: 'bool', interp: 'none', default: true, section: 'judgment',
      }),
      mode: customObject('mode', {
        mode: 'value',
        type: 'enum',
        interp: 'none',
        default: 'window',
        enumValues: ['window', 'edge'],
        section: 'judgment',
      }),
      label: customObject('label', {
        mode: 'value', type: 'string', interp: 'none', required: true, section: 'judgment',
      }),
    },
  }

  // exporter 的判定叶子是 `judgment { type, conditions { id, args } }`（见
  // `fixtures/extensions/remote-schema.json`）；`wireScriptStructure` 只能还原目录里的
  // 父字段，`judgment.conditions` 的父对象按 exporter 原文补齐。
  const scriptStructure = wire.script_structure
  if (isJsonObject(scriptStructure) && isJsonObject(scriptStructure.judgment)) {
    scriptStructure.judgment.conditions = {
      type: 'object',
      default: null,
      required: true,
      enumValues: [],
      doc: '判定引用与参数',
      fields: {
        id: { type: 'string', default: null, required: true, enumValues: [], doc: '已注册判定 id' },
        args: { type: 'object', default: null, required: false, enumValues: [], doc: '静态参数' },
      },
    }
  }
  return wire
}

/** 在真实 wire 上追加一条真正的第三方轨道及其片段类型 / 对象扩展。 */
function withThirdPartyTrack(wire: JsonObject): JsonObject {
  const tracks = wire.tracks
  if (!isJsonObject(tracks)) {
    throw new Error('wire 缺少 tracks')
  }
  tracks[ORBIT_TRACK] = {
    playControl: {},
    objects: {
      radius: customObject('radius', { default: 3, min: 0, max: 20, section: 'orbit' }),
      speed: customObject('speed', { default: 1, min: 0, max: 5, section: 'orbit' }),
    },
    clipTypes: {
      [ORBIT_ARC]: {
        id: ORBIT_ARC,
        kind: 'clip_type',
        scope: 'clip_type',
        clipType: ORBIT_ARC,
        objects: {
          sweep: customObject('sweep', { default: 90, min: 0, max: 360, section: 'orbit' }),
        },
      },
    },
    extensions: {
      [ORBIT_TAG]: {
        id: ORBIT_TAG,
        kind: 'extension',
        scope: 'clip_type',
        clipType: ORBIT_ARC,
        objects: {
          label: customObject('label', { mode: 'value', type: 'string', interp: 'none', section: 'orbit' }),
        },
      },
    },
  }
  return wire
}

/** 第二份有效 wire：替换 CAMERA 注册与判定，并更新第三方轨道注册的缺省范围。 */
function replacementWire(): JsonObject {
  const wire = withThirdPartyTrack(withExtensions(baseWire()))
  const camera = cameraTrack(wire)
  camera.clipTypes = {
    [REPLACEMENT_TYPE]: {
      id: REPLACEMENT_TYPE,
      kind: 'clip_type',
      scope: 'clip_type',
      clipType: REPLACEMENT_TYPE,
      objects: {
        power: customObject('power', { default: 2, min: 0, max: 8, section: 'replacement' }),
      },
    },
  }
  camera.extensions = {
    [NEW_EXTENSION]: {
      id: NEW_EXTENSION,
      kind: 'extension',
      scope: 'ordinary_clip',
      clipType: null,
      objects: {
        gain: customObject('gain', { default: 0.4, min: 0, max: 1, section: 'replacement' }),
      },
    },
  }
  const judgments = triggersOf(wire).judgments
  if (isJsonObject(judgments)) {
    delete judgments[JUDGMENT_ID]
    judgments[REPLACEMENT_JUDGMENT] = {
      min: customObject('min', {
        mode: 'value', interp: 'none', default: 0, min: 0, max: 200, section: 'judgment',
      }),
      label: customObject('label', {
        mode: 'value', type: 'string', interp: 'none', required: true, section: 'judgment',
      }),
    }
  }

  const tracks = wire.tracks
  if (isJsonObject(tracks) && isJsonObject(tracks[ORBIT_TRACK])) {
    const orbit = tracks[ORBIT_TRACK]
    const clipTypes = orbit.clipTypes
    if (isJsonObject(clipTypes) && isJsonObject(clipTypes[ORBIT_ARC])) {
      const objects = clipTypes[ORBIT_ARC].objects
      if (isJsonObject(objects) && isJsonObject(objects.sweep)) {
        objects.sweep.max = 720
      }
    }
  }
  return wire
}

/** 可通过容器校验、但目录自检失败（min > max）的候选：用于验证失败不发布。 */
function invalidCatalogWire(): JsonObject {
  const wire = withThirdPartyTrack(withExtensions(baseWire()))
  const clipTypes = cameraTrack(wire).clipTypes
  const handheld = isJsonObject(clipTypes) ? clipTypes[HANDHELD] : undefined
  if (isJsonObject(handheld) && isJsonObject(handheld.objects)) {
    const shake = handheld.objects.shake
    if (isJsonObject(shake)) {
      shake.min = 5
      shake.max = 1
    }
  }
  return wire
}

/** 旧 Schema：没有 clipTypes / extensions / judgments / clip_extensions / judgment。 */
function oldWire(wire: JsonObject): JsonObject {
  const old = cloneJson(wire) as JsonObject
  const tracks = old.tracks
  if (isJsonObject(tracks)) {
    for (const track of Object.values(tracks)) {
      if (isJsonObject(track)) {
        delete track.clipTypes
        delete track.extensions
      }
    }
  }
  const triggers = old.triggers
  if (isJsonObject(triggers)) {
    delete triggers.judgments
    if (Array.isArray(triggers.types)) {
      triggers.types = triggers.types.filter((type) => type !== JUDGMENT_TYPE)
    }
    if (isJsonObject(triggers.conditions)) {
      delete triggers.conditions[JUDGMENT_TYPE]
    }
  }
  const script = old.script_structure
  if (isJsonObject(script)) {
    delete script.clip_extensions
    delete script.judgment
    if (isJsonObject(script.clips)) {
      delete script.clips.clip_type
      delete script.clips.extensions
    }
  }
  return old
}

async function sealFromWire(wire: JsonObject): Promise<{ catalog: FieldCatalog; index: CatalogIndex }> {
  const raw = catalogFromSchemaGet(wire, SOURCE_COMMIT)
  const hash = await computeCatalogHash(raw)
  const catalog = sealCatalog(raw, hash)
  return { catalog, index: indexCatalog(catalog) }
}

function reverseObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => reverseObjectKeys(item))
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).reverse()) {
      out[key] = reverseObjectKeys(source[key])
    }
    return out
  }
  return value
}

// ── Schema：新 wire、索引、诊断 ───────────────────────────────────────────────

function schemaGroup(catalog: FieldCatalog, index: CatalogIndex): void {
  const clipType = index.clipType(TRACK, HANDHELD)
  check(
    '片段类型注册字段完整（id/kind/scope/clipType）',
    clipType?.id === HANDHELD
      && clipType.kind === 'clip_type'
      && clipType.scope === 'clip_type'
      && clipType.clipType === HANDHELD,
    clipType,
  )

  const shake = index.clipObjectDef(TRACK, HANDHELD, 'shake')
  check(
    '片段类型对象复用 ObjectDef 缺省/范围/section',
    shake?.mode === 'animated'
      && shake.type === 'float'
      && shake.interp === 'linear'
      && shake.hasDefault
      && shake.default === 0.25
      && shake.min === 0
      && shake.max === 1
      && shake.section === 'extension',
    shake,
  )
  const mode = index.clipObjectDef(TRACK, HANDHELD, 'mode')
  check(
    '片段类型对象保留 required/enum',
    mode?.required === true && mode.type === 'enum' && mode.enumValues?.join(',') === 'soft,hard',
    mode,
  )
  const gain = index.clipObjectDef(TRACK, HANDHELD, 'gain')
  check('片段类型对象保留 requires', gain?.requires === 'mode=hard', gain)

  check(
    'index.clipTypes 按注册顺序返回',
    index.clipTypes(TRACK).map((item) => item.id).join(',') === `${HANDHELD},${STATIC_TYPE}`,
    index.clipTypes(TRACK).map((item) => item.id),
  )
  check('未知轨道 clipTypes 为空数组', index.clipTypes('NOPE').length === 0, index.clipTypes('NOPE'))

  const ordinary = index.extension(TRACK, SHAKE)
  check(
    'ordinary_clip 扩展 clipType=null',
    ordinary?.kind === 'extension' && ordinary.scope === 'ordinary_clip' && ordinary.clipType === null,
    ordinary,
  )
  const scoped = index.extension(TRACK, HANDHELD_SHAKE)
  check(
    'clip_type 扩展记录 clipType',
    scoped?.kind === 'extension' && scoped.scope === 'clip_type' && scoped.clipType === HANDHELD,
    scoped,
  )
  check(
    'index.extensions 按注册顺序返回',
    index.extensions(TRACK).map((item) => item.id).join(',') === `${SHAKE},${HANDHELD_SHAKE}`,
    index.extensions(TRACK).map((item) => item.id),
  )

  const judgment = index.judgment(JUDGMENT_ID)
  check('判定注册可索引', judgment?.id === JUDGMENT_ID && judgment.args.length === 5, judgment)
  const minArg = index.judgmentArg(JUDGMENT_ID, 'min')
  check(
    '判定参数复用 ObjectDef 缺省/范围',
    minArg?.mode === 'value' && minArg.hasDefault && minArg.default === 0 && minArg.min === 0 && minArg.max === 100,
    minArg,
  )
  check('判定参数 required 保留', index.judgmentArg(JUDGMENT_ID, 'label')?.required === true, index.judgmentArg(JUDGMENT_ID, 'label'))

  const clips = index.scriptSection('clips') ?? []
  check(
    'script_structure.clips 增加 clip_type / extensions',
    clips.some((entry) => entry.key === 'clip_type') && clips.some((entry) => entry.key === 'extensions'),
    clips.map((entry) => entry.key),
  )
  const clipExtensions = index.scriptSection('clip_extensions') ?? []
  check(
    'script_structure.clip_extensions 增加 clip_type / extensions',
    clipExtensions.some((entry) => entry.key === 'clip_type') && clipExtensions.some((entry) => entry.key === 'extensions'),
    clipExtensions.map((entry) => entry.key),
  )
  check(
    'script_structure.judgment.type = judgment',
    index.scriptSection('judgment')?.some((entry) => entry.key === 'type' && entry.enumValues?.includes(JUDGMENT_TYPE)) === true,
    index.scriptSection('judgment'),
  )
  const judgmentConditions = index.scriptSection('judgment.conditions') ?? []
  check(
    'script_structure.judgment.conditions 增加 id / args',
    judgmentConditions.some((entry) => entry.key === 'id') && judgmentConditions.some((entry) => entry.key === 'args'),
    judgmentConditions.map((entry) => entry.key),
  )
  check('triggers.types 含 judgment', catalog.triggers.types.includes(JUDGMENT_TYPE), catalog.triggers.types)
  check(
    'triggers.conditions.judgment 含 id / args',
    (index.trigger(JUDGMENT_TYPE) ?? []).map((entry) => entry.key).join(',') === 'id,args',
    index.trigger(JUDGMENT_TYPE),
  )

  const typeLookup = resolveClipType(index, TRACK, HANDHELD)
  check('resolveClipType 命中注册', typeLookup.ok && typeLookup.value.id === HANDHELD, typeLookup)
  const missingType = resolveClipType(index, TRACK, UNKNOWN_ID)
  check(
    'resolveClipType 未知 id 给诊断',
    !missingType.ok && missingType.diagnostic.includes(UNKNOWN_ID),
    missingType,
  )

  const scopedLookup = resolveClipExtension(index, TRACK, HANDHELD_SHAKE, HANDHELD)
  check('resolveClipExtension 片段类型作用域命中', scopedLookup.ok && scopedLookup.value.id === HANDHELD_SHAKE, scopedLookup)
  const typedOnOrdinary = resolveClipExtension(index, TRACK, HANDHELD_SHAKE, null)
  check(
    'resolveClipExtension 拒绝 typed 扩展用于普通片段',
    !typedOnOrdinary.ok && typedOnOrdinary.diagnostic.includes(HANDHELD),
    typedOnOrdinary,
  )
  const ordinaryOnTyped = resolveClipExtension(index, TRACK, SHAKE, HANDHELD)
  check('resolveClipExtension 拒绝 ordinary 扩展用于片段类型', !ordinaryOnTyped.ok, ordinaryOnTyped)
  const ordinaryLookup = resolveClipExtension(index, TRACK, SHAKE, null)
  check('resolveClipExtension ordinary 扩展用于普通片段', ordinaryLookup.ok, ordinaryLookup)

  const judgmentLookup = resolveJudgment(index, JUDGMENT_ID)
  check('resolveJudgment 命中注册', judgmentLookup.ok && judgmentLookup.value.id === JUDGMENT_ID, judgmentLookup)
  const missingJudgment = resolveJudgment(index, UNKNOWN_ID)
  check(
    'resolveJudgment 未知 id 给诊断',
    !missingJudgment.ok && missingJudgment.diagnostic.includes(UNKNOWN_ID),
    missingJudgment,
  )
}

/** 严格导入对非法注册的拒绝文本；合法输入返回空串。 */
async function rejectionText(mutate: (wire: JsonObject) => void): Promise<string> {
  const wire = withExtensions(baseWire())
  mutate(wire)
  try {
    await importSchemaText(JSON.stringify(wire), buildCatalog(SOURCE_COMMIT))
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function schemaRejectionGroup(): Promise<void> {
  const kindText = await rejectionText((wire) => {
    const clipTypes = cameraTrack(wire).clipTypes
    if (isJsonObject(clipTypes) && isJsonObject(clipTypes[HANDHELD])) {
      clipTypes[HANDHELD].kind = 'extension'
    }
  })
  check('非法 kind 被拒绝并给出诊断', kindText.length > 0 && kindText.includes('kind'), kindText)

  const scopeText = await rejectionText((wire) => {
    const clipTypes = cameraTrack(wire).clipTypes
    if (isJsonObject(clipTypes) && isJsonObject(clipTypes[HANDHELD])) {
      clipTypes[HANDHELD].scope = 'ordinary_clip'
    }
  })
  check('片段类型 scope 非法被拒绝并给出诊断', scopeText.length > 0 && scopeText.includes('scope'), scopeText)

  const clipTypeText = await rejectionText((wire) => {
    const extensions = cameraTrack(wire).extensions
    if (isJsonObject(extensions) && isJsonObject(extensions[HANDHELD_SHAKE])) {
      extensions[HANDHELD_SHAKE].clipType = UNKNOWN_ID
    }
  })
  check(
    '扩展 clipType 引用未知片段类型被拒绝',
    clipTypeText.length > 0 && /clipType|片段类型/.test(clipTypeText),
    clipTypeText,
  )

  const duplicateText = await rejectionText((wire) => {
    const camera = cameraTrack(wire)
    const clipTypes = camera.clipTypes
    const extensions = camera.extensions
    if (isJsonObject(clipTypes) && isJsonObject(extensions)) {
      extensions[HANDHELD] = {
        id: HANDHELD,
        kind: 'extension',
        scope: 'ordinary_clip',
        clipType: null,
        objects: {},
      }
    }
  })
  check('clipTypes / extensions 同名注册被拒绝', duplicateText.length > 0, duplicateText)

  const judgmentText = await rejectionText((wire) => {
    const judgments = triggersOf(wire).judgments
    if (isJsonObject(judgments)) {
      judgments.bad = {}
    }
  })
  check(
    '判定 id 非法被拒绝并给出诊断',
    judgmentText.length > 0 && /modid|判定/.test(judgmentText),
    judgmentText,
  )
}

// ── Hash 与对账 ─────────────────────────────────────────────────────────────

async function hashGroup(catalog: FieldCatalog, wire: JsonObject): Promise<void> {
  const hash = await computeCatalogHash(catalog)
  check('新目录 hash 是 64 位小写 hex', /^[0-9a-f]{64}$/.test(hash), hash)

  const reordered = reverseObjectKeys(structuredClone(catalog)) as FieldCatalog
  check('hash 与对象键插入顺序无关', (await computeCatalogHash(reordered)) === hash, hash)

  const changed = structuredClone(catalog) as FieldCatalog
  const shake = changed.tracks[TRACK].extensions?.[SHAKE]?.objects.find((entry) => entry.key === 'shake')
  if (shake !== undefined) {
    shake.default = 0.99
  }
  check('扩展对象缺省变化改变 hash', (await computeCatalogHash(changed)) !== hash)

  const changedJudgment = structuredClone(catalog) as FieldCatalog
  const min = changedJudgment.triggers.judgments?.[JUDGMENT_ID]?.args.find((entry) => entry.key === 'min')
  if (min !== undefined) {
    min.max = 200
  }
  check('判定参数范围变化改变 hash', (await computeCatalogHash(changedJudgment)) !== hash)

  const builtA = buildCatalog(SOURCE_COMMIT)
  const builtB = buildCatalog(SOURCE_COMMIT)
  check(
    'buildCatalog 旧目录 hash 确定',
    (await computeCatalogHash(builtA)) === (await computeCatalogHash(builtB)),
  )
  check(
    'buildCatalog 缺省扩展注册为空表',
    Object.keys(builtA.tracks[TRACK].clipTypes ?? {}).length === 0
      && Object.keys(builtA.tracks[TRACK].extensions ?? {}).length === 0
      && Object.keys(builtA.triggers.judgments ?? {}).length === 0,
  )
  check('buildCatalog 仍通过 validateCatalog', validateCatalog(builtA).length === 0, validateCatalog(builtA))

  const importedNew = await importSchemaText(JSON.stringify(wire), buildCatalog(SOURCE_COMMIT))
  check(
    '新 wire 严格导入成功且保留注册',
    importedNew.catalog.tracks[TRACK].clipTypes?.[HANDHELD]?.kind === 'clip_type'
      && importedNew.catalog.tracks[TRACK].extensions?.[HANDHELD_SHAKE]?.clipType === HANDHELD
      && importedNew.catalog.triggers.judgments?.[JUDGMENT_ID] !== undefined,
    importedNew.catalog.tracks[TRACK],
  )

  const oldWireValue = oldWire(baseWire())
  const oldA = catalogFromSchemaGet(oldWireValue, SOURCE_COMMIT)
  const explicitEmpty = cloneJson(oldWireValue) as JsonObject
  const explicitTracks = explicitEmpty.tracks
  if (isJsonObject(explicitTracks)) {
    for (const track of Object.values(explicitTracks)) {
      if (isJsonObject(track)) {
        track.clipTypes = {}
        track.extensions = {}
      }
    }
  }
  if (isJsonObject(explicitEmpty.triggers)) {
    explicitEmpty.triggers.judgments = {}
  }
  const oldB = catalogFromSchemaGet(explicitEmpty, SOURCE_COMMIT)
  const importedOld = await importSchemaText(JSON.stringify(oldWireValue), buildCatalog(SOURCE_COMMIT))
  check(
    '旧 schema 缺扩展键严格导入成功',
    Object.keys(importedOld.catalog.tracks[TRACK].clipTypes ?? {}).length === 0
      && Object.keys(importedOld.catalog.tracks[TRACK].extensions ?? {}).length === 0
      && Object.keys(importedOld.catalog.triggers.judgments ?? {}).length === 0,
    importedOld.catalog.tracks[TRACK],
  )
  check(
    '旧 schema 缺键与显式空表 hash 一致',
    (await computeCatalogHash(oldA)) === (await computeCatalogHash(oldB)),
  )
  check(
    '旧 schema 缺扩展键归一为空表',
    Object.keys(oldA.tracks[TRACK].clipTypes ?? {}).length === 0
      && Object.keys(oldA.tracks[TRACK].extensions ?? {}).length === 0
      && Object.keys(oldA.triggers.judgments ?? {}).length === 0,
  )
}

async function reconcileGroup(local: FieldCatalog): Promise<void> {
  const remoteWire = withExtensions(baseWire())
  const camera = cameraTrack(remoteWire)
  const extensions = camera.extensions
  if (isJsonObject(extensions)) {
    delete extensions[SHAKE]
    extensions[NEW_EXTENSION] = {
      id: NEW_EXTENSION,
      kind: 'extension',
      scope: 'ordinary_clip',
      clipType: null,
      objects: { shake: customObject('shake', { default: 0.3, min: 0, max: 1 }) },
    }
  }
  const clipTypes = camera.clipTypes
  if (isJsonObject(clipTypes)) {
    delete clipTypes[STATIC_TYPE]
  }
  const judgments = triggersOf(remoteWire).judgments
  if (isJsonObject(judgments) && isJsonObject(judgments[JUDGMENT_ID])) {
    delete judgments[JUDGMENT_ID].min
  }

  const remoteRaw = catalogFromSchemaGet(remoteWire, SOURCE_COMMIT)
  const remote = sealCatalog(remoteRaw, await computeCatalogHash(remoteRaw))
  const report = diffCatalog(local, remote, {
    gameVersion: 'test',
    modVersion: 'test',
    capturedAt: '2026-01-01T00:00:00Z',
  })

  const extensionDrift = report.entries.find(
    (entry) => entry.segment === 'tracks' && entry.key === SHAKE && entry.kind === 'missing',
  )
  check(
    '扩展注册消失产生 missing 且保留原注册数据',
    extensionDrift !== undefined
      && isJsonObject(extensionDrift.local)
      && extensionDrift.local.id === SHAKE
      && Array.isArray(extensionDrift.local.objects),
    extensionDrift,
  )
  const extensionObjectDrift = report.entries.find(
    (entry) => entry.segment === 'tracks'
      && entry.scope.includes(SHAKE)
      && entry.key === 'shake'
      && entry.kind === 'missing',
  )
  check('扩展对象条目消失逐条报告', extensionObjectDrift !== undefined, extensionObjectDrift)

  const clipTypeDrift = report.entries.find(
    (entry) => entry.segment === 'tracks' && entry.key === STATIC_TYPE && entry.kind === 'missing',
  )
  check(
    '片段类型注册消失产生 missing 且保留原注册数据',
    clipTypeDrift !== undefined && isJsonObject(clipTypeDrift.local) && clipTypeDrift.local.id === STATIC_TYPE,
    clipTypeDrift,
  )

  const judgmentArgDrift = report.entries.find(
    (entry) => entry.segment === 'triggers'
      && entry.scope.includes(JUDGMENT_ID)
      && entry.key === 'min'
      && entry.kind === 'missing',
  )
  check('判定参数消失逐条报告', judgmentArgDrift !== undefined, judgmentArgDrift)

  const removedWire = withExtensions(baseWire())
  const removedJudgments = triggersOf(removedWire).judgments
  if (isJsonObject(removedJudgments)) {
    delete removedJudgments[JUDGMENT_ID]
  }
  const removedRaw = catalogFromSchemaGet(removedWire, SOURCE_COMMIT)
  const removed = sealCatalog(removedRaw, await computeCatalogHash(removedRaw))
  const removedReport = diffCatalog(local, removed, {
    gameVersion: 'test',
    modVersion: 'test',
    capturedAt: '2026-01-01T00:00:00Z',
  })
  const judgmentDrift = removedReport.entries.find(
    (entry) => entry.segment === 'triggers' && entry.key === JUDGMENT_ID && entry.kind === 'missing',
  )
  check(
    '判定注册消失产生 missing 且保留原注册数据',
    judgmentDrift !== undefined
      && isJsonObject(judgmentDrift.local)
      && judgmentDrift.local.id === JUDGMENT_ID
      && Array.isArray(judgmentDrift.local.args),
    judgmentDrift,
  )

  const addedDrift = report.entries.find(
    (entry) => entry.segment === 'tracks' && entry.key === NEW_EXTENSION && entry.kind === 'added',
  )
  check('新扩展注册产生 added 且保留远端数据', addedDrift !== undefined && isJsonObject(addedDrift.remote), addedDrift)

  check(
    '对账只读：本地注册仍在',
    local.tracks[TRACK].extensions?.[SHAKE] !== undefined && local.tracks[TRACK].clipTypes?.[STATIC_TYPE] !== undefined,
  )
}

// ── 文档：附件读取与作用域 ───────────────────────────────────────────────────

function hasProblem(
  problems: readonly { code: string; message: string; jsonPath: string }[],
  code: string,
  text: string,
): boolean {
  return problems.some((problem) => problem.code === code && problem.message.includes(text))
}

/** 扩展作用域诊断：定位到 `extensions.<id>`，并同时给出适用类型与当前类型。 */
function hasScopeProblem(
  problems: readonly { code: string; message: string; jsonPath: string }[],
  extensionId: string,
  applicable: string,
  current: string,
): boolean {
  return problems.some((problem) => problem.code === 'L94'
    && problem.jsonPath.includes(`.extensions.${extensionId}`)
    && problem.message.includes('只适用于片段类型')
    && problem.message.includes(`片段类型 ${applicable}`)
    && problem.message.includes(`当前 ${current}`))
}

function docExtensionReadGroup(index: CatalogIndex): void {
  const context = { inline: true, jsonPath: 'timeline.tracks[0].clips[0]', trackType: TRACK, catalog: index }

  const ordinary = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    extensions: { [SHAKE]: { shake: { value: 0.2 } } },
  } as JsonObject
  const ordinarySnapshot = cloneJson(ordinary)
  const ordinaryResult = readClip(ordinary, context)
  check(
    '普通片段读取 ordinary_clip 扩展',
    ordinaryResult.ok && ordinaryResult.clip.extensions?.[SHAKE]?.shake?.value === 0.2,
    ordinaryResult,
  )
  check('读取附件不修改原始 JSON', sameJson(ordinary, ordinarySnapshot))

  const typed = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    clip_type: HANDHELD,
    extensions: {
      [HANDHELD]: { mode: { value: 'soft' }, shake: { value: 0.4 } },
      [HANDHELD_SHAKE]: { shake: { value: 0.1 } },
    },
  } as JsonObject
  const typedResult = readClip(typed, context)
  check(
    '片段类型 + typed 扩展读取成功',
    typedResult.ok
      && typedResult.clip.clipType === HANDHELD
      && typedResult.clip.extensions?.[HANDHELD]?.shake?.value === 0.4
      && typedResult.clip.extensions?.[HANDHELD_SHAKE]?.shake?.value === 0.1,
    typedResult,
  )

  const wrongScope = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    extensions: { [HANDHELD_SHAKE]: { shake: { value: 0.1 } } },
  } as JsonObject
  const wrongScopeSnapshot = cloneJson(wrongScope)
  const wrongScopeResult = readClip(wrongScope, context)
  check(
    '普通片段挂 typed 扩展被诊断',
    !wrongScopeResult.ok
      && hasScopeProblem(wrongScopeResult.problems, HANDHELD_SHAKE, HANDHELD, 'ordinary_clip'),
    wrongScopeResult.problems,
  )
  check(
    '作用域不符的扩展键仍保留形状',
    wrongScopeResult.clip.extensions?.[HANDHELD_SHAKE] !== undefined,
    wrongScopeResult.clip.extensions,
  )
  check('作用域诊断不删除原始键', sameJson(wrongScope, wrongScopeSnapshot))

  const typedOrdinary = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    clip_type: HANDHELD,
    extensions: {
      [HANDHELD]: { mode: { value: 'soft' } },
      [SHAKE]: { shake: { value: 0.2 } },
    },
  } as JsonObject
  const typedOrdinaryResult = readClip(typedOrdinary, context)
  check(
    '片段类型挂 ordinary 扩展被诊断',
    !typedOrdinaryResult.ok
      && hasScopeProblem(typedOrdinaryResult.problems, SHAKE, 'ordinary_clip', HANDHELD),
    typedOrdinaryResult.problems,
  )

  const unknownExtension = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    extensions: { [UNKNOWN_ID]: { shake: { value: 1 } } },
  } as JsonObject
  const unknownResult = readClip(unknownExtension, context)
  check(
    '未知扩展 id 明确诊断且不静默删除',
    !unknownResult.ok
      && hasProblem(unknownResult.problems, 'L94', UNKNOWN_ID)
      && unknownResult.clip.extensions?.[UNKNOWN_ID] !== undefined,
    unknownResult,
  )

  const unknownClipType = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    clip_type: UNKNOWN_ID,
  } as JsonObject
  const unknownClipTypeResult = readClip(unknownClipType, context)
  check(
    '未知片段类型明确诊断且保留原文',
    !unknownClipTypeResult.ok
      && hasProblem(unknownClipTypeResult.problems, 'L94', UNKNOWN_ID)
      && unknownClipTypeResult.clip.clipType === UNKNOWN_ID,
    unknownClipTypeResult,
  )

  const badPath = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    clip_type: HANDHELD,
    extensions: { [HANDHELD]: { mode: { value: 'soft' }, bogus: { value: 1 } } },
  } as JsonObject
  const badPathResult = readClip(badPath, context)
  check(
    '扩展未登记对象路径被诊断',
    !badPathResult.ok && hasProblem(badPathResult.problems, 'L94', 'bogus'),
    badPathResult.problems,
  )

  const requiresBad = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    clip_type: HANDHELD,
    extensions: { [HANDHELD]: { mode: { value: 'soft' }, gain: { value: 0.5 } } },
  } as JsonObject
  const requiresBadResult = readClip(requiresBad, context)
  check(
    '扩展 requires 不满足被诊断',
    !requiresBadResult.ok && hasProblem(requiresBadResult.problems, 'L94', 'requires'),
    requiresBadResult.problems,
  )

  const requiresOk = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    clip_type: HANDHELD,
    extensions: { [HANDHELD]: { mode: { value: 'hard' }, gain: { value: 0.5 } } },
  } as JsonObject
  check('扩展 requires 满足时通过', readClip(requiresOk, context).ok)

  const missingRequired = {
    start_time: 0,
    duration: DURATION,
    objects: { 'position.x': { value: 0 } },
    clip_type: HANDHELD,
    extensions: { [HANDHELD]: { shake: { value: 0.2 } } },
  } as JsonObject
  const missingRequiredResult = readClip(missingRequired, context)
  check(
    '扩展必填对象缺失被诊断',
    !missingRequiredResult.ok && hasProblem(missingRequiredResult.problems, 'L94', '必填'),
    missingRequiredResult.problems,
  )

  const standalone = readClipAttachments(
    { clip_type: HANDHELD, extensions: { [HANDHELD]: { mode: { value: 'soft' }, shake: { value: 0.2 } } } },
    { jsonPath: 'clips[0]', trackType: TRACK, catalog: index, duration: DURATION, infinite: false },
  )
  check('独立片段附件读取入口可用', standalone.ok && standalone.attachments.clipType === HANDHELD, standalone)
}

// ── 文档：命令、撤销、持久化 ─────────────────────────────────────────────────

function baseScript(): JsonObject {
  return {
    meta: { id: 'ext_doc', name: 'Ext Doc', author: 'tester' },
    timeline: {
      tracks: [
        {
          type: TRACK,
          clips: [
            { start_time: 0, duration: DURATION, objects: { 'position.x': { value: 0 } } },
            { start_time: DURATION, duration: DURATION, objects: { 'position.x': { value: 1 } } },
          ],
        },
      ],
    },
  }
}

/** 活动会话夹具：一份 CAMERA clip + 第三方轨道片段（首轮导入打开，第二轮导入后保持不变）。 */
function sessionScript(): JsonObject {
  return {
    meta: { id: 'session_doc', name: 'Session Doc', author: 'tester' },
    timeline: {
      tracks: [
        {
          type: TRACK,
          clips: [
            { start_time: 0, duration: DURATION, objects: { 'position.x': { value: 0 } } },
            { start_time: DURATION, duration: DURATION, objects: { 'position.x': { value: 1 } } },
          ],
        },
        {
          type: ORBIT_TRACK,
          clips: [
            {
              start_time: 0,
              duration: 4,
              clip_type: ORBIT_ARC,
              objects: { radius: { value: 3 } },
              extensions: {
                [ORBIT_ARC]: { sweep: { value: 45 } },
                [ORBIT_TAG]: { label: { value: 'orbit' } },
              },
            },
          ],
        },
      ],
    },
  }
}

function openStore(index: CatalogIndex, raw: JsonObject): DocStore {
  const keys = metaKeys(index)
  const parsed = parseDoc(cloneJson(raw), { metaKeys: keys })
  if (!parsed.ok) {
    throw new Error(`夹具无法打开：${parsed.issues.map((issue) => issue.message).join('；')}`)
  }
  const store = new DocStore({ catalog: index, metaKeys: keys })
  store.open(parsed.doc, 'schema-extensions.json')
  return store
}

function clipOf(store: DocStore, clipKey: string): JsonObject {
  const handle = store.registry.handle(clipKey)
  if (handle === undefined) {
    throw new Error(`片段不存在: ${clipKey}`)
  }
  return handle.clip
}

function extensionPayload(store: DocStore, clipKey: string, extensionId: string): JsonObject | undefined {
  const extensions = clipOf(store, clipKey).extensions
  if (!isJsonObject(extensions)) {
    return undefined
  }
  const payload = extensions[extensionId]
  return isJsonObject(payload) ? payload : undefined
}

function extensionValue(store: DocStore, clipKey: string, extensionId: string, path: string): JsonValue | undefined {
  const property = extensionPayload(store, clipKey, extensionId)?.[path]
  return isJsonObject(property) ? property.value : undefined
}

function issueAt(issues: readonly DocIssue[], fragment: string): boolean {
  return issues.some((issue) => issue.jsonPath.includes(fragment))
}

function docCommandGroup(index: CatalogIndex): void {
  const store = openStore(index, baseScript())
  const handles = store.registry.handles()
  const ordinaryKey = handles[0].key
  const typedKey = handles[1].key

  const ordinaryWrite = store.commit({
    kind: 'extension.setValue',
    clipKey: ordinaryKey,
    extensionId: SHAKE,
    path: 'shake',
    value: 0.2,
  })
  check(
    '普通片段扩展 setValue 写入',
    ordinaryWrite.ok && extensionValue(store, ordinaryKey, SHAKE, 'shake') === 0.2,
    ordinaryWrite,
  )

  const setType = store.commit({ kind: 'clip.setClipType', clipKey: typedKey, clipType: HANDHELD })
  check(
    'clip.setClipType 写入',
    setType.ok && clipOf(store, typedKey).clip_type === HANDHELD,
    setType,
  )

  const addPayload = store.commit({ kind: 'extension.add', clipKey: typedKey, extensionId: HANDHELD })
  check(
    'extension.add 创建片段类型载荷',
    addPayload.ok && extensionPayload(store, typedKey, HANDHELD) !== undefined,
    addPayload,
  )

  const typeValue = store.commit({
    kind: 'extension.setValue',
    clipKey: typedKey,
    extensionId: HANDHELD,
    path: 'shake',
    value: 0.4,
  })
  check(
    '片段类型载荷 setValue 写入',
    typeValue.ok && extensionValue(store, typedKey, HANDHELD, 'shake') === 0.4,
    typeValue,
  )

  const typeMode = store.commit({
    kind: 'extension.setValue',
    clipKey: typedKey,
    extensionId: HANDHELD,
    path: 'mode',
    value: 'soft',
  })
  check(
    '片段类型载荷 enum 写入',
    typeMode.ok && extensionValue(store, typedKey, HANDHELD, 'mode') === 'soft',
    typeMode,
  )

  const typeFrames = store.commit({
    kind: 'extension.setKeyframes',
    clipKey: typedKey,
    extensionId: HANDHELD,
    path: 'shake',
    keyframes: [
      { time: 0, value: 0.1 },
      { time: 2, value: 0.8 },
    ],
  })
  const frames = extensionPayload(store, typedKey, HANDHELD)?.shake
  check(
    '片段类型载荷 setKeyframes 写入',
    typeFrames.ok && isJsonObject(frames) && Array.isArray(frames.keyframes) && frames.keyframes.length === 2,
    typeFrames,
  )

  const scopedValue = store.commit({
    kind: 'extension.setValue',
    clipKey: typedKey,
    extensionId: HANDHELD_SHAKE,
    path: 'shake',
    value: 0.1,
  })
  check(
    'typed 扩展 setValue 写入',
    scopedValue.ok && extensionValue(store, typedKey, HANDHELD_SHAKE, 'shake') === 0.1,
    scopedValue,
  )

  const beforeUndo = JSON.stringify(serializeDoc(store.doc as ScriptDoc))
  check('撤销栈可用', store.canUndo())
  const undoOne = store.undo()
  check(
    '撤销移除 typed 扩展值',
    undoOne && extensionValue(store, typedKey, HANDHELD_SHAKE, 'shake') === undefined,
    extensionValue(store, typedKey, HANDHELD_SHAKE, 'shake'),
  )
  const undoTwo = store.undo()
  check(
    '再撤销恢复片段类型载荷',
    undoTwo && isJsonObject(extensionPayload(store, typedKey, HANDHELD)?.shake)
      && extensionValue(store, typedKey, HANDHELD, 'shake') === 0.4,
    extensionPayload(store, typedKey, HANDHELD),
  )
  const redoOne = store.redo()
  const redoneFrames = extensionPayload(store, typedKey, HANDHELD)?.shake
  check(
    '重做恢复 setKeyframes 结果',
    redoOne && isJsonObject(redoneFrames)
      && Array.isArray(redoneFrames.keyframes) && redoneFrames.keyframes.length === 2
      && extensionValue(store, typedKey, HANDHELD_SHAKE, 'shake') === undefined,
    redoneFrames,
  )
  const redoTwo = store.redo()
  check(
    '再重做恢复 typed 扩展值',
    redoTwo && extensionValue(store, typedKey, HANDHELD_SHAKE, 'shake') === 0.1
      && JSON.stringify(serializeDoc(store.doc as ScriptDoc)) === beforeUndo,
    extensionValue(store, typedKey, HANDHELD_SHAKE, 'shake'),
  )

  const wrongScopeCommand = store.commit({
    kind: 'extension.setValue',
    clipKey: typedKey,
    extensionId: SHAKE,
    path: 'shake',
    value: 0.2,
  })
  check(
    '命令拒绝 ordinary 扩展用于片段类型',
    !wrongScopeCommand.ok && String(wrongScopeCommand.error).includes('只适用于片段类型'),
    wrongScopeCommand,
  )

  const unknownExtensionCommand = store.commit({
    kind: 'extension.setValue',
    clipKey: typedKey,
    extensionId: UNKNOWN_ID,
    path: 'shake',
    value: 0.2,
  })
  check(
    '命令拒绝未知扩展 id',
    !unknownExtensionCommand.ok && String(unknownExtensionCommand.error).includes('未登记'),
    unknownExtensionCommand,
  )

  const unknownPathCommand = store.commit({
    kind: 'extension.setValue',
    clipKey: typedKey,
    extensionId: HANDHELD,
    path: 'bogus',
    value: 0.2,
  })
  check(
    '命令拒绝未登记扩展路径',
    !unknownPathCommand.ok && String(unknownPathCommand.error).includes('未登记'),
    unknownPathCommand,
  )

  const unknownTypeCommand = store.commit({ kind: 'clip.setClipType', clipKey: typedKey, clipType: UNKNOWN_ID })
  check(
    '命令拒绝未知片段类型',
    !unknownTypeCommand.ok && String(unknownTypeCommand.error).includes('未登记'),
    unknownTypeCommand,
  )

  const saved = serializeDoc(store.doc as ScriptDoc)
  const savedClip = ((saved.timeline as JsonObject).tracks as JsonValue[])[0] as JsonObject
  const savedClips = savedClip.clips as JsonValue[]
  check(
    '保存结果保留 clip_type / extensions',
    isJsonObject(savedClips[1])
      && savedClips[1].clip_type === HANDHELD
      && isJsonObject(savedClips[1].extensions),
    savedClips[1],
  )

  const reopened = openStore(index, saved)
  const reopenedIssues = reopened.validateLocal()
  check(
    '保存重开后附件诊断为空',
    !reopenedIssues.some((issue) => issue.code === 'L94'),
    reopenedIssues,
  )
  const reopenedClip = ((reopened.doc as ScriptDoc).timeline.tracks as JsonValue[])[0] as JsonObject
  const reopenedClips = reopenedClip.clips as JsonValue[]
  check(
    '保存重开后附件内容一致',
    isJsonObject(reopenedClips[1])
      && reopenedClips[1].clip_type === HANDHELD
      && isJsonObject(reopenedClips[1].extensions),
    reopenedClips[1],
  )

  const cleared = store.commit({ kind: 'clip.setClipType', clipKey: typedKey, clipType: null })
  check(
    '清除 clip_type 不删除既有扩展键',
    cleared.ok && clipOf(store, typedKey).clip_type === undefined && clipOf(store, typedKey).extensions !== undefined,
    clipOf(store, typedKey),
  )
  const clearedIssues = store.validateLocal()
  check(
    '清除 clip_type 后 typed 扩展给出作用域诊断',
    clearedIssues.some((issue) => issue.code === 'L94' && issue.jsonPath.includes(HANDHELD_SHAKE)),
    clearedIssues.filter((issue) => issue.code === 'L94'),
  )

  const unknownDoc = baseScript()
  ;((unknownDoc.timeline as JsonObject).tracks as JsonValue[])[0] = {
    type: TRACK,
    clips: [
      {
        start_time: 0,
        duration: DURATION,
        objects: { 'position.x': { value: 0 } },
        extensions: { [UNKNOWN_ID]: { shake: { value: 1 } } },
      },
    ],
  }
  const unknownStore = openStore(index, unknownDoc)
  const unknownIssues = unknownStore.validateLocal()
  check(
    '打开含未知扩展的脚本给出诊断',
    unknownIssues.some((issue) => issue.code === 'L94' && issue.jsonPath.includes(UNKNOWN_ID)),
    unknownIssues.filter((issue) => issue.code === 'L94'),
  )
  const unknownSaved = serializeDoc(unknownStore.doc as ScriptDoc)
  const unknownSavedTrack = ((unknownSaved.timeline as JsonObject).tracks as JsonValue[])[0] as JsonObject
  const unknownSavedClip = (unknownSavedTrack.clips as JsonValue[])[0] as JsonObject
  check(
    '未知扩展键保存后不消失',
    isJsonObject(unknownSavedClip.extensions) && isJsonObject(unknownSavedClip.extensions[UNKNOWN_ID]),
    unknownSavedClip,
  )
  const unknownReopened = openStore(index, unknownSaved)
  check(
    '未知扩展键重开后仍诊断',
    unknownReopened.validateLocal().some((issue) => issue.code === 'L94' && issue.jsonPath.includes(UNKNOWN_ID)),
  )

  // Issue #4：宿主对象路径只要含 `extensions` 片段，就仍是宿主问题，不能按片段根附件域豁免。
  const hostPathDoc: JsonObject = {
    meta: { id: 'host_path', name: 'Host Path', author: 'tester' },
    timeline: {
      tracks: [{
        type: TRACK,
        clips: [{
          start_time: 0,
          duration: 2,
          objects: { 'position.x': { value: 0 }, 'position.extensions': { value: 1 } },
        }],
      }],
    },
  }
  const hostPathStore = openStore(index, hostPathDoc)
  const hostPathKey = hostPathStore.registry.handles()[0].key
  const hostPathBefore = JSON.stringify(serializeDoc(hostPathStore.doc as ScriptDoc))
  const hostPathWrite = hostPathStore.commit({
    kind: 'object.setValue',
    clipKey: hostPathKey,
    path: 'position.x',
    value: 5,
  })
  const hostObjects = clipOf(hostPathStore, hostPathKey).objects as JsonObject
  const hostPosition = hostObjects['position.x'] as JsonObject
  check(
    '宿主对象路径含 extensions 片段仍阻断写入且不写值',
    !hostPathWrite.ok
      && String(hostPathWrite.error).includes('未登记的对象路径: position.extensions')
      && hostPosition.value === 0
      && JSON.stringify(serializeDoc(hostPathStore.doc as ScriptDoc)) === hostPathBefore,
    hostPathWrite,
  )
  const hostIssues = hostPathStore.validateLocal()
  check(
    '宿主问题定位到 objects.position.extensions 而非附件域',
    hostIssues.some((issue) => issue.code === 'L34'
      && issue.severity === 'block'
      && issue.jsonPath === 'timeline.tracks[0].clips[0].objects.position.extensions'),
    hostIssues.filter((issue) => issue.code === 'L34'),
  )
}

// ── 行为：judgment 静态参数与组合器共用 ───────────────────────────────────────

function judgmentContext(index: CatalogIndex): {
  selfScriptId: string | undefined
  knownScriptIds: string[]
  judgments: ReturnType<CatalogIndex['judgments']>
} {
  return { selfScriptId: undefined, knownScriptIds: [], judgments: index.judgments() }
}

function hasCode(problems: readonly { code: string; jsonPath: string }[], code: string): boolean {
  return problems.some((problem) => problem.code === code)
}

function judgmentValidationGroup(index: CatalogIndex): void {
  const judgments = index.judgments()
  const valid = { id: JUDGMENT_ID, args: { min: 1, label: 'a' } } as JsonObject

  check('合法判定参数无诊断', validateJudgmentData(valid, 'judgment', judgments).length === 0)

  const unknown = { id: UNKNOWN_ID, args: {} } as JsonObject
  const unknownIssues = validateJudgmentData(unknown, 'judgment', judgments)
  check(
    '未知判定 id 给出诊断',
    hasCode(unknownIssues, 'JUDGMENT_ID_UNKNOWN') && unknownIssues.some((issue) => issue.jsonPath === 'judgment.id'),
    unknownIssues,
  )
  check('未知判定 id 原文不被改写', unknown.id === UNKNOWN_ID)

  const keyframes = {
    id: JUDGMENT_ID,
    args: { min: { keyframes: [{ time: 0, value: 1 }] }, label: 'a' },
  } as JsonObject
  const keyframeIssues = validateJudgmentData(keyframes, 'judgment', judgments)
  check(
    '判定参数拒绝关键帧',
    hasCode(keyframeIssues, 'JUDGMENT_ARG_KEYFRAMES')
      && keyframeIssues.some((issue) => issue.jsonPath === 'judgment.args.min'),
    keyframeIssues,
  )

  const envelope = {
    id: JUDGMENT_ID,
    args: { min: { value: 1 }, label: 'a' },
  } as JsonObject
  check('判定参数拒绝 { value } 包装', hasCode(validateJudgmentData(envelope, 'judgment', judgments), 'JUDGMENT_ARG_KEYFRAMES'))

  const missing = { id: JUDGMENT_ID, args: { min: 1 } } as JsonObject
  check('判定缺失必填参数被诊断', hasCode(validateJudgmentData(missing, 'judgment', judgments), 'JUDGMENT_ARG_REQUIRED'))

  const range = { id: JUDGMENT_ID, args: { min: 200, label: 'a' } } as JsonObject
  check('判定参数越界被诊断', hasCode(validateJudgmentData(range, 'judgment', judgments), 'JUDGMENT_ARG_RANGE'))

  const unknownArg = { id: JUDGMENT_ID, args: { min: 1, label: 'a', bogus: 1 } } as JsonObject
  check('判定未知参数被诊断', hasCode(validateJudgmentData(unknownArg, 'judgment', judgments), 'JUDGMENT_ARG_UNKNOWN'))

  const badArgs = { id: JUDGMENT_ID, args: [1] } as JsonObject
  check('判定 args 非对象被诊断', hasCode(validateJudgmentData(badArgs, 'judgment', judgments), 'JUDGMENT_ARGS_TYPE'))

  const extraKey = { id: JUDGMENT_ID, args: { min: 1, label: 'a' }, extra: 1 } as JsonObject
  check('判定节点未知键被诊断', hasCode(validateJudgmentData(extraKey, 'judgment', judgments), 'JUDGMENT_UNKNOWN_KEY'))

  check(
    '无目录时不判未知判定 id（旧会话兼容）',
    validateJudgmentData(unknown, 'judgment', undefined).length === 0,
  )

  // ── 触发器：顶层 + all_of / any 任意合法层 ──
  const context = judgmentContext(index)
  const top = parseTriggerNode({ type: JUDGMENT_TYPE, conditions: valid }, 0)
  check('触发器顶层 judgment 合法', validateTriggerConditions(top, context).length === 0)

  const combined = parseTriggerNode(
    {
      type: 'all_of',
      continuity: { window: 1 },
      conditions: {
        list: [
          { type: JUDGMENT_TYPE, conditions: valid },
          { type: 'login', conditions: {} },
        ],
      },
    },
    0,
  )
  check('触发器 all_of 内 judgment 合法', validateTriggerConditions(combined, context).length === 0)

  const nested = parseTriggerNode(
    {
      type: 'all_of',
      continuity: { window: 1 },
      conditions: {
        list: [
          {
            type: 'any',
            conditions: {
              list: [{ type: JUDGMENT_TYPE, conditions: valid }],
            },
          },
        ],
      },
    },
    0,
  )
  check('触发器 any 嵌套 judgment 合法', validateTriggerConditions(nested, context).length === 0)

  const nestedUnknown = parseTriggerNode(
    {
      type: 'all_of',
      continuity: { window: 1 },
      conditions: {
        list: [{ type: 'any', conditions: { list: [{ type: JUDGMENT_TYPE, conditions: unknown }] } }],
      },
    },
    0,
  )
  const nestedUnknownIssues = validateTriggerConditions(nestedUnknown, context)
  check(
    '触发器嵌套未知判定 id 诊断定位到子项',
    hasCode(nestedUnknownIssues, 'JUDGMENT_ID_UNKNOWN')
      && nestedUnknownIssues.some((issue) => issue.jsonPath.includes('list[0].conditions.list[0].conditions.id')),
    nestedUnknownIssues,
  )

  const nestedKeyframes = parseTriggerNode(
    {
      type: 'any',
      conditions: { list: [{ type: JUDGMENT_TYPE, conditions: keyframes }] },
    },
    0,
  )
  check(
    '触发器嵌套判定参数关键帧被拒绝',
    hasCode(validateTriggerConditions(nestedKeyframes, context), 'JUDGMENT_ARG_KEYFRAMES'),
  )

  check(
    '无目录时触发器不判未知判定 id',
    !hasCode(validateTriggerConditions(parseTriggerNode({ type: JUDGMENT_TYPE, conditions: unknown }, 0), {
      selfScriptId: undefined,
      knownScriptIds: [],
    }), 'JUDGMENT_ID_UNKNOWN'),
  )

  // ── 规则：顶层 + 任意组合器层 ──
  check(
    '规则顶层 judgment 合法',
    validateRuleCondition({ type: JUDGMENT_TYPE, conditions: valid }, { judgments }).length === 0,
  )
  const ruleCombined = {
    type: 'all_of',
    list: [
      { type: JUDGMENT_TYPE, conditions: valid },
      { type: 'time', at: 1 },
    ],
  } as JsonObject
  check('规则 all_of 内 judgment 合法', validateRuleCondition(ruleCombined, { judgments }).length === 0)

  const ruleNested = {
    type: 'any',
    list: [
      {
        type: 'all_of',
        conditions: { list: [{ type: JUDGMENT_TYPE, conditions: valid }] },
      },
    ],
  } as JsonObject
  check('规则 any / all_of 嵌套 judgment 合法', validateRuleCondition(ruleNested, { judgments }).length === 0)

  const ruleUnknown = {
    type: 'any',
    list: [{ type: JUDGMENT_TYPE, conditions: unknown }],
  } as JsonObject
  const ruleUnknownIssues = validateRuleCondition(ruleUnknown, { judgments })
  check(
    '规则嵌套未知判定 id 诊断定位到子项',
    hasCode(ruleUnknownIssues, 'JUDGMENT_ID_UNKNOWN')
      && ruleUnknownIssues.some((issue) => issue.jsonPath.includes('list[0].conditions.id')),
    ruleUnknownIssues,
  )

  const ruleKeyframes = {
    type: JUDGMENT_TYPE,
    conditions: keyframes,
  } as JsonObject
  check(
    '规则判定参数关键帧被拒绝',
    hasCode(validateRuleCondition(ruleKeyframes, { judgments }), 'JUDGMENT_ARG_KEYFRAMES'),
  )

  const flatJudgment = { type: JUDGMENT_TYPE, id: JUDGMENT_ID, args: { min: 1, label: 'a' } } as JsonObject
  check(
    '规则判定平铺旧形态被诊断但参数仍校验',
    hasCode(validateRuleCondition(flatJudgment, { judgments }), 'RULE_CONDITION_JUDGMENT_SHAPE'),
  )

  check(
    '既有规则条件类型不受影响',
    validateRuleCondition({ type: 'time', at: 1 }, { judgments }).length === 0,
  )
}

function judgmentDocumentGroup(index: CatalogIndex): void {
  const valid = { id: JUDGMENT_ID, args: { min: 1, label: 'a' } }
  const unknown = { id: UNKNOWN_ID, args: {} }
  const keyframes = {
    id: JUDGMENT_ID,
    args: { min: { keyframes: [{ time: 0, value: 1 }] }, label: 'b' },
  }

  const doc = baseScript()
  ;(doc.meta as JsonObject).triggers = [
    { id: 't_valid', type: JUDGMENT_TYPE, conditions: valid },
    {
      id: 't_unknown',
      type: 'all_of',
      continuity: { window: 1 },
      conditions: { list: [{ type: JUDGMENT_TYPE, conditions: unknown }] },
    },
    { id: 't_keyframes', type: JUDGMENT_TYPE, conditions: keyframes },
  ]
  doc.rules = [
    {
      id: 'r_valid',
      condition: { type: JUDGMENT_TYPE, conditions: valid },
      actions: [{ type: 'pause' }],
    },
    {
      id: 'r_unknown',
      condition: { type: 'all_of', list: [{ type: JUDGMENT_TYPE, conditions: unknown }] },
      actions: [{ type: 'pause' }],
    },
  ]

  const store = openStore(index, doc)
  const issues = store.validateLocal()
  check(
    '文档顶层合法 judgment 无诊断',
    !issueAt(issues, 'meta.triggers[0].conditions'),
  )
  check(
    '文档触发器嵌套未知判定 id 有诊断',
    issueAt(issues, 'meta.triggers[1].conditions.list[0].conditions.id'),
    issues.filter((issue) => issue.jsonPath.includes('meta.triggers[1]')),
  )
  check(
    '文档触发器判定参数关键帧有诊断',
    issueAt(issues, 'meta.triggers[2].conditions.args.min'),
    issues.filter((issue) => issue.jsonPath.includes('meta.triggers[2]')),
  )
  check(
    '文档规则顶层合法 judgment 无诊断',
    !issueAt(issues, 'rules[0].condition'),
  )
  check(
    '文档规则嵌套未知判定 id 有诊断',
    issueAt(issues, 'rules[1].condition.list[0].conditions.id'),
    issues.filter((issue) => issue.jsonPath.includes('rules[1]')),
  )

  const saved = serializeDoc(store.doc as ScriptDoc)
  const savedTriggers = ((saved.meta as JsonObject).triggers as JsonValue[])
  const savedUnknown = savedTriggers[1] as JsonObject
  const savedUnknownConditions = savedUnknown.conditions as JsonObject
  const savedUnknownList = savedUnknownConditions.list as JsonValue[]
  const savedUnknownChild = savedUnknownList[0] as JsonObject
  check(
    '未知判定 id 保存后原文保留',
    isJsonObject(savedUnknownChild.conditions)
      && (savedUnknownChild.conditions as JsonObject).id === UNKNOWN_ID,
    savedUnknown,
  )
  const reopened = openStore(index, saved)
  check(
    '未知判定 id 重开后仍诊断',
    issueAt(reopened.validateLocal(), 'meta.triggers[1].conditions.list[0].conditions.id'),
  )

  // 写回：触发器顶层 judgment + 参数修改 + 撤销 / 重做。
  const writeStore = openStore(index, baseScript())
  const addTrigger = writeStore.commit({
    kind: 'trigger.add',
    index: 0,
    fields: { type: JUDGMENT_TYPE, conditions: valid },
  })
  check('trigger.add 写入顶层 judgment', addTrigger.ok, addTrigger)
  const modifyTrigger = writeStore.commit({
    kind: 'trigger.setConditions',
    triggerIdentity: `${JUDGMENT_TYPE}#0`,
    patch: { args: { min: 2, label: 'a' } },
  })
  check('trigger.setConditions 修改判定参数', modifyTrigger.ok, modifyTrigger)
  const triggerAfter = (((writeStore.doc as ScriptDoc).meta.triggers as JsonValue[])[0] as JsonObject)
  check(
    '触发器判定参数写回读出一致',
    isJsonObject(triggerAfter.conditions) && isJsonObject(triggerAfter.conditions.args)
      && triggerAfter.conditions.args.min === 2,
    triggerAfter,
  )
  const undoTrigger = writeStore.undo()
  const triggerUndone = (((writeStore.doc as ScriptDoc).meta.triggers as JsonValue[])[0] as JsonObject)
  check(
    '触发器判定参数撤销',
    undoTrigger && isJsonObject(triggerUndone.conditions) && isJsonObject(triggerUndone.conditions.args)
      && triggerUndone.conditions.args.min === 1,
    triggerUndone,
  )
  const redoTrigger = writeStore.redo()
  const triggerRedone = (((writeStore.doc as ScriptDoc).meta.triggers as JsonValue[])[0] as JsonObject)
  check(
    '触发器判定参数重做',
    redoTrigger && isJsonObject(triggerRedone.conditions) && isJsonObject(triggerRedone.conditions.args)
      && triggerRedone.conditions.args.min === 2,
    triggerRedone,
  )

  // 写回：all_of 嵌套 judgment。
  const addNestedTrigger = writeStore.commit({
    kind: 'trigger.add',
    index: 1,
    fields: {
      type: 'all_of',
      continuity: { window: 1 },
      conditions: { list: [{ type: JUDGMENT_TYPE, conditions: valid }] },
    },
  })
  check('trigger.add 写入 all_of 嵌套 judgment', addNestedTrigger.ok, addNestedTrigger)
  const nestedPatch = writeStore.commit({
    kind: 'trigger.setConditions',
    triggerIdentity: 'all_of#1',
    patch: {
      list: [{ type: JUDGMENT_TYPE, conditions: { id: JUDGMENT_ID, args: { min: 4, label: 'a' } } }],
    },
  })
  check('trigger.setConditions 修改嵌套 judgment', nestedPatch.ok, nestedPatch)
  const nestedTrigger = (((writeStore.doc as ScriptDoc).meta.triggers as JsonValue[])[1] as JsonObject)
  const children = readConditionChildren(nestedTrigger.conditions as JsonObject)
  check(
    '嵌套 judgment 结构读回一致',
    children.length === 1
      && children[0].type === JUDGMENT_TYPE
      && isJsonObject(children[0].conditions.args)
      && children[0].conditions.args.min === 4,
    children,
  )

  // 写回：规则条件树任意组合器层 + 撤销 / 持久化。
  const addRule = writeStore.commit({
    kind: 'rule.add',
    index: 0,
    id: 'r_judge',
    condition: { type: JUDGMENT_TYPE, conditions: valid },
    actions: [{ type: 'pause' }],
  })
  check('rule.add 写入 judgment 条件', addRule.ok, addRule)
  const setRule = writeStore.commit({
    kind: 'rule.setCondition',
    ruleId: 'r_judge',
    condition: {
      type: 'any',
      list: [
        {
          type: 'all_of',
          conditions: {
            list: [{ type: JUDGMENT_TYPE, conditions: { id: JUDGMENT_ID, args: { min: 3, label: 'a' } } }],
          },
        },
      ],
    },
  })
  check('rule.setCondition 写入任意组合器层 judgment', setRule.ok, setRule)
  const rule = ((writeStore.doc as ScriptDoc).root.rules as JsonValue[])[0] as JsonObject
  check(
    '规则嵌套 judgment 读回一致',
    isJsonObject(rule.condition)
      && (rule.condition as JsonObject).type === 'any'
      && Array.isArray((rule.condition as JsonObject).list),
    rule.condition,
  )

  const writeSaved = serializeDoc(writeStore.doc as ScriptDoc)
  const writeReopened = openStore(index, writeSaved)
  const writeIssues = writeReopened.validateLocal()
  check(
    'judgment 写回保存重开后无判定诊断',
    !issueAt(writeIssues, 'meta.triggers[0].conditions')
      && !issueAt(writeIssues, 'meta.triggers[1].conditions')
      && !issueAt(writeIssues, 'rules[0].condition'),
    writeIssues,
  )
}

// ── 旧脚本兼容 ──────────────────────────────────────────────────────────────

function oldCompatibilityGroup(index: CatalogIndex, oldIndex: CatalogIndex): void {
  const oldScript = baseScript()
  const read = readClip(
    ((((oldScript.timeline as JsonObject).tracks as JsonValue[])[0] as JsonObject).clips as JsonValue[])[0],
    { inline: true, jsonPath: 'timeline.tracks[0].clips[0]', trackType: TRACK, catalog: index },
  )
  check('旧脚本片段读取无附件诊断', read.ok && read.clip.clipType === undefined && read.clip.extensions === undefined, read)

  const store = openStore(index, oldScript)
  check('旧脚本在新目录下无 L94', !store.validateLocal().some((issue) => issue.code === 'L94'))
  const before = serializeDoc(store.doc as ScriptDoc)
  check('旧脚本保存语义不变', sameJson(before, oldScript), before)

  const handles = store.registry.handles()
  const edit = store.commit({ kind: 'object.setValue', clipKey: handles[0].key, path: 'position.x', value: 2 })
  const editedClip = store.registry.handle(handles[0].key)?.clip
  check(
    '旧脚本对象编辑仍可用',
    edit.ok && isJsonObject(editedClip?.objects) && editedClip.objects['position.x'] !== undefined,
    edit,
  )

  const oldStore = openStore(oldIndex, oldScript)
  check('旧 schema + 旧脚本无诊断', oldStore.validateLocal().length === 0, oldStore.validateLocal())
  const oldSave = serializeDoc(oldStore.doc as ScriptDoc)
  check('旧 schema 保存语义不变', sameJson(oldSave, oldScript), oldSave)

  const unknownType = openStore(oldIndex, baseScript())
  const unknownTypeResult = unknownType.commit({
    kind: 'clip.setClipType',
    clipKey: unknownType.registry.handles()[0].key,
    clipType: HANDHELD,
  })
  check(
    '旧 schema 下选择未登记片段类型被拒绝',
    !unknownTypeResult.ok && String(unknownTypeResult.error).includes('未登记'),
    unknownTypeResult,
  )

  const catalog = buildCatalog(SOURCE_COMMIT)
  const registry = new ClipRegistry()
  const parsed = parseDoc(cloneJson(baseScript()), { metaKeys: metaKeys(indexCatalog(catalog)) })
  if (parsed.ok) {
    registry.sync(parsed.doc)
    const issues = validateStructure(parsed.doc, {
      catalog: indexCatalog(catalog),
      metaKeys: metaKeys(indexCatalog(catalog)),
      registry,
    })
    check('buildCatalog + 旧脚本无附件诊断', !issues.some((issue) => issue.code === 'L94'), issues)
  } else {
    check('buildCatalog + 旧脚本可解析', false, parsed.issues)
  }
}

// ── 活动会话：目录发布、切换与失败保留 ───────────────────────────────────────

function sessionTransport(raw: JsonObject): DocTransport & ValidationTransport {
  const fixture = cloneJson(raw)
  return {
    load: async () => ({ path: 'session.json', doc: cloneJson(fixture) }),
    save: async (path) => ({ path }),
    validate: async () => ({ ok: true, issues: [] }),
    pushScript: async () => ({ ok: true }),
    newScript: async () => ({ path: 'new.json', doc: cloneJson(fixture) }),
    seek: async () => undefined,
  }
}

/** 真实服务装配：稳定目录 facade + 真实文档服务 + 选区服务，供生产 `SchemaSession` 驱动。 */
function createSessionHarness() {
  const baseline = buildCatalog('editor-04')
  const catalog = new SchemaCatalogSession(baseline)
  const registry = new ServiceRegistryImpl()
  registry.provide(CATALOG_SERVICE, catalog.index)
  registry.provide(FIELD_CATALOG, baseline)
  const documents = new DocumentServiceImpl({
    catalog: catalog.index,
    transport: sessionTransport(sessionScript()),
    diagnostics: new DiagnosticsStore(),
  })
  const selection = new SelectionServiceImpl(documents.store)
  const session = new SchemaSession({ baseline, catalog, documents })
  return { baseline, catalog, registry, documents, selection, session }
}

function sessionState(
  harness: ReturnType<typeof createSessionHarness>,
  clipKey: string,
) {
  return {
    active: harness.catalog.active,
    revision: harness.catalog.revision,
    source: harness.catalog.source,
    remoteHash: harness.catalog.remoteHash,
    fieldCatalog: harness.catalog.fieldCatalog,
    index: harness.catalog.index,
    raw: serializeDoc(harness.documents.store.doc as ScriptDoc),
    dirty: harness.documents.dirty,
    undoDepth: harness.documents.store.undoDepth(),
    selection: harness.selection.snapshot().selection,
    playhead: harness.documents.sessionView().playhead,
    authoring: harness.documents.clipAuthoringOf(clipKey),
  }
}

function sameSessionState(
  before: ReturnType<typeof sessionState>,
  after: ReturnType<typeof sessionState>,
): boolean {
  return before.active === after.active
    && before.revision === after.revision
    && before.source === after.source
    && before.remoteHash === after.remoteHash
    && before.fieldCatalog === after.fieldCatalog
    && before.index === after.index
    && sameJson(before.raw, after.raw)
    && before.dirty === after.dirty
    && before.undoDepth === after.undoDepth
    && sameJson(before.selection as unknown as JsonValue, after.selection as unknown as JsonValue)
    && before.playhead === after.playhead
    && sameJson(before.authoring as unknown as JsonValue, after.authoring as unknown as JsonValue)
}

async function sessionSwitchGroup(): Promise<void> {
  const harness = createSessionHarness()
  const heldIndex = harness.catalog.index
  let refreshes = 0
  const unsubscribe = harness.catalog.subscribe(() => {
    refreshes += 1
  })

  check(
    '启动时 CATALOG_SERVICE 指向稳定的目录 facade',
    harness.registry.get(CATALOG_SERVICE) === heldIndex && heldIndex === harness.catalog,
    harness.registry.get(CATALOG_SERVICE),
  )
  check(
    '启动时 FIELD_CATALOG 仍是内置对账基线',
    harness.registry.get(FIELD_CATALOG) === harness.baseline
      && harness.catalog.fieldCatalog === harness.baseline,
    harness.catalog.source,
  )
  check(
    '启动时目录未激活且来源为内置',
    harness.catalog.active === false
      && harness.catalog.revision === 0
      && harness.catalog.source === 'builtin'
      && harness.catalog.clipTypes(TRACK).length === 0
      && harness.catalog.judgment(JUDGMENT_ID) === undefined,
    { active: harness.catalog.active, revision: harness.catalog.revision },
  )

  const first = await harness.session.applyText(
    JSON.stringify(withThirdPartyTrack(withExtensions(baseWire()))),
    'first.json',
  )
  const firstHashes = first.status === 'activated' ? `${first.remoteHash}/${first.hash}` : first.status
  check(
    '首次导入成功发布并刷新活动目录',
    first.status === 'activated'
      && harness.catalog.active === true
      && harness.catalog.revision === 1
      && harness.catalog.source === 'imported'
      && harness.catalog.fieldCatalog !== harness.baseline
      && refreshes === 1,
    { status: first.status, revision: harness.catalog.revision, refreshes },
  )
  check(
    '成功发布会同时给出远端 wire 与有效目录 hash',
    first.status === 'activated'
      && /^[0-9a-f]{64}$/.test(first.remoteHash)
      && /^[0-9a-f]{64}$/.test(first.hash),
    firstHashes,
  )
  check(
    '发布后服务与既有持有引用仍是同一 facade',
    harness.registry.get(CATALOG_SERVICE) === heldIndex
      && harness.catalog.index === heldIndex,
    harness.registry.get(CATALOG_SERVICE) === heldIndex,
  )
  check(
    '稳定 index 解析第三方轨道的注册',
    harness.catalog.track(ORBIT_TRACK) !== undefined
      && harness.catalog.clipType(ORBIT_TRACK, ORBIT_ARC)?.clipType === ORBIT_ARC
      && harness.catalog.extension(ORBIT_TRACK, ORBIT_TAG)?.clipType === ORBIT_ARC,
    harness.catalog.clipType(ORBIT_TRACK, ORBIT_ARC),
  )
  check(
    '稳定 index 同批解析 CAMERA 注册与判定',
    harness.catalog.clipType(TRACK, HANDHELD)?.id === HANDHELD
      && harness.catalog.extension(TRACK, SHAKE)?.id === SHAKE
      && harness.catalog.judgment(JUDGMENT_ID)?.id === JUDGMENT_ID,
    { clipTypes: harness.catalog.clipTypes(TRACK), judgments: harness.catalog.judgments() },
  )

  const opened = await harness.documents.open('session.json')
  check('活动目录下可打开含第三方轨道的文档', opened.ok, opened)
  const openIssues = harness.documents.localIssues()
  check(
    '打开时校验感知新片段注册（无 L94）',
    !openIssues.some((issue) => issue.code === 'L94'),
    openIssues,
  )

  const clips = harness.documents.clips()
  const cameraClip = clips.find((clip) => clip.trackType === TRACK)
  const orbitClip = clips.find((clip) => clip.trackType === ORBIT_TRACK)
  if (cameraClip === undefined || orbitClip === undefined) {
    throw new Error('会话夹具缺少 CAMERA 或第三方轨道片段')
  }
  const cameraKey = cameraClip.clipKey
  const orbitKey = orbitClip.clipKey

  const authoringWrite = harness.documents.commitClipAuthoring(orbitKey, (state) => {
    state.easing = 'ease_in_out'
  })
  check('作者草稿写入成功', authoringWrite.ok, authoringWrite)
  const authoringBefore = harness.documents.clipAuthoringOf(orbitKey)

  harness.selection.requestSelect({ domain: 'clip', clipKey: orbitKey })
  harness.documents.setPlayhead(12.5)
  const edit = harness.documents.commit({
    kind: 'extension.setValue',
    clipKey: orbitKey,
    extensionId: ORBIT_ARC,
    path: 'sweep',
    value: 180,
  })
  check(
    'DocStore 命令在活动注册下写入扩展值',
    edit.ok && extensionValue(harness.documents.store, orbitKey, ORBIT_ARC, 'sweep') === 180,
    edit,
  )
  check('编辑后文档为 dirty', harness.documents.dirty)

  const rawBefore = serializeDoc(harness.documents.store.doc as ScriptDoc)
  const keysBefore = harness.documents.store.registry.handles().map((handle) => handle.key)
  const undoBefore = harness.documents.store.undoDepth()
  const selectionBefore = harness.selection.snapshot().selection

  const second = await harness.session.applyFile({
    status: 'text',
    path: 'second.json',
    text: JSON.stringify(replacementWire()),
  })
  check(
    '二次有效导入替换当前注册并递增刷新版本',
    second.status === 'activated'
      && harness.catalog.revision === 2
      && harness.catalog.source === 'imported'
      && refreshes === 2,
    { status: second.status, revision: harness.catalog.revision, refreshes },
  )
  check(
    '二次导入后旧片段注册被替换',
    harness.catalog.clipType(TRACK, HANDHELD) === undefined
      && harness.catalog.extension(TRACK, SHAKE) === undefined,
    harness.catalog.clipTypes(TRACK),
  )
  check(
    '二次导入后新片段注册可查询',
    harness.catalog.clipType(TRACK, REPLACEMENT_TYPE)?.id === REPLACEMENT_TYPE
      && harness.catalog.extension(TRACK, NEW_EXTENSION)?.id === NEW_EXTENSION,
    harness.catalog.clipTypes(TRACK),
  )
  check(
    '二次导入后判定注册同批替换',
    harness.catalog.judgment(JUDGMENT_ID) === undefined
      && harness.catalog.judgment(REPLACEMENT_JUDGMENT)?.id === REPLACEMENT_JUDGMENT,
    harness.catalog.judgments(),
  )
  check(
    '第三方轨道注册随第二份 wire 刷新',
    harness.catalog.clipObjectDef(ORBIT_TRACK, ORBIT_ARC, 'sweep')?.max === 720,
    harness.catalog.clipObjectDef(ORBIT_TRACK, ORBIT_ARC, 'sweep'),
  )
  check(
    '切换后 CATALOG_SERVICE 仍解析同一稳定 facade',
    harness.registry.get(CATALOG_SERVICE) === heldIndex
      && harness.catalog.index === heldIndex,
    harness.registry.get(CATALOG_SERVICE) === heldIndex,
  )
  check(
    '切换不改写 FIELD_CATALOG 对账基线',
    harness.registry.get(FIELD_CATALOG) === harness.baseline
      && harness.catalog.fieldCatalog !== harness.baseline,
    harness.catalog.fieldCatalog === harness.baseline,
  )

  check(
    '二次导入不改写文档原始数据',
    sameJson(serializeDoc(harness.documents.store.doc as ScriptDoc), rawBefore),
  )
  check(
    '二次导入保持全部片段 clipKey',
    keysBefore.length === harness.documents.store.registry.handles().length
      && keysBefore.every((key) => harness.documents.store.registry.handle(key) !== undefined),
    harness.documents.store.registry.handles().map((handle) => handle.key),
  )
  check('二次导入保持 dirty', harness.documents.dirty)
  check(
    '二次导入保持撤销栈',
    harness.documents.store.undoDepth() === undoBefore && harness.documents.canUndo,
    harness.documents.store.undoDepth(),
  )
  check(
    '二次导入保持 selection',
    sameJson(
      harness.selection.snapshot().selection as unknown as JsonValue,
      selectionBefore as unknown as JsonValue,
    ),
    harness.selection.snapshot().selection,
  )
  check(
    '二次导入保持播放头',
    harness.documents.sessionView().playhead === 12.5,
    harness.documents.sessionView(),
  )
  check(
    '二次导入保持片段编辑草稿',
    sameJson(
      harness.documents.clipAuthoringOf(orbitKey) as unknown as JsonValue,
      authoringBefore as unknown as JsonValue,
    ),
    harness.documents.clipAuthoringOf(orbitKey),
  )

  const undoAfterSwitch = harness.documents.undo()
  check(
    '切换后撤销仍退回原扩展值且保留草稿',
    undoAfterSwitch
      && extensionValue(harness.documents.store, orbitKey, ORBIT_ARC, 'sweep') === 45
      && sameJson(
        harness.documents.clipAuthoringOf(orbitKey) as unknown as JsonValue,
        authoringBefore as unknown as JsonValue,
      ),
    extensionValue(harness.documents.store, orbitKey, ORBIT_ARC, 'sweep'),
  )
  const redoAfterSwitch = harness.documents.redo()
  check(
    '切换后重做恢复编辑值',
    redoAfterSwitch
      && extensionValue(harness.documents.store, orbitKey, ORBIT_ARC, 'sweep') === 180
      && sameJson(serializeDoc(harness.documents.store.doc as ScriptDoc), rawBefore),
    extensionValue(harness.documents.store, orbitKey, ORBIT_ARC, 'sweep'),
  )

  const newType = harness.documents.commit({
    kind: 'clip.setClipType',
    clipKey: cameraKey,
    clipType: REPLACEMENT_TYPE,
  })
  check('DocStore 命令使用二次导入的新片段注册', newType.ok, newType)
  const oldType = harness.documents.commit({
    kind: 'clip.setClipType',
    clipKey: cameraKey,
    clipType: HANDHELD,
  })
  check(
    'DocStore 命令拒绝已被替换的旧片段注册',
    !oldType.ok && String(oldType.error).includes('未登记'),
    oldType,
  )

  const addKnown = harness.documents.commit({
    kind: 'trigger.add',
    index: 0,
    fields: { type: JUDGMENT_TYPE, conditions: { id: REPLACEMENT_JUDGMENT, args: { label: 'v2' } } },
  })
  const knownIssues = harness.documents.store.validateLocal()
  check(
    'DocStore 校验感知二次导入的新判定',
    addKnown.ok && !issueAt(knownIssues, 'meta.triggers[0].conditions.id'),
    knownIssues,
  )
  const addOld = harness.documents.commit({
    kind: 'trigger.add',
    index: 1,
    fields: { type: JUDGMENT_TYPE, conditions: { id: JUDGMENT_ID, args: {} } },
  })
  const oldIssues = harness.documents.store.validateLocal()
  check(
    'DocStore 校验拒绝已被替换的旧判定 id',
    addOld.ok
      && oldIssues.some((issue) => issue.code === 'L90' && issue.jsonPath === 'meta.triggers[1].conditions.id'),
    oldIssues,
  )

  const stable = sessionState(harness, orbitKey)
  const cancelled = await harness.session.applyFile({ status: 'cancelled' })
  check(
    '取消导入保持当前目录、文档与刷新状态',
    cancelled.status === 'cancelled'
      && refreshes === 2
      && sameSessionState(stable, sessionState(harness, orbitKey)),
    cancelled,
  )
  const readFailed = await harness.session.applyFile({
    status: 'failed',
    code: 'not-found',
    message: '文件不存在',
  })
  check(
    '读取失败保持当前目录、文档与刷新状态',
    readFailed.status === 'failed'
      && refreshes === 2
      && sameSessionState(stable, sessionState(harness, orbitKey)),
    readFailed,
  )
  const invalidText = await harness.session.applyText('{', 'broken.json')
  check(
    '候选转换失败保持当前目录、文档与刷新状态',
    invalidText.status === 'failed'
      && refreshes === 2
      && sameSessionState(stable, sessionState(harness, orbitKey)),
    invalidText,
  )
  const invalidIndex = await harness.session.applyText(
    JSON.stringify(invalidCatalogWire()),
    'invalid-catalog.json',
  )
  check(
    '候选目录自检失败不发布且状态原样保留',
    invalidIndex.status === 'failed'
      && (invalidIndex.code === 'invalid-index' || invalidIndex.code === 'activation-failed')
      && refreshes === 2
      && sameSessionState(stable, sessionState(harness, orbitKey)),
    invalidIndex,
  )

  // 两阶段激活：最后一个 consumer 在预备阶段抛错时，提交与发布都不能发生。
  const stableIssues = JSON.stringify(harness.documents.localIssues())
  const failingConsumer: CatalogConsumer = {
    prepareCatalog: () => {
      throw new Error('consumer 预备失败')
    },
    applyCatalog: () => {
      throw new Error('consumer 不应提交')
    },
    publishCatalog: () => {
      throw new Error('consumer 不应发布')
    },
  }
  const failingSession = new SchemaSession({
    baseline: harness.baseline,
    catalog: harness.catalog,
    documents: harness.documents,
    mutations: failingConsumer,
  })
  const failedPrepare = await failingSession.applyText(
    JSON.stringify(withExtensions(baseWire())),
    'consumer-failed.json',
  )
  check(
    '最后 consumer 预备失败时激活失败且不提交',
    failedPrepare.status === 'failed'
      && failedPrepare.code === 'activation-failed'
      && String(failedPrepare.message).includes('consumer 预备失败')
      && refreshes === 2
      && sameSessionState(stable, sessionState(harness, orbitKey)),
    failedPrepare,
  )
  check(
    '预备失败保持 DocStore 派生诊断与稳定 facade 目录',
    JSON.stringify(harness.documents.localIssues()) === stableIssues
      && harness.registry.get(CATALOG_SERVICE) === heldIndex
      && harness.catalog.index === heldIndex
      && harness.catalog.revision === 2
      && harness.catalog.clipType(TRACK, REPLACEMENT_TYPE)?.id === REPLACEMENT_TYPE
      && harness.catalog.clipType(TRACK, HANDHELD) === undefined,
    harness.documents.localIssues().filter((issue) => issue.code === 'L90'),
  )

  // 发布通知：单个订阅者抛错不阻断后续订阅者，也不回退已激活结果；
  // 图失效通知在 facade current 更新之后，订阅者同时读到新目录与新文档派生事实。
  let laterNotifications = 0
  let graphObservation: { revision: number; catalogNew: boolean; documentsNew: boolean } | undefined
  const graph = new ScriptGraphService({
    source: {
      list: async () => [],
      load: async () => ({}),
      save: async () => undefined,
    },
    catalog: harness.catalog.index,
  })
  const orderedSession = new SchemaSession({
    baseline: harness.baseline,
    catalog: harness.catalog,
    documents: harness.documents,
    graph,
  })
  const stopThrowing = harness.catalog.subscribe(() => {
    throw new Error('目录订阅者失败')
  })
  const stopLater = harness.catalog.subscribe(() => {
    laterNotifications += 1
  })
  const stopGraph = graph.subscribe(() => {
    graphObservation = {
      revision: harness.catalog.revision,
      catalogNew: harness.catalog.clipType(TRACK, HANDHELD)?.id === HANDHELD,
      documentsNew: harness.documents.localIssues().some(
        (issue) => issue.code === 'L90' && issue.jsonPath === 'meta.triggers[0].conditions.id',
      ),
    }
  })
  const third = await orderedSession.applyText(
    JSON.stringify(withExtensions(baseWire())),
    'third.json',
  )
  check(
    '订阅者抛错不阻断后续订阅者与成功激活',
    third.status === 'activated'
      && harness.catalog.revision === 3
      && laterNotifications === 1
      && harness.catalog.clipType(TRACK, HANDHELD)?.id === HANDHELD
      && harness.catalog.judgment(JUDGMENT_ID)?.id === JUDGMENT_ID
      && harness.catalog.clipType(TRACK, REPLACEMENT_TYPE) === undefined,
    third,
  )
  const observed = graphObservation
  check(
    '图订阅在目录发布后同时读到新目录与新文档派生事实',
    observed !== undefined
      && observed.revision === 3
      && observed.catalogNew
      && observed.documentsNew,
    observed,
  )
  stopGraph()
  stopLater()
  stopThrowing()

  unsubscribe()
  harness.selection.dispose()
  harness.documents.dispose()
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const wire = withExtensions(baseWire())
  const { catalog, index } = await sealFromWire(wire)

  schemaGroup(catalog, index)
  await schemaRejectionGroup()
  await hashGroup(catalog, wire)
  await reconcileGroup(catalog)
  docExtensionReadGroup(index)
  docCommandGroup(index)
  judgmentValidationGroup(index)
  judgmentDocumentGroup(index)

  const old = await sealFromWire(oldWire(baseWire()))
  oldCompatibilityGroup(index, old.index)
  await sessionSwitchGroup()
}

main()
  .catch((error: unknown) => {
    check('verify-schema-extensions 执行未抛出未捕获异常', false, error)
  })
  .finally(() => {
    console.log(summaryLine())
    process.exitCode = exitCode()
  })
