/**
 * 本机 MCP 文档读写工具（`script_read` / `script_edit`）。
 *
 * 与对象编辑工具共用同一 `DocumentServiceImpl`：读取只克隆当前文档快照；
 * 写入先在一份结构化副本上按顺序执行既有 `DocCommand` 做整组预演，预演通过后
 * 才用 `commitBatch` 一次提交。预演与提交之间没有 `await`，不会插入另一笔编辑。
 *
 * 片段目标：
 * - 已持久化 `clip.id` 直接按字面 id 定位；同一 id 命中多个片段时返回候选，要求改用 `clipRef`。
 * - 旧脚本里没有 id 的匿名片段，用 `script_read` 返回的 `clipRef`（不透明、只对当前文档有效）
 *   定位。`clipRef` 不写入脚本，重开文档后应重新读取。
 *
 * 触发器写入放在同一批的非触发器命令之后：核心的部分触发器命令通过根草稿替换实现，
 * 会使此前缓存的片段对象引用失效；两个域互不依赖，因此先片段 / 轨道 / meta，再触发器。
 */
import type { AutomationHandlerDeps } from './AutomationHandler.ts'
import type { DocumentServiceImpl } from '../DocumentServiceImpl.ts'
import type { CatalogIndex } from '../../../core/schema/index.ts'
import type { ClipHandle } from '../../../core/doc/identity.ts'
import { ClipRegistry, liveClipKeys } from '../../../core/doc/identity.ts'
import type { ApplyContext, DocCommand } from '../../../core/doc/commands.ts'
import { applyCommand, CommandError } from '../../../core/doc/commands.ts'
import { enforceStructure, StructureError } from '../../../core/doc/enforce.ts'
import { checkValue } from '../../../core/doc/value.ts'
import { CLIP_ID_PATTERN, metaKeys } from '../../../core/doc/keys.ts'
import { cloneJson, isJsonObject } from '../../../core/doc/json.ts'
import type { DocIssue, JsonObject, JsonValue, ScriptDoc } from '../../../core/doc/types.ts'
import {
  duplicateTriggerIds,
  findTriggerIndex,
  TRIGGER_ID_PATTERN,
  triggerIdentityOf,
} from '../../../core/graph/requirements.ts'

export const documentToolMethods = ['script_read', 'script_edit'] as const
export type DocumentToolMethod = (typeof documentToolMethods)[number]

type ToolDeps = Pick<AutomationHandlerDeps, 'documents' | 'catalog'>

/** 与 `AutomationHandler` 相同的文档级片段地址前缀；载荷只做身份复核，不作持久主键。 */
const CLIP_REF_PREFIX = 'ic-clip:1:'
const CLIP_REF_KEYS = new Set(['d', 'k', 't', 'n', 'i'])
const MAX_OPERATIONS = 256
const MAX_CLIP_ID = 512
const MAX_CLIP_TARGET = 2048
const MAX_TRACK_ID = 512
const MAX_TRIGGER_ID = 128
const MAX_FIELD_PATH = 256
const TRIGGER_EDITABLE_KEYS = [
  'repeatable',
  'delay',
  'on_enter',
  'exit_buffer',
  'continuity',
  'poll_interval',
] as const

export class DocumentToolError extends Error {
  readonly code: string
  readonly details: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'DocumentToolError'
    this.code = code
    this.details = details
  }
}

export function isDocumentToolError(value: unknown): value is DocumentToolError {
  return value instanceof DocumentToolError
}

