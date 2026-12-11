/**
 * 本机 MCP 只读查询工具（`field_schema` / `registry_search` / `player_state`）。
 *
 * 这里只放查询语义，不参与文档编辑或播放控制：
 * - `field_schema` 从随版本发布的内置目录读取一个字段，约束只输出目录真实声明；
 * - `registry_search` 对当前游戏 registry 快照做完整过滤后再分页；
 * - `player_state` 读取游戏内玩家的维度 / 位置。
 *
 * 工作台 `AutomationHandler` 只负责方法分派与把 {@link QueryToolError} 转成协议失败回执。
 * 依赖保持可选：未连接游戏或缺某条通道时返回可解析错误，不伪造空数据。
 */
import type { AutomationHandlerDeps } from './AutomationHandler.ts'
import { builtinSchemaCatalog } from './builtinSchema.ts'
import type { CatalogIndex } from '../../../core/schema/index.ts'
import type {
  ClipRegistrationCatalog,
  FieldCatalog,
  FieldEntry,
} from '../../../core/schema/types.ts'

export const queryToolMethods = [
  'field_schema',
  'registry_search',
  'player_state',
] as const

export type QueryToolMethod = (typeof queryToolMethods)[number]

/** registry 类别与模组 `RegistryService` / `registry.snapshot` 同名。 */
export const REGISTRY_SEARCH_KINDS = [
  'item',
  'block',
  'entity_type',
  'sound',
  'biome',
  'dimension',
  'structure',
  'advancement',
] as const

export type RegistrySearchKind = (typeof REGISTRY_SEARCH_KINDS)[number]

/**
 * 查询工具可选注入面。
 *
 * `AutomationHandlerDeps` 会扩展本类型；registry 快照读取整个类别（不受 `limit` 预截断）。
 */
export interface QueryToolDeps {
  /** 返回整个类别的 registry id 快照；`null` = 当前连接没有该类别。 */
  registrySnapshotIds?: (
    kind: RegistrySearchKind,
  ) => Promise<readonly string[] | null> | readonly string[] | null
}

type QueryDispatchDeps = AutomationHandlerDeps & QueryToolDeps

/** 查询工具的结构化错误；分派层按 `code/message/details` 生成失败回执。 */
export class QueryToolError extends Error {
  readonly code: string
  readonly details: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'QueryToolError'
    this.code = code
    this.details = details
  }
}

type FieldDomain = 'object' | 'meta' | 'trigger'
type RegistrySearchMode = 'ids' | 'namespaces'

interface SemanticNote {
  kind: string
  text: string
  source: string
}

interface FieldCandidate {
  domain: FieldDomain
  entry: FieldEntry
  trackType?: string
  clipType?: string | null
  extensionId?: string
  triggerType?: string
  path: string[]
  pathText: string
}

const MAX_FIELD = 256
const MAX_DOMAIN = 16
const MAX_TRACK_TYPE = 128
const MAX_REGISTRATION_ID = 128
const MAX_QUERY = 256
const MAX_NAMESPACE = 128
const MAX_REGISTRY_LIMIT = 100
const MAX_REGISTRY_OFFSET = 1_000_000
const DEFAULT_REGISTRY_LIMIT = 50
const NAMESPACE_PATTERN = /^[a-z0-9_.-]+$/
const ORIENTATION_DOC = 'docs/position-coordinate-runtime-research.md §1.3 单位与角度约定'

