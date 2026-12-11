/**
 * 本机 MCP 自动化业务处理器（v1）。
 *
 * 传输层（Electron 主进程 / preload）只负责回环 HTTP、会话凭证、信封校验与容量限制；
 * 这里负责八个文档业务方法与三个只读查询（`schema_query` / `registry_query` /
 * `nearby_entities`）。
 * 所有写操作只经既有文档命令面：
 * - 编辑：`DocumentServiceImpl.commitBatch`（一批 = 一个撤销项，失败整批回滚）；
 * - 保存：`DocumentService.save`（沿用最新模组校验、dirty、外部冲突语义）；
 * - 工作区 / 新建：由入口注入的 `applyWorkspaceRoot` / `openScript` 转发到既有服务。
 *
 * 串行约定：所有调用排在同一个 Promise 队列里。`expectedRevision` 与当前文档检查在
 * 队列任务内完成；`object_edit` 从检查到 `commitBatch` 之间没有 await，因此另一个
 * automation 调用无法在检查后、提交前插入。`script_save` 在等待保存期间不释放队列。
 */
import type { DocumentServiceImpl } from '../DocumentServiceImpl.ts'
import type { DocumentSummary, OpenOutcome } from '../../api/documents.ts'
import type { WorkspacePort } from '../../api/host.ts'
import type { CatalogIndex } from '../../../core/schema/index.ts'
import type { ClipRegistrationCatalog, FieldEntry } from '../../../core/schema/types.ts'
import type { SchemaCatalogSession } from '../schemaSession.ts'
import { builtinSchemaCatalog } from './builtinSchema.ts'
import { pathEndpointsAtTime, pathIntervalsContaining, type ClipHandle } from '../../../core/doc/identity.ts'
import type { DocCommand } from '../../../core/doc/commands.ts'
import type { DocIssue, JsonObject, JsonValue, ObjectKeyframe } from '../../../core/doc/types.ts'
import { isJsonObject } from '../../../core/doc/json.ts'
import { findKeyframeIndex } from '../../../core/doc/object.ts'
import { isValidObjectPath } from '../../../core/doc/path.ts'
import { checkValue } from '../../../core/doc/value.ts'
import { QueryToolError, runQueryTool, type QueryToolDeps } from './QueryTools.ts'
import { DocumentToolError, documentToolMethods, resolveClipTarget, runDocumentTool } from './DocumentTools.ts'

export type AutomationHostKind = 'electron' | 'aui'

export interface AutomationHandlerDeps extends QueryToolDeps {
  /** 宿主类型；由入口显式注入（HostPort.kind 只有 electron/browser，不能代替）。 */
  host: AutomationHostKind
  /** 工作台唯一的文档服务 / 命令面实例。 */
  documents: DocumentServiceImpl
  /** 当前活动目录索引（`WorkbenchApp.catalog`，稳定 facade 的 `.index`）。 */
  catalog: CatalogIndex
  /** 活动目录会话；用于把 `schemaRevision` 钉在“当前生效目录”上。 */
  schemaCatalog: SchemaCatalogSession
  workspace: WorkspacePort
  /** 入口注入：新建走 DocIo 骨架校验 + 宿主独占创建，再 open。 */
  openScript: (path: string, create: boolean) => Promise<OpenOutcome>
  /**
   * 入口注入：工作区切换走整套刷新（source/probe/layout/graph）；缺省回退 `workspace.setRoot`。
   * 第二参数是可选能力：入口可用 `create` 决定是否初始化，忽略时由既有 setRoot 语义处理。
   */
  applyWorkspaceRoot?: (directory: string, create?: boolean) => Promise<string>
  /**
   * 入口注入：游戏 registry 快照查询（`workbench.resources.registrySnapshotMatches`）。
   * 返回 `null` 表示 registry 尚未就绪；缺省或返回 `null` 都按 `registry_unavailable` 拒绝。
   */
  registrySnapshotMatches?: (
    kind: RegistryKind,
    query: string,
    limit: number,
  ) => Promise<readonly string[] | null> | readonly string[] | null
  /**
   * 入口注入：`workbench.client.request('world.nearbyEntities', params)` 的原样转发。
   * 结果由本处理器校验形状；缺省按未连接处理。
   */
  requestNearbyEntities?: (params: NearbyEntitiesQuery) => Promise<unknown>
  /** 游戏 WebUI 连接状态；缺省不预判，交给请求自身失败。 */
  gameConnected?: () => boolean
}

export interface AutomationRequest {
  version: 1
  requestId: string | number
  method: string
  params: Record<string, unknown>
}

export interface AutomationSuccess {
  version: 1
  requestId: string | number
  ok: true
  result: unknown
}

export interface AutomationFailure {
  version: 1
  requestId: string | number | null
  ok: false
  error: { code: string; message: string; details?: unknown }
}

export type AutomationResponse = AutomationSuccess | AutomationFailure
export type AutomationRequestHandler = (request: unknown) => Promise<AutomationResponse>

export const AUTOMATION_METHODS = [
  'editor_context',
  'workspace_open',
  'script_list',
  'script_open',
  'clip_inspect',
  'object_schema',
  'schema_query',
  'object_edit',
  'script_save',
  'registry_query',
  'nearby_entities',
  'field_schema',
  'registry_search',
  'player_state',
  ...documentToolMethods,
] as const

/** registry 查询类别（与模组 `RegistryService` 的 kind 同名）。 */
export const REGISTRY_KINDS = [
  'item',
  'block',
  'entity_type',
  'sound',
  'biome',
  'dimension',
  'structure',
  'advancement',
] as const

export type RegistryKind = (typeof REGISTRY_KINDS)[number]

/** `world.nearbyEntities` 请求参数（已应用缺省值）。 */
export interface NearbyEntitiesQuery {
  radius: number
  limit: number
  typeId?: string
  query?: string
}

const PROTOCOL_VERSION = 1
const MAX_REQUEST_ID_STRING = 256
const MAX_SCRIPT_PATH = 512
const MAX_OPERATIONS = 256
const MAX_FIELD_PATH_SEGMENTS = 32
const MAX_FIELD_PATH_SEGMENT = 128
const MAX_QUERY = 256
const MAX_SCRIPT_LIMIT = 1000
const MAX_SCRIPT_OFFSET = 10_000_000
const MAX_REGISTRY_LIMIT = 100
const MIN_NEARBY_RADIUS = 1
const MAX_NEARBY_RADIUS = 128
const MAX_RESOURCE_LOCATION = 256
const MAX_TRACK_TYPE = 128
const MAX_EXTENSION_ID = 128
const MAX_SCHEMA_FIELD_PATH_TOTAL = 1024
const MAX_OBJECT_NAME = MAX_SCHEMA_FIELD_PATH_TOTAL
/** 常规 namespaced ResourceLocation（`minecraft:zombie`）。 */
const RESOURCE_LOCATION_PATTERN = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/
/**
 * `clip.id` 的目录形态上限是 64，但核心 `clipIdOf` 对已存在文档只要求非空字符串；
 * 外部写入的脚本可能带更长的 id，查询不能比真实可存在值更窄。
 */
const MAX_CLIP_ID = MAX_SCRIPT_PATH
/** renderer 侧串行队列上限；主进程另有 32 个在途槽位。 */
const MAX_QUEUED_REQUESTS = 64
const CLIP_REF_PREFIX = 'ic-clip:1:'
const CLIP_REF_KEYS = new Set(['d', 'k', 't', 'n', 'i'])

class AutomationError extends Error {
  readonly code: string
  readonly details: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'AutomationError'
    this.code = code
    this.details = details
  }
}

function fail(code: string, message: string, details?: unknown): never {
  throw new AutomationError(code, message, details)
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

/** 拒绝原型污染键与不可序列化值；请求来自 JSON，但仍按标准 JSON 严格检查。 */
function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (depth > 64) return false
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1))
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false
      if (!isJsonValue(item, depth + 1)) return false
    }
    return true
  }
  return false
}

function requestIdOf(request: unknown): string | number | null {
  if (!isRecord(request)) return null
  const requestId = request.requestId
  if (typeof requestId === 'string' && requestId.length > 0 && requestId.length <= MAX_REQUEST_ID_STRING) {
    return requestId
  }
  if (typeof requestId === 'number' && Number.isFinite(requestId)) return requestId
  return null
}

function success(requestId: string | number, result: unknown): AutomationSuccess {
  return { version: PROTOCOL_VERSION, requestId, ok: true, result }
}

function failure(
  requestId: string | number | null,
  code: string,
  message: string,
  details?: unknown,
): AutomationFailure {
  const error: AutomationFailure['error'] = { code, message }
  if (details !== undefined) error.details = details
  return { version: PROTOCOL_VERSION, requestId, ok: false, error }
}

function validateRequest(raw: unknown):
  | { ok: true; request: AutomationRequest }
  | { ok: false; response: AutomationFailure } {
  const requestId = requestIdOf(raw)
  if (!isRecord(raw)) {
    return { ok: false, response: failure(null, 'invalid_request', '请求信封必须是对象') }
  }
  if (raw.version !== PROTOCOL_VERSION) {
    return {
      ok: false,
      response: failure(requestId, 'unsupported_version', `只支持协议版本 ${PROTOCOL_VERSION}`),
    }
  }
  if (requestId === null) {
    return { ok: false, response: failure(null, 'invalid_request', 'requestId 必须是非空短字符串或有限数字') }
  }
  if (typeof raw.method !== 'string' || raw.method.length === 0 || raw.method.length > 128) {
    return { ok: false, response: failure(requestId, 'invalid_request', 'method 必须是非空短字符串') }
  }
  if (!isRecord(raw.params)) {
    return { ok: false, response: failure(requestId, 'invalid_params', 'params 必须是对象') }
  }
  return {
    ok: true,
    request: { version: PROTOCOL_VERSION, requestId, method: raw.method, params: raw.params },
  }
}

function assertParams(params: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) {
      fail('invalid_params', `未知参数: ${key}`, { param: key })
    }
  }
}

function optionalString(
  params: Record<string, unknown>,
  key: string,
  maxLength: number,
  allowEmpty = false,
): string | undefined {
  if (!hasOwn(params, key)) return undefined
  const value = params[key]
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > maxLength) {
    fail('invalid_params', `${key} 必须是${allowEmpty ? '' : '非空'}字符串（<= ${maxLength} 字符）`, { param: key })
  }
  return value
}

function requiredString(
  params: Record<string, unknown>,
  key: string,
  maxLength: number,
  allowEmpty = false,
): string {
  const value = optionalString(params, key, maxLength, allowEmpty)
  if (value === undefined) {
    fail('invalid_params', `缺少参数: ${key}`, { param: key })
  }
  return value
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  if (!hasOwn(params, key)) return undefined
  const value = params[key]
  if (typeof value !== 'boolean') {
    fail('invalid_params', `${key} 必须是布尔值`, { param: key })
  }
  return value
}

function integerInRange(
  params: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  if (!hasOwn(params, key)) return undefined
  const value = params[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('invalid_params', `${key} 必须是 ${min}..${max} 的整数`, { param: key })
  }
  return value
}

function requiredInteger(params: Record<string, unknown>, key: string, min: number): number {
  if (!hasOwn(params, key)) {
    fail('invalid_params', `缺少参数: ${key}`, { param: key })
  }
  const value = params[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    fail('invalid_params', `${key} 必须是 >= ${min} 的整数`, { param: key })
  }
  return value
}

/** Win32 保留设备名（含 `CONIN$` / `CONOUT$` / `CLOCK$` 与上标数字变体）。 */
function isWindowsDeviceStem(stem: string): boolean {
  const lower = stem.toLowerCase()
  if (/^(con|prn|aux|nul|clock\$|conin\$|conout\$)$/.test(lower)) return true
  return /^(com|lpt)[0-9\u00b9\u00b2\u00b3]$/.test(lower)
}

