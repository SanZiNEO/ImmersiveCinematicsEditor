/**
 * 文档服务（04-04 / 04-05）：03 `DocStore` + `DocIo` + `ValidationBridge` 的唯一门面。
 *
 * 04 不重写 03 的打开/保存/推送/校验语义；这里只做：
 * - 把 `DocStore` / `DocIo` / `ValidationBridge` 组装成一个应用服务；
 * - 暴露只读摘要与片段列表；
 * - 保证「保存成功才清脏」「保存失败保留脏」「校验失败保留上一批 issue」。
 */
import type { CatalogIndex } from '../../core/schema/index.ts'
import { DocIo } from '../../core/doc/io.ts'
import type { DocTransport, OpenResult, PreviewScriptSnapshot, SaveResult } from '../../core/doc/io.ts'
import { collectClipReferences, liveClipKeys } from '../../core/doc/identity.ts'
import type { ClipRegistry } from '../../core/doc/identity.ts'
import { cloneJson, isJsonObject } from '../../core/doc/json.ts'
import { serializeDoc } from '../../core/doc/serialize.ts'
import { metaKeys } from '../../core/doc/keys.ts'
import { DocStore } from '../../core/doc/store.ts'
import type { CommitResult } from '../../core/doc/store.ts'
import type { DocCommand } from '../../core/doc/commands.ts'
import type { AuthoringState, DocIssue, JsonObject, PreviewSyncState, Selection } from '../../core/doc/types.ts'
import { ValidationBridge } from '../../core/doc/validate.ts'
import type { ValidationTransport } from '../../core/doc/validate.ts'
import type {
  ClipListEntry,
  ClipViewEntry,
  CommitOutcome,
  DocumentCommands,
  DocumentService,
  DocumentSummary,
  OpenOutcome,
  PreviewSyncSummary,
  PreviewRange,
  SaveOutcome,
  ScriptView,
  SessionView,
  TrackSessionView,
  TrackViewEntry,
  TriggerViewEntry,
  ValidateOutcome,
} from '../api/documents.ts'
import type { DiagnosticSink } from '../api/diagnostics.ts'
import type { CatalogConsumer, CatalogPreparation } from '../api/schemaSession.ts'
import {
  duplicateTriggerIds,
  parseRequirement,
  requiresArrayOf,
  triggerFingerprint,
  triggerIdentityOf,
} from '../../core/graph/requirements.ts'