function fail(code: string, message: string, details?: unknown): never {
  throw new QueryToolError(code, message, details)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function assertParams(params: Record<string, unknown>, allowed: readonly string[]): void {
  if (!isRecord(params)) {
    fail('invalid_params', 'params 必须是对象')
  }
  const known = new Set(allowed)
  for (const key of Object.keys(params)) {
    if (!known.has(key)) {
      fail('invalid_params', `不支持的参数: ${key}`, { param: key })
    }
  }
}

function requiredString(
  params: Record<string, unknown>,
  key: string,
  max: number,
  trim = false,
): string {
  if (!hasOwn(params, key)) {
    fail('invalid_params', `缺少参数: ${key}`, { param: key })
  }
  const raw = params[key]
  if (typeof raw !== 'string') {
    fail('invalid_params', `${key} 必须是字符串`, { param: key })
  }
  const value = trim ? raw.trim() : raw
  if (value.length === 0 || value.length > max) {
    fail('invalid_params', `${key} 长度必须是 1..${max}`, { param: key })
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    fail('invalid_params', `${key} 不允许控制字符`, { param: key })
  }
  return value
}

function optionalString(
  params: Record<string, unknown>,
  key: string,
  max: number,
  trim = false,
  allowEmpty = false,
): string | undefined {
  if (!hasOwn(params, key)) return undefined
  if (allowEmpty) {
    const raw = params[key]
    if (typeof raw !== 'string') {
      fail('invalid_params', `${key} 必须是字符串`, { param: key })
    }
    const value = trim ? raw.trim() : raw
    if (value.length > max) {
      fail('invalid_params', `${key} 长度不能超过 ${max}`, { param: key })
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      fail('invalid_params', `${key} 不允许控制字符`, { param: key })
    }
    return value
  }
  return requiredString(params, key, max, trim)
}

function integerInRange(
  params: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  if (!hasOwn(params, key)) return undefined
  const value = params[key]
  if (!isFiniteNumber(value) || !Number.isInteger(value) || value < min || value > max) {
    fail('invalid_params', `${key} 必须是 ${min}..${max} 的整数`, { param: key })
  }
  return value
}

function fieldPathOf(key: string): string[] {
  return key.split('.')
}

function extensionPath(extensionId: string, key: string): string[] {
  return ['extensions', extensionId, ...fieldPathOf(key)]
}

function extensionPathText(extensionId: string, key: string): string {
  return `extensions.${extensionId}.${key}`
}

function addRegistrationCandidates(
  target: FieldCandidate[],
  trackType: string,
  registration: ClipRegistrationCatalog,
  clipType: string | null,
): void {
  for (const entry of registration.objects) {
    target.push({
      domain: 'object',
      entry,
      trackType,
      clipType,
      extensionId: registration.id,
      path: extensionPath(registration.id, entry.key),
      pathText: extensionPathText(registration.id, entry.key),
    })
  }
}

function availableRegistrationIds(index: CatalogIndex, trackType: string): string[] {
  const ids = new Set<string>()
  for (const registration of index.clipTypes(trackType)) ids.add(registration.id)
  for (const registration of index.extensions(trackType)) ids.add(registration.id)
  return [...ids].sort()
}

/**
 * 收集某轨道在指定片段类型 / 扩展作用域下可查询的对象字段。
 *
 * 与 `schema_query` 同口径：无 `clipType` 时只看轨道对象与普通片段扩展；
 * 显式 `extensionId` 时只返回该注册的字段，避免同名轨道字段混入。
 */
function collectObjectCandidates(
  index: CatalogIndex,
  trackType: string,
  clipType: string | undefined,
  extensionId: string | undefined,
): FieldCandidate[] {
  const track = index.track(trackType)
  if (track === undefined) {
    fail('schema_unavailable', `内置目录没有轨道 ${trackType} 的字段声明`, {
      domain: 'object',
      trackType,
    })
  }

  if (extensionId !== undefined) {
    let registration = index.extension(trackType, extensionId)
    if (registration === undefined && clipType === extensionId) {
      registration = index.clipType(trackType, extensionId)
    }
    if (registration === undefined) {
      fail('extension_unknown', `内置目录未登记对象扩展 ${extensionId}（轨道 ${trackType}）`, {
        domain: 'object',
        trackType,
        extensionId,
        extensionIds: availableRegistrationIds(index, trackType),
      })
    }
    if (clipType !== undefined && registration.clipType !== clipType) {
      fail('extension_unknown', `对象扩展 ${extensionId} 不适用于片段类型 ${clipType}`, {
        domain: 'object',
        trackType,
        clipType,
        extensionId,
        actualClipType: registration.clipType,
      })
    }
    const candidates: FieldCandidate[] = []
    addRegistrationCandidates(
      candidates,
      trackType,
      registration,
      registration.clipType,
    )
    return candidates
  }

  const candidates: FieldCandidate[] = []
  for (const entry of track.objects) {
    candidates.push({
      domain: 'object',
      entry,
      trackType,
      clipType: clipType ?? null,
      path: fieldPathOf(entry.key),
      pathText: entry.key,
    })
  }

  if (clipType !== undefined) {
    const registration = index.clipType(trackType, clipType)
    if (registration === undefined || registration.kind !== 'clip_type') {
      fail('clip_type_unknown', `内置目录未登记片段类型 ${clipType}（轨道 ${trackType}）`, {
        domain: 'object',
        trackType,
        clipType,
      })
    }
    addRegistrationCandidates(candidates, trackType, registration, clipType)
    for (const extension of index.extensions(trackType)) {
      if (extension.clipType !== clipType || extension.id === clipType) continue
      addRegistrationCandidates(candidates, trackType, extension, clipType)
    }
    return candidates
  }

  for (const extension of index.extensions(trackType)) {
    if (extension.clipType !== null) continue
    addRegistrationCandidates(candidates, trackType, extension, null)
  }
  return candidates
}

function canonicalField(raw: string): { field: string; trackType?: string } {
  const value = raw.trim()
  const full = /^track\.([^.]+)\.object\.(.+)$/.exec(value)
  if (full !== null) {
    return { field: full[2], trackType: full[1] }
  }
  if (value.startsWith('track.')) {
    fail('invalid_params', 'object field 的完整 id 形式必须是 track.<trackType>.object.<key>', {
      param: 'field',
    })
  }
  const withoutObjects = value.startsWith('objects.') ? value.slice('objects.'.length) : value
  return { field: withoutObjects }
}

function candidateKey(candidate: FieldCandidate): string {
  return JSON.stringify([
    candidate.domain,
    candidate.trackType ?? null,
    candidate.clipType ?? null,
    candidate.extensionId ?? null,
    candidate.triggerType ?? null,
    candidate.entry.id,
    candidate.pathText,
  ])
}

function dedupeCandidates(candidates: readonly FieldCandidate[]): FieldCandidate[] {
  const seen = new Set<string>()
  const unique: FieldCandidate[] = []
  for (const candidate of candidates) {
    const key = candidateKey(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(candidate)
  }
  return unique
}

function candidateRef(candidate: FieldCandidate): Record<string, unknown> {
  return {
    domain: candidate.domain,
    ...(candidate.trackType === undefined ? {} : { trackType: candidate.trackType }),
    ...(candidate.clipType === undefined ? {} : { clipType: candidate.clipType }),
    ...(candidate.extensionId === undefined ? {} : { extensionId: candidate.extensionId }),
    ...(candidate.triggerType === undefined ? {} : { triggerType: candidate.triggerType }),
    path: candidate.path,
    pathText: candidate.pathText,
    id: candidate.entry.id,
    sourceRef: candidate.entry.sourceRef,
  }
}

function matchFieldName(candidate: FieldCandidate, field: string): boolean {
  if (candidate.entry.id === field) return true
  if (candidate.entry.key === field) return true
  if (candidate.pathText === field) return true
  return candidate.path.join('.') === field
}

function selectCandidate(
  candidates: readonly FieldCandidate[],
  field: string,
  context: Record<string, unknown>,
): FieldCandidate {
  const unique = dedupeCandidates(candidates)
  const byId = unique.filter((candidate) => candidate.entry.id === field)
  if (byId.length === 1) return byId[0]
  const matches = unique.filter((candidate) => matchFieldName(candidate, field))
  if (matches.length === 0) {
    fail('field_not_found', `内置目录没有字段 ${field}`, {
      ...context,
      field,
    })
  }
  if (matches.length > 1) {
    fail('field_ambiguous', `字段 ${field} 命中多个声明；请补充作用域参数`, {
      ...context,
      field,
      candidates: matches.map(candidateRef),
    })
  }
  return matches[0]
}

function orientationNotes(candidate: FieldCandidate): SemanticNote[] {
  const entry = candidate.entry
  const notes: SemanticNote[] = []
  const angular = entry.unit === 'degree'
    || entry.interp === 'angle'
    || (candidate.domain === 'trigger' && candidate.triggerType === 'facing')
  if (!angular) return notes
  if (/^yaw(?:_offset|_lock|[12])?$/.test(entry.key)) {
    notes.push({
      kind: 'world_yaw_convention',
      text: '世界 yaw 单位为度：0 = 南（+Z），90 = 西（-X）。',
      source: ORIENTATION_DOC,
    })
  }
  if (/^pitch(?:_offset|_lock|[12])?$/.test(entry.key)) {
    notes.push({
      kind: 'pitch_sign',
      text: 'pitch 单位为度：0 = 水平，-90 = 正上。',
      source: ORIENTATION_DOC,
    })
  }
  return notes
}

/**
 * 单个字段视图：约束只来自目录声明（`min/max/enum/nullable/requires/appliesTo`）。
 * 角度语义单独放在 `semanticNotes`，不从文档推导额外范围。
 */
function fieldView(candidate: FieldCandidate): Record<string, unknown> {
  const entry = candidate.entry
  const constraints: Record<string, unknown> = {}
  if (entry.min !== undefined) constraints.min = entry.min
  if (entry.max !== undefined) constraints.max = entry.max
  if (entry.enumValues !== undefined) constraints.enum = [...entry.enumValues]
  if (entry.nullable !== undefined) constraints.nullable = entry.nullable
  if (entry.requires !== undefined) constraints.requires = entry.requires
  if (entry.appliesTo !== undefined) constraints.appliesTo = [...entry.appliesTo]

  const notes = orientationNotes(candidate)
  return {
    domain: candidate.domain,
    field: entry.key,
    path: candidate.path,
    pathText: candidate.pathText,
    ...(candidate.trackType === undefined ? {} : { trackType: candidate.trackType }),
    ...(candidate.clipType === undefined ? {} : { clipType: candidate.clipType }),
    ...(candidate.extensionId === undefined ? {} : { extensionId: candidate.extensionId }),
    ...(candidate.triggerType === undefined ? {} : { triggerType: candidate.triggerType }),
    type: entry.type,
    hasDefault: entry.hasDefault,
    ...(entry.hasDefault ? { default: entry.default } : {}),
    required: entry.required,
    constraints,
    ...(entry.mode === undefined ? {} : { mode: entry.mode }),
    ...(entry.interp === undefined ? {} : { interp: entry.interp }),
    ...(entry.unit === undefined ? {} : { unit: entry.unit }),
    ...(entry.section === undefined ? {} : { section: entry.section }),
    ...(entry.group === undefined ? {} : { group: entry.group }),
    ...(entry.doc === undefined ? {} : { doc: entry.doc }),
    sourceRef: entry.sourceRef,
    ...(notes.length === 0 ? {} : { semanticNotes: notes }),
  }
}

function builtinCatalogOrFail(): { catalog: FieldCatalog; index: CatalogIndex } {
  try {
    return builtinSchemaCatalog()
  } catch (error) {
    fail(
      'schema_unavailable',
      `内置 Schema 目录不可用: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function assertObjectOnly(params: Record<string, unknown>): void {
  if (hasOwn(params, 'triggerType')) {
    fail('invalid_params', 'domain=object 不接受 triggerType', { param: 'triggerType' })
  }
}

function objectFieldSchema(
  params: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  assertObjectOnly(params)
  const builtin = builtinCatalogOrFail()
  const rawTrackType = optionalString(params, 'trackType', MAX_TRACK_TYPE, true)
  const clipType = optionalString(params, 'clipType', MAX_REGISTRATION_ID, true)
  const extensionId = optionalString(params, 'extensionId', MAX_REGISTRATION_ID, true)
  let parsed = canonicalField(field)
  if (parsed.trackType === undefined) {
    const dot = parsed.field.indexOf('.')
    if (dot > 0) {
      const prefix = parsed.field.slice(0, dot)
      if (hasOwn(builtin.catalog.tracks, prefix)) {
        parsed = { field: parsed.field.slice(dot + 1), trackType: prefix }
      }
    }
  }

  if (rawTrackType !== undefined
    && parsed.trackType !== undefined
    && rawTrackType !== parsed.trackType) {
    fail('field_path_conflict', 'field 的轨道与 trackType 不一致', {
      field,
      trackType: rawTrackType,
      fieldTrackType: parsed.trackType,
    })
  }
  const trackType = rawTrackType ?? parsed.trackType
  const relativeField = parsed.field

  if (trackType !== undefined) {
    const candidates = collectObjectCandidates(
      builtin.index,
      trackType,
      clipType,
      extensionId,
    )
    return fieldView(selectCandidate(candidates, relativeField, {
      domain: 'object',
      trackType,
      ...(clipType === undefined ? {} : { clipType }),
      ...(extensionId === undefined ? {} : { extensionId }),
    }))
  }

  const candidates: FieldCandidate[] = []
  for (const candidateTrack of Object.keys(builtin.catalog.tracks)) {
    try {
      candidates.push(...collectObjectCandidates(
        builtin.index,
        candidateTrack,
        clipType,
        extensionId,
      ))
    } catch (error) {
      if (!(error instanceof QueryToolError)) throw error
      // 未声明该片段类型 / 扩展的轨道不参与全局搜索。
    }
  }
  if (candidates.length === 0) {
    if (extensionId !== undefined) {
      fail('extension_unknown', `内置目录未登记对象扩展 ${extensionId}`, {
        domain: 'object',
        extensionId,
        ...(clipType === undefined ? {} : { clipType }),
      })
    }
    if (clipType !== undefined) {
      fail('clip_type_unknown', `内置目录未登记片段类型 ${clipType}`, {
        domain: 'object',
        clipType,
      })
    }
  }
  return fieldView(selectCandidate(candidates, relativeField, {
    domain: 'object',
    ...(clipType === undefined ? {} : { clipType }),
    ...(extensionId === undefined ? {} : { extensionId }),
  }))
}

function metaFieldSchema(
  params: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  for (const key of ['trackType', 'clipType', 'extensionId', 'triggerType']) {
    if (hasOwn(params, key)) {
      fail('invalid_params', `domain=meta 不接受 ${key}`, { param: key })
    }
  }
  const builtin = builtinCatalogOrFail()
  const key = field.startsWith('meta.') ? field.slice('meta.'.length) : field
  const entry = builtin.index.meta(key)
  if (entry === undefined) {
    fail('field_not_found', `内置目录没有 meta 字段 ${key}`, {
      domain: 'meta',
      field,
    })
  }
  return fieldView({
    domain: 'meta',
    entry,
    path: ['meta', entry.key],
    pathText: entry.key,
  })
}

function triggerConditionCandidates(
  catalog: FieldCatalog,
  triggerType: string,
): FieldCandidate[] {
  const fields = catalog.triggers.conditions[triggerType]
  if (fields === undefined) {
    fail('trigger_type_unknown', `内置目录没有触发器类型 ${triggerType}`, {
      domain: 'trigger',
      triggerType,
      triggerTypes: Object.keys(catalog.triggers.conditions),
    })
  }
  return fields.map((entry) => ({
    domain: 'trigger',
    entry,
    triggerType,
    path: [triggerType, ...fieldPathOf(entry.key)],
    pathText: `${triggerType}.${entry.key}`,
  }))
}

function globalTriggerCandidates(catalog: FieldCatalog): FieldCandidate[] {
  return catalog.triggers.triggerFields.map((entry) => ({
    domain: 'trigger',
    entry,
    path: fieldPathOf(entry.key),
    pathText: entry.key,
  }))
}

function triggerFieldSchema(
  params: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  for (const key of ['trackType', 'clipType', 'extensionId']) {
    if (hasOwn(params, key)) {
      fail('invalid_params', `domain=trigger 不接受 ${key}`, { param: key })
    }
  }
  const builtin = builtinCatalogOrFail()
  const explicitTriggerType = optionalString(params, 'triggerType', MAX_TRACK_TYPE, true)
  let fieldTriggerType: string | undefined
  let relativeField = field

  const fullCondition = /^trigger\.([^.]+)\.condition\.(.+)$/.exec(field)
  if (fullCondition !== null) {
    fieldTriggerType = fullCondition[1]
    relativeField = fullCondition[2]
  } else if (field.startsWith('trigger.') && field !== 'trigger.id' && field !== 'trigger.continuity') {
    fail('invalid_params', 'trigger field 的完整 id 形式必须是 trigger.<type>.condition.<key>', {
      param: 'field',
    })
  }

  if (explicitTriggerType !== undefined
    && fieldTriggerType !== undefined
    && explicitTriggerType !== fieldTriggerType) {
    fail('field_path_conflict', 'field 的触发器类型与 triggerType 不一致', {
      field,
      triggerType: explicitTriggerType,
      fieldTriggerType,
    })
  }
  const triggerType = explicitTriggerType ?? fieldTriggerType
  const candidates = globalTriggerCandidates(builtin.catalog)
  if (triggerType !== undefined) {
    candidates.push(...triggerConditionCandidates(builtin.catalog, triggerType))
  } else {
    for (const type of Object.keys(builtin.catalog.triggers.conditions)) {
      candidates.push(...triggerConditionCandidates(builtin.catalog, type))
    }
  }

  return fieldView(selectCandidate(dedupeCandidates(candidates), relativeField, {
    domain: 'trigger',
    ...(triggerType === undefined ? {} : { triggerType }),
  }))
}

function fieldSchema(
  _deps: QueryDispatchDeps,
  params: Record<string, unknown>,
): Record<string, unknown> {
  assertParams(params, [
    'field',
    'domain',
    'trackType',
    'clipType',
    'extensionId',
    'triggerType',
  ])
  const field = requiredString(params, 'field', MAX_FIELD, true)
  const domain = requiredString(params, 'domain', MAX_DOMAIN, true)
  if (domain !== 'object' && domain !== 'meta' && domain !== 'trigger') {
    fail('invalid_params', "domain 必须是 'object' / 'meta' / 'trigger'", {
      param: 'domain',
    })
  }
  switch (domain) {
    case 'object':
      return objectFieldSchema(params, field)
    case 'meta':
      return metaFieldSchema(params, field)
    case 'trigger':
      return triggerFieldSchema(params, field)
  }
}

function wildcardMatcher(pattern: string): (id: string) => boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  const regex = new RegExp(`^${source}$`)
  return (id) => regex.test(id)
}

function namespaceOf(id: string): string {
  const index = id.indexOf(':')
  return index <= 0 ? '' : id.slice(0, index)
}

function groupIds(ids: readonly string[]): Array<{ namespace: string; ids: string[] }> {
  const groups: Array<{ namespace: string; ids: string[] }> = []
  const byNamespace = new Map<string, string[]>()
  for (const id of ids) {
    const namespace = namespaceOf(id)
    let group = byNamespace.get(namespace)
    if (group === undefined) {
      group = []
      byNamespace.set(namespace, group)
      groups.push({ namespace, ids: group })
    }
    group.push(id)
  }
  return groups
}

async function registrySearch(
  deps: QueryDispatchDeps,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  assertParams(params, ['kind', 'query', 'namespace', 'mode', 'limit', 'offset'])
  const kind = requiredString(params, 'kind', MAX_TRACK_TYPE, true)
  if (!(REGISTRY_SEARCH_KINDS as readonly string[]).includes(kind)) {
    fail('invalid_params', `kind 必须是 ${REGISTRY_SEARCH_KINDS.join(' / ')}`, {
      param: 'kind',
    })
  }
  const query = optionalString(params, 'query', MAX_QUERY, true, true) ?? ''
  const namespace = optionalString(params, 'namespace', MAX_NAMESPACE, true)
  if (namespace !== undefined && !NAMESPACE_PATTERN.test(namespace)) {
    fail('invalid_params', 'namespace 必须是小写命名空间（如 minecraft）', {
      param: 'namespace',
    })
  }
  const rawMode = optionalString(params, 'mode', 16, true) ?? 'ids'
  if (rawMode !== 'ids' && rawMode !== 'namespaces') {
    fail('invalid_params', "mode 必须是 'ids' 或 'namespaces'", { param: 'mode' })
  }
  const mode: RegistrySearchMode = rawMode
  const limit = integerInRange(params, 'limit', 1, MAX_REGISTRY_LIMIT)
    ?? DEFAULT_REGISTRY_LIMIT
  const offset = integerInRange(params, 'offset', 0, MAX_REGISTRY_OFFSET) ?? 0

  if (deps.registrySnapshotIds === undefined) {
    fail('registry_unavailable', '当前宿主没有 registry 快照查询能力', { kind })
  }

  let raw: readonly string[] | null
  try {
    raw = await deps.registrySnapshotIds(kind as RegistrySearchKind)
  } catch (error) {
    fail(
      'registry_unavailable',
      `读取游戏 registry 失败: ${error instanceof Error ? error.message : String(error)}`,
      { kind },
    )
  }
  if (raw === null) {
    fail('registry_unavailable', '游戏 registry 尚未就绪', { kind })
  }
  if (!Array.isArray(raw)) {
    fail('registry_unavailable', 'registry 快照格式错误', { kind })
  }

  const needle = query.toLowerCase()
  const matches = needle.includes('*')
    ? wildcardMatcher(needle)
    : (id: string) => id.includes(needle)
  const filtered = [...new Set(
    raw.filter((id): id is string => typeof id === 'string' && id.length > 0),
  )]
    .sort()
    .filter((id) => (namespace === undefined || namespaceOf(id) === namespace))
    .filter((id) => matches(id.toLowerCase()))

  if (mode === 'ids') {
    const page = filtered.slice(offset, offset + limit)
    return {
      kind,
      mode,
      query,
      ...(namespace === undefined ? {} : { namespace }),
      total: filtered.length,
      matchedIds: filtered.length,
      offset,
      limit,
      truncated: offset + page.length < filtered.length,
      groups: groupIds(page),
    }
  }

  const grouped = groupIds(filtered)
  const counts = grouped.map((group) => ({
    namespace: group.namespace,
    count: group.ids.length,
  }))
  const page = counts.slice(offset, offset + limit)
  return {
    kind,
    mode,
    query,
    ...(namespace === undefined ? {} : { namespace }),
    total: counts.length,
    matchedIds: filtered.length,
    offset,
    limit,
    truncated: offset + page.length < counts.length,
    groups: page,
  }
}

function playerPositionOf(raw: unknown): { x: number; y: number; z: number } {
  if (!isRecord(raw)) {
    fail('game_response_invalid', 'world.nearbyEntities 回执缺少 origin', {
      param: 'origin',
    })
  }
  const { x, y, z } = raw
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) {
    fail('game_response_invalid', 'world.nearbyEntities 的 origin 必须是 {x,y,z} 有限数', {
      param: 'origin',
    })
  }
  return { x, y, z }
}

function parsePlayerState(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) {
    fail('game_response_invalid', 'world.nearbyEntities 回执必须是对象')
  }
  const dimension = raw.dimension
  if (typeof dimension !== 'string' || dimension.length === 0) {
    fail('game_response_invalid', 'world.nearbyEntities 回执缺少 dimension', {
      param: 'dimension',
    })
  }
  return { dimension, position: playerPositionOf(raw.origin) }
}

async function playerState(
  deps: QueryDispatchDeps,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  assertParams(params, [])
  if (deps.requestNearbyEntities === undefined) {
    fail('game_not_connected', '当前宿主没有玩家状态查询能力')
  }
  if (deps.gameConnected !== undefined && !deps.gameConnected()) {
    fail('game_not_connected', '游戏未连接：玩家状态查询需要游戏内 WebUI')
  }

  let raw: unknown
  try {
    raw = await deps.requestNearbyEntities({ radius: 1, limit: 1 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/not connected|connection closed|未连接|断开/i.test(message)) {
      fail('game_not_connected', `游戏未连接：${message}`)
    }
    if (/world|dimension|player|世界|维度|玩家/i.test(message)) {
      fail('world_unavailable', `游戏内世界不可用：${message}`)
    }
    fail('game_error', `玩家状态查询失败：${message}`)
  }
  return parsePlayerState(raw)
}

/**
 * 执行新查询方法；未知方法也抛 {@link QueryToolError}，方便分派层统一处理。
 */
export async function runQueryTool(
  deps: AutomationHandlerDeps,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const queryDeps = deps as QueryDispatchDeps
  switch (method) {
    case 'field_schema':
      return fieldSchema(queryDeps, params)
    case 'registry_search':
      return registrySearch(queryDeps, params)
    case 'player_state':
      return playerState(queryDeps, params)
    default:
      fail('unknown_method', `未知查询方法: ${method}`, { method })
  }
}