/** 只接受工作区 scripts/ 下的相对 .json；与主进程 normalizeScriptRelative 同口径。 */
function normalizeScriptPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').trim()
  if (normalized.length === 0 || normalized.length > MAX_SCRIPT_PATH) {
    fail('invalid_params', `脚本路径长度必须为 1..${MAX_SCRIPT_PATH}`, { param: 'path' })
  }
  if (normalized.startsWith('/')) {
    fail('invalid_params', '脚本路径必须是工作区相对路径（不允许绝对路径）', { param: 'path' })
  }
  if (!normalized.toLowerCase().endsWith('.json')) {
    fail('invalid_params', '脚本路径必须以 .json 结尾', { param: 'path' })
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '' || /^\.+$/.test(segment)) {
      fail('invalid_params', `非法脚本路径段: ${segment || '<empty>'}`, { param: 'path' })
    }
    // 冒号单独拒绝：`a:stream.json` 在 NTFS 上是备用数据流（ADS），不是脚本文件。
    if (segment.includes(':')) {
      fail('invalid_params', '脚本路径不允许冒号（Windows 备用数据流 / 盘符）', { param: 'path' })
    }
    // 其余 Win32 非法字符与结尾的点 / 空格也会被文件系统静默改写。
    if (/[<>"|?*\u0000-\u001f\u007f]/.test(segment) || /[ .]$/.test(segment)) {
      fail('invalid_params', '脚本路径段不允许控制字符、Win32 非法字符、结尾空格或点', { param: 'path' })
    }
    const stem = (segment.split('.')[0] ?? '').replace(/[ ]+$/, '')
    if (isWindowsDeviceStem(stem)) {
      fail('invalid_params', `脚本路径段是 Windows 设备名: ${segment}`, { param: 'path' })
    }
  }
  return segments.join('/')
}

/**
 * 只接受本机绝对目录；拒绝 UNC / 设备路径 / URI / 盘符相对。
 * POSIX `/home/...` 在 Unix 是本机绝对路径，在 Windows 由既有 `path.resolve` 归一化到当前盘；
 * 两者都交给既有 workspace.setRoot，不在这里按平台封死。
 */
function assertLocalWorkspaceDirectory(raw: string): string {
  const value = raw.trim()
  if (value.length === 0 || value.length > 4096) {
    fail('invalid_params', 'directory 长度必须为 1..4096', { param: 'directory' })
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    fail('invalid_params', 'directory 不允许控制字符', { param: 'directory' })
  }
  // 混合正反斜杠会拼出 `\\?\` / `//?/` / `\??\` 等设备或 UNC 变体；这里统一拒绝，
  // 不把判断留给后续 path.resolve / path.join 的归一化。
  if (value.includes('\\') && value.includes('/')) {
    fail('workspace_not_authorized', '不允许混用正反斜杠或设备 / UNC 变体', { param: 'directory' })
  }
  if (value.startsWith('\\') || value.startsWith('//')) {
    fail('workspace_not_authorized', '不允许 UNC / 设备路径或网络根', { param: 'directory' })
  }
  if (value.startsWith('/')) {
    if (value.includes(':')) {
      fail('workspace_not_authorized', 'directory 不允许冒号（Windows 备用数据流）', { param: 'directory' })
    }
  } else if (/^[a-zA-Z]:/.test(value)) {
    if (!/^[a-zA-Z]:[\\/]/.test(value)) {
      fail('invalid_params', 'Windows 盘符路径必须是绝对路径（C:\\...）', { param: 'directory' })
    }
    if (value.slice(2).includes(':')) {
      fail('workspace_not_authorized', 'directory 不允许盘符之外冒号（Windows 备用数据流）', { param: 'directory' })
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    fail('workspace_not_authorized', '不允许远程 URL / URI 工作区', { param: 'directory' })
  } else {
    fail('invalid_params', 'directory 必须是本机绝对路径', { param: 'directory' })
  }
  return value
}

function requestTarget(request: AutomationRequest): string | number {
  return request.requestId
}

// ── 文档 / 片段定位 ──────────────────────────────────────────────

function requireDocument(
  documents: DocumentServiceImpl,
  documentId?: string,
  expectedRevision?: number,
): DocumentSummary {
  const summary = documents.summary()
  if (summary.docId === null) {
    fail('document_not_open', '当前没有打开的脚本')
  }
  if (documentId !== undefined && summary.docId !== documentId) {
    fail('document_mismatch', 'documentId 与当前打开文档不一致', {
      expected: documentId,
      current: summary.docId,
    })
  }
  if (expectedRevision !== undefined && summary.revision !== expectedRevision) {
    fail('revision_conflict', 'expectedRevision 已过期', {
      expectedRevision,
      revision: summary.revision,
    })
  }
  return summary
}

interface ClipRefPayload {
  documentId: string
  clipKey: string
  trackType: string
  inline: boolean
  clipId?: string
}

function clipRefOf(summary: DocumentSummary, handle: ClipHandle): string {
  const payload: Record<string, string | number> = {
    d: summary.docId ?? '',
    k: handle.key,
    t: handle.trackType,
    n: handle.inline ? 1 : 0,
  }
  if (handle.id !== undefined) payload.i = handle.id
  return `${CLIP_REF_PREFIX}${JSON.stringify(payload)}`
}

function decodeClipRef(raw: string): ClipRefPayload {
  if (!raw.startsWith(CLIP_REF_PREFIX) || raw.length > 2048) {
    fail('clip_ref_invalid', 'clipRef 不是本会话可解析的片段地址')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(CLIP_REF_PREFIX.length))
  } catch {
    fail('clip_ref_invalid', 'clipRef 无法解析')
  }
  if (!isRecord(parsed)) fail('clip_ref_invalid', 'clipRef 载荷必须是对象')
  for (const key of Object.keys(parsed)) {
    if (!CLIP_REF_KEYS.has(key)) fail('clip_ref_invalid', `clipRef 含未知键: ${key}`)
  }
  const documentId = parsed.d
  const clipKey = parsed.k
  const trackType = parsed.t
  const inlineFlag = parsed.n
  const clipId = parsed.i
  if (typeof documentId !== 'string' || typeof clipKey !== 'string' || clipKey.length === 0 || clipKey.length > 64) {
    fail('clip_ref_invalid', 'clipRef 的文档或片段键非法')
  }
  if (typeof trackType !== 'string' || trackType.length === 0 || trackType.length > 128) {
    fail('clip_ref_invalid', 'clipRef 的轨道类型非法')
  }
  if (inlineFlag !== 0 && inlineFlag !== 1) {
    fail('clip_ref_invalid', 'clipRef 的片段位置标记非法')
  }
  if (clipId !== undefined && (typeof clipId !== 'string' || clipId.length === 0 || clipId.length > MAX_CLIP_ID)) {
    fail('clip_ref_invalid', 'clipRef 的 clipId 非法')
  }
  return {
    documentId,
    clipKey,
    trackType,
    inline: inlineFlag === 1,
    ...(clipId === undefined ? {} : { clipId: clipId as string }),
  }
}

function resolveClipRef(
  documents: DocumentServiceImpl,
  summary: DocumentSummary,
  clipRef: string,
): ClipHandle {
  const payload = decodeClipRef(clipRef)
  if (payload.documentId !== summary.docId) {
    fail('document_mismatch', 'clipRef 属于另一份文档', {
      expected: summary.docId,
      clipRefDocumentId: payload.documentId,
    })
  }
  const handle = documents.store.registry.handle(payload.clipKey)
  if (handle === undefined) {
    fail('clip_not_found', 'clipRef 指向的片段已不存在', { clipRef })
  }
  if (handle.key !== payload.clipKey
    || handle.trackType !== payload.trackType
    || handle.inline !== payload.inline
    || (handle.id ?? null) !== (payload.clipId ?? null)) {
    fail('clip_not_found', 'clipRef 与当前文档中的片段身份不再一致', { clipRef })
  }
  return handle
}