/** 片段显示名：label / name / id / 未命名片段。 */
function readClipLabel(clip: JsonObject, id: string | undefined): string {
  for (const key of ['label', 'name'] as const) {
    const value = clip[key]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return id !== undefined && id.length > 0 ? id : '未命名片段'
}

/** 文档服务依赖。 */
export interface DocumentServiceImplOptions {
  catalog: CatalogIndex
  transport: DocTransport & ValidationTransport
  diagnostics: DiagnosticSink
  /** 草稿钩子：脏后 2s 落草稿（04-09）；缺省不落。 */
  onDirty?: (payload: string, revision: number) => void
  /** 保存成功钩子（删草稿）。 */
  onSaved?: () => void
  /** 推送防抖毫秒（03 默认 160）。 */
  pushDebounceMs?: number
  /** 校验防抖毫秒（03 默认 400）。 */
  validateDebounceMs?: number
}

/** 文档服务实现：`DocumentService` + `DocumentCommands` 同源。 */
export class DocumentServiceImpl implements DocumentService, DocumentCommands, CatalogConsumer {
  readonly store: DocStore
  readonly io: DocIo
  readonly bridge: ValidationBridge

  private readonly diagnostics: DiagnosticSink
  private readonly transport: DocTransport & ValidationTransport
  private readonly onDirty: ((payload: string, revision: number) => void) | undefined
  private readonly onSaved: (() => void) | undefined
  private readonly listeners = new Set<(summary: DocumentSummary) => void>()
  private dirtyTimer: ReturnType<typeof setTimeout> | undefined = undefined
  /** 批量提交串序号（08-02：每次批量用新串身份，保证一个撤销项且不与旧串合并）。 */
  private batchSequence = 0

  constructor(options: DocumentServiceImplOptions) {
    this.diagnostics = options.diagnostics
    this.transport = options.transport
    this.onDirty = options.onDirty
    this.onSaved = options.onSaved
    const keys = metaKeys(options.catalog)
    this.store = new DocStore({ catalog: options.catalog, metaKeys: keys })
    this.io = new DocIo({
      transport: options.transport,
      catalog: options.catalog,
      metaKeys: keys,
      store: this.store,
      ...(options.pushDebounceMs === undefined ? {} : { debounceMs: options.pushDebounceMs }),
      onPreviewSync: (state) => {
        this.reportPreviewSync(state)
        this.emit()
      },
    })
    this.bridge = new ValidationBridge({
      transport: options.transport,
      store: this.store,
      ...(options.validateDebounceMs === undefined ? {} : { debounceMs: options.validateDebounceMs }),
    })
    this.store.subscribe((event) => {
      if (event === 'commit' || event === 'undo' || event === 'redo' || event === 'external') {
        this.bridge.schedule()
        this.scheduleDraft()
      }
      this.emit()
    })
  }

  /**
   * 切换活动目录（Issue #4）：只换 store / io 的字段事实并重算本地派生 issue。
   * 不重载文档、不重建撤销栈、不置脏、不发 store 事件；已挂载面板经目录会话订阅刷新。
   *
   * 派生计算（可失败）在 `prepareCatalog` 完成；这里只执行提交，store 与 io 一起换。
   */
  prepareCatalog(catalog: CatalogIndex, metaKeys: readonly string[]): CatalogPreparation {
    const commitStore = this.store.prepareCatalog(catalog, metaKeys)
    return {
      commit: () => {
        commitStore()
        this.io.setCatalog(catalog, metaKeys)
      },
    }
  }

  /** 提交入口：有预备结果时只执行它；直接调用（无预备）时先算后换。 */
  applyCatalog(
    catalog: CatalogIndex,
    metaKeys: readonly string[],
    preparation?: CatalogPreparation,
  ): void {
    if (preparation !== undefined) {
      preparation.commit()
      return
    }
    this.store.setCatalog(catalog, metaKeys)
    this.io.setCatalog(catalog, metaKeys)
  }

  // ── DocumentCommands ─────────────────────────────────────────

  get revision(): number {
    return this.store.revision
  }

  get dirty(): boolean {
    return this.store.dirty
  }

  get canUndo(): boolean {
    return this.store.canUndo()
  }

  get canRedo(): boolean {
    return this.store.canRedo()
  }

  commit(command: DocCommand, coalesceWith?: string): CommitOutcome {
    const result: CommitResult = this.store.commit(command, coalesceWith)
    if (!result.ok) {
      this.diagnostics.report({
        severity: 'warning',
        source: 'document',
        message: '文档命令被拒绝',
        detail: result.error ?? '',
      })
    }
    return {
      ok: result.ok,
      warnings: result.warnings,
      ...(result.error === undefined ? {} : { error: result.error }),
    }
  }

  /** 显式结束连续编辑串（失焦 / 回车 / 切换记录）。 */
  endCoalescing(): void {
    this.store.endCoalescing()
  }

  /**
   * 批量提交（08-02 / 08-03）：同一操作的多条命令合成一个撤销项。
   *
   * 共用同一条合并串身份提交；任一命令失败时只回滚本批（`DocBatchScope`），
   * 不触碰批前撤销 / 重做历史，也不留下可重做的失败编辑。
   */
  commitBatch(commands: readonly DocCommand[], coalesceWith?: string): CommitOutcome {
    if (commands.length === 0) {
      return { ok: true, warnings: [] }
    }
    this.batchSequence += 1
    const key = coalesceWith ?? `batch#${this.batchSequence}`
    const transaction = this.store.beginBatch()
    const warnings: string[] = []
    for (const command of commands) {
      const result: CommitResult = this.store.commit(command, key)
      if (!result.ok) {
        transaction.rollback()
        this.store.endCoalescing()
        this.diagnostics.report({
          severity: 'warning',
          source: 'document',
          message: '批量文档命令被拒绝（整批已回滚）',
          detail: result.error ?? '',
        })
        return {
          ok: false,
          warnings: [],
          ...(result.error === undefined ? {} : { error: result.error }),
        }
      }
      warnings.push(...result.warnings)
    }
    transaction.commit()
    this.store.endCoalescing()
    return { ok: true, warnings }
  }

  /** 写片段级仅内存态（06-06）：进撤销栈、不写盘、不推送。 */
  commitClipAuthoring(clipKey: string, mutate: (state: AuthoringState) => void): CommitOutcome {
    const result: CommitResult = this.store.commitClipAuthoring(clipKey, mutate)
    if (!result.ok) {
      this.diagnostics.report({
        severity: 'warning',
        source: 'document',
        message: '作者态写入被拒绝',
        detail: result.error ?? '',
      })
    }
    return {
      ok: result.ok,
      warnings: result.warnings,
      ...(result.error === undefined ? {} : { error: result.error }),
    }
  }

  /** 读片段级仅内存态（副本）。 */
  clipAuthoringOf(clipKey: string): AuthoringState {
    return this.store.clipAuthoringOf(clipKey)
  }

  /** 读文档级组合定义（07-01）：副本；无文档或无组时返回空数组。 */
  authoringGroups(): JsonObject[] {
    const doc = this.store.doc
    if (doc === null) {
      return []
    }
    const raw = doc.authoring.groups
    return Array.isArray(raw) ? (structuredClone(raw) as JsonObject[]) : []
  }

  /** 写文档级组合定义（07-01）：只改内存、不写盘、不进撤销栈。 */
  setAuthoringGroups(groups: readonly JsonObject[]): CommitOutcome {
    const result: CommitResult = this.store.setAuthoringGroups(groups)
    if (!result.ok) {
      this.diagnostics.report({
        severity: 'warning',
        source: 'document',
        message: '组合定义写入被拒绝',
        detail: result.error ?? '',
      })
    }
    this.emit()
    return {
      ok: result.ok,
      warnings: result.warnings,
      ...(result.error === undefined ? {} : { error: result.error }),
    }
  }

  undo(): boolean {
    return this.store.undo()
  }

  redo(): boolean {
    return this.store.redo()
  }

  select(selection: Selection): void {
    this.store.select(selection)
    this.emit()
  }

  selectMany(clipKeys: readonly string[]): void {
    this.store.selectMany(clipKeys)
    this.emit()
  }

  // ── DocumentService ──────────────────────────────────────────

  summary(): DocumentSummary {
    const doc = this.store.doc
    const local = this.store.derived.localIssues
    const server = this.store.derived.serverIssues
    const meta = doc?.meta
    const name = isJsonObject(meta) && typeof meta.name === 'string' ? meta.name : ''
    const id = isJsonObject(meta) && typeof meta.id === 'string' ? meta.id : null
    return {
      docId: doc === null ? null : id,
      path: this.store.session.currentPath,
      name,
      dirty: this.store.dirty,
      revision: this.store.revision,
      blocking: local.filter((issue) => issue.severity === 'block').length,
      issueCount: local.length + server.length,
      stale: this.store.derived.serverIssuesStale,
      connected: this.store.transport.connected,
    }
  }

  clips(): ClipListEntry[] {
    const doc = this.store.doc
    if (doc === null) {
      return []
    }
    const registry: ClipRegistry = this.store.registry
    const entries: ClipListEntry[] = []
    for (const key of liveClipKeys(doc, registry)) {
      const handle = registry.handle(key)
      if (handle === undefined) {
        continue
      }
      const clip = handle.clip
      const start = typeof clip.start_time === 'number' && Number.isFinite(clip.start_time) ? clip.start_time : 0
      const duration = typeof clip.duration === 'number' && Number.isFinite(clip.duration) ? clip.duration : 0
      const id = typeof clip.id === 'string' ? clip.id : undefined
      entries.push({
        clipKey: key,
        trackType: handle.trackType,
        inline: handle.inline,
        startTime: start,
        duration,
        ...(id === undefined ? {} : { clipId: id }),
      })
    }
    return entries
  }

  /** 当前脚本只读视图：轨道、触发器、A-B、有限末端（全是克隆，不暴露 store）。 */
  view(): ScriptView | null {
    const doc = this.store.doc
    if (doc === null) {
      return null
    }
    const meta = doc.meta
    const metaText = (key: string): string => {
      const value = meta[key]
      return typeof value === 'string' ? value : ''
    }
    const metaNumber = (key: string): number => {
      const value = meta[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }

    const triggers: TriggerViewEntry[] = []
    const rawTriggers = Array.isArray(meta.triggers) ? meta.triggers : []
    const duplicateIds = duplicateTriggerIds(rawTriggers)
    for (let index = 0; index < rawTriggers.length; index += 1) {
      const raw = rawTriggers[index]
      if (!isJsonObject(raw)) {
        continue
      }
      const requirements = requiresArrayOf(raw).map((entry, requirementIndex) => {
        const parsed = parseRequirement(entry, requirementIndex)
        if (parsed.role === 'builtin') {
          return {
            ...parsed,
            editable: true,
          }
        }
        return parsed
      })
      const conditions = isJsonObject(raw.conditions) ? cloneJson(raw.conditions) as JsonObject : {}
      const continuity = isJsonObject(raw.continuity) ? cloneJson(raw.continuity) as JsonObject : undefined
      triggers.push({
        identity: triggerIdentityOf(raw, index, duplicateIds),
        index,
        type: typeof raw.type === 'string' ? raw.type : '',
        repeatable: raw.repeatable === true,
        delay: typeof raw.delay === 'number' && Number.isFinite(raw.delay) ? Math.max(0, raw.delay) : 0,
        onEnter: raw.on_enter === true,
        exitBuffer: typeof raw.exit_buffer === 'number' && Number.isFinite(raw.exit_buffer) ? Math.max(0, raw.exit_buffer) : 0,
        conditions,
        ...(continuity === undefined ? {} : { continuity }),
        requirements,
        requiresFingerprint: triggerFingerprint(raw),
      })
    }

    const referenceCounts = new Map<string, number>()
    for (const reference of collectClipReferences(doc)) {
      referenceCounts.set(reference.clipId, (referenceCounts.get(reference.clipId) ?? 0) + 1)
    }
    const issueKeys = new Set<string>()
    for (const issue of [...this.store.derived.localIssues, ...this.store.derived.serverIssues]) {
      if (issue.clipKey !== undefined) {
        issueKeys.add(issue.clipKey)
      }
    }

    const tracks: TrackViewEntry[] = []
    const rawTracks = Array.isArray(doc.timeline.tracks) ? doc.timeline.tracks : []
    for (let index = 0; index < rawTracks.length; index += 1) {
      const track = rawTracks[index]
      if (!isJsonObject(track)) {
        continue
      }
      const type = typeof track.type === 'string' ? track.type : ''
      const name = typeof track.name === 'string' ? track.name : ''
      const clips: ClipViewEntry[] = []
      const rawClips = Array.isArray(track.clips) ? track.clips : []
      for (const rawClip of rawClips) {
        if (!isJsonObject(rawClip)) {
          continue
        }
        const clipKey = this.store.registry.keyOf(rawClip)
        if (clipKey === undefined) {
          continue
        }
        const start = typeof rawClip.start_time === 'number' && Number.isFinite(rawClip.start_time) ? rawClip.start_time : 0
        const duration = typeof rawClip.duration === 'number' && Number.isFinite(rawClip.duration) ? rawClip.duration : 0
        const loop = rawClip.loop === true
        const loopCount = typeof rawClip.loop_count === 'number' && Number.isFinite(rawClip.loop_count)
          ? rawClip.loop_count
          : undefined
        const infinite = duration < 0 || (loop && (loopCount ?? -1) < 0)
        const loopMode = typeof rawClip.loop_mode === 'string' ? rawClip.loop_mode : undefined
        const id = typeof rawClip.id === 'string' ? rawClip.id : undefined
        const label = readClipLabel(rawClip, id)
        const references = id === undefined ? 0 : referenceCounts.get(id) ?? 0
        clips.push({
          clipKey,
          ...(id === undefined ? {} : { clipId: id }),
          start,
          duration,
          loop,
          ...(loopCount === undefined ? {} : { loopCount }),
          ...(loopMode === undefined ? {} : { loopMode }),
          infinite,
          label,
          references,
          warn: issueKeys.has(clipKey),
        })
      }
      tracks.push({
        trackId: `${type}#${index}`,
        type,
        index,
        name,
        clips,
      })
    }

    const loopStart = typeof doc.timeline.loop_start === 'number' && Number.isFinite(doc.timeline.loop_start)
      ? doc.timeline.loop_start
      : null
    const loopEnd = typeof doc.timeline.loop_end === 'number' && Number.isFinite(doc.timeline.loop_end)
      ? doc.timeline.loop_end
      : null

    return {
      docId: this.summary().docId,
      path: this.store.session.currentPath,
      revision: this.store.revision,
      meta: {
        id: metaText('id'),
        name: metaText('name'),
        author: metaText('author'),
        description: metaText('description'),
        dimension: metaText('dimension'),
        priority: metaNumber('priority'),
      },
      triggers,
      tracks,
      loopStart,
      loopEnd,
      contentEnd: this.store.derived.contentEnd,
      infinite: this.store.derived.infinite,
    }
  }

  metaObject(): JsonObject | null {
    const doc = this.store.doc
    if (doc === null) {
      return null
    }
    return isJsonObject(doc.meta) ? cloneJson(doc.meta) as JsonObject : null
  }

  root(): JsonObject | null {
    const doc = this.store.doc
    if (doc === null) {
      return null
    }
    return cloneJson(doc.root) as JsonObject
  }

  clipObjects(clipKey: string): JsonObject | null {
    const handle = this.store.registry.handle(clipKey)
    if (handle === undefined) {
      return null
    }
    const objects = handle.clip.objects
    return isJsonObject(objects) ? cloneJson(objects) as JsonObject : {}
  }

  sessionView(): SessionView {
    const session = this.store.session
    const trackView: Record<string, TrackSessionView> = {}
    for (const [key, value] of Object.entries(session.trackView)) {
      const index = key.lastIndexOf(':')
      if (index < 0) {
        continue
      }
      const type = key.slice(0, index)
      const trackIndex = key.slice(index + 1)
      trackView[`${type}#${trackIndex}`] = { ...value }
    }
    return {
      playhead: session.playhead,
      pxPerSecond: session.pxPerSecond,
      markers: [...session.markers],
      previewRange: session.previewRange === null ? null : { ...session.previewRange },
      trackView,
    }
  }

  setPlayhead(time: number): void {
    if (!Number.isFinite(time)) {
      return
    }
    this.store.session.playhead = Math.max(0, time)
    this.emit()
  }

  setPxPerSecond(value: number): void {
    if (!Number.isFinite(value)) {
      return
    }
    this.store.session.pxPerSecond = Math.min(500, Math.max(5, value))
    this.emit()
  }

  addMarker(time: number): void {
    if (!Number.isFinite(time) || time < 0) {
      return
    }
    const rounded = Math.round(time * 1000) / 1000
    const markers = this.store.session.markers.filter((marker) => Math.abs(marker - rounded) > 0.001)
    markers.push(rounded)
    markers.sort((left, right) => left - right)
    this.store.session.markers = markers
    this.emit()
  }

  removeMarker(time: number): void {
    if (!Number.isFinite(time)) {
      return
    }
    let nearest: number | undefined
    for (const marker of this.store.session.markers) {
      if (nearest === undefined || Math.abs(marker - time) < Math.abs(nearest - time)) {
        nearest = marker
      }
    }
    if (nearest === undefined || Math.abs(nearest - time) > 0.001) {
      return
    }
    this.store.session.markers = this.store.session.markers.filter((marker) => marker !== nearest)
    this.emit()
  }

  clearMarkers(): void {
    this.store.session.markers = []
    this.emit()
  }

  setPreviewRange(range: PreviewRange | null): void {
    if (range === null) {
      this.store.session.previewRange = null
      this.emit()
      return
    }
    const start = Math.min(range.start, range.end)
    const end = Math.max(range.start, range.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 0.1) {
      this.store.session.previewRange = null
      this.emit()
      return
    }
    this.store.session.previewRange = { start, end }
    this.emit()
  }

  setTrackView(trackId: string, patch: Partial<TrackSessionView>): void {
    const index = trackId.lastIndexOf('#')
    if (index <= 0) {
      return
    }
    const type = trackId.slice(0, index)
    const trackIndexText = trackId.slice(index + 1)
    const trackIndex = Number(trackIndexText)
    if (!Number.isInteger(trackIndex) || trackIndex < 0) {
      return
    }
    const key = `${type}:${trackIndex}`
    const current = this.store.session.trackView[key] ?? { visible: true, locked: false, muted: false }
    this.store.session.trackView[key] = {
      visible: patch.visible ?? current.visible,
      locked: patch.locked ?? current.locked,
      muted: patch.muted ?? current.muted,
    }
    this.emit()
  }

  async open(path: string): Promise<OpenOutcome> {
    const result: OpenResult = await this.io.open(path)
    this.emit()
    if (!result.ok) {
      return { ok: false, error: result.error ?? '打开失败' }
    }
    this.reportPreviewUnavailable(result.previewError)
    return { ok: true }
  }

  /**
   * 自动化入口：打开相对路径，或在该路径显式创建新脚本。
   *
   * `create` 时用注入的独占创建桥写骨架（`false` = 已存在，不覆盖），
   * 随后走同一条 `open` 发布与状态流程，不再二次保存。
   */
  async openScript(
    path: string,
    create: boolean,
    createScript?: (path: string, text: string) => Promise<boolean>,
  ): Promise<OpenOutcome> {
    if (path.length === 0) {
      return { ok: false, error: '缺少脚本路径' }
    }
    if (!create) {
      return this.open(path)
    }
    if (createScript === undefined) {
      return { ok: false, error: '当前宿主不支持独占创建新脚本' }
    }
    const result: OpenResult = await this.io.createAt(path, createScript)
    this.emit()
    if (!result.ok) {
      return { ok: false, error: result.error ?? '新建失败' }
    }
    this.reportPreviewUnavailable(result.previewError)
    return { ok: true }
  }

  /**
   * 连接建立后重推当前文档。
   *
   * `replace` 让模组重新装载当前脚本；断开前已暂停（`resumePlaying=false`）时只恢复到
   * 原时间点，不重新播放。只在已有活动文档时生效；失败上抛给调用方决定提示。
   */
  async replayAfterReconnect(options: { resumePlaying: boolean; time: number }): Promise<void> {
    if (!this.io.hasDocument()) {
      return
    }
    // 重推前固定文档身份：推送已换到新文档时旧重连时刻不得作用于新文档。
    const documentId = this.io.currentDocumentId()
    if (documentId === null) {
      return
    }
    const pushed = await this.io.push({ force: true, mode: 'replace' })
    // 重推期间已换文档：旧连接时刻不再适用于新文档，也不回报为旧文档的失败。
    if (this.io.currentDocumentId() !== documentId) {
      return
    }
    if (!pushed.ok) {
      throw new Error(pushed.reason ?? '推送当前脚本失败')
    }
    const time = Number.isFinite(options.time) ? Math.max(0, options.time) : 0
    const previewPort = this.transport.previewPort
    if (previewPort !== undefined) {
      const snapshot = this.io.previewSnapshot()
      // 快照不是当前文档：不回退到旧 transport.seek/play（避免作用到新文档）。
      if (snapshot === null || snapshot.documentId !== documentId) {
        return
      }
      await previewPort.restore(snapshot, time, options.resumePlaying)
      return
    }
    await this.io.seekTo(time)
    if (this.io.currentDocumentId() !== documentId) {
      return
    }
    if (options.resumePlaying) {
      await this.io.play()
    }
  }

  async newDoc(): Promise<OpenOutcome> {
    const result: OpenResult = await this.io.newDocument()
    this.emit()
    if (!result.ok) {
      return { ok: false, error: result.error ?? '新建失败' }
    }
    this.reportPreviewUnavailable(result.previewError)
    return { ok: true }
  }

  async save(): Promise<SaveOutcome> {
    const result: SaveResult = await this.io.save()
    if (result.ok) {
      this.onSaved?.()
      this.emit()
      return { ok: true, ...(result.path === undefined ? {} : { path: result.path }) }
    }
    this.emit()
    return {
      ok: false,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      ...(result.message === undefined ? {} : { message: result.message }),
    }
  }

  async validate(): Promise<ValidateOutcome> {
    this.bridge.cancel()
    await this.bridge.flush()
    const issues: DocIssue[] = [...this.store.derived.localIssues, ...this.store.derived.serverIssues]
    return {
      ok: issues.every((issue) => issue.severity === 'warn' || issue.severity === 'info'),
      issues,
      stale: this.store.derived.serverIssuesStale,
    }
  }

  localIssues(): DocIssue[] {
    return [...this.store.derived.localIssues]
  }

  serialize(): string {
    const doc = this.store.doc
    if (doc === null) {
      return ''
    }
    return JSON.stringify(serializeDoc(doc))
  }

  async pushPreview(): Promise<{ ok: boolean; reason?: string }> {
    const result = await this.io.push()
    return result.ok ? { ok: true } : { ok: false, ...(result.reason === undefined ? {} : { reason: result.reason }) }
  }

  /** 待发修订先推送（无待发时同步返回 `null`，保持调用方的同步播放语义）。 */
  flushPreview(): Promise<{ ok: boolean; reason?: string }> | null {
    if (!this.io.hasPendingPush()) {
      return null
    }
    return this.io.flushPendingPush().then((result) => result.ok
      ? { ok: true }
      : { ok: false, ...(result.reason === undefined ? {} : { reason: result.reason }) })
  }

  /** 最近一次预览同步状态（`null` = 当前没有文档 / 尚未推送）。 */
  previewSync(): PreviewSyncSummary | null {
    const state = this.store.derived.previewSync
    if (state === null) {
      return null
    }
    return {
      documentId: state.documentId,
      revision: state.revision,
      status: state.status,
      ...(state.reason === undefined ? {} : { reason: state.reason }),
      issues: [...state.issues],
    }
  }

  /** 最近一次成功推送的实际快照（身份 + 内容范围）；拒绝 / 切换不伪造。 */
  previewSnapshot(): PreviewScriptSnapshot | null {
    return this.io.previewSnapshot()
  }

  async seekPreview(time: number): Promise<void> {
    if (!Number.isFinite(time)) {
      return
    }
    // 发起定位时的活跃文档身份：推送排空 / 握手期间换文档（含同路径重开）后旧定位作废。
    const documentId = this.io.currentDocumentId()
    const target = Math.max(0, time)
    const previewPort = this.transport.previewPort
    if (previewPort !== undefined) {
      // 能力选择与推送排空交给端口：v2 走时间线队列并保留最近成功身份，
      // 旧模组仍按「推送后定位」处理。端口在握手后复核这个身份。
      if (documentId === null) {
        return
      }
      await previewPort.seek(target, documentId)
      return
    }
    // 定位前先把待发修订推给游戏，避免定位落在旧脚本上。
    if (this.io.hasPendingPush()) {
      const pushed = await this.io.flushPendingPush()
      if (this.io.currentDocumentId() !== documentId) {
        return
      }
      if (!pushed.ok && this.previewConnected()) {
        throw new Error(`定位前推送修订失败：${pushed.reason ?? '未知原因'}`)
      }
    }
    if (this.io.currentDocumentId() !== documentId) {
      return
    }
    await this.transport.seek(target)
  }

  previewConnected(): boolean {
    return this.store.transport.connected
  }

  async revert(): Promise<OpenOutcome> {
    const current = this.summary().path
    if (current === null) {
      return { ok: false, error: '没有可重载的路径' }
    }
    return this.open(current)
  }

  close(): void {
    this.bridge.cancel()
    this.clearDraftTimer()
    this.io.closeSession()
    this.store.close()
    this.emit()
  }

  subscribe(listener: (summary: DocumentSummary) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 连接状态变化（宿主 WS 事件转发）。 */
  setConnected(connected: boolean): void {
    this.store.setConnected(connected)
    this.emit()
  }

  /** 释放：停掉防抖、订阅与推送定时器。 */
  dispose(): void {
    this.clearDraftTimer()
    this.bridge.dispose()
    this.io.dispose()
    this.listeners.clear()
  }

  /** 文档已可用但预览未启动：以警告呈现，不把预览缺口当成打开失败。 */
  private reportPreviewUnavailable(previewError: string | undefined): void {
    if (previewError === undefined) {
      return
    }
    const syncReason = this.store.derived.previewSync?.reason
    if (syncReason !== undefined && previewError === `脚本推送失败，未开始播放: ${syncReason}`) {
      return
    }
    this.diagnostics.report({
      severity: 'warning',
      source: 'document',
      message: '文档已就绪，但预览未启动',
      detail: previewError,
    })
  }

  /**
   * 把模组回执原样转成诊断：离线、拒收与协议不支持分别显示。
   *
   * 这里只呈现模组已经返回的 reason / issues，不在编辑器重复校验脚本。
   */
  private reportPreviewSync(state: Readonly<PreviewSyncState>): void {
    if (state.status === 'pending' || state.status === 'ready') {
      return
    }

    const revision = `#${state.revision}`
    const detail = [
      state.reason ?? '',
      ...state.issues.map((issue) => `- ${issue}`),
    ].filter((line) => line.length > 0).join('\n')
    let severity: 'warning' | 'error' = 'warning'
    let message = `预览同步未获模组支持（修订 ${revision}）`
    if (state.status === 'offline') {
      message = `预览未连接游戏（修订 ${revision}）`
    } else if (state.status === 'rejected') {
      severity = 'error'
      message = `预览脚本被模组拒绝（修订 ${revision}）`
    }

    this.diagnostics.report({
      severity,
      source: 'document',
      message,
      ...(detail.length === 0 ? {} : { detail }),
    })
  }

  private scheduleDraft(): void {
    const onDirty = this.onDirty
    if (onDirty === undefined) {
      return
    }
    this.clearDraftTimer()
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = undefined
      const doc = this.store.doc
      const summary = this.summary()
      if (doc === null || summary.docId === null || !this.store.dirty) {
        return
      }
      onDirty(JSON.stringify(doc.root), this.store.revision)
    }, 2000)
  }

  private clearDraftTimer(): void {
    if (this.dirtyTimer !== undefined) {
      clearTimeout(this.dirtyTimer)
      this.dirtyTimer = undefined
    }
  }

  private emit(): void {
    const summary = this.summary()
    for (const listener of this.listeners) {
      listener(summary)
    }
  }
}