function fail(code: string, message: string, details?: unknown): never {
  throw new DocumentToolError(code, message, details)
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

function optionalFiniteNumber(params: Record<string, unknown>, key: string): number | undefined {
  if (!hasOwn(params, key)) return undefined
  const value = params[key]
  if (!isFiniteNumber(value)) {
    fail('invalid_params', `${key} 必须是有限数字`, { param: key })
  }
  return value
}

function optionalInteger(
  params: Record<string, unknown>,
  key: string,
  min: number,
): number | undefined {
  if (!hasOwn(params, key)) return undefined
  const value = params[key]
  if (!isFiniteNumber(value) || !Number.isSafeInteger(value) || value < min) {
    fail('invalid_params', `${key} 必须是 >= ${min} 的整数`, { param: key })
  }
  return value
}

function requiredObject(
  params: Record<string, unknown>,
  key: string,
  label = key,
): JsonObject {
  const value = params[key]
  if (!isJsonObject(value)) {
    fail('invalid_params', `${label} 必须是对象`, { param: key })
  }
  return value
}

function requireDocument(
  documents: DocumentServiceImpl,
  documentId: string,
  expectedRevision?: number,
) {
  const summary = documents.summary()
  if (summary.docId === null) {
    fail('document_not_open', '当前没有打开的脚本')
  }
  if (summary.docId !== documentId) {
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

function documentOf(documents: DocumentServiceImpl): ScriptDoc {
  const doc = documents.store.doc
  if (doc === null) {
    fail('document_not_open', '当前没有打开的脚本')
  }
  return doc
}

// ── 片段地址 ─────────────────────────────────────────────────────

interface ClipRefPayload {
  documentId: string
  clipKey: string
  trackType: string
  inline: boolean
  clipId?: string
}

function clipRefOf(documentId: string, handle: ClipHandle): string {
  const payload: Record<string, string | number> = {
    d: documentId,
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
  if (typeof documentId !== 'string' || documentId.length === 0
    || typeof clipKey !== 'string' || clipKey.length === 0 || clipKey.length > 64) {
    fail('clip_ref_invalid', 'clipRef 的文档或片段键非法')
  }
  if (typeof trackType !== 'string' || trackType.length === 0 || trackType.length > 128) {
    fail('clip_ref_invalid', 'clipRef 的轨道类型非法')
  }
  if (inlineFlag !== 0 && inlineFlag !== 1) {
    fail('clip_ref_invalid', 'clipRef 的位置标记非法')
  }
  if (clipId !== undefined && (typeof clipId !== 'string' || clipId.length === 0 || clipId.length > MAX_CLIP_ID)) {
    fail('clip_ref_invalid', 'clipRef 的 clipId 非法')
  }
  return {
    documentId,
    clipKey,
    trackType,
    inline: inlineFlag === 1,
    ...(clipId === undefined ? {} : { clipId }),
  }
}

function clipCandidate(documentId: string, handle: ClipHandle): Record<string, unknown> {
  const clip = handle.clip
  return {
    clipId: handle.id ?? null,
    clipRef: clipRefOf(documentId, handle),
    clipTarget: clipRefOf(documentId, handle),
    trackType: handle.trackType,
    trackId: handle.inline ? `${handle.trackType}#${handle.trackIndex}` : null,
    inline: handle.inline,
    label: readClipLabel(clip, handle.id),
    startTime: finiteOf(clip.start_time) ?? 0,
    duration: finiteOf(clip.duration) ?? 0,
  }
}

function resolveClipRef(
  doc: ScriptDoc,
  registry: ClipRegistry,
  documentId: string,
  raw: string,
): ClipHandle {
  const payload = decodeClipRef(raw)
  if (payload.documentId !== documentId) {
    fail('document_mismatch', 'clipRef 属于另一份文档', {
      expected: documentId,
      clipRefDocumentId: payload.documentId,
    })
  }
  if (!liveClipKeys(doc, registry).includes(payload.clipKey)) {
    fail('clip_not_found', 'clipRef 指向的片段已不存在', { clipRef: raw })
  }
  const handle = registry.handle(payload.clipKey)
  if (handle === undefined) {
    fail('clip_not_found', 'clipRef 指向的片段已不存在', { clipRef: raw })
  }
  if (handle.key !== payload.clipKey
    || handle.trackType !== payload.trackType
    || handle.inline !== payload.inline
    || handle.id !== payload.clipId) {
    fail('clip_not_found', 'clipRef 与当前文档中的片段身份不再一致', { clipRef: raw })
  }
  return handle
}

/**
 * `clipId` 既接受脚本里的字面 id，也接受 `script_read` 返回的不透明 `clipRef`。
 * 字面 id 命中多个片段时拒绝，并要求调用方使用候选中的 `clipRef`。
 */
export function resolveClipTarget(
  doc: ScriptDoc,
  registry: ClipRegistry,
  documentId: string,
  target: string,
): ClipHandle {
  if (target.startsWith(CLIP_REF_PREFIX)) {
    return resolveClipRef(doc, registry, documentId, target)
  }
  const handles = liveClipKeys(doc, registry)
    .map((key) => registry.handle(key))
    .filter((handle): handle is ClipHandle => handle !== undefined && handle.id === target)
  if (handles.length === 0) {
    fail('clip_not_found', `当前文档没有 clipId=${target} 的片段`, { clipId: target })
  }
  if (handles.length > 1) {
    fail('clip_ambiguous', `clipId=${target} 命中多个片段；请改用 candidates[].clipRef`, {
      clipId: target,
      candidates: handles.map((handle) => clipCandidate(documentId, handle)),
    })
  }
  return handles[0]
}

// ── 轨道 / 触发器定位 ────────────────────────────────────────────

interface TrackView {
  index: number
  type: string
  track: JsonObject
  clips: JsonValue[]
}

function resolveTrack(doc: ScriptDoc, trackId: string): TrackView {
  const separator = trackId.lastIndexOf('#')
  if (separator <= 0 || separator === trackId.length - 1) {
    fail('track_not_found', `轨道 id 不合法: ${trackId}`, { trackId })
  }
  const type = trackId.slice(0, separator)
  const indexText = trackId.slice(separator + 1)
  if (!/^\d+$/.test(indexText)) {
    fail('track_not_found', `轨道 id 不合法: ${trackId}`, { trackId })
  }
  const index = Number(indexText)
  const tracks = doc.timeline.tracks
  const track = Array.isArray(tracks) ? tracks[index] : undefined
  if (!isJsonObject(track) || !Array.isArray(track.clips) || track.type !== type) {
    fail('track_not_found', `轨道不存在或 id 已失效: ${trackId}`, { trackId })
  }
  return { index, type, track, clips: track.clips }
}

function currentTrackIndex(doc: ScriptDoc, track: JsonObject, type: string): number {
  const tracks = doc.timeline.tracks
  if (!Array.isArray(tracks)) {
    fail('track_not_found', '轨道已在本次操作中失效', { trackType: type })
  }
  const index = tracks.indexOf(track)
  const current = index < 0 ? undefined : tracks[index]
  if (index < 0 || !isJsonObject(current) || current.type !== type) {
    fail('track_not_found', '轨道已在本次操作中失效', { trackType: type })
  }
  return index
}

function triggerAt(doc: ScriptDoc, index: number): JsonObject {
  const triggers = doc.meta.triggers
  if (!Array.isArray(triggers)) {
    fail('trigger_not_found', '当前文档没有触发器数组')
  }
  const trigger = triggers[index]
  if (!isJsonObject(trigger)) {
    fail('trigger_not_found', `触发器下标已失效: ${index}`, { index })
  }
  return trigger
}

function triggerIdentityAt(doc: ScriptDoc, index: number): string {
  const triggers = doc.meta.triggers
  if (!Array.isArray(triggers)) {
    fail('trigger_not_found', '当前文档没有触发器数组')
  }
  const trigger = triggerAt(doc, index)
  return triggerIdentityOf(trigger, index, duplicateTriggerIds(triggers))
}

function resolveTrigger(doc: ScriptDoc, triggerId: string): { index: number; trigger: JsonObject } {
  const triggers = doc.meta.triggers
  if (!Array.isArray(triggers)) {
    fail('trigger_not_found', '当前文档没有触发器数组')
  }
  const index = findTriggerIndex(triggers, triggerId, duplicateTriggerIds(triggers))
  const trigger = index >= 0 ? triggers[index] : undefined
  if (!isJsonObject(trigger)) {
    fail('trigger_not_found', `触发器不存在: ${triggerId}`, { triggerId })
  }
  return { index, trigger }
}

// ── 读取视图 ─────────────────────────────────────────────────────

function finiteOf(value: JsonValue | undefined): number | undefined {
  return isFiniteNumber(value) ? value : undefined
}

function readClipLabel(clip: JsonObject, id: string | undefined): string {
  for (const key of ['label', 'name'] as const) {
    const value = clip[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return id !== undefined && id.length > 0 ? id : '未命名片段'
}

function clipSummary(documentId: string, handle: ClipHandle): Record<string, unknown> {
  const clip = handle.clip
  const clipRef = clipRefOf(documentId, handle)
  return {
    clipId: handle.id ?? null,
    clipRef,
    clipTarget: clipRef,
    trackId: handle.inline ? `${handle.trackType}#${handle.trackIndex}` : null,
    trackType: handle.trackType,
    inline: handle.inline,
    label: readClipLabel(clip, handle.id),
    startTime: finiteOf(clip.start_time) ?? 0,
    duration: finiteOf(clip.duration) ?? 0,
    loop: clip.loop === true,
    loopCount: finiteOf(clip.loop_count) ?? null,
    loopMode: typeof clip.loop_mode === 'string' ? clip.loop_mode : null,
    clipType: typeof clip.clip_type === 'string' && clip.clip_type.length > 0 ? clip.clip_type : null,
    objectPaths: isJsonObject(clip.objects) ? Object.keys(clip.objects) : [],
  }
}

function clipAtLocation(doc: ScriptDoc, location: ClipLocation): JsonObject | undefined {
  if (location.inline) {
    const tracks = doc.timeline.tracks
    const track = Array.isArray(tracks) ? tracks[location.trackIndex] : undefined
    const clips = isJsonObject(track) && Array.isArray(track.clips) ? track.clips : undefined
    const clip = clips === undefined ? undefined : clips[location.clipIndex]
    return isJsonObject(clip) ? clip : undefined
  }
  const clips = doc.root.clips
  const clip = Array.isArray(clips) ? clips[location.clipIndex] : undefined
  return isJsonObject(clip) ? clip : undefined
}

interface ObjectFrameView {
  path: string
  value?: JsonValue
  keyframes?: Array<{ time: number; value: JsonValue }>
}

function objectViewsOf(clip: JsonObject): { objects: ObjectFrameView[]; frames: Array<Record<string, unknown>> } {
  const objects: ObjectFrameView[] = []
  const frames: Array<Record<string, unknown>> = []
  if (!isJsonObject(clip.objects)) return { objects, frames }
  for (const [path, raw] of Object.entries(clip.objects)) {
    if (!isJsonObject(raw)) continue
    const view: ObjectFrameView = { path }
    if (hasOwn(raw, 'value')) view.value = cloneJson(raw.value)
    if (Array.isArray(raw.keyframes)) {
      const keyframes = raw.keyframes
        .filter(isJsonObject)
        .filter((frame) => isFiniteNumber(frame.time))
        .map((frame) => ({ time: frame.time as number, value: cloneJson(frame.value) }))
      view.keyframes = keyframes
      for (const frame of keyframes) {
        frames.push({ objectPath: path, time: frame.time, value: cloneJson(frame.value) })
      }
    }
    objects.push(view)
  }
  return { objects, frames }
}

function timelineView(doc: ScriptDoc, documentId: string, registry: ClipRegistry): Record<string, unknown> {
  const tracks: Array<Record<string, unknown>> = []
  const rawTracks = doc.timeline.tracks
  if (Array.isArray(rawTracks)) {
    for (let index = 0; index < rawTracks.length; index += 1) {
      const track = rawTracks[index]
      if (!isJsonObject(track)) continue
      const type = typeof track.type === 'string' ? track.type : ''
      const clips: Array<Record<string, unknown>> = []
      if (Array.isArray(track.clips)) {
        for (const rawClip of track.clips) {
          if (!isJsonObject(rawClip)) continue
          const key = registry.keyOf(rawClip)
          const handle = key === undefined ? undefined : registry.handle(key)
          if (handle !== undefined) clips.push(clipSummary(documentId, handle))
        }
      }
      tracks.push({
        trackId: `${type}#${index}`,
        type,
        index,
        name: typeof track.name === 'string' ? track.name : '',
        clipCount: clips.length,
        clips,
      })
    }
  }

  const standaloneClips: Array<Record<string, unknown>> = []
  if (Array.isArray(doc.root.clips)) {
    for (const rawClip of doc.root.clips) {
      if (!isJsonObject(rawClip)) continue
      const key = registry.keyOf(rawClip)
      const handle = key === undefined ? undefined : registry.handle(key)
      if (handle !== undefined) standaloneClips.push(clipSummary(documentId, handle))
    }
  }

  return {
    timeline: {
      tracks,
      standaloneClips,
      loopStart: finiteOf(doc.timeline.loop_start) ?? null,
      loopEnd: finiteOf(doc.timeline.loop_end) ?? null,
    },
  }
}

function clipView(documentId: string, handle: ClipHandle): Record<string, unknown> {
  const { objects, frames } = objectViewsOf(handle.clip)
  return {
    clip: {
      ...clipSummary(documentId, handle),
      objects,
      frames,
      raw: cloneJson(handle.clip),
    },
  }
}

function triggersView(doc: ScriptDoc): Record<string, unknown> {
  const rawTriggers = doc.meta.triggers
  const triggers: Array<Record<string, unknown>> = []
  if (!Array.isArray(rawTriggers)) return { triggers }
  const duplicates = duplicateTriggerIds(rawTriggers)
  for (let index = 0; index < rawTriggers.length; index += 1) {
    const trigger = rawTriggers[index]
    if (!isJsonObject(trigger)) continue
    triggers.push({
      triggerId: triggerIdentityOf(trigger, index, duplicates),
      index,
      type: typeof trigger.type === 'string' ? trigger.type : '',
      trigger: cloneJson(trigger),
    })
  }
  return { triggers }
}

// ── 预演 / 提交 ──────────────────────────────────────────────────

interface Simulation {
  doc: ScriptDoc
  registry: ClipRegistry
  ctx: ApplyContext
  commands: DocCommand[]
  warnings: string[]
}

interface Operation {
  index: number
  op: string
  raw: Record<string, unknown>
}

function createSimulation(source: ScriptDoc, catalog: CatalogIndex, liveRegistry: ClipRegistry): Simulation {
  const root = structuredClone(source.root) as JsonObject
  const meta = isJsonObject(root.meta) ? root.meta : {}
  const timeline = isJsonObject(root.timeline) ? root.timeline : {}
  const doc: ScriptDoc = {
    root,
    meta,
    timeline,
    authoring: {},
    clipAuthoring: {},
  }
  const registry = liveRegistry.forkFor(doc)
  return {
    doc,
    registry,
    ctx: { doc, registry, catalog, metaKeys: metaKeys(catalog) },
    commands: [],
    warnings: [],
  }
}

function simulate(sim: Simulation, command: DocCommand, operation: Operation): void {
  try {
    const result = applyCommand(sim.ctx, command)
    enforceStructure(sim.doc, sim.ctx.catalog)
    sim.warnings.push(...result.warnings)
  } catch (error) {
    if (error instanceof CommandError || error instanceof StructureError) {
      fail('edit_rejected', `operations[${operation.index}] ${operation.op} 被拒绝: ${error.message}`, {
        operationIndex: operation.index,
        op: operation.op,
        reason: error.message,
      })
    }
    throw error
  }
  sim.commands.push(command)
  sim.registry.sync(sim.doc)
}

function currentClipKey(sim: Simulation, clip: JsonObject): string {
  const key = sim.registry.keyOf(clip)
  if (key === undefined || !liveClipKeys(sim.doc, sim.registry).includes(key)) {
    fail('clip_not_found', '片段已在本次操作中失效')
  }
  return key
}

function usedClipIds(doc: ScriptDoc): Set<string> {
  const used = new Set<string>()
  const tracks = doc.timeline.tracks
  if (Array.isArray(tracks)) {
    for (const track of tracks) {
      if (!isJsonObject(track) || !Array.isArray(track.clips)) continue
      for (const clip of track.clips) {
        if (isJsonObject(clip) && typeof clip.id === 'string' && clip.id.length > 0) used.add(clip.id)
      }
    }
  }
  if (Array.isArray(doc.root.clips)) {
    for (const clip of doc.root.clips) {
      if (isJsonObject(clip) && typeof clip.id === 'string' && clip.id.length > 0) used.add(clip.id)
    }
  }
  return used
}

function nextClipId(used: Set<string>): string {
  let counter = 1
  while (true) {
    const candidate = `clip_${counter}`
    if (!used.has(candidate)) {
      used.add(candidate)
      return candidate
    }
    counter += 1
  }
}

function readClipId(raw: Record<string, unknown>): string | undefined {
  const value = optionalString(raw, 'clipId', MAX_CLIP_ID)
  if (value !== undefined && !CLIP_ID_PATTERN.test(value)) {
    fail('invalid_params', `clipId 必须匹配 ${CLIP_ID_PATTERN.source}`, { param: 'clipId' })
  }
  return value
}

function assertTrackType(deps: ToolDeps, raw: Record<string, unknown>): string {
  const trackType = requiredString(raw, 'trackType', 128)
  if (deps.catalog.track(trackType) === undefined) {
    fail('track_type_unknown', `活动目录没有登记轨道类型 ${trackType}`, { trackType })
  }
  return trackType
}

interface CreatedTrack {
  result: Record<string, unknown>
  track: JsonObject
  type: string
}

interface CreatedClip {
  result: Record<string, unknown>
  clip: JsonObject
  clipId: string
}

interface UpdatedClip {
  result: Record<string, unknown>
  clip: JsonObject
}

interface CreatedTrigger {
  result: Record<string, unknown>
  rank: string
}

interface ClipLocation {
  inline: boolean
  trackIndex: number
  clipIndex: number
}

interface UpdatedClipLocation {
  result: Record<string, unknown>
  location: ClipLocation
}

function operationResult(operation: Operation): Record<string, unknown> {
  return { operationIndex: operation.index, op: operation.op }
}

function applyNonTriggerOperation(
  sim: Simulation,
  deps: ToolDeps,
  operation: Operation,
  createdTracks: CreatedTrack[],
  createdClips: CreatedClip[],
  updatedClips: UpdatedClip[],
  usedClipIdSet: Set<string>,
): Record<string, unknown> {
  const raw = operation.raw
  const result = operationResult(operation)
  const documentId = deps.documents.summary().docId
  if (documentId === null) fail('document_not_open', '当前没有打开的脚本')

  switch (operation.op) {
    case 'track.add': {
      const trackType = assertTrackType(deps, raw)
      simulate(sim, { kind: 'timeline.addTrack', type: trackType }, operation)
      const tracks = sim.doc.timeline.tracks
      const track = Array.isArray(tracks) ? tracks[tracks.length - 1] : undefined
      if (!isJsonObject(track)) fail('edit_rejected', '新增轨道后无法定位轨道')
      const output = { ...result, trackType, created: true, trackId: null, trackIndex: null }
      createdTracks.push({ result: output, track, type: trackType })
      return output
    }

    case 'track.update': {
      const trackId = requiredString(raw, 'trackId', MAX_TRACK_ID)
      const name = optionalString(raw, 'name', 128)
      const toIndex = optionalInteger(raw, 'toIndex', 0)
      if (name === undefined && toIndex === undefined) {
        fail('invalid_params', 'track.update 至少需要 name 或 toIndex', { param: 'trackId' })
      }
      const target = resolveTrack(sim.doc, trackId)
      if (name !== undefined) {
        simulate(sim, { kind: 'timeline.renameTrack', trackId, name }, operation)
      }
      if (toIndex !== undefined) {
        const current = currentTrackIndex(sim.doc, target.track, target.type)
        simulate(sim, {
          kind: 'timeline.reorderTracks',
          trackId: `${target.type}#${current}`,
          toIndex,
        }, operation)
      }
      const finalIndex = currentTrackIndex(sim.doc, target.track, target.type)
      return { ...result, trackId: `${target.type}#${finalIndex}`, trackIndex: finalIndex }
    }

    case 'track.remove': {
      const trackId = requiredString(raw, 'trackId', MAX_TRACK_ID)
      const target = resolveTrack(sim.doc, trackId)
      simulate(sim, { kind: 'timeline.removeTrack', trackId }, operation)
      return { ...result, removedTrackId: trackId, trackType: target.type, removed: true }
    }

    case 'clip.add': {
      const trackId = requiredString(raw, 'trackId', MAX_TRACK_ID)
      const startTime = optionalFiniteNumber(raw, 'startTime')
      const duration = optionalFiniteNumber(raw, 'duration')
      if (startTime === undefined) fail('invalid_params', '缺少参数: startTime', { param: 'startTime' })
      if (duration === undefined) fail('invalid_params', '缺少参数: duration', { param: 'duration' })
      if (duration === 0) fail('invalid_params', 'duration 不能为 0', { param: 'duration' })

      const target = resolveTrack(sim.doc, trackId)
      const explicitId = readClipId(raw)
      if (explicitId !== undefined && usedClipIdSet.has(explicitId)) {
        fail('clip_id_conflict', `clipId 已存在: ${explicitId}`, { clipId: explicitId })
      }
      const clipId = explicitId ?? nextClipId(usedClipIdSet)
      usedClipIdSet.add(clipId)

      const clip: JsonObject = {
        id: clipId,
        start_time: startTime,
        duration,
        objects: {},
      }
      const index = target.clips.length
      const currentTrackIndexValue = currentTrackIndex(sim.doc, target.track, target.type)
      simulate(sim, {
        kind: 'clip.add',
        trackIndex: currentTrackIndexValue,
        index,
        clip,
      }, operation)

      const added = target.clips.find((entry) => isJsonObject(entry) && entry.id === clipId)
      if (!isJsonObject(added)) fail('edit_rejected', '新增片段后无法定位片段')
      const output = {
        ...result,
        created: true,
        clipId,
        trackId: null,
        trackType: target.type,
        clipRef: null,
      }
      createdClips.push({ result: output, clip: added, clipId })
      return output
    }

    case 'clip.update': {
      const targetText = requiredString(raw, 'clipId', MAX_CLIP_TARGET)
      const startTime = optionalFiniteNumber(raw, 'startTime')
      const duration = optionalFiniteNumber(raw, 'duration')
      const nextTrackId = optionalString(raw, 'trackId', MAX_TRACK_ID)
      if (startTime === undefined && duration === undefined && nextTrackId === undefined) {
        fail('invalid_params', 'clip.update 至少需要 startTime、duration 或 trackId', { param: 'clipId' })
      }
      const handle = resolveClipTarget(sim.doc, sim.registry, documentId, targetText)
      const clip = handle.clip

      if (startTime !== undefined) {
        simulate(sim, {
          kind: 'clip.setStart',
          clipKey: currentClipKey(sim, clip),
          value: startTime,
        }, operation)
      }
      if (duration !== undefined) {
        simulate(sim, {
          kind: 'clip.setDuration',
          clipKey: currentClipKey(sim, clip),
          value: duration,
        }, operation)
      }
      if (nextTrackId !== undefined) {
        const target = resolveTrack(sim.doc, nextTrackId)
        const currentKey = currentClipKey(sim, clip)
        const currentHandle = sim.registry.handle(currentKey)
        if (currentHandle === undefined) fail('clip_not_found', '片段已在本次操作中失效')
        if (!currentHandle.inline) {
          fail('edit_rejected', '独立片段没有 start_time，不能移到时间轴轨道', {
            operationIndex: operation.index,
            op: operation.op,
          })
        }
        if (currentHandle.trackType !== target.type) {
          fail('edit_rejected', `跨轨类型不匹配: ${currentHandle.trackType} → ${target.type}`, {
            operationIndex: operation.index,
            op: operation.op,
          })
        }
        const targetIndex = currentTrackIndex(sim.doc, target.track, target.type)
        if (targetIndex !== currentHandle.trackIndex) {
          simulate(sim, {
            kind: 'clip.move',
            clipKey: currentKey,
            trackIndex: targetIndex,
            index: target.clips.length,
          }, operation)
        }
      }
      const keyAfter = currentClipKey(sim, clip)
      const handleAfter = sim.registry.handle(keyAfter)
      if (handleAfter === undefined) fail('clip_not_found', '片段已在本次操作中失效')
      const output = {
        ...result,
        clipId: handleAfter.id ?? null,
        clipRef: clipRefOf(documentId, handleAfter),
        trackId: handleAfter.inline ? `${handleAfter.trackType}#${handleAfter.trackIndex}` : null,
      }
      updatedClips.push({ result: output, clip })
      return output
    }

    case 'clip.remove': {
      const targetText = requiredString(raw, 'clipId', MAX_CLIP_TARGET)
      const handle = resolveClipTarget(sim.doc, sim.registry, documentId, targetText)
      simulate(sim, { kind: 'clip.remove', clipKey: handle.key }, operation)
      return {
        ...result,
        removedClipId: handle.id ?? null,
        removedClipRef: targetText.startsWith(CLIP_REF_PREFIX) ? targetText : null,
        removed: true,
      }
    }

    case 'meta.set': {
      const fields = requiredObject(raw, 'fields', 'fields')
      const entries = Object.entries(fields)
      if (entries.length === 0) fail('invalid_params', 'meta.set.fields 不能为空', { param: 'fields' })
      for (const [key, value] of entries) {
        if (key === 'triggers') fail('invalid_params', '使用 trigger 操作修改触发器')
        const field = deps.catalog.meta(key)
        if (field === undefined) fail('field_unsupported', '未知脚本字段', { key })
        if (field.type === 'object' || field.type === 'map') {
          if (!isJsonObject(value) && !(value === null && (key === 'camera_handoff' || key === 'base_resolution'))) {
            fail('value_invalid', '需要 JSON 对象', { key })
          }
        } else if (field.type === 'array') {
          if (!Array.isArray(value)) fail('value_invalid', '需要 JSON 数组', { key })
        } else {
          const check = checkValue(field, value)
          if (!check.ok) fail('value_invalid', check.message, { key })
        }
        simulate(sim, { kind: 'meta.set', key, value }, operation)
      }
      return { ...result, fields: entries.map(([key]) => key) }
    }

    case 'meta.unset': {
      const fields = raw.fields
      if (!Array.isArray(fields) || fields.length === 0) {
        fail('invalid_params', 'meta.unset.fields 必须是非空字符串数组', { param: 'fields' })
      }
      const keys = new Set<string>()
      for (const key of fields) {
        if (typeof key !== 'string' || key.length === 0 || key.length > MAX_FIELD_PATH) {
          fail('invalid_params', 'meta.unset.fields 必须是非空字符串数组', { param: 'fields' })
        }
        if (keys.has(key)) fail('invalid_params', `meta.unset.fields 含重复键: ${key}`, { param: 'fields', key })
        const field = deps.catalog.meta(key)
        if (key === 'triggers') fail('invalid_params', '使用 trigger 操作修改触发器')
        if (field === undefined) fail('field_unsupported', '未知脚本字段', { key })
        if (field.required) fail('field_required', '不能清除必填脚本字段', { key })
        keys.add(key)
        simulate(sim, { kind: 'meta.unset', key }, operation)
      }
      return { ...result, fields: [...keys] }
    }

    default:
      fail('unknown_operation', `未知操作: ${operation.op}`, { op: operation.op })
  }
}

/**
 * 触发器字段映射：
 * - `type` / `id` / `requires` / `conditions` 走各自命令；
 * - 其余只允许既有 `trigger.setFields` 的可编辑键，`null` 表示删除可选键。
 */
function applyTriggerUpdate(
  sim: Simulation,
  operation: Operation,
  triggerId: string,
  fields: JsonObject,
): string {
  const target = resolveTrigger(sim.doc, triggerId)
  const index = target.index
  let trigger = target.trigger
  const known = new Set<string>(['type', 'id', 'requires', 'conditions', ...TRIGGER_EDITABLE_KEYS])
  for (const key of Object.keys(fields)) {
    if (!known.has(key)) {
      fail('invalid_params', `触发器字段不允许: ${key}（可用: ${[...known].join(' / ')}）`, { param: 'fields', key })
    }
  }

  const identityNow = () => triggerIdentityAt(sim.doc, index)

  if (hasOwn(fields, 'type')) {
    const value = fields.type
    if (typeof value !== 'string' || value.length === 0) {
      fail('invalid_params', 'trigger.update.fields.type 必须是非空字符串', { param: 'type' })
    }
    simulate(sim, { kind: 'trigger.setType', triggerIdentity: identityNow(), value }, operation)
    trigger = triggerAt(sim.doc, index)
  }

  if (hasOwn(fields, 'id')) {
    const value = fields.id
    if (value !== null && typeof value !== 'string') {
      fail('invalid_params', 'trigger.update.fields.id 必须是字符串或 null', { param: 'id' })
    }
    simulate(sim, {
      kind: 'trigger.setId',
      triggerIdentity: identityNow(),
      value: value === null ? '' : value,
    }, operation)
    trigger = triggerAt(sim.doc, index)
  }

  if (hasOwn(fields, 'requires')) {
    const value = fields.requires
    if (!Array.isArray(value)) {
      fail('invalid_params', 'trigger.update.fields.requires 必须是数组', { param: 'requires' })
    }
    simulate(sim, {
      kind: 'trigger.setRequires',
      triggerIdentity: identityNow(),
      requires: value,
    }, operation)
    trigger = triggerAt(sim.doc, index)
  }

  if (hasOwn(fields, 'conditions')) {
    const value = fields.conditions
    if (value !== null && !isJsonObject(value)) {
      fail('invalid_params', 'trigger.update.fields.conditions 必须是对象或 null', { param: 'conditions' })
    }
    const current = isJsonObject(trigger.conditions) ? trigger.conditions : {}
    const remove = value === null ? Object.keys(current) : []
    simulate(sim, {
      kind: 'trigger.setConditions',
      triggerIdentity: identityNow(),
      patch: value === null ? {} : value,
      remove,
    }, operation)
    trigger = triggerAt(sim.doc, index)
  }

  const patch: JsonObject = {}
  for (const key of TRIGGER_EDITABLE_KEYS) {
    if (hasOwn(fields, key)) patch[key] = fields[key]
  }
  if (Object.keys(patch).length > 0) {
    simulate(sim, {
      kind: 'trigger.setFields',
      triggerIdentity: identityNow(),
      patch,
    }, operation)
  }

  return triggerIdentityAt(sim.doc, index)
}

function applyTriggerOperation(
  sim: Simulation,
  operation: Operation,
  triggerOrder: string[],
  createdTriggers: CreatedTrigger[],
): Record<string, unknown> {
  const raw = operation.raw
  const result = operationResult(operation)

  switch (operation.op) {
    case 'trigger.add': {
      const trigger = requiredObject(raw, 'trigger', 'trigger')
      const index = Array.isArray(sim.doc.meta.triggers) ? sim.doc.meta.triggers.length : 0
      simulate(sim, { kind: 'trigger.add', index, fields: cloneJson(trigger) }, operation)
      const rank = `add:${operation.index}`
      triggerOrder.push(rank)
      const output = { ...result, created: true, triggerId: null }
      createdTriggers.push({ result: output, rank })
      return output
    }

    case 'trigger.update': {
      const triggerId = requiredString(raw, 'triggerId', MAX_TRIGGER_ID)
      const fields = requiredObject(raw, 'fields', 'fields')
      if (Object.keys(fields).length === 0) {
        fail('invalid_params', 'trigger.update.fields 不能为空', { param: 'fields' })
      }
      const finalId = applyTriggerUpdate(sim, operation, triggerId, fields)
      return { ...result, triggerId: finalId }
    }

    case 'trigger.remove': {
      const triggerId = requiredString(raw, 'triggerId', MAX_TRIGGER_ID)
      const target = resolveTrigger(sim.doc, triggerId)
      simulate(sim, { kind: 'trigger.remove', triggerIdentity: triggerId }, operation)
      if (target.index < triggerOrder.length) triggerOrder.splice(target.index, 1)
      return { ...result, removedTriggerId: triggerId, removed: true }
    }

    case 'trigger.move': {
      const triggerId = requiredString(raw, 'triggerId', MAX_TRIGGER_ID)
      const toIndex = optionalInteger(raw, 'toIndex', 0)
      if (toIndex === undefined) fail('invalid_params', '缺少参数: toIndex', { param: 'toIndex' })
      const target = resolveTrigger(sim.doc, triggerId)
      simulate(sim, { kind: 'trigger.move', from: target.index, to: toIndex }, operation)
      const moved = triggerOrder.splice(target.index, 1)
      triggerOrder.splice(toIndex, 0, ...moved)
      return { ...result, triggerId: triggerIdentityAt(sim.doc, toIndex), triggerIndex: toIndex }
    }

    default:
      fail('unknown_operation', `未知操作: ${operation.op}`, { op: operation.op })
  }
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

const OP_PARAMS: Record<string, readonly string[]> = {
  'track.add': ['op', 'trackType'],
  'track.update': ['op', 'trackId', 'name', 'toIndex'],
  'track.remove': ['op', 'trackId'],
  'clip.add': ['op', 'trackId', 'startTime', 'duration', 'clipId'],
  'clip.update': ['op', 'clipId', 'startTime', 'duration', 'trackId'],
  'clip.remove': ['op', 'clipId'],
  'meta.set': ['op', 'fields'],
  'meta.unset': ['op', 'fields'],
  'trigger.add': ['op', 'trigger'],
  'trigger.update': ['op', 'triggerId', 'fields'],
  'trigger.remove': ['op', 'triggerId'],
  'trigger.move': ['op', 'triggerId', 'toIndex'],
}

function parseOperations(params: Record<string, unknown>): Operation[] {
  const value = params.operations
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OPERATIONS) {
    fail('invalid_params', `operations 必须是 1..${MAX_OPERATIONS} 条数组`, { param: 'operations' })
  }
  const operations: Operation[] = []
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index]
    if (!isRecord(raw)) {
      fail('invalid_params', `operations[${index}] 必须是对象`, { index })
    }
    const op = raw.op
    if (typeof op !== 'string' || !hasOwn(OP_PARAMS, op)) {
      fail('invalid_params', `operations[${index}].op 未知`, { index, op })
    }
    assertParams(raw, OP_PARAMS[op])
    operations.push({ index, op, raw })
  }
  return operations
}

function scriptEdit(deps: ToolDeps, params: Record<string, unknown>): Record<string, unknown> {
  assertParams(params, ['documentId', 'expectedRevision', 'operations'])
  const documentId = requiredString(params, 'documentId', 256)
  const expectedRevision = optionalInteger(params, 'expectedRevision', 0)
  const operations = parseOperations(params)

  const before = requireDocument(deps.documents, documentId, expectedRevision)
  const source = documentOf(deps.documents)
  const sim = createSimulation(source, deps.catalog, deps.documents.store.registry)
  const usedClipIdSet = usedClipIds(sim.doc)
  const createdTracks: CreatedTrack[] = []
  const createdClips: CreatedClip[] = []
  const updatedClips: UpdatedClip[] = []
  const updatedLocations: UpdatedClipLocation[] = []
  const createdTriggers: CreatedTrigger[] = []
  const triggerOrder: string[] = Array.isArray(sim.doc.meta.triggers)
    ? sim.doc.meta.triggers.map((_, index) => `initial:${index}`)
    : []
  const results = new Map<number, Record<string, unknown>>()

  for (const operation of operations) {
    if (operation.op.startsWith('trigger.')) continue
    results.set(operation.index, applyNonTriggerOperation(
      sim,
      deps,
      operation,
      createdTracks,
      createdClips,
      updatedClips,
      usedClipIdSet,
    ))
  }

  // 先冻结非触发器命令结束时的最终轨道 / 片段位置；后续触发器命令可能替换根对象。
  for (const created of createdTracks) {
    const tracks = sim.doc.timeline.tracks
    const index = Array.isArray(tracks) ? tracks.indexOf(created.track) : -1
    const current = Array.isArray(tracks) && index >= 0 ? tracks[index] : undefined
    if (!Array.isArray(tracks) || index < 0 || !isJsonObject(current) || current.type !== created.type) {
      created.result.trackId = null
      created.result.removed = true
      continue
    }
    created.result.trackId = `${created.type}#${index}`
    created.result.trackIndex = index
  }
  for (const created of createdClips) {
    const key = sim.registry.keyOf(created.clip)
    const live = key !== undefined && liveClipKeys(sim.doc, sim.registry).includes(key)
    const handle = !live || key === undefined ? undefined : sim.registry.handle(key)
    if (handle === undefined) {
      created.result.trackId = null
      created.result.removed = true
      continue
    }
    created.result.trackId = handle.inline ? `${handle.trackType}#${handle.trackIndex}` : null
  }
  for (const updated of updatedClips) {
    const key = sim.registry.keyOf(updated.clip)
    const live = key !== undefined && liveClipKeys(sim.doc, sim.registry).includes(key)
    const handle = !live || key === undefined ? undefined : sim.registry.handle(key)
    if (handle === undefined) {
      updated.result.clipRef = null
      updated.result.trackId = null
      updated.result.removed = true
      continue
    }
    updated.result.clipId = handle.id ?? null
    updated.result.trackId = handle.inline ? `${handle.trackType}#${handle.trackIndex}` : null
    updatedLocations.push({
      result: updated.result,
      location: {
        inline: handle.inline,
        trackIndex: handle.trackIndex,
        clipIndex: handle.clipIndex,
      },
    })
  }

  for (const operation of operations) {
    if (!operation.op.startsWith('trigger.')) continue
    results.set(operation.index, applyTriggerOperation(sim, operation, triggerOrder, createdTriggers))
  }

  for (const created of createdTriggers) {
    const index = triggerOrder.indexOf(created.rank)
    if (index < 0) {
      created.result.triggerId = null
      created.result.removed = true
      continue
    }
    const triggers = sim.doc.meta.triggers
    if (!Array.isArray(triggers)) {
      created.result.triggerId = null
      created.result.removed = true
      continue
    }
    const trigger = triggers[index]
    if (!isJsonObject(trigger)) {
      created.result.triggerId = null
      created.result.removed = true
      continue
    }
    created.result.triggerId = triggerIdentityOf(trigger, index, duplicateTriggerIds(triggers))
    created.result.triggerIndex = index
  }

  // 预演最后一刻再核对修订；这里到 commitBatch 之间没有 await。
  requireDocument(deps.documents, documentId, expectedRevision)
  const outcome = deps.documents.commitBatch(sim.commands)
  if (!outcome.ok) {
    fail('edit_rejected', outcome.error ?? '文档命令被拒绝（整批已回滚）', {
      warnings: outcome.warnings,
    })
  }

  const after = deps.documents.summary()
  for (const created of createdClips) {
    const clips = deps.documents.clips().filter((entry) => entry.clipId === created.clipId)
    const entry = clips[0]
    const handle = entry === undefined ? undefined : deps.documents.store.registry.handle(entry.clipKey)
    created.result.clipRef = handle === undefined || after.docId === null
      ? null
      : clipRefOf(after.docId, handle)
    if (handle === undefined) created.result.removed = true
  }
  const actualDoc = documentOf(deps.documents)
  for (const updated of updatedLocations) {
    const clip = clipAtLocation(actualDoc, updated.location)
    const key = clip === undefined ? undefined : deps.documents.store.registry.keyOf(clip)
    const handle = key === undefined ? undefined : deps.documents.store.registry.handle(key)
    if (handle === undefined || after.docId === null) {
      updated.result.clipRef = null
      updated.result.trackId = null
      updated.result.removed = true
      continue
    }
    updated.result.clipId = handle.id ?? null
    updated.result.clipRef = clipRefOf(after.docId, handle)
    updated.result.trackId = handle.inline ? `${handle.trackType}#${handle.trackIndex}` : null
  }

  const orderedResults = [...results.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, value]) => value)

  return {
    documentId: before.docId,
    currentDocumentId: after.docId,
    previousRevision: before.revision,
    revision: after.revision,
    dirty: after.dirty,
    applied: operations.length,
    commandCount: sim.commands.length,
    results: orderedResults,
    created: {
      trackIds: createdTracks
        .map((entry) => entry.result.trackId)
        .filter((value): value is string => typeof value === 'string'),
      clipIds: createdClips
        .filter((entry) => entry.result.removed !== true)
        .map((entry) => entry.clipId),
      triggerIds: createdTriggers
        .map((entry) => entry.result.triggerId)
        .filter((value): value is string => typeof value === 'string'),
    },
    warnings: outcome.warnings,
    diagnostics: deps.documents.localIssues().map(serializeIssue),
  }
}

function scriptRead(deps: ToolDeps, params: Record<string, unknown>): Record<string, unknown> {
  assertParams(params, ['documentId', 'section', 'clipId'])
  const documentId = requiredString(params, 'documentId', 256)
  const section = requiredString(params, 'section', 16)
  if (section !== 'timeline' && section !== 'meta' && section !== 'triggers' && section !== 'clip') {
    fail('invalid_params', 'section 必须是 timeline / meta / triggers / clip', { param: 'section' })
  }
  const clipTarget = optionalString(params, 'clipId', MAX_CLIP_TARGET)
  if (section === 'clip' && clipTarget === undefined) {
    fail('invalid_params', 'section=clip 需要 clipId（字面 id 或 script_read 返回的 clipRef）', { param: 'clipId' })
  }
  if (section !== 'clip' && clipTarget !== undefined) {
    fail('invalid_params', 'clipId 只用于 section=clip', { param: 'clipId' })
  }

  const summary = requireDocument(deps.documents, documentId)
  const doc = documentOf(deps.documents)
  const base = { documentId, section, revision: summary.revision }

  if (section === 'timeline') {
    return { ...base, ...timelineView(doc, documentId, deps.documents.store.registry) }
  }
  if (section === 'meta') {
    return { ...base, meta: isJsonObject(doc.meta) ? cloneJson(doc.meta) : {} }
  }
  if (section === 'triggers') {
    return { ...base, ...triggersView(doc) }
  }

  const handle = resolveClipTarget(doc, deps.documents.store.registry, documentId, clipTarget as string)
  return { ...base, ...clipView(documentId, handle) }
}

export function runDocumentTool(
  deps: Pick<AutomationHandlerDeps, 'documents' | 'catalog'>,
  method: string,
  params: Record<string, unknown>,
): unknown {
  switch (method) {
    case 'script_read':
      return scriptRead(deps, params)
    case 'script_edit':
      return scriptEdit(deps, params)
    default:
      fail('unknown_method', `DocumentTools 不支持方法: ${method}`, { method })
  }
}