function readClipLabel(clip: JsonObject, clipId: string | undefined): string {
  for (const key of ['label', 'name'] as const) {
    const value = clip[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return clipId !== undefined && clipId.length > 0 ? clipId : '未命名片段'
}

function finiteOf(value: unknown): number | undefined {
  return isFiniteNumber(value) ? value : undefined
}

interface ObjectSummary {
  path: string
  valid: boolean
  hasValue?: boolean
  value?: JsonValue
  valueKind?: 'array' | 'object'
  keyframeCount?: number
  keyframeTimes?: number[]
}

function summarizeObjects(objects: JsonObject): ObjectSummary[] {
  const result: ObjectSummary[] = []
  for (const [path, raw] of Object.entries(objects)) {
    if (!isJsonObject(raw)) {
      result.push({ path, valid: false })
      continue
    }
    const hasValue = hasOwn(raw, 'value')
    const rawValue = raw.value as JsonValue
    let valueKind: 'array' | 'object' | undefined
    if (rawValue !== null && typeof rawValue === 'object') {
      valueKind = Array.isArray(rawValue) ? 'array' : 'object'
    }
    const frames = Array.isArray(raw.keyframes) ? raw.keyframes : []
    const times: number[] = []
    for (const frame of frames) {
      if (isJsonObject(frame) && isFiniteNumber(frame.time)) times.push(frame.time)
    }
    result.push({
      path,
      valid: true,
      hasValue,
      ...(hasValue
        ? valueKind === undefined ? { value: rawValue } : { valueKind }
        : {}),
      keyframeCount: frames.length,
      keyframeTimes: times,
    })
  }
  return result
}

function summarizeExtensions(clip: JsonObject): Record<string, ObjectSummary[]> | undefined {
  const extensions = clip.extensions
  if (!isJsonObject(extensions)) return undefined
  const result: Record<string, ObjectSummary[]> = {}
  for (const [id, payload] of Object.entries(extensions)) {
    if (isJsonObject(payload)) result[id] = summarizeObjects(payload)
  }
  return result
}

function clipInspection(
  summary: DocumentSummary,
  handle: ClipHandle,
): Record<string, unknown> {
  const clip = handle.clip
  const duration = finiteOf(clip.duration)
  const start = finiteOf(clip.start_time)
  const clipType = typeof clip.clip_type === 'string' && clip.clip_type.length > 0 ? clip.clip_type : null
  const objects = isJsonObject(clip.objects) ? summarizeObjects(clip.objects) : []
  const extensions = summarizeExtensions(clip)
  return {
    clipRef: clipRefOf(summary, handle),
    clipId: handle.id ?? null,
    trackType: handle.trackType,
    inline: handle.inline,
    label: readClipLabel(clip, handle.id),
    startTime: start ?? 0,
    duration: duration ?? 0,
    loop: typeof clip.loop === 'boolean' ? clip.loop : false,
    loopCount: finiteOf(clip.loop_count) ?? null,
    clipType,
    objects,
    ...(extensions === undefined ? {} : { extensions }),
  }
}

function clipCandidate(
  summary: DocumentSummary,
  handle: ClipHandle,
): Record<string, unknown> {
  const clip = handle.clip
  return {
    clipRef: clipRefOf(summary, handle),
    clipId: handle.id ?? null,
    trackType: handle.trackType,
    inline: handle.inline,
    label: readClipLabel(clip, handle.id),
    startTime: finiteOf(clip.start_time) ?? 0,
    duration: finiteOf(clip.duration) ?? 0,
    clipType: typeof clip.clip_type === 'string' && clip.clip_type.length > 0 ? clip.clip_type : null,
  }
}

// ── 字段 schema ─────────────────────────────────────────────────

type FieldTarget = 'object' | 'extension'

interface ResolvedField {
  fieldPath: string[]
  pathText: string
  target: FieldTarget
  extensionId?: string
  def: FieldEntry
}

interface ClipSchema {
  clipType: string | null
  schemaRevision: string
  fields: ResolvedField[]
  fieldByKey: Map<string, ResolvedField>
  hostValues: Record<string, unknown>
}

function fieldKey(fieldPath: readonly string[]): string {
  return JSON.stringify(fieldPath)
}

function schemaRevisionOf(
  deps: AutomationHandlerDeps,
  trackType: string,
  clipType: string | null,
): string {
  const catalog = deps.schemaCatalog.fieldCatalog
  const hash = catalog.catalogHash.length > 0 ? catalog.catalogHash : 'builtin'
  // JSON 数组保留 null 且没有分隔符碰撞；`'ordinary'` 不能拿来当普通片段的哨兵。
  return JSON.stringify([hash, deps.schemaCatalog.source, deps.schemaCatalog.revision, trackType, clipType])
}

function hostValuesOf(clip: JsonObject): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  const objects = clip.objects
  if (!isJsonObject(objects)) return values
  for (const [path, raw] of Object.entries(objects)) {
    if (isJsonObject(raw) && hasOwn(raw, 'value')) values[path] = raw.value
  }
  return values
}

function clipSchemaOf(deps: AutomationHandlerDeps, handle: ClipHandle): ClipSchema {
  const trackType = handle.trackType
  const track = deps.catalog.track(trackType)
  if (track === undefined) {
    fail('schema_unavailable', `轨道 ${trackType} 没有活动目录字段声明；v1 不提供第三方轨道写能力`, {
      trackType,
    })
  }

  const clip = handle.clip
  let clipType: string | null = null
  if (hasOwn(clip, 'clip_type')) {
    const raw = clip.clip_type
    if (typeof raw !== 'string' || raw.length === 0) {
      fail('clip_type_invalid', '片段的 clip_type 不是非空字符串', { clipType: raw })
    }
    const registration = deps.catalog.clipType(trackType, raw)
    if (registration === undefined || registration.kind !== 'clip_type') {
      fail('clip_type_unknown', `活动目录未登记片段类型 ${raw}（轨道 ${trackType}）`, {
        trackType,
        clipType: raw,
      })
    }
    clipType = raw
  }

  const fields: ResolvedField[] = []
  const fieldByKey = new Map<string, ResolvedField>()
  const addField = (field: ResolvedField): void => {
    const key = fieldKey(field.fieldPath)
    if (fieldByKey.has(key)) {
      fail('schema_conflict', `字段路径重复: ${field.pathText}`, { fieldPath: field.fieldPath })
    }
    fieldByKey.set(key, field)
    fields.push(field)
  }

  for (const def of track.objects) {
    addField({
      fieldPath: def.key.split('.'),
      pathText: def.key,
      target: 'object',
      def,
    })
  }

  if (clipType !== null) {
    const registration = deps.catalog.clipType(trackType, clipType)
    if (registration === undefined || registration.kind !== 'clip_type') {
      fail('clip_type_unknown', `活动目录未登记片段类型 ${clipType}（轨道 ${trackType}）`, {
        trackType,
        clipType,
      })
    }
    for (const def of registration.objects) {
      addField({
        fieldPath: ['extensions', clipType, ...def.key.split('.')],
        pathText: `extensions.${clipType}.${def.key}`,
        target: 'extension',
        extensionId: clipType,
        def,
      })
    }
    for (const registrationExtension of deps.catalog.extensions(trackType)) {
      if (registrationExtension.clipType !== clipType || registrationExtension.id === clipType) continue
      for (const def of registrationExtension.objects) {
        addField({
          fieldPath: ['extensions', registrationExtension.id, ...def.key.split('.')],
          pathText: `extensions.${registrationExtension.id}.${def.key}`,
          target: 'extension',
          extensionId: registrationExtension.id,
          def,
        })
      }
    }
  } else {
    for (const registrationExtension of deps.catalog.extensions(trackType)) {
      if (registrationExtension.clipType !== null) continue
      for (const def of registrationExtension.objects) {
        addField({
          fieldPath: ['extensions', registrationExtension.id, ...def.key.split('.')],
          pathText: `extensions.${registrationExtension.id}.${def.key}`,
          target: 'extension',
          extensionId: registrationExtension.id,
          def,
        })
      }
    }
  }

  return {
    clipType,
    schemaRevision: schemaRevisionOf(deps, trackType, clipType),
    fields,
    fieldByKey,
    hostValues: hostValuesOf(clip),
  }
}

function writableFor(def: FieldEntry): {
  setValue: boolean
  unsetValue: boolean
  upsertKeyframe: boolean
} {
  const struct = def.type === 'struct'
  return {
    setValue: !struct && def.mode !== 'event',
    unsetValue: !(def.required && !def.hasDefault),
    upsertKeyframe: !struct && def.mode !== 'value',
  }
}

/** 复用核心 `checkValue`（范围 / 枚举 / null / 事件记录形状），不另写一套 primitive 检查。 */
function assertOperationValue(field: ResolvedField, value: JsonValue, index: number): void {
  const check = checkValue(field.def, value, { propertyPath: field.def.key })
  if (!check.ok) {
    fail('value_invalid', `${field.pathText}: ${check.message}`, {
      index,
      fieldPath: field.fieldPath,
      kind: check.kind,
      type: field.def.type,
      ...(field.def.min === undefined ? {} : { min: field.def.min }),
      ...(field.def.max === undefined ? {} : { max: field.def.max }),
      ...(field.def.enumValues === undefined ? {} : { enum: field.def.enumValues }),
    })
  }
}

function schemaFieldView(
  deps: AutomationHandlerDeps,
  schema: ClipSchema,
  trackType: string,
  field: ResolvedField,
): Record<string, unknown> {
  const def = field.def
  const writable = writableFor(def)
  const view: Record<string, unknown> = {
    path: field.fieldPath,
    pathText: field.pathText,
    type: def.type,
    ...(def.mode === undefined ? {} : { mode: def.mode }),
    ...(def.interp === undefined ? {} : { interp: def.interp }),
    ...(def.unit === undefined ? {} : { unit: def.unit }),
    ...(def.min === undefined ? {} : { min: def.min }),
    ...(def.max === undefined ? {} : { max: def.max }),
    ...(def.hasDefault ? { default: def.default } : {}),
    hasDefault: def.hasDefault,
    required: def.required,
    ...(def.nullable === undefined ? {} : { nullable: def.nullable }),
    ...(def.enumValues === undefined ? {} : { enum: def.enumValues }),
    ...(def.appliesTo === undefined ? {} : { appliesTo: def.appliesTo }),
    ...(def.requires === undefined ? {} : { requires: def.requires }),
    target: field.target,
    ...(field.extensionId === undefined ? {} : { extensionId: field.extensionId }),
    writable,
  }
  if (field.target === 'object' && def.requires !== undefined) {
    const availability = deps.catalog.availability(trackType, def.key, schema.hostValues)
    view.availability = {
      available: availability.available,
      ...(availability.reason === undefined ? {} : { reason: availability.reason }),
    }
  }
  return view
}

// ── 内置目录只读查询（schema_query）──────────────────────────────

/** 与 `ResolvedField` 同形，但字段事实来自随版本发布的生成目录。 */
interface BuiltinField {
  fieldPath: string[]
  pathText: string
  objectKey: string
  target: FieldTarget
  extensionId?: string
  def: FieldEntry
}

/** `fieldPath` 与 `object_edit` 一样按段校验；错误码走参数层而不是操作层。 */
function readSchemaFieldPath(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FIELD_PATH_SEGMENTS) {
    fail('invalid_params', `fieldPath 必须是 1..${MAX_FIELD_PATH_SEGMENTS} 段数组`, { param: 'fieldPath' })
  }
  const path: string[] = []
  let total = 0
  for (const segment of raw) {
    if (typeof segment !== 'string' || segment.length === 0 || segment.length > MAX_FIELD_PATH_SEGMENT) {
      fail('invalid_params', `fieldPath 的段必须是 1..${MAX_FIELD_PATH_SEGMENT} 字符串`, { param: 'fieldPath' })
    }
    if (/[\u0000-\u001f\u007f]/.test(segment)) {
      fail('invalid_params', 'fieldPath 不允许控制字符', { param: 'fieldPath' })
    }
    total += segment.length + 1
    path.push(segment)
  }
  if (total > MAX_SCHEMA_FIELD_PATH_TOTAL) {
    fail('invalid_params', 'fieldPath 过长', { param: 'fieldPath' })
  }
  return path
}

/**
 * 列举内置目录中某轨道 / 片段类型适用的对象字段。
 *
 * 作用域与 `clipSchemaOf` 同一口径：轨道对象 + 片段类型自身载荷 + 作用域匹配的
 * 对象扩展。差别只在来源：这里读独立生成目录，不读活动 / 导入覆盖目录。
 */
function builtinFieldsOf(
  index: CatalogIndex,
  trackType: string,
  clipType: string | undefined,
): { clipType: string | null; fields: BuiltinField[] } {
  const track = index.track(trackType)
  if (track === undefined) {
    fail('schema_unavailable', `内置目录没有轨道 ${trackType} 的字段声明`, {
      trackType,
      source: 'builtin',
    })
  }
  const effectiveClipType = clipType ?? null
  let clipRegistration: ClipRegistrationCatalog | undefined
  if (effectiveClipType !== null) {
    clipRegistration = index.clipType(trackType, effectiveClipType)
    if (clipRegistration === undefined || clipRegistration.kind !== 'clip_type') {
      fail('clip_type_unknown', `内置目录未登记片段类型 ${effectiveClipType}（轨道 ${trackType}）`, {
        trackType,
        clipType: effectiveClipType,
        source: 'builtin',
      })
    }
  }

  const fields: BuiltinField[] = []
  const seen = new Set<string>()
  const add = (field: BuiltinField): void => {
    const key = fieldKey(field.fieldPath)
    if (seen.has(key)) {
      fail('schema_conflict', `字段路径重复: ${field.pathText}`, {
        trackType,
        clipType: effectiveClipType,
        fieldPath: field.fieldPath,
      })
    }
    seen.add(key)
    fields.push(field)
  }
  const addExtension = (registrationId: string, def: FieldEntry): void => {
    add({
      fieldPath: ['extensions', registrationId, ...def.key.split('.')],
      pathText: `extensions.${registrationId}.${def.key}`,
      objectKey: def.key,
      target: 'extension',
      extensionId: registrationId,
      def,
    })
  }

  for (const def of track.objects) {
    add({
      fieldPath: def.key.split('.'),
      pathText: def.key,
      objectKey: def.key,
      target: 'object',
      def,
    })
  }
  if (clipRegistration !== undefined && effectiveClipType !== null) {
    for (const def of clipRegistration.objects) {
      addExtension(effectiveClipType, def)
    }
  }
  for (const registration of index.extensions(trackType)) {
    if (registration.clipType !== effectiveClipType || registration.id === effectiveClipType) continue
    for (const def of registration.objects) {
      addExtension(registration.id, def)
    }
  }

  return { clipType: effectiveClipType, fields }
}

function builtinFieldView(field: BuiltinField): Record<string, unknown> {
  const def = field.def
  return {
    fieldPath: field.fieldPath,
    pathText: field.pathText,
    objectKey: field.objectKey,
    target: field.target,
    ...(field.extensionId === undefined ? {} : { extensionId: field.extensionId }),
    type: def.type,
    ...(def.mode === undefined ? {} : { mode: def.mode }),
    ...(def.interp === undefined ? {} : { interp: def.interp }),
    ...(def.unit === undefined ? {} : { unit: def.unit }),
    ...(def.min === undefined ? {} : { min: def.min }),
    ...(def.max === undefined ? {} : { max: def.max }),
    ...(def.hasDefault ? { default: def.default } : {}),
    hasDefault: def.hasDefault,
    required: def.required,
    ...(def.nullable === undefined ? {} : { nullable: def.nullable }),
    ...(def.enumValues === undefined ? {} : { enum: def.enumValues }),
    ...(def.appliesTo === undefined ? {} : { appliesTo: def.appliesTo }),
    ...(def.requires === undefined ? {} : { requires: def.requires }),
    writable: writableFor(def),
  }
}

function builtinFieldCandidate(field: BuiltinField): Record<string, unknown> {
  return {
    fieldPath: field.fieldPath,
    pathText: field.pathText,
    objectKey: field.objectKey,
    target: field.target,
    ...(field.extensionId === undefined ? {} : { extensionId: field.extensionId }),
  }
}

function extensionIdsOf(fields: readonly BuiltinField[]): string[] {
  const ids: string[] = []
  for (const field of fields) {
    if (field.target === 'extension'
      && field.extensionId !== undefined
      && !ids.includes(field.extensionId)) {
      ids.push(field.extensionId)
    }
  }
  return ids
}

/** 目录声明范围内的合法代表值；struct / 事件记录不推断成员，缺声明返回 `undefined`。 */
function representativeNumber(def: FieldEntry): number {
  if (def.type === 'int') {
    if (def.min !== undefined && def.min > 0) return Math.ceil(def.min)
    if (def.max !== undefined && def.max < 0) return Math.floor(def.max)
    return 0
  }
  if (def.min !== undefined && def.min > 0) return def.min
  if (def.max !== undefined && def.max < 0) return def.max
  return 0
}

function exampleValueOf(def: FieldEntry): JsonValue | undefined {
  if (def.hasDefault) {
    return isJsonValue(def.default) ? (def.default as JsonValue) : undefined
  }
  switch (def.type) {
    case 'enum':
      return def.enumValues !== undefined && def.enumValues.length > 0
        ? def.enumValues[0]
        : undefined
    case 'float':
    case 'nullable_float':
    case 'int':
      return representativeNumber(def)
    case 'bool':
      return false
    case 'string':
    case 'ref':
      return ''
    default:
      return undefined
  }
}

/**
 * 扩展示例落在片段对象上：作用域为某个 `clipType` 时，`clip_type` 与 `extensions`
 * 同层，示例才能原样粘进 `clips` 条目并被目录接受；普通片段不带 `clip_type`。
 */
function extensionExampleOf(
  clipType: string | null,
  extensionId: string,
  payload: JsonValue,
): Record<string, JsonValue> {
  const extensions: JsonValue = { [extensionId]: payload }
  return clipType === null ? { extensions } : { clip_type: clipType, extensions }
}

/**
 * 固定值示例只按目录声明的缺省 / 枚举给出：`sound` 这类必填但无缺省的字符串
 * 不能用一个空串假装合法，故不生成示例。
 */
function fixedExampleOf(
  field: BuiltinField,
  clipType: string | null,
): Record<string, JsonValue> | undefined {
  if (!writableFor(field.def).setValue) return undefined
  let value: JsonValue | undefined
  if (field.def.hasDefault) {
    value = isJsonValue(field.def.default) ? (field.def.default as JsonValue) : undefined
  } else if (field.def.type === 'enum'
    && field.def.enumValues !== undefined
    && field.def.enumValues.length > 0) {
    value = field.def.enumValues[0]
  }
  if (value === undefined) return undefined
  const property: JsonValue = { value }
  if (field.target === 'object') {
    return { objects: { [field.objectKey]: property } }
  }
  if (field.extensionId === undefined) return undefined
  return extensionExampleOf(clipType, field.extensionId, { [field.objectKey]: property })
}

/** 可关键帧字段始终给出 `{time, value}` 形状；值只取目录缺省或原生类型合法代表。 */
function keyframesExampleOf(
  field: BuiltinField,
  clipType: string | null,
): Record<string, JsonValue> | undefined {
  if (!writableFor(field.def).upsertKeyframe) return undefined
  const value = exampleValueOf(field.def)
  if (value === undefined) return undefined
  const property: JsonValue = { keyframes: [{ time: 0, value }] }
  if (field.target === 'object') {
    return { objects: { [field.objectKey]: property } }
  }
  if (field.extensionId === undefined) return undefined
  return extensionExampleOf(clipType, field.extensionId, { [field.objectKey]: property })
}

/** 完整路径精确匹配；显式 `extensionId` 时，也允许省略 `extensions.<id>.` 前缀。 */
function resolveBuiltinFieldPath(
  fields: readonly BuiltinField[],
  trackType: string,
  clipType: string | null,
  fieldPath: string[],
  extensionId: string | undefined,
  objectName: string | undefined,
): BuiltinField {
  let expected = fieldPath
  if (extensionId !== undefined) {
    if (fieldPath[0] === 'extensions') {
      if (fieldPath.length < 3) {
        fail('invalid_params', '扩展字段 fieldPath 至少为 ["extensions", <extensionId>, <键>]', {
          param: 'fieldPath',
        })
      }
      if (fieldPath[1] !== extensionId) {
        fail('field_path_conflict', 'fieldPath 的扩展 id 与 extensionId 不一致', {
          fieldPath,
          extensionId,
        })
      }
    } else {
      expected = ['extensions', extensionId, ...fieldPath]
    }
  }
  const key = fieldKey(expected)
  const matches = fields.filter((field) => fieldKey(field.fieldPath) === key)
  if (matches.length === 0) {
    fail('field_not_found', `内置目录没有字段路径 ${expected.join('.')}`, {
      trackType,
      clipType,
      fieldPath: expected,
      ...(extensionId === undefined ? {} : { extensionId }),
    })
  }
  if (matches.length > 1) {
    fail('field_ambiguous', `字段路径 ${expected.join('.')} 命中多个声明；请用 extensionId 消歧`, {
      trackType,
      clipType,
      fieldPath: expected,
      candidates: matches.map(builtinFieldCandidate),
    })
  }
  const selected = matches[0]
  if (extensionId !== undefined && selected.extensionId !== extensionId) {
    fail('field_path_conflict', 'fieldPath 与 extensionId 指向不同扩展', {
      fieldPath: expected,
      extensionId,
      actualExtensionId: selected.extensionId ?? null,
    })
  }
  if (objectName !== undefined && selected.objectKey !== objectName) {
    fail('field_path_conflict', 'fieldPath 与 objectName 指向不同对象', {
      fieldPath: expected,
      objectName,
      objectKey: selected.objectKey,
    })
  }
  return selected
}

function builtinSchemaOrFail(): ReturnType<typeof builtinSchemaCatalog> {
  try {
    return builtinSchemaCatalog()
  } catch (error) {
    throw new AutomationError(
      'schema_unavailable',
      `内置 Schema 目录不可用: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function schemaQuery(params: Record<string, unknown>): unknown {
  assertParams(params, ['trackType', 'objectName', 'clipType', 'extensionId', 'fieldPath'])
  const trackType = requiredString(params, 'trackType', MAX_TRACK_TYPE)
  const objectName = optionalString(params, 'objectName', MAX_OBJECT_NAME)
  const clipType = optionalString(params, 'clipType', MAX_TRACK_TYPE)
  const extensionId = optionalString(params, 'extensionId', MAX_EXTENSION_ID)
  const fieldPath = hasOwn(params, 'fieldPath') ? readSchemaFieldPath(params.fieldPath) : undefined

  const builtin = builtinSchemaOrFail()
  const sourceCommit = builtin.catalog.sourceCommit
  const resolved = builtinFieldsOf(builtin.index, trackType, clipType)

  let selected: BuiltinField | undefined
  let listFields = resolved.fields
  if (fieldPath !== undefined) {
    selected = resolveBuiltinFieldPath(
      resolved.fields,
      trackType,
      resolved.clipType,
      fieldPath,
      extensionId,
      objectName,
    )
  } else {
    if (extensionId !== undefined) {
      listFields = listFields.filter((field) => field.target === 'extension' && field.extensionId === extensionId)
      if (listFields.length === 0) {
        fail(
          'extension_unknown',
          `内置目录在 ${trackType}${resolved.clipType === null ? '' : ` / ${resolved.clipType}`} 下没有对象扩展 ${extensionId}`,
          {
            trackType,
            clipType: resolved.clipType,
            extensionId,
            extensionIds: extensionIdsOf(resolved.fields),
          },
        )
      }
    }
    if (objectName !== undefined) {
      const matches = listFields.filter((field) => field.objectKey === objectName)
      if (matches.length === 0) {
        fail('field_not_found', `内置目录没有对象 ${objectName}`, {
          trackType,
          clipType: resolved.clipType,
          ...(extensionId === undefined ? {} : { extensionId }),
          objectName,
        })
      }
      if (matches.length > 1) {
        fail('field_ambiguous', `对象 ${objectName} 在多个扩展中同名；请用 extensionId 或 fieldPath 消歧`, {
          trackType,
          clipType: resolved.clipType,
          objectName,
          candidates: matches.map(builtinFieldCandidate),
        })
      }
      selected = matches[0]
    }
  }

  if (selected === undefined) {
    return {
      source: 'builtin',
      sourceCommit,
      trackType,
      fields: listFields.map(builtinFieldView),
    }
  }

  const fixedExample = fixedExampleOf(selected, resolved.clipType)
  const keyframesExample = keyframesExampleOf(selected, resolved.clipType)
  return {
    source: 'builtin',
    sourceCommit,
    trackType,
    ...builtinFieldView(selected),
    ...(fixedExample === undefined ? {} : { fixedExample }),
    ...(keyframesExample === undefined ? {} : { keyframesExample }),
  }
}

// ── 编辑状态与命令 ──────────────────────────────────────────────

interface PathState {
  hasValue: boolean
  value?: JsonValue
  hasKeyframes: boolean
  keyframes: ObjectKeyframe[]
}

interface OperationResult {
  index: number
  kind: string
  fieldPath: string[]
  pathText: string
  oldValue: { hasValue: boolean; value?: JsonValue }
  newValue: { hasValue: boolean; value?: JsonValue }
  keyframe?: {
    time: number
    oldValue: JsonValue | null
    newValue: JsonValue
    replaced: boolean
  }
  removedKeyframes?: number
  preservedKeyframes?: number
  keyframeCount?: number
}

function readFieldPath(raw: unknown, index: number): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FIELD_PATH_SEGMENTS) {
    fail('invalid_operation', `operations[${index}].fieldPath 必须是 1..${MAX_FIELD_PATH_SEGMENTS} 段数组`, {
      index,
    })
  }
  const path: string[] = []
  let total = 0
  for (const segment of raw) {
    if (typeof segment !== 'string' || segment.length === 0 || segment.length > MAX_FIELD_PATH_SEGMENT) {
      fail('invalid_operation', `operations[${index}].fieldPath 的段必须是 1..${MAX_FIELD_PATH_SEGMENT} 字符串`, {
        index,
      })
    }
    if (/[\u0000-\u001f\u007f]/.test(segment)) {
      fail('invalid_operation', `operations[${index}].fieldPath 不允许控制字符`, { index })
    }
    total += segment.length + 1
    path.push(segment)
  }
  if (total > 1024) {
    fail('invalid_operation', `operations[${index}].fieldPath 过长`, { index })
  }
  return path
}

function readPathState(handle: ClipHandle, field: ResolvedField): PathState {
  let raw: JsonValue | undefined
  if (field.target === 'object') {
    const objects = handle.clip.objects
    if (objects !== undefined && objects !== null) {
      if (!isJsonObject(objects)) {
        fail('field_state_invalid', `片段 objects 不是对象，无法编辑 ${field.pathText}`, {
          fieldPath: field.fieldPath,
        })
      }
      raw = objects[field.def.key]
    }
  } else {
    const extensionId = field.extensionId
    if (extensionId === undefined) fail('field_state_invalid', '扩展字段缺少 extensionId')
    const extensions = handle.clip.extensions
    if (extensions !== undefined) {
      if (!isJsonObject(extensions)) {
        fail('field_state_invalid', '片段的 extensions 不是对象', { fieldPath: field.fieldPath })
      }
      const payload = extensions[extensionId]
      if (payload !== undefined) {
        if (!isJsonObject(payload)) {
          fail('field_state_invalid', `扩展载荷不是对象: ${extensionId}`, { fieldPath: field.fieldPath })
        }
        raw = payload[field.def.key]
      }
    }
  }

  if (raw === undefined) {
    return { hasValue: false, hasKeyframes: false, keyframes: [] }
  }
  if (!isJsonObject(raw)) {
    fail('field_state_invalid', `字段 ${field.pathText} 的显式值不是对象`, { fieldPath: field.fieldPath })
  }
  const hasValue = hasOwn(raw, 'value')
  const hasKeyframes = hasOwn(raw, 'keyframes')
  if (!hasValue && !hasKeyframes) {
    fail('field_state_invalid', `字段 ${field.pathText} 既无 value 也无 keyframes`, { fieldPath: field.fieldPath })
  }
  const keyframes: ObjectKeyframe[] = []
  if (hasKeyframes) {
    const frames = raw.keyframes
    if (!Array.isArray(frames)) {
      fail('field_state_invalid', `字段 ${field.pathText} 的 keyframes 不是数组`, { fieldPath: field.fieldPath })
    }
    let previous = Number.NEGATIVE_INFINITY
    for (let index = 0; index < frames.length; index += 1) {
      const frame = frames[index]
      if (!isJsonObject(frame) || !isFiniteNumber(frame.time) || frame.time < 0 || !hasOwn(frame, 'value')) {
        fail('field_state_invalid', `字段 ${field.pathText} 的关键帧形态非法`, {
          fieldPath: field.fieldPath,
          keyframeIndex: index,
        })
      }
      if (frame.time <= previous) {
        fail('field_state_invalid', `字段 ${field.pathText} 的关键帧时间不严格递增`, {
          fieldPath: field.fieldPath,
          keyframeIndex: index,
        })
      }
      previous = frame.time
      keyframes.push({ time: frame.time, value: frame.value as JsonValue })
    }
  }
  return {
    hasValue,
    ...(hasValue ? { value: raw.value as JsonValue } : {}),
    hasKeyframes,
    keyframes,
  }
}

function cloneFrames(frames: readonly ObjectKeyframe[]): ObjectKeyframe[] {
  return frames.map((frame) => ({ time: frame.time, value: frame.value }))
}

const OVERLAY_LAYER_TYPES = ['fade', 'image', 'subtitle'] as const

/** 与核心 `structural.parseRequires` 同口径：`path=value` / `path!=value`。 */
function parseRequiresExpression(expression: string): {
  path: string
  value: string
  negate: boolean
} | undefined {
  const text = expression.trim()
  const notEquals = text.indexOf('!=')
  if (notEquals > 0) {
    return { path: text.slice(0, notEquals).trim(), value: text.slice(notEquals + 2).trim(), negate: true }
  }
  const equals = text.indexOf('=')
  if (equals > 0) {
    return { path: text.slice(0, equals).trim(), value: text.slice(equals + 1).trim(), negate: false }
  }
  return undefined
}

/** 与核心 `structural.tokenOf` 同口径的 t=0 token。 */
function requirementToken(value: unknown): string {
  if (value === undefined || value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value) ?? 'null'
}

/** 属性对象的显式 value（仅来自 JSON，形状已由文档层保证）。 */
function payloadValuesOf(payload: JsonValue | undefined): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  if (!isJsonObject(payload)) return values
  for (const [path, raw] of Object.entries(payload)) {
    if (isJsonObject(raw) && hasOwn(raw, 'value')) values[path] = raw.value
  }
  return values
}

/**
 * 依赖求值用的 t=0 有效值：首帧 > 显式 value > 目录缺省。
 *
 * 初始化时把显式 value 与首帧合并；同批写入后再由 `syncEffectiveValue` 保持同步，
 * 因此 `requires` 判断看到的是操作顺序上的当前状态，而不是 schema 查询时的快照。
 */
function seedEffectiveValues(
  seed: Record<string, unknown>,
  payload: JsonValue | undefined,
  defs: readonly FieldEntry[],
): Record<string, unknown> {
  const values: Record<string, unknown> = { ...seed }
  if (!isJsonObject(payload)) return values
  for (const def of defs) {
    const raw = payload[def.key]
    if (isJsonObject(raw) && Array.isArray(raw.keyframes) && raw.keyframes.length > 0) {
      const first = raw.keyframes[0]
      // 与核心 `staticToken` 一致：首帧优先于静态 value。
      if (isJsonObject(first) && hasOwn(first, 'value')) values[def.key] = first.value
    }
  }
  return values
}

function syncEffectiveValue(
  values: Record<string, unknown>,
  def: FieldEntry,
  state: PathState,
): void {
  if (state.keyframes.length > 0) {
    values[def.key] = state.keyframes[0].value
  } else if (state.hasValue) {
    values[def.key] = state.value as JsonValue
  } else if (def.hasDefault) {
    values[def.key] = def.default
  } else {
    delete values[def.key]
  }
}

function overlayLayerTypeOf(values: Record<string, unknown>): string | null {
  const raw = values.layer_type
  if (raw === undefined) return 'fade'
  if (typeof raw !== 'string') return null
  return (OVERLAY_LAYER_TYPES as readonly string[]).includes(raw) ? raw : null
}

/** 与核心 `extensions.requirementMet` 同口径的链式求值（防声明环）。 */
function extensionRequirementMet(
  deps: AutomationHandlerDeps,
  trackType: string,
  extensionId: string,
  values: Record<string, unknown>,
  def: FieldEntry,
  visiting: Set<string> = new Set(),
): boolean {
  const requires = def.requires
  if (requires === undefined) return true
  const parsed = parseRequiresExpression(requires)
  if (parsed === undefined || parsed.value.length === 0 || !isValidObjectPath(parsed.path)) return true
  const referenced = deps.catalog.clipObjectDef(trackType, extensionId, parsed.path)
  if (referenced === undefined) return true
  if (visiting.has(parsed.path)) return true
  visiting.add(parsed.path)
  try {
    if (!extensionRequirementMet(deps, trackType, extensionId, values, referenced, visiting)) return false
    const actual = hasOwn(values, parsed.path) ? values[parsed.path] : referenced.default
    const equal = requirementToken(actual) === parsed.value
    return parsed.negate ? !equal : equal
  } finally {
    visiting.delete(parsed.path)
  }
}

/**
 * `requires` / `appliesTo` 是条件契约，不是可写授权：命令层只校验值与关键帧形态，
 * 这里在写入前按活动目录与同批当前值拒绝不可用字段。
 */
function assertFieldAvailable(
  deps: AutomationHandlerDeps,
  handle: ClipHandle,
  field: ResolvedField,
  values: Record<string, unknown>,
  index: number,
): void {
  const requires = field.def.requires
  const appliesTo = field.def.appliesTo
  if (field.target === 'object') {
    if (requires !== undefined) {
      const availability = deps.catalog.availability(handle.trackType, field.def.key, values)
      if (!availability.available) {
        fail('field_unavailable', `${field.pathText}: ${availability.reason ?? '当前目录条件下不可用'}`, {
          index,
          fieldPath: field.fieldPath,
          requires,
        })
      }
    }
    if (handle.trackType === 'OVERLAY' && appliesTo !== undefined && appliesTo.length > 0) {
      const layerType = overlayLayerTypeOf(values)
      if (layerType !== null && !appliesTo.includes(layerType)) {
        fail('field_unavailable', `${field.pathText} 不适用于 ${layerType} 层（活动目录 appliesTo）`, {
          index,
          fieldPath: field.fieldPath,
          appliesTo,
          layerType,
        })
      }
    }
    return
  }
  if (requires !== undefined && field.extensionId !== undefined) {
    if (!extensionRequirementMet(deps, handle.trackType, field.extensionId, values, field.def)) {
      fail('field_unavailable', `${field.pathText}: requires 不满足（${requires}）`, {
        index,
        fieldPath: field.fieldPath,
        requires,
      })
    }
  }
}

function buildCommands(
  deps: AutomationHandlerDeps,
  handle: ClipHandle,
  schema: ClipSchema,
  rawOperations: unknown[],
): { commands: DocCommand[]; results: OperationResult[] } {
  const commands: DocCommand[] = []
  const results: OperationResult[] = []
  const states = new Map<string, PathState>()
  const clipDuration = finiteOf(handle.clip.duration)

  const objectDefs: FieldEntry[] = []
  const extensionDefs = new Map<string, FieldEntry[]>()
  for (const field of schema.fields) {
    if (field.target === 'object') {
      objectDefs.push(field.def)
    } else if (field.extensionId !== undefined) {
      const defs = extensionDefs.get(field.extensionId)
      if (defs === undefined) extensionDefs.set(field.extensionId, [field.def])
      else defs.push(field.def)
    }
  }
  const objectValues = seedEffectiveValues(schema.hostValues, handle.clip.objects, objectDefs)
  const extensionValues = new Map<string, Record<string, unknown>>()
  const extensions = handle.clip.extensions
  for (const [extensionId, defs] of extensionDefs) {
    const payload = isJsonObject(extensions) ? extensions[extensionId] : undefined
    extensionValues.set(extensionId, seedEffectiveValues(payloadValuesOf(payload), payload, defs))
  }
  const valuesFor = (field: ResolvedField): Record<string, unknown> => {
    if (field.target === 'object') return objectValues
    const extensionId = field.extensionId
    if (extensionId === undefined) fail('field_state_invalid', '扩展字段缺少 extensionId')
    const values = extensionValues.get(extensionId)
    if (values === undefined) fail('field_state_invalid', `扩展字段缺少注册表: ${extensionId}`)
    return values
  }

  for (let index = 0; index < rawOperations.length; index += 1) {
    const raw = rawOperations[index]
    if (!isRecord(raw)) {
      fail('invalid_operation', `operations[${index}] 必须是对象`, { index })
    }
    const kind = raw.kind
    if (kind !== 'setValue' && kind !== 'unsetValue' && kind !== 'upsertKeyframe'
      && kind !== 'replaceKeyframes' && kind !== 'removeKeyframe') {
      fail('operation_unsupported', `operations[${index}].kind 不支持: ${String(kind)}`, { index, kind })
    }
    const allowed: readonly string[] = {
      setValue: ['value'],
      unsetValue: [],
      upsertKeyframe: ['value', 'atSeconds'],
      replaceKeyframes: ['frames'],
      removeKeyframe: ['atSeconds'],
    }[kind]
    for (const key of Object.keys(raw)) {
      if (key !== 'kind' && key !== 'fieldPath' && !allowed.includes(key)) {
        fail('invalid_operation', `operations[${index}] 含不允许的键: ${key}`, { index, key })
      }
    }

    const fieldPath = readFieldPath(raw.fieldPath, index)
    const key = fieldKey(fieldPath)
    const field = schema.fieldByKey.get(key)
    if (field === undefined) {
      fail('field_unsupported', `字段不在活动 schema 中: ${fieldPath.join('.')}`, {
        index,
        fieldPath,
      })
    }
    const writable = writableFor(field.def)
    const stateKey = key
    let state = states.get(stateKey)
    if (state === undefined) {
      state = readPathState(handle, field)
      states.set(stateKey, state)
    }

    if (kind === 'setValue') {
      if (!writable.setValue) {
        fail('field_unsupported', `字段 ${field.pathText} 不支持 setValue`, {
          index,
          fieldPath,
          type: field.def.type,
          mode: field.def.mode ?? null,
        })
      }
      if (!hasOwn(raw, 'value') || !isJsonValue(raw.value)) {
        fail('invalid_operation', `operations[${index}].value 必须是 JSON 值`, { index })
      }
      const value = raw.value as JsonValue
      assertOperationValue(field, value, index)
      const values = valuesFor(field)
      assertFieldAvailable(deps, handle, field, values, index)
      const oldValue = {
        hasValue: state.hasValue,
        ...(state.hasValue ? { value: state.value as JsonValue } : {}),
      }
      state.hasValue = true
      state.value = value
      syncEffectiveValue(values, field.def, state)
      if (field.target === 'object') {
        commands.push({ kind: 'object.setValue', clipKey: handle.key, path: field.def.key, value })
      } else {
        const extensionId = field.extensionId as string
        commands.push({
          kind: 'extension.setValue',
          clipKey: handle.key,
          extensionId,
          path: field.def.key,
          value,
        })
      }
      results.push({
        index,
        kind,
        fieldPath,
        pathText: field.pathText,
        oldValue,
        newValue: { hasValue: true, value },
      })
      continue
    }

    if (kind === 'unsetValue') {
      if (!writable.unsetValue) {
        fail('field_required', `字段 ${field.pathText} 是必填且无目录缺省值，不能移除`, {
          index,
          fieldPath,
        })
      }
      if (!state.hasValue) {
        fail('value_not_set', `字段 ${field.pathText} 没有显式 value 可移除`, { index, fieldPath })
      }
      const oldValue = { hasValue: true, value: state.value as JsonValue }
      const removedKeyframes = state.keyframes.length
      // 核心没有「只删 value」的原语：remove 会连关键帧一起删。先 remove 再以既有
      // setKeyframes 原样写回帧，整批一个撤销项，最终等价于只移除 value（保留帧）。
      const preserveKeyframes = state.hasKeyframes
        && (state.keyframes.length > 0 || field.def.mode !== 'event')
      state.hasValue = false
      delete state.value
      if (!preserveKeyframes) {
        state.keyframes = []
        state.hasKeyframes = false
      }
      if (field.target === 'object') {
        commands.push({ kind: 'object.remove', clipKey: handle.key, path: field.def.key })
        if (preserveKeyframes) {
          commands.push({
            kind: 'object.setKeyframes',
            clipKey: handle.key,
            path: field.def.key,
            keyframes: cloneFrames(state.keyframes),
          })
        }
      } else {
        const extensionId = field.extensionId as string
        commands.push({
          kind: 'extension.remove',
          clipKey: handle.key,
          extensionId,
          path: field.def.key,
        })
        if (preserveKeyframes) {
          commands.push({
            kind: 'extension.setKeyframes',
            clipKey: handle.key,
            extensionId,
            path: field.def.key,
            keyframes: cloneFrames(state.keyframes),
          })
        }
      }
      syncEffectiveValue(valuesFor(field), field.def, state)
      results.push({
        index,
        kind,
        fieldPath,
        pathText: field.pathText,
        oldValue,
        newValue: { hasValue: false },
        ...(removedKeyframes > 0 && !preserveKeyframes ? { removedKeyframes } : {}),
        ...(preserveKeyframes && removedKeyframes > 0 ? { preservedKeyframes: removedKeyframes } : {}),
      })
      continue
    }

    if (!writable.upsertKeyframe) {
      fail('field_unsupported', `字段 ${field.pathText} 不支持关键帧写入`, {
        index,
        fieldPath,
        type: field.def.type,
        mode: field.def.mode ?? null,
      })
    }
    if (kind === 'replaceKeyframes' || kind === 'removeKeyframe') {
      const values = valuesFor(field)
      assertFieldAvailable(deps, handle, field, values, index)
      const before = state.keyframes
      let next: ObjectKeyframe[]
      if (kind === 'replaceKeyframes') {
        if (!Array.isArray(raw.frames)) fail('invalid_operation', 'frames 必须是数组', { index })
        next = raw.frames.map((frame: unknown, frameIndex: number) => {
          if (!isRecord(frame) || Object.keys(frame).length !== 2 || !isFiniteNumber(frame.time)
            || frame.time < 0 || !isJsonValue(frame.value)) {
            fail('invalid_operation', '关键帧必须包含非负 time 和 JSON value', { index, frameIndex })
          }
          if (clipDuration !== undefined && clipDuration > 0 && frame.time > clipDuration) {
            fail('time_out_of_range', '关键帧超出片段时长', { index, frameIndex, duration: clipDuration })
          }
          assertOperationValue(field, frame.value, index)
          return { time: frame.time, value: frame.value }
        }).sort((left, right) => left.time - right.time)
        for (let frameIndex = 1; frameIndex < next.length; frameIndex += 1) {
          if (findKeyframeIndex([next[frameIndex - 1]], next[frameIndex].time) >= 0) {
            fail('invalid_operation', '关键帧时间重复', { index, time: next[frameIndex].time })
          }
        }
      } else {
        const time = raw.atSeconds
        if (!isFiniteNumber(time) || time < 0) fail('invalid_operation', 'atSeconds 必须为非负有限数', { index })
        const found = findKeyframeIndex(before, time)
        if (found < 0) fail('keyframe_not_found', '该时间没有关键帧', { index, time })
        next = before.filter((_frame, frameIndex) => frameIndex !== found)
      }
      const doc = deps.documents.store.doc
      if (field.target === 'object' && doc !== null && handle.id !== undefined) {
        for (const frame of before) {
          if (findKeyframeIndex(next, frame.time) >= 0) continue
          const paths = pathEndpointsAtTime(doc, handle.id, frame.time)
          if (paths.length > 0) fail('edit_rejected', '删除关键帧会断开路径端点', { index, paths })
        }
        for (const frame of next) {
          if (findKeyframeIndex(before, frame.time) >= 0) continue
          const paths = pathIntervalsContaining(doc, handle.id, frame.time)
          if (paths.length > 0) fail('edit_rejected', '新增关键帧会切断路径端点相邻性', { index, paths })
        }
      }
      state.keyframes = next
      state.hasKeyframes = true
      syncEffectiveValue(values, field.def, state)
      commands.push(field.target === 'object'
        ? { kind: 'object.setKeyframes', clipKey: handle.key, path: field.def.key, keyframes: cloneFrames(next) }
        : { kind: 'extension.setKeyframes', clipKey: handle.key, extensionId: field.extensionId as string,
            path: field.def.key, keyframes: cloneFrames(next) })
      const fixed = { hasValue: state.hasValue, ...(state.hasValue ? { value: state.value } : {}) }
      results.push({ index, kind, fieldPath, pathText: field.pathText, oldValue: fixed, newValue: fixed,
        keyframeCount: next.length })
      continue
    }
    const rawAtSeconds = raw.atSeconds
    if (typeof rawAtSeconds !== 'number' || !Number.isFinite(rawAtSeconds) || rawAtSeconds < 0) {
      fail('invalid_operation', `operations[${index}].atSeconds 必须是 >= 0 的有限数字`, { index })
    }
    const atSeconds = rawAtSeconds
    if (clipDuration !== undefined && clipDuration > 0 && atSeconds > clipDuration) {
      fail('time_out_of_range', `operations[${index}].atSeconds 超出片段时长`, {
        index,
        atSeconds,
        duration: clipDuration,
      })
    }
    if (!hasOwn(raw, 'value') || !isJsonValue(raw.value)) {
      fail('invalid_operation', `operations[${index}].value 必须是 JSON 值`, { index })
    }
    const value = raw.value as JsonValue
    assertOperationValue(field, value, index)
    const values = valuesFor(field)
    assertFieldAvailable(deps, handle, field, values, index)
    const existingIndex = findKeyframeIndex(state.keyframes, atSeconds)
    const replaced = existingIndex >= 0
    const oldValue = replaced ? state.keyframes[existingIndex].value : null
    const oldStatic = {
      hasValue: state.hasValue,
      ...(state.hasValue ? { value: state.value as JsonValue } : {}),
    }
    let time = atSeconds
    if (replaced) {
      time = state.keyframes[existingIndex].time
      state.keyframes[existingIndex] = { time, value }
      if (field.target === 'object') {
        commands.push({
          kind: 'object.setKeyframeValue',
          clipKey: handle.key,
          path: field.def.key,
          time,
          value,
        })
      } else {
        commands.push({
          kind: 'extension.setKeyframes',
          clipKey: handle.key,
          extensionId: field.extensionId as string,
          path: field.def.key,
          keyframes: cloneFrames(state.keyframes),
        })
      }
    } else {
      state.keyframes = [...state.keyframes, { time, value }].sort((left, right) => left.time - right.time)
      if (field.target === 'object') {
        commands.push({
          kind: 'object.addKeyframe',
          clipKey: handle.key,
          path: field.def.key,
          time,
          value,
        })
      } else {
        commands.push({
          kind: 'extension.setKeyframes',
          clipKey: handle.key,
          extensionId: field.extensionId as string,
          path: field.def.key,
          keyframes: cloneFrames(state.keyframes),
        })
      }
    }
    syncEffectiveValue(values, field.def, state)
    results.push({
      index,
      kind,
      fieldPath,
      pathText: field.pathText,
      oldValue: oldStatic,
      newValue: {
        hasValue: state.hasValue,
        ...(state.hasValue ? { value: state.value as JsonValue } : {}),
      },
      keyframe: {
        time,
        oldValue,
        newValue: value,
        replaced,
      },
    })
  }

  return { commands, results }
}

function serializeIssue(issue: DocIssue): Record<string, unknown> {
  return {
    code: issue.code,
    severity: issue.severity,
    message: issue.message,
    jsonPath: issue.jsonPath,
    source: issue.source,
    ...(issue.clipKey === undefined ? {} : { clipKey: issue.clipKey }),
    ...(issue.objectPath === undefined ? {} : { objectPath: issue.objectPath }),
    ...(issue.keyframeTime === undefined ? {} : { keyframeTime: issue.keyframeTime }),
    ...(issue.stale === undefined ? {} : { stale: issue.stale }),
  }
}

function serializeIssues(issues: readonly DocIssue[]): Record<string, unknown>[] {
  return issues.map(serializeIssue)
}

// ── 八个文档方法 ───────────────────────────────────────────────

async function editorContext(deps: AutomationHandlerDeps, params: Record<string, unknown>): Promise<unknown> {
  assertParams(params, [])
  let root: string | null = null
  try {
    root = await deps.workspace.root()
  } catch {
    root = null
  }
  const summary = deps.documents.summary()
  const document = summary.docId === null
    ? null
    : {
        documentId: summary.docId,
        path: summary.path,
        name: summary.name,
        revision: summary.revision,
        dirty: summary.dirty,
        blocking: summary.blocking,
        issueCount: summary.issueCount,
        stale: summary.stale,
        connected: summary.connected,
      }
  return {
    host: deps.host,
    methods: [...AUTOMATION_METHODS],
    workspace: {
      root,
      workspaceId: root,
      active: root !== null,
    },
    document,
  }
}

async function workspaceOpen(deps: AutomationHandlerDeps, params: Record<string, unknown>): Promise<unknown> {
  assertParams(params, ['directory', 'create'])
  const directory = optionalString(params, 'directory', 4096)
  const create = optionalBoolean(params, 'create') ?? false
  let currentRoot: string | null = null
  try {
    currentRoot = await deps.workspace.root()
  } catch {
    currentRoot = null
  }
  if (directory === undefined) {
    if (currentRoot === null) {
      fail('workspace_unavailable', '尚未选择工作区；请提供本机绝对目录')
    }
    return { workspaceId: currentRoot, root: currentRoot, active: true }
  }
  const target = assertLocalWorkspaceDirectory(directory)
  const summary = deps.documents.summary()
  if (summary.docId !== null && summary.dirty && target !== currentRoot) {
    fail('document_dirty', '当前脚本有未保存改动；请先 script_save 再切换工作区', {
      documentId: summary.docId,
      revision: summary.revision,
    })
  }
  let root = ''
  try {
    root = deps.applyWorkspaceRoot !== undefined
      ? await deps.applyWorkspaceRoot(target, create)
      : await deps.workspace.setRoot(target, create)
  } catch (error) {
    fail(
      'workspace_not_authorized',
      `工作区设置失败: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { workspaceId: root, root, active: true }
}

async function scriptList(deps: AutomationHandlerDeps, params: Record<string, unknown>): Promise<unknown> {
  assertParams(params, ['query', 'limit', 'offset'])
  const query = optionalString(params, 'query', MAX_QUERY, true)
  const limit = integerInRange(params, 'limit', 1, MAX_SCRIPT_LIMIT) ?? 100
  const offset = integerInRange(params, 'offset', 0, MAX_SCRIPT_OFFSET) ?? 0
  const root = await deps.workspace.root()
  if (root === null) {
    fail('workspace_unavailable', '尚未选择工作区')
  }
  let paths: string[] = []
  try {
    paths = await deps.workspace.listScripts()
  } catch (error) {
    fail(
      'workspace_unavailable',
      `无法列举工作区脚本: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const needle = query === undefined || query.length === 0 ? null : query.toLowerCase()
  const matched = needle === null ? paths : paths.filter((path) => path.toLowerCase().includes(needle))
  const slice = matched.slice(offset, offset + limit)
  return {
    workspaceId: root,
    total: matched.length,
    offset,
    limit,
    hasMore: offset + slice.length < matched.length,
    paths: slice,
  }
}

async function scriptOpen(deps: AutomationHandlerDeps, params: Record<string, unknown>): Promise<unknown> {
  assertParams(params, ['path', 'create'])
  const rawPath = requiredString(params, 'path', MAX_SCRIPT_PATH)
  const path = normalizeScriptPath(rawPath)
  const create = optionalBoolean(params, 'create') ?? false
  const summary = deps.documents.summary()
  if (summary.docId !== null && summary.dirty) {
    fail('document_dirty', '当前脚本有未保存改动；请先 script_save 再打开其它脚本', {
      documentId: summary.docId,
      revision: summary.revision,
    })
  }
  const outcome = await deps.openScript(path, create)
  if (!outcome.ok) {
    fail('script_open_failed', outcome.error ?? '打开脚本失败', { path, create })
  }
  const opened = deps.documents.summary()
  if (opened.docId === null) {
    fail('script_open_failed', '脚本已打开但当前文档没有 id', { path })
  }
  return {
    documentId: opened.docId,
    revision: opened.revision,
    path: opened.path,
    dirty: opened.dirty,
  }
}

/**
 * 核心 `clipIdOf` 把空 / 缺失 id 视为未命名：原字面优先，空串只匹配未命名片段，
 * 非空串按原样精确匹配（不做大小写 / 归一化改写）。
 */
function clipIdMatches(handle: ClipHandle, target: string): boolean {
  return target.length === 0 ? handle.id === undefined : handle.id === target
}

function clipInspect(deps: AutomationHandlerDeps, params: Record<string, unknown>): unknown {
  assertParams(params, ['documentId', 'clipId', 'clipRef'])
  const documentId = requiredString(params, 'documentId', 256)
  // 不要按 64 硬限：核心对已存在文档只要求 id 是非空字符串。
  const clipId = optionalString(params, 'clipId', MAX_CLIP_ID, true)
  const clipRef = optionalString(params, 'clipRef', 2048)
  if (clipId === undefined && clipRef === undefined) {
    fail('invalid_params', 'clipId 与 clipRef 至少提供一个')
  }
  const summary = requireDocument(deps.documents, documentId)
  if (clipRef !== undefined) {
    const handle = resolveClipRef(deps.documents, summary, clipRef)
    if (clipId !== undefined && !clipIdMatches(handle, clipId)) {
      fail('clip_mismatch', 'clipId 与 clipRef 指向不同片段', {
        clipId,
        clipRefClipId: handle.id ?? null,
      })
    }
    return {
      documentId,
      revision: summary.revision,
      clip: clipInspection(summary, handle),
    }
  }
  const target = clipId as string
  // 走核心注册表句柄（与 clipIdOf 同一身份来源），不要再读 clips() 的原始字符串，
  // 否则空的 `clip.id` 会被误当成真实身份。
  const handles = deps.documents.store.registry.handles()
    .filter((handle) => clipIdMatches(handle, target))
  if (handles.length === 0) {
    fail(
      'clip_not_found',
      target.length === 0
        ? '当前文档没有未命名片段（空 clipId 在核心中表示无 id）'
        : `当前文档没有 clipId=${target} 的片段`,
      { clipId: target },
    )
  }
  if (handles.length > 1) {
    fail('clip_ambiguous', `clipId=${target} 命中多个片段；请用 candidates[].clipRef 明确目标`, {
      clipId: target,
      candidates: handles.map((handle) => clipCandidate(summary, handle)),
    })
  }
  return {
    documentId,
    revision: summary.revision,
    clip: clipInspection(summary, handles[0]),
  }
}

function objectSchema(deps: AutomationHandlerDeps, params: Record<string, unknown>): unknown {
  assertParams(params, ['documentId', 'clipRef'])
  const documentId = requiredString(params, 'documentId', 256)
  const clipRef = requiredString(params, 'clipRef', 2048)
  const summary = requireDocument(deps.documents, documentId)
  const handle = resolveClipRef(deps.documents, summary, clipRef)
  const schema = clipSchemaOf(deps, handle)
  return {
    documentId,
    revision: summary.revision,
    clipRef,
    clipId: handle.id ?? null,
    trackType: handle.trackType,
    clipType: schema.clipType,
    schemaRevision: schema.schemaRevision,
    fieldCount: schema.fields.length,
    fields: schema.fields.map((field) => schemaFieldView(deps, schema, handle.trackType, field)),
  }
}

function resolveObjectEditTarget(deps: AutomationHandlerDeps, summary: DocumentSummary, target: string): ClipHandle {
  const { doc, registry } = deps.documents.store
  if (doc === null) fail('document_not_open', '当前没有打开的脚本')
  return resolveClipTarget(doc, registry, summary.docId as string, target)
}

function objectEntriesToOperations(raw: unknown, schema: ClipSchema): unknown[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OPERATIONS) {
    fail('invalid_params', 'objects 必须是非空数组', { max: MAX_OPERATIONS })
  }
  return raw.flatMap((entry: unknown, index: number) => {
    if (!isRecord(entry)) fail('invalid_operation', '对象编辑条目必须是对象', { index })
    assertParams(entry, ['path', 'value', 'unsetValue', 'keyframes'])
    const path = requiredString(entry, 'path', 1024)
    const matches = schema.fields.filter((field) => field.pathText === path)
    if (matches.length !== 1) fail('field_unsupported', '字段不存在或路径不唯一', { index, path })
    const fieldPath = matches[0].fieldPath
    const operations: Record<string, unknown>[] = []
    if (hasOwn(entry, 'unsetValue')) {
      if (entry.unsetValue !== true || hasOwn(entry, 'value')) {
        fail('invalid_operation', 'unsetValue 必须为 true，且不能与 value 并用', { index, path })
      }
      operations.push({ kind: 'unsetValue', fieldPath })
    }
    if (hasOwn(entry, 'value')) operations.push({ kind: 'setValue', fieldPath, value: entry.value })
    if (hasOwn(entry, 'keyframes')) {
      const frames = entry.keyframes
      if (!isRecord(frames)) fail('invalid_operation', 'keyframes 必须是对象', { index, path })
      if (frames.mode === 'replace') {
        assertParams(frames, ['mode', 'frames'])
        operations.push({ kind: 'replaceKeyframes', fieldPath, frames: frames.frames })
      } else if (frames.mode === 'patch') {
        assertParams(frames, ['mode', 'operations'])
        if (!Array.isArray(frames.operations) || frames.operations.length === 0 || frames.operations.length > MAX_OPERATIONS) {
          fail('invalid_operation', '关键帧 patch 必须包含 1..256 条操作', { index, path })
        }
        for (const frame of frames.operations) {
          if (!isRecord(frame)) fail('invalid_operation', '关键帧操作必须是对象', { index, path })
          if (frame.op === 'upsert') {
            assertParams(frame, ['op', 'time', 'value'])
            operations.push({ kind: 'upsertKeyframe', fieldPath, atSeconds: frame.time, value: frame.value })
          } else if (frame.op === 'delete') {
            assertParams(frame, ['op', 'time'])
            operations.push({ kind: 'removeKeyframe', fieldPath, atSeconds: frame.time })
          } else {
            fail('invalid_operation', '关键帧操作必须为 upsert 或 delete', { index, path })
          }
        }
      } else {
        fail('invalid_operation', 'keyframes.mode 必须为 replace 或 patch', { index, path })
      }
    }
    if (operations.length === 0) fail('invalid_operation', '对象编辑条目缺少修改内容', { index, path })
    return operations
  })
}

function objectEdit(deps: AutomationHandlerDeps, params: Record<string, unknown>): unknown {
  assertParams(params, ['documentId', 'clipRef', 'clipId', 'expectedRevision', 'schemaRevision', 'operations', 'objects'])
  const documentId = requiredString(params, 'documentId', 256)
  const expectedRevision = hasOwn(params, 'expectedRevision') ? requiredInteger(params, 'expectedRevision', 0) : undefined
  const summary = requireDocument(deps.documents, documentId, expectedRevision)
  const direct = hasOwn(params, 'clipId')
  if (direct && (hasOwn(params, 'clipRef') || hasOwn(params, 'operations'))) {
    fail('invalid_params', 'clipId 和 objects 必须一起使用')
  }
  if (!direct && (hasOwn(params, 'objects') || expectedRevision === undefined || !hasOwn(params, 'schemaRevision'))) {
    fail('invalid_params', 'clipRef 编辑须提供 operations、expectedRevision 和 schemaRevision')
  }
  const handle = direct
    ? resolveObjectEditTarget(deps, summary, requiredString(params, 'clipId', 2048))
    : resolveClipRef(deps.documents, summary, requiredString(params, 'clipRef', 2048))
  const clipRef = clipRefOf(summary, handle)
  const schema = clipSchemaOf(deps, handle)
  const schemaRevision = optionalString(params, 'schemaRevision', 512)
  const rawOperations = direct ? objectEntriesToOperations(params.objects, schema) : params.operations
  if (!Array.isArray(rawOperations) || rawOperations.length === 0 || rawOperations.length > MAX_OPERATIONS) {
    fail('invalid_params', `operations 必须是 1..${MAX_OPERATIONS} 条数组`, { param: 'operations' })
  }

  if (schemaRevision !== undefined && schema.schemaRevision !== schemaRevision) {
    fail('schema_conflict', 'schemaRevision 已过期（活动字段目录或片段类型已变化）', {
      expectedSchemaRevision: schemaRevision,
      schemaRevision: schema.schemaRevision,
      revision: summary.revision,
    })
  }

  const prepared = buildCommands(deps, handle, schema, rawOperations)
  const outcome = deps.documents.commitBatch(prepared.commands)
  if (!outcome.ok) {
    fail('edit_rejected', outcome.error ?? '文档命令被拒绝（整批已回滚）', {
      warnings: outcome.warnings,
    })
  }
  const after = deps.documents.summary()
  const diagnostics = [
    ...outcome.warnings.map((warning) => ({ severity: 'warn' as const, code: 'commit_warning', message: warning })),
    ...serializeIssues(deps.documents.localIssues().filter((issue) => issue.clipKey === handle.key)),
  ]
  return {
    documentId,
    clipRef,
    clipId: handle.id ?? null,
    previousRevision: summary.revision,
    revision: after.revision,
    schemaRevision: schema.schemaRevision,
    applied: prepared.results.length,
    results: prepared.results,
    warnings: outcome.warnings,
    diagnostics,
  }
}

function mapSaveFailure(outcome: { reason?: string; message?: string }): never {
  switch (outcome.reason) {
    case 'no-doc':
      return fail('document_not_open', '当前没有打开的脚本')
    case 'blocked':
      return fail('validation_failed', '脚本存在阻断级结构问题，未保存', { reason: outcome.reason })
    case 'conflict':
      return fail('external_conflict', outcome.message ?? '文件已被外部改动，未自动覆盖', { reason: outcome.reason })
    case 'needs-path':
      return fail('save_target_required', outcome.message ?? '首次保存需要明确的脚本路径', { reason: outcome.reason })
    default:
      return fail('save_failed', outcome.message ?? '保存失败', { reason: outcome.reason })
  }
}

/**
 * 与 `DocumentServiceImpl.validate()` 同源的缓存（local + server issue、stale 标志），
 * 但不调用 `bridge.cancel()/flush()`：保存本身已做本地 block 校验，不能再隐式校验新修订。
 */
function cachedValidationOf(documents: DocumentServiceImpl): {
  issues: DocIssue[]
  stale: boolean
  serverIssueCount: number
} {
  const derived = documents.store.derived
  return {
    issues: [...derived.localIssues, ...derived.serverIssues],
    stale: derived.serverIssuesStale,
    serverIssueCount: derived.serverIssues.length,
  }
}

async function scriptSave(deps: AutomationHandlerDeps, params: Record<string, unknown>): Promise<unknown> {
  assertParams(params, ['documentId', 'expectedRevision'])
  const documentId = requiredString(params, 'documentId', 256)
  const expectedRevision = requiredInteger(params, 'expectedRevision', 0)
  requireDocument(deps.documents, documentId, expectedRevision)

  const outcome = await deps.documents.save()
  if (!outcome.ok) {
    if (outcome.reason === 'blocked') {
      fail('validation_failed', '脚本存在阻断级结构问题，未保存', {
        reason: outcome.reason,
        issues: serializeIssues(
          deps.documents.localIssues().filter((issue) => issue.severity === 'block'),
        ),
      })
    }
    mapSaveFailure(outcome)
  }

  // 原子抓取：`save()` 返回后到这里的唯一一行没有 await；不把后续新文档 / 新修订
  // 的状态冒充成这次保存的回执。并发改动只标失效，不推翻已经落盘的 saved/path。
  const afterSave = deps.documents.summary()
  const cached = cachedValidationOf(deps.documents)
  const sameDocument = afterSave.docId === documentId
  const matchesSavedRevision = sameDocument && afterSave.revision === expectedRevision
  return {
    documentId,
    revision: afterSave.revision,
    path: outcome.path ?? (sameDocument ? afterSave.path : null),
    dirty: afterSave.dirty,
    saved: true,
    conflict: null,
    validation: {
      ok: cached.issues.every((issue) => issue.severity === 'warn' || issue.severity === 'info'),
      stale: cached.stale,
      issueCount: cached.issues.length,
      issues: serializeIssues(cached.issues),
      // 缓存来源：保存只做本地 block 校验，服务端 issue 是已缓存结果，没有在保存后重跑。
      source: 'cache',
      serverIssueCount: cached.serverIssueCount,
      revision: afterSave.revision,
      matchesSavedRevision,
    },
    ...(matchesSavedRevision
      ? {}
      : {
          validationRevisionMismatch: true,
          currentDocumentId: afterSave.docId,
          currentRevision: afterSave.revision,
        }),
  }
}

// ── 只读查询：registry / 世界 ─────────────────────────────────

async function registryQuery(
  deps: AutomationHandlerDeps,
  params: Record<string, unknown>,
): Promise<unknown> {
  assertParams(params, ['kind', 'query', 'limit'])
  const kind = requiredString(params, 'kind', 64)
  if (!(REGISTRY_KINDS as readonly string[]).includes(kind)) {
    fail('invalid_params', `kind 必须是 ${REGISTRY_KINDS.join(' / ')}`, { param: 'kind' })
  }
  const query = optionalString(params, 'query', MAX_QUERY, true) ?? ''
  const limit = integerInRange(params, 'limit', 1, MAX_REGISTRY_LIMIT) ?? 20
  if (deps.registrySnapshotMatches === undefined) {
    fail('registry_unavailable', '当前宿主没有 registry 查询能力')
  }
  let raw: readonly string[] | null
  try {
    raw = await deps.registrySnapshotMatches(kind as RegistryKind, query, limit)
  } catch (error) {
    fail(
      'registry_unavailable',
      `读取游戏 registry 失败: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (raw === null) {
    fail('registry_unavailable', '游戏 registry 尚未就绪')
  }
  if (!Array.isArray(raw)) {
    fail('registry_unavailable', 'registry 快照格式错误')
  }
  const matches = raw
    .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    .slice(0, limit)
  return { kind, matches }
}

function optionalNumberInRange(
  params: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  if (!hasOwn(params, key)) return undefined
  const value = params[key]
  if (!isFiniteNumber(value) || value < min || value > max) {
    fail('invalid_params', `${key} 必须是 ${min}..${max} 的有限数`, { param: key })
  }
  return value
}

function parsePoint(raw: unknown, name: string): { x: number; y: number; z: number } {
  if (!isRecord(raw)) {
    fail('game_response_invalid', `world.nearbyEntities 回执缺少 ${name}`, { param: name })
  }
  const { x, y, z } = raw
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) {
    fail('game_response_invalid', `${name} 必须是 {x,y,z} 有限数`, { param: name })
  }
  return { x, y, z }
}

/** 校验 `world.nearbyEntities` 回执；已连且无结果时返回空 `matches`。 */
function parseNearbyEntities(raw: unknown, limit: number): {
  dimension: string
  origin: { x: number; y: number; z: number }
  matches: Array<{
    uuid: string
    typeId: string
    name: string
    x: number
    y: number
    z: number
    distance: number
    selector: string
  }>
  truncated: boolean
} {
  if (!isRecord(raw)) {
    fail('game_response_invalid', 'world.nearbyEntities 回执必须是对象')
  }
  const dimension = raw.dimension
  if (typeof dimension !== 'string' || dimension.length === 0) {
    fail('game_response_invalid', 'world.nearbyEntities 回执缺少 dimension', { param: 'dimension' })
  }
  const origin = parsePoint(raw.origin, 'origin')
  if (!Array.isArray(raw.matches)) {
    fail('game_response_invalid', 'world.nearbyEntities 回执缺少 matches 数组', { param: 'matches' })
  }
  if (typeof raw.truncated !== 'boolean') {
    fail('game_response_invalid', 'world.nearbyEntities 回执缺少 truncated 布尔值', { param: 'truncated' })
  }
  const entries = raw.matches.slice(0, limit).map((entry, index) => {
    if (!isRecord(entry)) {
      fail('game_response_invalid', `matches[${index}] 必须是对象`, { index })
    }
    const uuid = entry.uuid
    const typeId = entry.typeId
    const name = entry.name
    const selector = entry.selector
    if (typeof uuid !== 'string' || uuid.length === 0
      || typeof typeId !== 'string' || typeId.length === 0
      || typeof name !== 'string'
      || typeof selector !== 'string' || selector.length === 0) {
      fail('game_response_invalid', `matches[${index}] 的 uuid/typeId/name/selector 非法`, { index })
    }
    const { x, y, z, distance } = entry
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z) || !isFiniteNumber(distance)) {
      fail('game_response_invalid', `matches[${index}] 的坐标或距离非法`, { index })
    }
    return { uuid, typeId, name, x, y, z, distance, selector }
  })
  return {
    dimension,
    origin,
    matches: entries,
    truncated: raw.truncated === true || raw.matches.length > entries.length,
  }
}

async function nearbyEntities(
  deps: AutomationHandlerDeps,
  params: Record<string, unknown>,
): Promise<unknown> {
  assertParams(params, ['radius', 'typeId', 'query', 'limit'])
  const radius = optionalNumberInRange(params, 'radius', MIN_NEARBY_RADIUS, MAX_NEARBY_RADIUS) ?? 32
  const typeId = optionalString(params, 'typeId', MAX_RESOURCE_LOCATION)
  if (typeId !== undefined && !RESOURCE_LOCATION_PATTERN.test(typeId)) {
    fail('invalid_params', 'typeId 必须是 namespaced id（如 minecraft:zombie）', { param: 'typeId' })
  }
  const query = optionalString(params, 'query', MAX_QUERY, true)
  const limit = integerInRange(params, 'limit', 1, MAX_REGISTRY_LIMIT) ?? 20
  if (deps.requestNearbyEntities === undefined) {
    fail('game_not_connected', '当前宿主没有游戏连接')
  }
  if (deps.gameConnected !== undefined && !deps.gameConnected()) {
    fail('game_not_connected', '游戏未连接：附近实体查询需要游戏内 WebUI')
  }
  let raw: unknown
  try {
    raw = await deps.requestNearbyEntities({
      radius,
      limit,
      ...(typeId === undefined ? {} : { typeId }),
      ...(query === undefined ? {} : { query }),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/not connected|connection closed|未连接|断开/i.test(message)) {
      fail('game_not_connected', `游戏未连接：${message}`)
    }
    if (/world|dimension|player|世界|维度/i.test(message)) {
      fail('world_unavailable', `游戏内世界不可用：${message}`)
    }
    fail('game_error', `世界查询失败：${message}`)
  }
  return parseNearbyEntities(raw, limit)
}

async function dispatch(
  deps: AutomationHandlerDeps,
  request: AutomationRequest,
): Promise<unknown> {
  switch (request.method) {
    case 'editor_context':
      return editorContext(deps, request.params)
    case 'workspace_open':
      return workspaceOpen(deps, request.params)
    case 'script_list':
      return scriptList(deps, request.params)
    case 'script_open':
      return scriptOpen(deps, request.params)
    case 'clip_inspect':
      return clipInspect(deps, request.params)
    case 'object_schema':
      return objectSchema(deps, request.params)
    case 'schema_query':
      return schemaQuery(request.params)
    case 'object_edit':
      return objectEdit(deps, request.params)
    case 'script_save':
      return scriptSave(deps, request.params)
    case 'registry_query':
      return registryQuery(deps, request.params)
    case 'nearby_entities':
      return nearbyEntities(deps, request.params)
    case 'field_schema':
    case 'registry_search':
    case 'player_state':
      return runQueryTool(deps, request.method, request.params)
    case 'script_read':
    case 'script_edit':
      return runDocumentTool(deps, request.method, request.params)
    default:
      fail('unknown_method', `未知方法: ${request.method}`, { method: request.method })
  }
}

/** 所有业务调用串行：检查与提交之间不会被另一个 automation 请求插入。 */
export function createAutomationHandler(deps: AutomationHandlerDeps): AutomationRequestHandler {
  let tail: Promise<unknown> = Promise.resolve()
  let queued = 0
  const enqueue = <T>(task: () => Promise<T> | T): Promise<T> => {
    const next = tail.then(task, task)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  return (raw: unknown): Promise<AutomationResponse> => {
    const validated = validateRequest(raw)
    if (!validated.ok) return Promise.resolve(validated.response)
    const request = validated.request
    // 主进程把脱离 HTTP 响应的 entry 保留到 renderer 真正结束；这里仍要防止
    // Promise 链无界堆积，超出容量立即回 busy，而不是继续排队。
    if (queued >= MAX_QUEUED_REQUESTS) {
      return Promise.resolve(failure(
        request.requestId,
        'busy',
        `自动化队列已满（${MAX_QUEUED_REQUESTS}），请稍后重试`,
        { queued, max: MAX_QUEUED_REQUESTS },
      ))
    }
    queued += 1
    return enqueue(async (): Promise<AutomationResponse> => {
      try {
        const result = await dispatch(deps, request)
        return success(requestTarget(request), result)
      } catch (error) {
        if (error instanceof AutomationError || error instanceof QueryToolError || error instanceof DocumentToolError) {
          return failure(request.requestId, error.code, error.message, error.details)
        }
        return failure(
          request.requestId,
          'internal_error',
          `自动化处理器失败: ${error instanceof Error ? error.message : String(error)}`,
        )
      } finally {
        queued -= 1
      }
    })
  }
}
