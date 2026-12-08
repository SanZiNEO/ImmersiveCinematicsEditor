/**
 * 06 轮共享交互机制自检。
 *
 * 运行：`node --experimental-strip-types packages/webui/src/workbench/verify-06.ts`
 * 输出：每条断言一行 `ok   <描述>` / `FAIL <描述>：<实际值>`，最后 `summary ok=<n> fail=<n>`。
 *
 * 覆盖：
 * - 共享悬停意图：延迟显示 / 延迟隐藏 / keep 打断隐藏 / now 立即 / 切换目标 / dispose；
 * - 共享手势会话：一次手势只提交一次 / Esc 取消不提交 / pointercancel 取消 / 重复 begin 拒绝；
 * - 撤销合并：窗口内同串合并 / 窗口外分离 / 串身份变化分离 / 撤销打断；
 * - 效果领域纯函数：行派生 / 归属分区 / 视口换算 / 节点几何 / 缓动采样 / 烘焙 / 值校验 / 目标解析。
 *
 * 全部走真实实现；计时器用注入的假时钟，不依赖真实时间。
 */
import type { CatalogIndex } from '../core/schema/index.ts'
import { buildCatalog, indexCatalog } from '../core/schema/index.ts'
import { metaKeys } from '../core/doc/keys.ts'
import { parseDoc } from '../core/doc/parse.ts'
import { serializeDoc } from '../core/doc/serialize.ts'
import { DocStore } from '../core/doc/store.ts'
import type { JsonObject, JsonValue, ScriptDoc } from '../core/doc/types.ts'
import { HoverIntent } from './shared/hoverIntent.ts'
import type { HoverTimerHandle } from './shared/hoverIntent.ts'
import { createGestureSession } from './shared/gesture.ts'
import { targetPanelFor } from './app/SelectionPanelSync.ts'
import { DocumentServiceImpl } from './app/DocumentServiceImpl.ts'
import { ServiceRegistryImpl } from './kernel/ServiceRegistryImpl.ts'
import { DiagnosticsStore } from './kernel/DiagnosticsStore.ts'
import { DOCUMENT_COMMANDS, DOCUMENT_SERVICE, PREVIEW_SERVICE } from './api/tokens.ts'
import type { DocTransport } from '../core/doc/io.ts'
import type { ServerValidateResult, ValidationTransport } from '../core/doc/validate.ts'
import type { PlaybackState, PreviewFrame, PreviewServicePort, PreviewStats } from './api/preview.ts'
import { TimelineController } from '../plugins/core.timeline/state.ts'
import { buildPropertyRows, clipRowSourceOf, readClipTiming, isRequiredMissing, outOfRangeCount, effectiveStaticValue, groupLabelOf, UNGROUPED_KEY } from '../features/effects/rows.ts'
import { buildGroups, partitionGroups, summarizeRows, hasKeyframeContent } from '../features/effects/membership.ts'
import {
  DEFAULT_VIEWPORT,
  fitViewport,
  panBy,
  timeToX,
  xToTime,
  zoomAt,
  visibleTimeWindow,
  finiteDuration,
} from '../features/effects/viewport.ts'
import { layoutRows, nodesOfRow, segmentsOfRow, hitTestNodes, nodesInRect, isOutOfRange } from '../features/effects/geometry.ts'
import { sampleValue, bakeSegment, bakeSampleCount, segmentIndexAt, framesInRange } from '../features/effects/easing.ts'
import { controlKindOf, parseTextInput, resolveTarget, validateValue, seedForNewNode, missingPositionAxes, animatable } from '../features/effects/valueControls.ts'
import { easingKey, readEasingTable, writeEasingMutator, removeEasingMutator, clearPathEasingMutator, pruneInvalidEasingsMutator, unbakedSummary } from '../features/effects/easingStore.ts'
import type { EffectPanelSession, KeyframeSelection } from '../features/effects/types.ts'

let ok = 0
let fail = 0

function check(label: string, condition: boolean, actual?: unknown): void {
  if (condition) {
    ok += 1
    console.log(`ok   ${label}`)
    return
  }
  fail += 1
  console.log(`FAIL ${label}：${format(actual)}`)
}

function format(value: unknown): string {
  if (value === undefined) {
    return 'undefined'
  }
  if (typeof value === 'string') {
    return value
  }
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`
  }
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text.length > 320 ? `${text.slice(0, 320)}…` : text
  } catch {
    return String(value)
  }
}

/** 假时钟：手动推进，用来验证时间窗而不是真的等待。 */
class FakeClock {
  private time = 0
  private sequence = 0
  private readonly pending = new Map<number, { at: number; handler: () => void }>()

  now(): number {
    return this.time
  }

  setTimer(handler: () => void, ms: number): HoverTimerHandle {
    this.sequence += 1
    this.pending.set(this.sequence, { at: this.time + ms, handler })
    return this.sequence
  }

  clearTimer(handle: HoverTimerHandle): void {
    if (typeof handle === 'number') {
      this.pending.delete(handle)
    }
  }

  /** 推进时间并触发到期计时器（按到期顺序）。 */
  advance(ms: number): void {
    this.time += ms
    let fired = true
    while (fired) {
      fired = false
      const due = [...this.pending.entries()]
        .filter(([, item]) => item.at <= this.time)
        .sort((left, right) => left[1].at - right[1].at)
      if (due.length === 0) {
        break
      }
      for (const [id, item] of due) {
        this.pending.delete(id)
        item.handler()
        fired = true
      }
    }
  }

  pendingCount(): number {
    return this.pending.size
  }
}

/** 一个真实可用的 CAMERA 片段夹具（走真实 parseDoc + 目录）。 */
function cameraScript(objects: JsonObject): JsonObject {
  return {
    meta: { id: 'verify06', name: 'Verify 06', author: '' },
    timeline: {
      tracks: [
        {
          type: 'CAMERA',
          clips: [{ start_time: 0, duration: 4, objects }],
        },
      ],
    },
  }
}

/** 打开一个夹具文档并返回 store 与首个片段键。 */
function openStore(catalog: CatalogIndex, raw: JsonObject, options: { coalesceWindowMs?: number; now?: () => number } = {}): {
  store: DocStore
  clipKey: string
  doc: ScriptDoc
} {
  const keys = metaKeys(catalog)
  const parsed = parseDoc(raw, { metaKeys: keys })
  if (!parsed.ok) {
    throw new Error(`夹具无法解析：${format(parsed.issues)}`)
  }
  const store = new DocStore({ catalog, metaKeys: keys, ...options })
  store.open(parsed.doc, 'verify06.json')
  const handle = store.registry.handles()[0]
  return { store, clipKey: handle.key, doc: parsed.doc }
}

interface EditorClockHarnessPort {
  play(start: number): Promise<void>
  sync(time: number): void
  pause(time: number): Promise<void>
}

class ControlledEditorClock implements EditorClockHarnessPort {
  readonly plays: number[] = []
  readonly syncs: number[] = []
  readonly pauses: number[] = []
  autoAckPlay = true

  private readonly pendingPlays: Array<{
    start: number
    resolve: () => void
    reject: (reason?: unknown) => void
  }> = []

  play(start: number): Promise<void> {
    this.plays.push(start)
    if (this.autoAckPlay) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      this.pendingPlays.push({ start, resolve, reject })
    })
  }

  sync(time: number): void {
    this.syncs.push(time)
  }

  pause(time: number): Promise<void> {
    this.pauses.push(time)
    return Promise.resolve()
  }

  resolveNextPlay(): boolean {
    const next = this.pendingPlays.shift()
    if (next === undefined) {
      return false
    }
    next.resolve()
    return true
  }
}

/** 可控 ACK 的预览传输：seek 只有在测试显式 resolve 后才算完成。 */
class ScrubPreviewTransport implements DocTransport, ValidationTransport, PreviewServicePort {
  autoAckSeeks = true
  connectedFlag = true
  editorClockValue: ControlledEditorClock | null = null
  readonly seeks: number[] = []
  readonly plays: Array<{ start?: number; end?: number }> = []
  pauseCount = 0
  stopCount = 0

  private readonly pendingSeeks: Array<{
    time: number
    resolve: () => void
    reject: (reason?: unknown) => void
  }> = []
  private readonly listeners = new Set<() => void>()
  private readonly frameListeners = new Set<(frame: PreviewFrame) => void>()
  private playbackState: PlaybackState = { time: 0, playing: false }

  load(path: string): Promise<{ path: string; doc: JsonValue }> {
    return Promise.resolve({ path, doc: cameraScript({ yaw: { value: 0 } }) })
  }

  save(path: string): Promise<{ path: string }> {
    return Promise.resolve({ path })
  }

  validate(): Promise<ServerValidateResult> {
    return Promise.resolve({ ok: true, issues: [] })
  }

  pushScript(): Promise<{ ok: boolean; reason?: string }> {
    return Promise.resolve({ ok: true })
  }

  newScript(): Promise<{ path: string; doc: JsonValue }> {
    return Promise.resolve({ path: 'untitled.json', doc: cameraScript({ yaw: { value: 0 } }) })
  }

  seek(time: number): Promise<void> {
    this.seeks.push(time)
    if (this.autoAckSeeks) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      this.pendingSeeks.push({ time, resolve, reject })
    })
  }

  pendingSeekCount(): number {
    return this.pendingSeeks.length
  }

  resolveNextSeek(): boolean {
    const next = this.pendingSeeks.shift()
    if (next === undefined) {
      return false
    }
    next.resolve()
    return true
  }

  rejectNextSeek(reason: unknown = 'offline'): boolean {
    const next = this.pendingSeeks.shift()
    if (next === undefined) {
      return false
    }
    next.reject(reason)
    return true
  }

  play(start?: number, end?: number): void {
    this.plays.push({ ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) })
  }

  pause(): void {
    this.pauseCount += 1
  }

  stop(): void {
    this.stopCount += 1
  }

  connected(): boolean {
    return this.connectedFlag
  }

  setConnected(connected: boolean): void {
    this.connectedFlag = connected
    this.emit()
  }

  stats(): PreviewStats | null {
    return null
  }

  playback(): PlaybackState {
    return { ...this.playbackState }
  }

  setPlayback(state: PlaybackState): void {
    this.playbackState = { ...state }
    this.emit()
  }

  lastFrameAt(): number | null {
    return null
  }

  onFrame(listener: (frame: PreviewFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => this.frameListeners.delete(listener)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  requestRefresh(): void {
    // 自检不触发预览刷新。
  }

  editorClock(): ControlledEditorClock | null {
    return this.editorClockValue
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      listener()
    }
  }
}

interface ScrubHarness {
  transport: ScrubPreviewTransport
  service: DocumentServiceImpl
  controller: TimelineController
  editorClock: ControlledEditorClock | null
  dispose(): void
}

/** 打开真实文档服务 + 控制器；seek 默认挂起，由用例决定何时 ACK。 */
async function createScrubHarness(catalog: CatalogIndex, options: {
  connected?: boolean
  frameClock?: ConstructorParameters<typeof TimelineController>[1]
  useEditorClock?: boolean
} = {}): Promise<ScrubHarness> {
  const transport = new ScrubPreviewTransport()
  transport.connectedFlag = options.connected ?? true
  transport.editorClockValue = options.useEditorClock === true ? new ControlledEditorClock() : null
  const service = new DocumentServiceImpl({
    catalog,
    transport,
    diagnostics: new DiagnosticsStore(),
  })
  const opened = await service.open('verify06.json')
  if (!opened.ok) {
    throw new Error(`标尺夹具打开失败：${opened.error ?? 'unknown'}`)
  }
  transport.autoAckSeeks = false
  transport.seeks.length = 0
  transport.plays.length = 0
  transport.pauseCount = 0
  transport.stopCount = 0

  const services = new ServiceRegistryImpl()
  services.provide(DOCUMENT_SERVICE, service)
  services.provide(DOCUMENT_COMMANDS, service)
  services.provide(PREVIEW_SERVICE, transport)
  const controller = new TimelineController(services, options.frameClock)
  controller.setViewportWidth(800)
  return {
    transport,
    service,
    controller,
    editorClock: transport.editorClockValue,
    dispose: () => {
      controller.dispose()
      service.dispose()
    },
  }
}

/** 让链式 Promise 与微任务队列全部跑完，再断言（不依赖真实等待时长）。 */
async function settleScrub(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) {
    await Promise.resolve()
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  for (let turn = 0; turn < 6; turn += 1) {
    await Promise.resolve()
  }
}

function closeTo(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= 1e-6
}

async function main(): Promise<void> {
  const catalog = indexCatalog(buildCatalog('verify-06'))

  // ── 1. 共享悬停意图 ─────────────────────────────────────────────
  {
    const clock = new FakeClock()
    const events: string[] = []
    let shown: string | null = null
    const hover = new HoverIntent({
      showDelayMs: 250,
      hideDelayMs: 420,
      onIntent: (key) => events.push(`intent:${key}`),
      onShow: (key) => {
        shown = key
        events.push(`show:${key}`)
      },
      onHide: () => {
        shown = null
        events.push('hide')
      },
      setTimer: (handler, ms) => clock.setTimer(handler, ms),
      clearTimer: (handle) => clock.clearTimer(handle),
    })

    hover.intent('a')
    check('06-12 悬停：进入计时未到时尚未显示', shown === null, shown)
    clock.advance(249)
    check('06-12 悬停：249ms 仍未显示', shown === null, shown)
    clock.advance(1)
    check('06-12 悬停：250ms 后显示目标', shown === 'a', shown)
    check('06-12 悬停：进入时触发 onIntent', events.includes('intent:a'), events)

    hover.leave()
    clock.advance(419)
    check('06-12 悬停：离开 419ms 仍显示', shown === 'a', shown)
    clock.advance(1)
    check('06-12 悬停：离开 420ms 后隐藏', shown === null, shown)

    hover.intent('b')
    clock.advance(100)
    hover.keep()
    clock.advance(500)
    check('06-12 悬停：keep 取消待显示', shown === null, shown)

    hover.intent('c')
    clock.advance(300)
    check('06-12 悬停：切换目标后显示新目标', shown === 'c', shown)

    hover.leave()
    hover.intent('d')
    clock.advance(300)
    check('06-12 悬停：离开后进入新目标打断隐藏', shown === 'd', shown)

    hover.now('e')
    check('06-12 悬停：now 立即显示', shown === 'e', shown)

    hover.clear()
    check('06-12 悬停：clear 立即隐藏', shown === null, shown)

    hover.intent('f')
    hover.dispose()
    clock.advance(1000)
    check('06-12 悬停：dispose 后不再显示', shown === null, shown)
    check('06-12 悬停：dispose 清空计时器', clock.pendingCount() === 0, clock.pendingCount())
  }

  // ── 2. 共享手势会话 ─────────────────────────────────────────────
  {
    // 手势会话依赖 window / requestAnimationFrame：在 Node 下用最小替身，不 mock 业务逻辑。
    const listeners = new Map<string, (event: unknown) => void>()
    const globals = globalThis as unknown as Record<string, unknown>
    const originalWindow = globals.window
    const originalRaf = globals.requestAnimationFrame
    const originalCaf = globals.cancelAnimationFrame
    globals.window = {
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        listeners.set(type, handler)
      },
      removeEventListener: (type: string) => {
        listeners.delete(type)
      },
    }
    globals.requestAnimationFrame = () => 1
    globals.cancelAnimationFrame = () => undefined

    try {
      interface TestGesture {
        pointerId: number
        label: string
      }
      const updates: string[] = []
      const commits: string[] = []
      const cancels: string[] = []
      const session = createGestureSession<TestGesture>(
        {
          onUpdate: (gesture, event) => updates.push(`${gesture.label}@${event.clientX}`),
          onCommit: (gesture) => commits.push(gesture.label),
          onCancel: (gesture) => cancels.push(gesture.label),
        },
        (gesture) => gesture.pointerId,
      )

      check('06-12 手势：初始无活动手势', !session.active(), session.active())
      check('06-12 手势：begin 成功', session.begin({ pointerId: 1, label: 'drag' }), session.active())
      check('06-12 手势：重复 begin 被拒绝', !session.begin({ pointerId: 2, label: 'second' }), session.current())

      listeners.get('pointermove')?.({ pointerId: 1, clientX: 10, clientY: 0 })
      listeners.get('pointermove')?.({ pointerId: 9, clientX: 99, clientY: 0 })
      check('06-12 手势：只接受同一 pointerId 的移动', updates.join(',') === 'drag@10', updates)

      listeners.get('pointerup')?.({ pointerId: 1, clientX: 20, clientY: 0 })
      check('06-12 手势：抬起提交一次', commits.join(',') === 'drag', commits)
      check('06-12 手势：提交后无活动手势', !session.active(), session.active())
      check('06-12 手势：提交后不再有更新', updates.length === 1, updates)

      session.begin({ pointerId: 3, label: 'esc' })
      listeners.get('keydown')?.({
        key: 'Escape',
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
      })
      check('06-12 手势：Esc 取消不提交', cancels.join(',') === 'esc' && commits.length === 1, { cancels, commits })

      session.begin({ pointerId: 4, label: 'cancel' })
      listeners.get('pointercancel')?.({ pointerId: 4, clientX: 0, clientY: 0 })
      check('06-12 手势：pointercancel 取消不提交', cancels.join(',') === 'esc,cancel', cancels)

      session.begin({ pointerId: 5, label: 'active' })
      session.dispose()
      check('06-12 手势：dispose 结束活动手势且不提交', !session.active() && commits.length === 1, { commits })
      check('06-12 手势：dispose 摘掉监听', listeners.size === 0, [...listeners.keys()])
    } finally {
      globals.window = originalWindow
      globals.requestAnimationFrame = originalRaf
      globals.cancelAnimationFrame = originalCaf
    }
  }

  // ── 3. 撤销合并 ─────────────────────────────────────────────────
  {
    let clock = 0
    const { store, clipKey } = openStore(
      catalog,
      cameraScript({ yaw: { value: 0 } }),
      { coalesceWindowMs: 400, now: () => clock },
    )
    store.commit({ kind: 'object.addKeyframe', clipKey, path: 'yaw', time: 1, value: 0 })
    const baseline = store.undoDepth()
    const before = JSON.stringify(serializeDoc(store.doc as ScriptDoc))

    for (const value of [10, 20, 30]) {
      clock += 100
      store.commit({ kind: 'object.setKeyframeValue', clipKey, path: 'yaw', time: 1, value }, 'yaw@1')
    }
    check('06-05 合并：窗口内同串只加 1 个撤销项', store.undoDepth() === baseline + 1, store.undoDepth())
    check('06-05 合并：撤销一次回到串开始前', store.undo() && JSON.stringify(serializeDoc(store.doc as ScriptDoc)) === before)

    store.redo()
    clock += 1000
    store.commit({ kind: 'object.setKeyframeValue', clipKey, path: 'yaw', time: 1, value: 40 }, 'yaw@1')
    check('06-05 合并：窗口外另起一项', store.undoDepth() === baseline + 2, store.undoDepth())

    store.commit({ kind: 'object.setKeyframeValue', clipKey, path: 'yaw', time: 1, value: 50 }, 'yaw@2')
    check('06-05 合并：串身份变化另起一项', store.undoDepth() === baseline + 3, store.undoDepth())

    store.undo()
    clock += 100
    store.commit({ kind: 'object.setKeyframeValue', clipKey, path: 'yaw', time: 1, value: 60 }, 'yaw@2')
    check('06-05 合并：撤销打断合并', store.undoDepth() === baseline + 3, store.undoDepth())

    store.endCoalescing()
    clock += 10
    store.commit({ kind: 'object.setKeyframeValue', clipKey, path: 'yaw', time: 1, value: 70 }, 'yaw@2')
    check('06-05 合并：endCoalescing 后另起一项', store.undoDepth() === baseline + 4, store.undoDepth())
  }

  // ── 4. 属性行派生与归属分区 ─────────────────────────────────────
  {
    const raw = cameraScript({
      'position.x': { keyframes: [{ time: 0, value: 1 }, { time: 2, value: 3 }] },
      yaw: { value: 90 },
      fov: { keyframes: [] },
      'custom.unknown_path': { value: 1 },
    })
    const { store, clipKey } = openStore(catalog, raw)
    const handle = store.registry.handles()[0]
    const rows = buildPropertyRows({
      clipKey,
      clip: clipRowSourceOf(handle.clip),
      trackType: 'CAMERA',
      catalog,
    })
    const byPath = new Map(rows.map((row) => [row.path, row]))

    check('06-02 行：列全部适用叶子（含未设置）', rows.length > 100, rows.length)
    check('06-02 行：未设置叶子 present=false', byPath.get('position.y')?.present === false, byPath.get('position.y')?.present)
    check('06-02 行：显式 value 叶子 present=true', byPath.get('yaw')?.present === true)
    check('06-02 行：空帧数组也算存在', byPath.get('fov')?.present === true)
    check('06-02 行：空帧数组 valueKind=static', byPath.get('fov')?.valueKind === 'static', byPath.get('fov')?.valueKind)
    check('06-02 行：有帧叶子 valueKind=animated', byPath.get('position.x')?.valueKind === 'animated')
    check('06-02 行：目录字段带 section', byPath.get('position.x')?.groupKey === 'position', byPath.get('position.x')?.groupKey)
    // 组标签走中文映射表（02 目录只有英文 section 键，没有 labelKey）。
    check('06-02 行：组标签映射为中文', byPath.get('position.x')?.groupLabel === '位置', byPath.get('position.x')?.groupLabel)
    check('06-02 行：未登记 section 原样显示', groupLabelOf('not_a_section') === 'not_a_section', groupLabelOf('not_a_section'))
    check('06-02 行：未分组标签固定', groupLabelOf(UNGROUPED_KEY) === '未分组', groupLabelOf(UNGROUPED_KEY))

    // 未知路径：`parseDoc` 会按 L34 拒绝，所以这里直接给 `buildPropertyRows` 一份含未知键的
    // 片段对象，验证派生层把未登记路径归入未知组且只读（运行时行为，不是断言源码）。
    const unknownRows = buildPropertyRows({
      clipKey: 'c-unknown',
      clip: { objects: { 'custom.unknown_path': { value: 1 } } },
      trackType: 'CAMERA',
      catalog,
    })
    const unknownRow = unknownRows.find((row) => row.path === 'custom.unknown_path')
    check('06-02 行：未知路径进未知组且只读', unknownRow?.unknown === true
      && unknownRow?.groupLabel === '未知 / 扩展' && unknownRow?.mode === 'unknown', unknownRow)
    check('06-02 行：未知路径行仍带帧信息', unknownRow?.present === true && unknownRow?.hasValue === true)

    const timing = readClipTiming(handle.clip)
    check('06-02 时长：有限片段 duration=4', timing.duration === 4 && !timing.infinite, timing)
    const groups = buildGroups(rows, timing)
    const partition = partitionGroups(groups, 'leaf', timing)
    const effectPaths = partition.effectGroups.flatMap((group) => group.rows.map((row) => row.path))
    const propertyPaths = partition.propertyGroups.flatMap((group) => group.rows.map((row) => row.path))

    check('06-02 归属：leaf 模式效果面板只含有帧叶子', effectPaths.sort().join(',') === 'position.x', effectPaths)
    check('06-02 归属：空帧叶子留属性面板', propertyPaths.includes('fov'), propertyPaths.includes('fov'))
    check('06-02 归属：纯静态叶子留属性面板', propertyPaths.includes('yaw'))
    check('06-02 归属：同一组可同时出现在两侧', partition.effectGroups.some((group) => group.key === 'position')
      && partition.propertyGroups.some((group) => group.key === 'position'))
    check('06-02 统计：效果组轴外帧数为 0', partition.effectGroups.every((group) => group.outOfRangeCount === 0))

    const groupPartition = partitionGroups(groups, 'group', timing)
    const groupEffectPaths = groupPartition.effectGroups.flatMap((group) => group.rows.map((row) => row.path))
    check('06-02 归属：group 模式整组进入', groupEffectPaths.includes('position.y'), groupEffectPaths.includes('position.y'))
    const positionGroup = groupPartition.effectGroups.find((group) => group.key === 'position')
    check('06-02 归属：group 模式静态伴随行有计数', (positionGroup?.staticCompanionCount ?? 0) > 0, positionGroup?.staticCompanionCount)

    const summary = summarizeRows(rows)
    check('06-02 统计：动画属性数 = 1', summary.animatedCount === 1, summary)
    check('06-02 统计：总帧数 = 2', summary.frameCount === 2, summary)
    check('06-02 统计：已设置行数 > 3', summary.setCount >= 4, summary)

    const outRow = byPath.get('position.x')
    check('06-02 轴外：无轴外帧时计数为 0', outRow !== undefined && outOfRangeCount(outRow, timing) === 0)
    check('06-02 有效值：首帧优先于 value', outRow !== undefined && effectiveStaticValue(outRow) === 1, effectiveStaticValue(outRow!))
    check('06-02 必填：无默认无值无帧时缺失', byPath.get('audio') === undefined)
    const requiredMissing = rows.filter((row) => isRequiredMissing(row, timing))
    // `playControl` 的 `start_time` / `duration` 属于片段时间几何，值来自片段本身而不是 `objects`。
    // 这里断言它们**不会**被误报为必填缺失（曾经的误报让属性面板永远显示「必填未设置」）。
    check('06-02 必填：片段级 playControl 不误报缺失', requiredMissing.length === 0, requiredMissing.map((row) => row.path))
    check('06-02 行：片段级 start_time 有值', byPath.get('start_time')?.present === true, byPath.get('start_time')?.present)
    check('06-02 行：片段级 duration 有值', byPath.get('duration')?.present === true, byPath.get('duration')?.present)
  }

  // ── 5. 轴外与无限片段 ───────────────────────────────────────────
  {
    const raw = cameraScript({
      yaw: { keyframes: [{ time: 0, value: 0 }, { time: 9, value: 90 }] },
    })
    const { store, clipKey } = openStore(catalog, raw)
    const handle = store.registry.handles()[0]
    const rows = buildPropertyRows({ clipKey, clip: clipRowSourceOf(handle.clip), trackType: 'CAMERA', catalog })
    const yaw = rows.find((row) => row.path === 'yaw')
    const timing = readClipTiming(handle.clip)
    check('06-02 轴外：超出时长的帧计入轴外数', yaw !== undefined && outOfRangeCount(yaw, timing) === 1, outOfRangeCount(yaw!, timing))
    check('06-04 轴外：t=9 在 duration=4 之外', isOutOfRange(9, timing) === true)
    check('06-04 轴外：t=2 在轴内', isOutOfRange(2, timing) === false)

    const infinite = { duration: -1, infinite: true }
    check('06-04 轴外：无限片段不判轴外', isOutOfRange(9999, infinite) === false)
    check('06-02 轴外：无限片段轴外数恒 0', yaw !== undefined && outOfRangeCount(yaw, infinite) === 0)
    check('06-08 适配：无限片段没有有限时长', finiteDuration({ clipKey: 'x', duration: -1, infinite: true }) === null)
  }

  // ── 6. 局部视口 ─────────────────────────────────────────────────
  {
    const viewport = { ...DEFAULT_VIEWPORT, width: 800, height: 200 }
    check('06-08 视口：t=0 在原点处 x=0', timeToX(0, viewport) === 0, timeToX(0, viewport))
    check('06-08 视口：t=1 在 80px', timeToX(1, viewport) === 80, timeToX(1, viewport))
    check('06-08 视口：x→t 与 t→x 互逆', Math.abs(xToTime(timeToX(2.5, viewport), viewport) - 2.5) < 1e-9)

    const zoomed = zoomAt(viewport, 200, 2)
    check('06-08 视口：缩放后锚点时间不动', Math.abs(xToTime(200, zoomed) - xToTime(200, viewport)) < 1e-9, {
      before: xToTime(200, viewport),
      after: xToTime(200, zoomed),
    })
    check('06-08 视口：缩放改变每秒像素', zoomed.pxPerSecond === 160, zoomed.pxPerSecond)
    check('06-08 视口：缩放有上限', zoomAt(viewport, 0, 1000).pxPerSecond === 2000, zoomAt(viewport, 0, 1000).pxPerSecond)
    check('06-08 视口：缩放有下限', zoomAt(viewport, 0, 0.0001).pxPerSecond === 8, zoomAt(viewport, 0, 0.0001).pxPerSecond)

    check('06-08 视口：平移不钳制到片段范围', panBy(viewport, -400).scrollLeft === -400)
    const window = visibleTimeWindow(viewport)
    check('06-08 视口：可见窗口从 0 到 10 秒', window.from === 0 && Math.abs(window.to - 10) < 1e-9, window)

    const rows = buildPropertyRows({
      clipKey: 'c1',
      clip: { objects: { yaw: { keyframes: [{ time: 0, value: 0 }, { time: 6, value: 1 }] } } },
      trackType: 'CAMERA',
      catalog,
    })
    const fitClip = fitViewport('clip', viewport, { span: { clipKey: 'c1', duration: 4, infinite: false }, rows })
    check('06-08 适配：适配片段让时长填满内容区', fitClip !== null && Math.abs(fitClip.pxPerSecond - 200) < 1e-9, fitClip?.pxPerSecond)
    const fitNodes = fitViewport('all-nodes', viewport, { span: { clipKey: 'c1', duration: 4, infinite: false }, rows })
    check('06-08 适配：适配全部节点包住轴外节点', fitNodes !== null && fitNodes.origin < 0, fitNodes?.origin)
    check('06-08 适配：无选中时适配选中节点返回 null', fitViewport('selection', viewport, {
      span: { clipKey: 'c1', duration: 4, infinite: false },
      rows,
      selectedTimes: [],
    }) === null)
    const fitInfinite = fitViewport('clip', viewport, { span: { clipKey: 'c1', duration: -1, infinite: true }, rows })
    check('06-08 适配：无限片段不尝试适配到无穷', fitInfinite !== null && Number.isFinite(fitInfinite.pxPerSecond), fitInfinite?.pxPerSecond)
  }

  // ── 7. 节点与段几何 ─────────────────────────────────────────────
  {
    const rows = buildPropertyRows({
      clipKey: 'c1',
      clip: {
        objects: {
          'position.x': { keyframes: [{ time: 0, value: 1 }, { time: 2, value: 3 }] },
          yaw: { keyframes: [{ time: 2, value: 45 }] },
          event: { keyframes: [{ time: 1, value: { command: 'say hi' } }] },
        },
      },
      trackType: 'CAMERA',
      catalog,
    })
    const eventRow = buildPropertyRows({
      clipKey: 'c1',
      clip: { objects: { command: { keyframes: [{ time: 1, value: 'say hi' }] } } },
      trackType: 'EVENT',
      catalog,
    }).find((row) => row.path === 'command')
    void rows
    const viewport = { ...DEFAULT_VIEWPORT, width: 800, height: 200 }
    const timing = { duration: 4, infinite: false }
    const selection: KeyframeSelection[] = [{ clipKey: 'c1', path: 'command', time: 1 }]

    check('06-04 几何：事件行存在', eventRow !== undefined)
    const eventNodes = nodesOfRow({
      row: eventRow!,
      viewport,
      timing,
      rowCenterY: 50,
      playhead: 1,
      selection,
    })
    check('06-04 几何：事件节点画成竖菱形（瞬时）', eventNodes.nodes[0]?.kind === 'event-instant', eventNodes.nodes[0]?.kind)
    check('06-04 几何：播放头精确命中节点', eventNodes.nodes[0]?.atPlayhead === true)
    check('06-04 几何：节点被选中', eventNodes.nodes[0]?.selected === true)
    check('06-04 几何：事件行不画段', segmentsOfRow({ row: eventRow!, viewport, rowCenterY: 50, selection: null }).length === 0)

    const xRow = buildPropertyRows({
      clipKey: 'c1',
      clip: { objects: { 'position.x': { keyframes: [{ time: 0, value: 1 }, { time: 2, value: 3 }] } } },
      trackType: 'CAMERA',
      catalog,
    }).find((row) => row.path === 'position.x')!
    const xNodes = nodesOfRow({ row: xRow, viewport, timing, rowCenterY: 30, playhead: 0, selection: [] })
    check('06-04 几何：两帧两个节点', xNodes.nodes.length === 2, xNodes.nodes.length)
    check('06-04 几何：t=2 在 160px', xNodes.nodes[1]?.x === 160, xNodes.nodes[1]?.x)
    const xSegments = segmentsOfRow({ row: xRow, viewport, rowCenterY: 30, selection: null })
    check('06-04 几何：两帧一段', xSegments.length === 1, xSegments.length)
    check('06-04 几何：段插值来自目录（linear）', xSegments[0]?.interp === 'linear', xSegments[0]?.interp)

    const hit = hitTestNodes(xNodes.nodes, 160, 30, 6)
    check('06-04 几何：命中测试取最近节点', hit?.time === 2, hit?.time)
    check('06-04 几何：远处不命中', hitTestNodes(xNodes.nodes, 400, 30, 6) === null)
    const boxed = nodesInRect(xNodes.nodes, { left: -10, top: 0, right: 100, bottom: 60 })
    check('06-04 几何：框选只选覆盖到的节点', boxed.length === 1 && boxed[0].time === 0, boxed.map((node) => node.time))

    const layout = layoutRows(
      [{ key: 'position', rows: [xRow] }],
      new Set(),
      new Set(),
    )
    check('06-04 布局：行中心 = 组头 + 半行高', layout.centers.get('position.x') === 24 + 13, layout.centers.get('position.x'))
    const collapsed = layoutRows([{ key: 'position', rows: [xRow] }], new Set(['position']), new Set())
    check('06-04 布局：折叠后不产生行中心', collapsed.centers.size === 0 && collapsed.totalHeight === 24, collapsed)

    // 虚拟化：视口外节点只给计数。
    const narrow = { ...viewport, width: 100 }
    const virtual = nodesOfRow({ row: xRow, viewport: narrow, timing, rowCenterY: 30, playhead: 0, selection: [] })
    check('06-04 虚拟化：视口外节点只计数不生成', virtual.nodes.length === 1 && virtual.hiddenCount === 1, virtual)
  }

  // ── 8. 缓动采样与烘焙 ───────────────────────────────────────────
  {
    const frames = [
      { time: 0, value: 0 },
      { time: 2, value: 100 },
    ]
    check('06-06 采样：无节点返回不可采样', sampleValue({ frames: [], interp: 'linear', time: 1 }).ok === false)
    const mid = sampleValue({ frames, interp: 'linear', time: 1 })
    check('06-06 采样：线性中点插值', mid.ok && mid.value === 50, mid)
    const atZero = sampleValue({ frames, interp: 'linear', time: 0 })
    check('06-06 采样：端点精确返回节点值', atZero.ok && atZero.value === 0, atZero)
    const afterLast = sampleValue({ frames, interp: 'linear', time: 9 })
    check('06-06 采样：末节点之后保持末值', afterLast.ok && afterLast.value === 100, afterLast)
    const stepped = sampleValue({ frames, interp: 'step', time: 1.9 })
    check('06-06 采样：step 取左侧节点值', stepped.ok && stepped.value === 0, stepped)

    const easing = {
      clipKey: 'c1',
      path: 'yaw',
      fromTime: 0,
      toTime: 2,
      mode: 'bezier' as const,
      out: { x: 0.42, y: 0 },
      in: { x: 0.58, y: 1 },
      revision: 1,
    }
    const eased = sampleValue({ frames, interp: 'linear', time: 1, easing })
    check('06-06 采样：贝塞尔中点仍是 50（对称把手）', eased.ok && Math.abs((eased.value as number) - 50) < 1e-6, eased)
    const easedEarly = sampleValue({ frames, interp: 'linear', time: 0.25, easing })
    check('06-06 采样：ease-in 早期慢于线性', easedEarly.ok && (easedEarly.value as number) < 12.5, easedEarly)
    const nonNumeric = sampleValue({
      frames: [{ time: 0, value: 'a' }, { time: 2, value: 'b' }],
      interp: 'linear',
      time: 1,
    })
    check('06-06 采样：非数值不做插值', nonNumeric.ok && nonNumeric.value === 'a', nonNumeric)

    check('06-06 段定位：t 在首节点之前返回 -1', segmentIndexAt(frames, -1) === -1)
    check('06-06 段定位：t=1 落在第 0 段', segmentIndexAt(frames, 1) === 0)
    check('06-06 段定位：t=2 落在末节点', segmentIndexAt(frames, 2) === 1)

    // 烘焙采样密度按秒推导（与缩放无关）：2 秒段 = round(2×4)+2 = 10，钳到 [8,20]。
    check('06-06 采样数：按秒推导且与缩放无关', bakeSampleCount(0, 2) === 10, bakeSampleCount(0, 2))
    check('06-06 采样数：短段钳到下限 8', bakeSampleCount(0, 0.1) === 8, bakeSampleCount(0, 0.1))
    check('06-06 采样数：长段钳到上限 20', bakeSampleCount(0, 100) === 20, bakeSampleCount(0, 100))
    check('06-06 采样数：零长段取下限', bakeSampleCount(2, 2) === 8, bakeSampleCount(2, 2))

    const baked = bakeSegment({ frames, interp: 'linear', fromTime: 0, toTime: 2 })
    check('06-06 烘焙：保留起止节点', baked[0].time === 0 && baked[baked.length - 1].time === 2)
    check('06-06 烘焙：总点数等于采样数', baked.length === 10, baked.length)
    check('06-06 烘焙：采样点按时间升序', baked.every((point, index) => index === 0 || point.time > baked[index - 1].time))
    check('06-06 烘焙：采样值与线性一致', Math.abs((baked[1].value as number) - (baked[1].time / 2) * 100) < 1e-9, baked[1])

    // 插值形态必须与运行时 `SampledProperty.Compiled.interpolateFloat` 同口径。
    const angleFrames = [{ time: 0, value: 170 }, { time: 2, value: -170 }]
    const angleMid = sampleValue({ frames: angleFrames, interp: 'angle', time: 1 })
    // 最短路径：170 → -170 走 -20°，中点应为 180（或 -180 归一后等价）。
    check('06-06 采样：angle 走最短路径', angleMid.ok
      && (Math.abs((angleMid.value as number) - 180) < 1e-6 || Math.abs((angleMid.value as number) + 180) < 1e-6), angleMid)

    const geoFrames = [{ time: 0, value: 1 }, { time: 2, value: 100 }]
    const geoMid = sampleValue({ frames: geoFrames, interp: 'geometric', time: 1 })
    // 几何插值：exp((log1 + log100)/2) = 10。
    check('06-06 采样：geometric 走几何平均', geoMid.ok && Math.abs((geoMid.value as number) - 10) < 1e-6, geoMid)
    const geoZero = sampleValue({
      frames: [{ time: 0, value: 0 }, { time: 2, value: 100 }],
      interp: 'geometric',
      time: 1,
    })
    check('06-06 采样：geometric 端点 ≤0 回落左值', geoZero.ok && geoZero.value === 0, geoZero)

    const stepAtEnd = sampleValue({ frames, interp: 'step', time: 2 })
    check('06-06 采样：step 到达端点取后一帧', stepAtEnd.ok && stepAtEnd.value === 100, stepAtEnd)

    // 范围过滤（object-model.md §3.4 第 1 步）：轴外帧不得污染轴内采样。
    const withOutOfRange = [
      { time: 0, value: 0 },
      { time: 9, value: 90 },
    ]
    const insideOnly = sampleValue({
      frames: withOutOfRange,
      interp: 'linear',
      time: 3,
      timing: { duration: 4, infinite: false },
    })
    check('06-06 采样：轴外帧不参与轴内插值', insideOnly.ok && insideOnly.value === 0, insideOnly)
    const withoutTiming = sampleValue({ frames: withOutOfRange, interp: 'linear', time: 3 })
    check('06-06 采样：省略 timing 时不做范围过滤（内部场景）',
      withoutTiming.ok && Math.abs((withoutTiming.value as number) - 30) < 1e-6, withoutTiming)

    check('06-06 范围：过滤后只剩范围内帧',
      framesInRange(withOutOfRange, { duration: 4, infinite: false }).length === 1,
      framesInRange(withOutOfRange, { duration: 4, infinite: false }))
    check('06-06 范围：无限片段只排除负时间',
      framesInRange([{ time: -1, value: 0 }, { time: 9, value: 1 }], { duration: -1, infinite: true }).length === 1)
    const singleFrame = sampleValue({
      frames: [{ time: 2, value: 7 }],
      interp: 'linear',
      time: 0,
      timing: { duration: 4, infinite: false },
    })
    check('06-06 采样：单帧整段恒值', singleFrame.ok && singleFrame.value === 7, singleFrame)
  }

  // ── 9. 值控件与目标解析 ─────────────────────────────────────────
  {
    const rows = buildPropertyRows({
      clipKey: 'c1',
      clip: {
        objects: {
          yaw: { value: 90 },
          yaw_lock: { value: null },
          'position.x': { keyframes: [{ time: 0, value: 1 }] },
          unknown_path: { value: 1 },
        },
      },
      trackType: 'CAMERA',
      catalog,
    })
    const byPath = new Map(rows.map((row) => [row.path, row]))

    check('06-03 控件：float → number', controlKindOf(byPath.get('yaw')!) === 'number', controlKindOf(byPath.get('yaw')!))
    check('06-03 控件：nullable_float → nullable-number', controlKindOf(byPath.get('yaw_lock')!) === 'nullable-number')
    check('06-03 控件：int → integer', controlKindOf(byPath.get('cam_breath_seed')!) === 'integer')
    check('06-03 控件：bool → boolean', controlKindOf(byPath.get('cam_breath_enabled')!) === 'boolean')
    check('06-03 控件：enum → enum', controlKindOf(byPath.get('position_mode')!) === 'enum')
    check('06-03 控件：struct → struct', controlKindOf(byPath.get('rgb_curve')!) === 'struct')
    check('06-03 控件：未知路径 → readonly', controlKindOf(byPath.get('unknown_path')!) === 'readonly')

    check('06-03 校验：合法值通过', validateValue(byPath.get('yaw')!, 45).ok === true)
    check('06-03 校验：类型不匹配拒绝', validateValue(byPath.get('yaw')!, '45').ok === false)
    const overlayRows = buildPropertyRows({ clipKey: 'c-ov', clip: { objects: {} }, trackType: 'OVERLAY', catalog })
    const opacityRow = overlayRows.find((row) => row.path === 'opacity')!
    check('06-03 校验：越界拒绝不夹取', validateValue(opacityRow, 2).ok === false
      && validateValue(opacityRow, 2).code === 'out_of_range', validateValue(opacityRow, 2))
    check('06-03 校验：枚举外拒绝', validateValue(byPath.get('position_mode')!, 'sideways').ok === false)
    check('06-03 校验：未知路径只读拒绝', validateValue(byPath.get('unknown_path')!, 1).code === 'readonly_unknown')
    check('06-03 校验：可空接受 null', validateValue(byPath.get('yaw_lock')!, null).ok === true)

    check('06-03 解析：数字文本转数字', parseTextInput('number', '12.5').value === 12.5)
    check('06-03 解析：非数字文本被拒绝', parseTextInput('number', 'abc').code === 'not_finite')
    check('06-03 解析：整数控件拒绝小数', parseTextInput('integer', '2.5').code === 'int_required')
    check('06-03 解析：可空空串写 null', parseTextInput('nullable-number', '').value === null)
    check('06-03 解析：结构 JSON 语法错误被拒', parseTextInput('struct', '{bad').code === 'struct_invalid_json')
    check('06-03 解析：引用空串被拒', parseTextInput('ref', '').code === 'ref_empty')

    const animatedRow = byPath.get('position.x')!
    const staticRow = byPath.get('yaw')!
    check('06-03 目标：属性面板未动画行 → 静态值', resolveTarget({
      panel: 'properties',
      row: staticRow,
      rowHasKeyframes: false,
      playhead: 0,
      playheadHitsNode: false,
    }).target?.kind === 'static')
    check('06-03 目标：属性面板已动画行 → 拒绝（在另一个面板）', resolveTarget({
      panel: 'properties',
      row: animatedRow,
      rowHasKeyframes: true,
      playhead: 0,
      playheadHitsNode: true,
    }).code === 'row_in_other_panel')
    check('06-03 目标：效果面板命中节点 → 改节点', resolveTarget({
      panel: 'effects',
      row: animatedRow,
      rowHasKeyframes: true,
      playhead: 0,
      playheadHitsNode: true,
    }).target?.kind === 'node')
    check('06-03 目标：效果面板未命中 → 待新增节点', resolveTarget({
      panel: 'effects',
      row: animatedRow,
      rowHasKeyframes: true,
      playhead: 3,
      playheadHitsNode: false,
    }).target?.kind === 'new-node')

    check('06-05 初值：采样值优先', seedForNewNode(staticRow, 42, 1).value === 42)
    check('06-05 初值：退回静态值', seedForNewNode(staticRow, undefined, 1).value === 90)
    check('06-05 初值：退回目录默认值', seedForNewNode(byPath.get('position.y')!, undefined, 1).value === 0)
    const noSeedRow = buildPropertyRows({ clipKey: 'c-ns', clip: { objects: {} }, trackType: 'AUDIO', catalog })
      .find((row) => row.path === 'sound')!
    check('06-05 初值：都没有时拒绝', seedForNewNode(noSeedRow, undefined, 1).code === 'default_missing', seedForNewNode(noSeedRow, undefined, 1))

    check('06-03 可动画：animated 允许', animatable(byPath.get('yaw')!.def) === true)
    check('06-03 可动画：value 模式拒绝', animatable(byPath.get('transition')!.def) === false)
    check('06-03 可动画：struct 拒绝', animatable(byPath.get('rgb_curve')!.def) === false)

    const axes = missingPositionAxes({
      path: 'position_space',
      time: 2,
      rows,
      baseOnly: false,
      space: 'world',
    })
    check('06-03 参考系：非零时刻切换缺三轴时报告缺失', axes.length === 3, axes)
    check('06-03 参考系：零时刻不算切换', missingPositionAxes({
      path: 'position_space',
      time: 0,
      rows,
      baseOnly: false,
      space: 'world',
    }).length === 0)
  }

  // ── 10. 作者态缓动存储 ──────────────────────────────────────────
  {
    const state: Record<string, unknown> = {}
    writeEasingMutator({
      path: 'yaw',
      fromTime: 0,
      toTime: 2,
      mode: 'bezier',
      out: { x: 0.4, y: 0 },
      in: { x: 0.6, y: 1 },
      revision: 3,
    })(state)
    const table = readEasingTable(state)
    const key = easingKey('yaw', 0, 2)
    check('06-06 存储：写入后可按键读回', table[key] !== undefined, Object.keys(table))
    check('06-06 存储：模式与修订号保留', table[key]?.mode === 'bezier' && table[key]?.revision === 3, table[key])

    removeEasingMutator('yaw', 0, 2)(state)
    check('06-06 存储：删除后键消失', readEasingTable(state)[key] === undefined)

    writeEasingMutator({ path: 'yaw', fromTime: 0, toTime: 2, mode: 'linear', out: { x: 0, y: 0 }, in: { x: 1, y: 1 }, revision: 1 })(state)
    writeEasingMutator({ path: 'yaw', fromTime: 2, toTime: 4, mode: 'linear', out: { x: 0, y: 0 }, in: { x: 1, y: 1 }, revision: 1 })(state)
    clearPathEasingMutator('yaw')(state)
    check('06-06 存储：清空属性后无残留', Object.keys(readEasingTable(state)).length === 0, readEasingTable(state))

    writeEasingMutator({ path: 'yaw', fromTime: 0, toTime: 2, mode: 'linear', out: { x: 0, y: 0 }, in: { x: 1, y: 1 }, revision: 1 })(state)
    pruneInvalidEasingsMutator([{ time: 0, value: 0 }, { time: 2, value: 1 }])(state)
    check('06-06 存储：段两端仍在时保留', Object.keys(readEasingTable(state)).length === 1, readEasingTable(state))
    pruneInvalidEasingsMutator([{ time: 0, value: 0 }, { time: 3, value: 1 }])(state)
    check('06-06 存储：段失效后清除', Object.keys(readEasingTable(state)).length === 0, readEasingTable(state))

    writeEasingMutator({ path: 'yaw', fromTime: 0, toTime: 2, mode: 'linear', out: { x: 0, y: 0 }, in: { x: 1, y: 1 }, revision: 1 })(state)
    writeEasingMutator({ path: 'pitch', fromTime: 0, toTime: 2, mode: 'linear', out: { x: 0, y: 0 }, in: { x: 1, y: 1 }, revision: 1 })(state)
    const summary = unbakedSummary({ c1: state })
    check('06-06 存储：未烘焙摘要列出两条路径', summary.length === 2, summary)
    check('06-06 存储：摘要按路径计数', summary.every((item) => item.segments === 1), summary)
  }

  // ── 11. 作者态写入进撤销栈且不写盘 ──────────────────────────────
  {
    const { store, clipKey } = openStore(catalog, cameraScript({ yaw: { value: 0 } }))
    const before = JSON.stringify(serializeDoc(store.doc as ScriptDoc))
    const depth = store.undoDepth()
    const result = store.commitClipAuthoring(clipKey, writeEasingMutator({
      path: 'yaw',
      fromTime: 0,
      toTime: 2,
      mode: 'bezier',
      out: { x: 0.4, y: 0 },
      in: { x: 0.6, y: 1 },
      revision: 1,
    }))
    check('06-06 作者态：写入成功', result.ok, result)
    check('06-06 作者态：进撤销栈', store.undoDepth() === depth + 1, store.undoDepth())
    check('06-06 作者态：不写盘（序列化不变）', JSON.stringify(serializeDoc(store.doc as ScriptDoc)) === before)
    check('06-06 作者态：可从 store 读回', Object.keys(readEasingTable(store.clipAuthoringOf(clipKey))).length === 1)
    check('06-06 作者态：撤销后消失', store.undo() && Object.keys(readEasingTable(store.clipAuthoringOf(clipKey))).length === 0)
    check('06-06 作者态：撤销后序列化仍不变', JSON.stringify(serializeDoc(store.doc as ScriptDoc)) === before)
  }

  // ── 12. 命令层新增成员 ──────────────────────────────────────────
  {
    const { store, clipKey } = openStore(catalog, cameraScript({ 'position.x': { value: 0 } }))
    // 注意：`commit` 失败会 `restore(snapshot)` 重新 parseDoc，片段对象被整体替换；
    // 因此这里每次现取句柄，不缓存跨 commit 的引用（与面板靠 revision 重取同源）。
    const currentClip = (): JsonObject => store.registry.handle(clipKey)!.clip
    const objects = (): JsonObject => currentClip().objects as JsonObject
    const framesOf = (path: string): JsonValue[] => {
      const property = objects()[path]
      return property !== undefined && typeof property === 'object' && !Array.isArray(property)
        ? ((property as JsonObject).keyframes as JsonValue[] | undefined) ?? []
        : []
    }

    // enableAnimation：无节点时按静态值建首帧。
    const enabled = store.commit({ kind: 'object.enableAnimation', clipKey, path: 'yaw', time: 1 })
    check('06-03 命令：enableAnimation 成功', enabled.ok, enabled)
    check('06-03 命令：enableAnimation 在播放头建一帧', framesOf('yaw').length === 1, framesOf('yaw'))
    check('06-03 命令：enableAnimation 初值取静态值', (framesOf('yaw')[0] as JsonObject).value === 0, framesOf('yaw')[0])

    // 同刻重复建帧被拒绝。
    const dup = store.commit({ kind: 'object.enableAnimation', clipKey, path: 'yaw', time: 1 })
    check('06-05 命令：同刻重复建帧被拒绝', !dup.ok, dup)

    // setKeyframeValue 只改命中节点。
    store.commit({ kind: 'object.addKeyframe', clipKey, path: 'yaw', time: 2, value: 5 })
    const setOne = store.commit({ kind: 'object.setKeyframeValue', clipKey, path: 'yaw', time: 1, value: 7 })
    check('06-05 命令：setKeyframeValue 成功', setOne.ok, setOne)
    check('06-05 命令：只改命中节点', (framesOf('yaw')[0] as JsonObject).value === 7 && (framesOf('yaw')[1] as JsonObject).value === 5, framesOf('yaw'))
    check('06-05 命令：不存在的节点被拒绝', !store.commit({ kind: 'object.setKeyframeValue', clipKey, path: 'yaw', time: 9, value: 1 }).ok)

    // moveKeyframes 批量原子提交。
    const moved = store.commit({
      kind: 'object.moveKeyframes',
      clipKey,
      moves: [{ path: 'yaw', from: 1, to: 3 }, { path: 'yaw', from: 2, to: 4 }],
    })
    check('06-05 命令：批量移动成功', moved.ok, moved)
    check('06-05 命令：批量移动后时间为 3 / 4', framesOf('yaw').map((frame) => (frame as JsonObject).time).join(',') === '3,4', framesOf('yaw'))
    const conflict = store.commit({
      kind: 'object.moveKeyframes',
      clipKey,
      moves: [{ path: 'yaw', from: 3, to: 9 }, { path: 'yaw', from: 4, to: 9 }],
    })
    check('06-05 命令：批量移动冲突整次拒绝', !conflict.ok, conflict)
    check('06-05 命令：拒绝后文档不变', framesOf('yaw').map((frame) => (frame as JsonObject).time).join(',') === '3,4', framesOf('yaw'))

    // removeKeyframes 批量删除。
    const removed = store.commit({
      kind: 'object.removeKeyframes',
      clipKey,
      targets: [{ path: 'yaw', time: 3 }],
    })
    check('06-05 命令：批量删除成功', removed.ok, removed)
    check('06-05 命令：删除后剩一帧', framesOf('yaw').length === 1, framesOf('yaw'))

    // 删到 0 帧允许（animated 空数组是合法静态形态）。
    const empty = store.commit({ kind: 'object.removeKeyframes', clipKey, targets: [{ path: 'yaw', time: 4 }] })
    check('06-05 命令：删空帧允许', empty.ok, empty)
    check('06-05 命令：空帧数组保留', framesOf('yaw').length === 0, framesOf('yaw'))

    // disableAnimation 保留最后值。
    store.commit({ kind: 'object.addKeyframe', clipKey, path: 'yaw', time: 1, value: 11 })
    store.commit({ kind: 'object.addKeyframe', clipKey, path: 'yaw', time: 2, value: 22 })
    const disabled = store.commit({ kind: 'object.disableAnimation', clipKey, path: 'yaw' })
    check('06-02 命令：disableAnimation 成功', disabled.ok, disabled)
    const yawObject = objects().yaw as JsonObject
    check('06-02 命令：关闭动画后帧为空', Array.isArray(yawObject.keyframes) && (yawObject.keyframes as JsonValue[]).length === 0)
    check('06-02 命令：关闭动画保留最后值', yawObject.value === 22, yawObject.value)

    // pasteKeyframes：类型匹配 + 偏移插入。
    store.commit({ kind: 'object.setValue', clipKey, path: 'pitch', value: 0 })
    const pasted = store.commit({
      kind: 'object.pasteKeyframes',
      clipKey,
      path: 'pitch',
      mode: 'merge',
      type: 'float',
      anchor: 1,
      points: [{ offset: 0, value: 10 }, { offset: 1, value: 20 }],
    })
    check('06-05 命令：粘贴成功', pasted.ok, pasted)
    check('06-05 命令：粘贴按偏移插入', framesOf('pitch').map((frame) => (frame as JsonObject).time).join(',') === '1,2', framesOf('pitch'))
    const badType = store.commit({
      kind: 'object.pasteKeyframes',
      clipKey,
      path: 'pitch',
      mode: 'merge',
      type: 'bool',
      anchor: 5,
      points: [{ offset: 0, value: true }],
    })
    check('06-05 命令：粘贴类型不匹配拒绝', !badType.ok, badType)
    const badTime = store.commit({
      kind: 'object.pasteKeyframes',
      clipKey,
      path: 'pitch',
      mode: 'merge',
      anchor: 0,
      points: [{ offset: -5, value: 1 }],
    })
    check('06-05 命令：粘贴负时间拒绝', !badTime.ok, badTime)

    // bakeEasing：保留区间外节点，区间内替换为采样点。
    store.commit({ kind: 'object.setKeyframes', clipKey, path: 'roll', keyframes: [
      { time: 0, value: 0 },
      { time: 2, value: 100 },
      { time: 6, value: 300 },
    ] })
    const baked = store.commit({
      kind: 'object.bakeEasing',
      clipKey,
      path: 'roll',
      fromTime: 0,
      toTime: 2,
      points: [{ time: 0, value: 0 }, { time: 1, value: 50 }, { time: 2, value: 100 }],
    })
    check('06-06 命令：烘焙成功', baked.ok, baked)
    const rollTimes = framesOf('roll').map((frame) => (frame as JsonObject).time)
    check('06-06 命令：烘焙插入采样点', rollTimes.join(',') === '0,1,2,6', rollTimes)
    check('06-06 命令：烘焙保留区间外节点', rollTimes.includes(6))

    // 事件叶子不能关闭动画、不能删空。
    const eventStore = openStore(catalog, {
      meta: { id: 'verify06e', name: 'Event', author: '' },
      timeline: {
        tracks: [{
          type: 'EVENT',
          clips: [{ start_time: 0, duration: 4, objects: { command: { keyframes: [{ time: 1, value: 'say hi' }] } } }],
        }],
      },
    })
    const eventKey = eventStore.clipKey
    check('06-07 命令：删除唯一事件记录被拒绝',
      !eventStore.store.commit({ kind: 'object.removeKeyframes', clipKey: eventKey, targets: [{ path: 'command', time: 1 }] }).ok)
    check('06-07 命令：事件叶子不能关闭动画',
      !eventStore.store.commit({ kind: 'object.disableAnimation', clipKey: eventKey, path: 'command' }).ok)
    check('06-07 命令：单条删除同样被拒绝',
      !eventStore.store.commit({ kind: 'object.removeKeyframe', clipKey: eventKey, path: 'command', time: 1 }).ok)
  }

  // ── 13. 选择域驱动面板切换（06-12 补充；检查器改版） ─────────────
  {
    check('06-12 切换：none → 右栏检查器（脚本参数）',
      targetPanelFor({ domain: 'none' })?.panelId === 'selection.properties', targetPanelFor({ domain: 'none' }))
    check('06-12 切换：track → 右栏检查器（轨道参数）',
      targetPanelFor({ domain: 'track', trackId: 'CAMERA#0' })?.panelId === 'selection.properties',
      targetPanelFor({ domain: 'track', trackId: 'CAMERA#0' }))
    check('06-12 切换：clip → 右栏检查器（片段属性）',
      targetPanelFor({ domain: 'clip', clipKey: 'c1' })?.panelId === 'selection.properties')
    check('06-12 切换：object → 右栏检查器（片段属性）',
      targetPanelFor({ domain: 'object', clipKey: 'c1', objectPath: 'yaw' })?.panelId === 'selection.properties')
    check('06-12 切换：keyframe → 右栏检查器（片段属性）',
      targetPanelFor({ domain: 'keyframe', clipKey: 'c1', objectPath: 'yaw', keyframeTime: 1 })?.panelId === 'selection.properties')
    check('06-12 切换：path / rule / binding 不切',
      targetPanelFor({ domain: 'path', pathId: 'p1' }) === null
      && targetPanelFor({ domain: 'rule', ruleId: 'r1' }) === null
      && targetPanelFor({ domain: 'binding', bindingId: 'b1' }) === null)
    check('06-12 切换：目标面板统一属于 core.selection-properties',
      targetPanelFor({ domain: 'none' })?.pluginId === 'core.selection-properties'
      && targetPanelFor({ domain: 'track', trackId: 'CAMERA#0' })?.pluginId === 'core.selection-properties'
      && targetPanelFor({ domain: 'clip', clipKey: 'c1' })?.pluginId === 'core.selection-properties')
  }

  // ── 14. 效果面板会话类型可用（形状自检） ─────────────────────────
  {
    const session: EffectPanelSession = {
      collapsed: new Set<string>(),
      search: '',
      onlyOutOfRange: false,
      columnRatio: 0.42,
      viewport: { ...DEFAULT_VIEWPORT },
      expanded: new Set<string>(),
      selectedNodes: [],
      selectedSegment: null,
    }
    check('06-01 会话：可构造且不引用文档', session.selectedNodes.length === 0 && session.columnRatio === 0.42)
    check('06-02 归属：hasKeyframeContent 对空帧为假', !hasKeyframeContent({
      clipKey: 'c',
      path: 'p',
      label: 'p',
      present: true,
      mode: 'animated',
      type: 'float',
      interp: 'linear',
      hasValue: false,
      keyframes: [],
      unknown: false,
      required: false,
      hasDefault: false,
      nullable: false,
      valueKind: 'static',
      groupKey: '',
      groupLabel: '',
    }))
  }

  // ── 15. 时间标尺拖动：本地即时 / latest-only / 终目标 ACK ─────────
  {
    const harness = await createScrubHarness(catalog)
    const { controller, transport } = harness
    try {
      const playhead = (): number => controller.session.value.playhead

      // 同一段同步手势：首帧立即发，中间目标只进队列，松手清掉中间节流项。
      controller.beginScrub(1.2)
      check('06-13 标尺：按下立即更新局部播放头', closeTo(playhead(), 1.2), playhead())
      check('06-13 标尺：首个定位请求已发出',
        transport.seeks.length === 1 && closeTo(transport.seeks[0] ?? -1, 1.2), transport.seeks)

      controller.updateScrub(1.6)
      controller.updateScrub(2)
      controller.updateScrub(2.4)
      check('06-13 标尺：拖动中局部播放头即时跟随', closeTo(playhead(), 2.4), playhead())

      controller.endScrub(2.8)
      check('06-13 标尺：松手立即显示终目标', closeTo(playhead(), 2.8), playhead())
      await settleScrub()
      check('06-13 标尺：前一请求在途时中间目标不逐个发出',
        transport.seeks.length === 1, transport.seeks)
      check('06-13 标尺：终目标等待前一 ACK 才发出',
        transport.seeks.length === 1, transport.seeks)

      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 标尺：前一 ACK 后只发最后目标',
        transport.seeks.length === 2 && closeTo(transport.seeks[1] ?? -1, 2.8), transport.seeks)
      check('06-13 标尺：最后目标在途等待 ACK',
        transport.pendingSeekCount() === 1, transport.pendingSeekCount())

      // seek ACK 只有 op/ok/reason，不含 time；播放起点必须来自最后一次请求的目标。
      const playsBefore = transport.plays.length
      controller.play()
      await settleScrub()
      check('06-13 播放：终目标 ACK 前不开始播放',
        transport.plays.length === playsBefore, transport.plays)

      transport.resolveNextSeek()
      await settleScrub()
      const startedAt = transport.plays[playsBefore]?.start
      check('06-13 播放：终目标 ACK 后从终目标时间开始播放',
        transport.plays.length === playsBefore + 1
        && (startedAt === undefined || closeTo(startedAt, 2.8)),
        transport.plays)
      check('06-13 标尺：最后目标实际完成（无在途请求）',
        transport.pendingSeekCount() === 0, transport.pendingSeekCount())

      transport.setPlayback({ time: 3, playing: true })
      await settleScrub()
      check('06-13 播放：最终 ACK 后正常播放状态可接管',
        closeTo(playhead(), 3) && controller.playing.value === true,
        { playhead: playhead(), playing: controller.playing.value })
    } finally {
      harness.dispose()
    }
  }

  // ── 16. 拖动期间迟到的旧播放状态：不回跳、也不自动续播 ──────────
  {
    const harness = await createScrubHarness(catalog)
    const { controller, transport } = harness
    try {
      controller.beginScrub(1.2)
      await settleScrub()
      check('06-13 旧状态：首个定位已发出', transport.seeks.length === 1, transport.seeks)
      controller.endScrub(2.6)
      await settleScrub()
      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 旧状态：终目标已发出并等待 ACK',
        transport.pendingSeekCount() === 1 && closeTo(transport.seeks.at(-1) ?? -1, 2.6),
        { seeks: transport.seeks, pending: transport.pendingSeekCount() })

      // 模组 seek 会先回推 paused，再回推更早的 playing；两者都可能在 ACK 前到达。
      transport.setPlayback({ time: 1, playing: false })
      transport.setPlayback({ time: 1, playing: true })
      await settleScrub()
      check('06-13 旧状态：ACK 前迟到 playing 不回跳播放头',
        closeTo(controller.session.value.playhead, 2.6) && controller.playing.value === false,
        { playhead: controller.session.value.playhead, playing: controller.playing.value })

      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 旧状态：终目标 ACK 后仍保持暂停',
        transport.plays.length === 0 && controller.playing.value === false,
        { plays: transport.plays, playing: controller.playing.value })
      check('06-13 旧状态：终目标 ACK 后播放头仍是终目标',
        closeTo(controller.session.value.playhead, 2.6), controller.session.value.playhead)
    } finally {
      harness.dispose()
    }
  }

  // 稀疏状态包之间只推进显示，收到暂停和定位时回到真实时间。
  {
    let now = 0
    let nextId = 0
    const frames = new Map<number, FrameRequestCallback>()
    const step = (elapsed: number) => {
      now += elapsed
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback(now)
    }
    const harness = await createScrubHarness(catalog, {
      frameClock: {
        now: () => now,
        request: (callback) => {
          frames.set(++nextId, callback)
          return nextId
        },
        cancel: (id) => { frames.delete(id) },
      },
    })
    const { controller, transport } = harness
    const display = () => controller.displayPlayhead.value
    try {
      transport.setPlayback({ time: 0, playing: true })
      step(200)
      check('播放头：两条状态之间只推进显示时间', closeTo(display(), 0.2)
        && closeTo(controller.session.value.playhead, 0))

      transport.setPlayback({ time: 0.3, playing: true })
      check('播放头：新时间包校准时不直接跳动', closeTo(display(), 0.2))
      step(100)
      check('播放头：逐帧向模组时间校准', display() > 0.3 && display() < 0.4)

      step(600)
      transport.setPlayback({ time: 0.3, playing: true })
      step(350)
      const frozen = display()
      step(100)
      check('播放头：没有新的播放时间就停止外推', frames.size === 0 && closeTo(display(), frozen))

      transport.setPlayback({ time: 1.5, playing: true })
      step(100)
      const beforePause = display()
      controller.pause()
      transport.setPlayback({ time: 1.6, playing: true })
      step(100)
      check('播放头：点击暂停停止推进，旧播放状态不能立即续播', closeTo(display(), beforePause))
      transport.setPlayback({ time: 1.62, playing: false })
      check('播放头：暂停位置以模组回报为准', closeTo(display(), 1.62) && frames.size === 0)

      transport.setPlayback({ time: 2, playing: true })
      step(100)
      transport.setPlayback({ time: 0.5, playing: true })
      check('播放头：模组播放位置回退时直接对齐', closeTo(display(), 0.5))
      controller.seek(4)
      step(100)
      check('播放头：手动定位取消动画并显示本地目标', closeTo(display(), 4) && frames.size === 0)
      await settleScrub()
      transport.resolveNextSeek()
      await settleScrub()
      transport.setPlayback({ time: 4, playing: true })
      step(100)
      check('播放头：定位期间的旧回执退出后可以继续推进', display() > 4 && frames.size === 1)
      transport.setConnected(false)
      step(100)
      check('播放头：断线后保持静止', closeTo(display(), 4) && frames.size === 0)
      transport.setConnected(true)
      transport.setPlayback({ time: 4.2, playing: true })
      check('播放头：重连后的新状态重新启动动画', frames.size === 1)
    } finally {
      harness.dispose()
      check('播放头：销毁时清理动画回调', frames.size === 0)
    }
  }

  // 编辑器权威时钟：ACK 后本地单调推进，模组回报不回写，有限终点自动 pause。
  {
    let now = 0
    let nextId = 0
    const frames = new Map<number, FrameRequestCallback>()
    const step = (elapsed: number) => {
      now += elapsed
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback(now)
    }
    const harness = await createScrubHarness(catalog, {
      useEditorClock: true,
      frameClock: {
        now: () => now,
        request: (callback) => {
          frames.set(++nextId, callback)
          return nextId
        },
        cancel: (id) => { frames.delete(id) },
      },
    })
    const { controller, service, transport, editorClock } = harness
    if (editorClock === null) {
      throw new Error('编辑器时钟夹具缺失')
    }
    try {
      editorClock.autoAckPlay = false
      const firstPlay = controller.playFromPreview(1)
      await settleScrub()
      check('06-13 编辑器时钟：playFromPreview 等待模组 ACK',
        editorClock.plays.length === 1
        && editorClock.plays[0] === 1
        && !controller.playing.value
        && transport.plays.length === 0,
        { plays: editorClock.plays, transportPlays: transport.plays })
      editorClock.resolveNextPlay()
      await firstPlay
      check('06-13 编辑器时钟：ACK 后从显式起点启动本地时钟',
        controller.playing.value && closeTo(controller.displayPlayhead.value, 1),
        { playing: controller.playing.value, display: controller.displayPlayhead.value })

      step(50)
      check('06-13 编辑器时钟：本地帧时钟推进显示与模组样本',
        closeTo(controller.displayPlayhead.value, 1.05)
        && editorClock.syncs.some((time) => closeTo(time, 1.05)),
        { display: controller.displayPlayhead.value, syncs: editorClock.syncs })

      transport.setPlayback({ time: 9, playing: true })
      step(16)
      check('06-13 编辑器时钟：playback.state 不回写本地头或 playing',
        controller.playing.value
        && closeTo(controller.displayPlayhead.value, 1.066)
        && closeTo(controller.session.value.playhead, 1),
        {
          playing: controller.playing.value,
          display: controller.displayPlayhead.value,
          committed: controller.session.value.playhead,
        })

      step(50)
      check('06-13 编辑器时钟：既有会话消费者按节流快照看到时间',
        closeTo(controller.displayPlayhead.value, 1.116)
        && closeTo(controller.session.value.playhead, 1.116),
        {
          display: controller.displayPlayhead.value,
          committed: controller.session.value.playhead,
        })

      const clipKey = service.clips()[0]?.clipKey
      const pausesBeforeRevision = editorClock.pauses.length
      const extended = clipKey === undefined
        ? { ok: false }
        : service.commit({ kind: 'clip.setDuration', clipKey, value: 6 })
      check('06-13 编辑器时钟：成功热修订不中断全片播放',
        extended.ok
        && controller.playing.value
        && editorClock.pauses.length === pausesBeforeRevision,
        { extended, playing: controller.playing.value, pauses: editorClock.pauses })

      step(5_000)
      check('06-13 编辑器时钟：全片播放跟随最新有限终点且提交精确终点',
        !controller.playing.value
        && closeTo(controller.displayPlayhead.value, 6)
        && closeTo(controller.session.value.playhead, 6)
        && closeTo(editorClock.pauses.at(-1) ?? -1, 6)
        && frames.size === 0,
        {
          playing: controller.playing.value,
          display: controller.displayPlayhead.value,
          pauses: editorClock.pauses,
        })

      editorClock.autoAckPlay = true
      await controller.playFromPreview(1.5, 2)
      step(600)
      check('06-13 编辑器时钟：显式范围按事件 / 预览上限停止',
        !controller.playing.value
        && closeTo(controller.displayPlayhead.value, 2)
        && closeTo(editorClock.pauses.at(-1) ?? -1, 2),
        { display: controller.displayPlayhead.value, pauses: editorClock.pauses })

      await controller.playFromPreview(1.5)
      step(250)
      controller.pause()
      check('06-13 编辑器时钟：手动暂停精确提交本地时间',
        !controller.playing.value
        && closeTo(controller.displayPlayhead.value, 1.75)
        && closeTo(controller.session.value.playhead, 1.75)
        && closeTo(editorClock.pauses.at(-1) ?? -1, 1.75)
        && frames.size === 0,
        {
          display: controller.displayPlayhead.value,
          committed: controller.session.value.playhead,
          pauses: editorClock.pauses,
        })

      controller.stop()
      check('06-13 编辑器时钟：暂停后停止也归零并通知预览',
        closeTo(controller.displayPlayhead.value, 0)
        && closeTo(editorClock.pauses.at(-1) ?? -1, 0),
        { display: controller.displayPlayhead.value, pauses: editorClock.pauses })

      await controller.playFromPreview(1)
      step(100)
      controller.stop()
      check('06-13 编辑器时钟：手动停止用 pause(0) 可靠收口',
        !controller.playing.value
        && closeTo(controller.session.value.playhead, 0)
        && closeTo(editorClock.pauses.at(-1) ?? -1, 0)
        && frames.size === 0,
        { committed: controller.session.value.playhead, pauses: editorClock.pauses })

      const playsBeforeEmpty = editorClock.plays.length
      await controller.playFromPreview(8)
      check('06-13 编辑器时钟：无有限内容直接停在显式起点并正常 resolve',
        !controller.playing.value
        && editorClock.plays.length === playsBeforeEmpty
        && closeTo(controller.session.value.playhead, 8),
        { plays: editorClock.plays, playhead: controller.session.value.playhead })

      editorClock.autoAckPlay = false
      const interrupted = controller.playFromPreview(0)
      await settleScrub()
      const pausesBeforeInterrupt = editorClock.pauses.length
      controller.interruptEditorPlayback()
      controller.interruptEditorPlayback()
      check('06-13 编辑器时钟：中断只撤销本地意图且重复调用无副作用',
        !controller.playing.value
        && editorClock.pauses.length === pausesBeforeInterrupt
        && frames.size === 0,
        { pauses: editorClock.pauses, frames: frames.size })
      editorClock.resolveNextPlay()
      await interrupted
      check('06-13 编辑器时钟：中断后的迟到 ACK 不重启本地播放',
        !controller.playing.value && frames.size === 0,
        { playing: controller.playing.value, frames: frames.size })
    } finally {
      harness.dispose()
      check('06-13 编辑器时钟：销毁清理本地帧回调', frames.size === 0)
    }
  }

  // ── 17. 离线时拖动仍更新本地显示 ─────────────────────────────────
  {
    const harness = await createScrubHarness(catalog, { connected: false })
    const { controller, transport } = harness
    try {
      controller.beginScrub(3.2)
      check('06-13 离线：按下仍即时更新局部播放头',
        closeTo(controller.session.value.playhead, 3.2), controller.session.value.playhead)
      controller.updateScrub(3.4)
      check('06-13 离线：拖动中局部播放头即时跟随',
        closeTo(controller.session.value.playhead, 3.4), controller.session.value.playhead)
      controller.endScrub(3.6)
      check('06-13 离线：松手显示终目标',
        closeTo(controller.session.value.playhead, 3.6), controller.session.value.playhead)
      await settleScrub()
      check('06-13 离线：无连接也保持终目标显示',
        closeTo(controller.session.value.playhead, 3.6), controller.session.value.playhead)
      check('06-13 离线：不开始播放', transport.plays.length === 0, transport.plays)
      while (transport.resolveNextSeek()) {
        // 清空可能存在的离线定位，避免影响后续断言。
      }
      await settleScrub()
      check('06-13 离线：清理在途请求后仍保持终目标',
        closeTo(controller.session.value.playhead, 3.6), controller.session.value.playhead)
    } finally {
      harness.dispose()
    }
  }

  // ── 18. 同时间定位：去重只限同一次拖动，不跨播放 / 新手势 ─────────
  {
    const harness = await createScrubHarness(catalog)
    const { controller, transport } = harness
    try {
      // 松手前 ACK：同一手势同目标不再补发。
      controller.beginScrub(4)
      await settleScrub()
      transport.resolveNextSeek()
      await settleScrub()
      controller.endScrub(4)
      await settleScrub()
      check('06-13 去重：松手前同目标 ACK 后不补发',
        transport.seeks.length === 1, transport.seeks)

      // 松手后 ACK：同一手势同目标同样只发一次。
      controller.beginScrub(2)
      controller.endScrub(2)
      await settleScrub()
      check('06-13 去重：松手后同目标 ACK 前只发一次',
        transport.seeks.length === 2 && closeTo(transport.seeks[1] ?? -1, 2), transport.seeks)
      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 去重：终目标 ACK 后不补发', transport.seeks.length === 2, transport.seeks)

      // 显式播放 / stop 之后，新的同时间离散定位仍需真实请求。
      const playsBefore = transport.plays.length
      controller.play()
      await settleScrub()
      check('06-13 去重：定位后显式播放从该目标开始',
        transport.plays.length === playsBefore + 1
        && closeTo(transport.plays[playsBefore]?.start ?? -1, 2), transport.plays)
      controller.stop()
      controller.seek(2)
      await settleScrub()
      check('06-13 去重：跨播放的同时间离散定位重新发送',
        transport.seeks.length === 3 && closeTo(transport.seeks[2] ?? -1, 2), transport.seeks)
      check('06-13 去重：新的同时间定位单在途',
        transport.pendingSeekCount() === 1, transport.pendingSeekCount())
      transport.resolveNextSeek()
      await settleScrub()

      // 同一手势已命中的终目标不补发；但新手势不能沿用这次去重。
      controller.beginScrub(3)
      await settleScrub()
      transport.resolveNextSeek()
      await settleScrub()
      controller.endScrub(3)
      await settleScrub()
      check('06-13 去重：同一手势已命中的终目标不补发',
        transport.seeks.length === 4, transport.seeks)
      controller.beginScrub(3)
      controller.endScrub(3)
      await settleScrub()
      check('06-13 去重：新拖动同目标不因上次命中被跳过',
        transport.seeks.length === 5 && closeTo(transport.seeks[4] ?? -1, 3), transport.seeks)
      transport.resolveNextSeek()
      await settleScrub()
    } finally {
      harness.dispose()
    }
  }

  // ── 19. 连接边界后的旧 move / up / ACK：不得改写本地与新拖动 ──────
  {
    const harness = await createScrubHarness(catalog)
    const { controller, transport } = harness
    try {
      controller.beginScrub(2)
      controller.updateScrub(2.4)
      await settleScrub()
      check('06-13 边界：边界前定位在途',
        transport.pendingSeekCount() === 1, transport.seeks)

      transport.setConnected(false)
      await settleScrub()
      const seeksAfterBoundary = transport.seeks.length
      controller.updateScrub(3)
      controller.endScrub(3.2)
      await settleScrub()
      check('06-13 边界：旧 move / up 不再定位',
        transport.seeks.length === seeksAfterBoundary, transport.seeks)
      check('06-13 边界：旧 move / up 不改播放头',
        closeTo(controller.session.value.playhead, 2.4), controller.session.value.playhead)

      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 边界：边界后的旧 ACK 不改播放头',
        closeTo(controller.session.value.playhead, 2.4), controller.session.value.playhead)

      transport.setConnected(true)
      await settleScrub()
      controller.beginScrub(1)
      controller.updateScrub(1.2)
      controller.endScrub(1.5)
      await settleScrub()
      check('06-13 边界：重连后的新手势正常首帧发送',
        closeTo(transport.seeks.at(-1) ?? -1, 1), transport.seeks)
      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 边界：新手势终目标在 ACK 后发出',
        closeTo(transport.seeks.at(-1) ?? -1, 1.5), transport.seeks)
      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 边界：新手势终目标生效且不自动播放',
        closeTo(controller.session.value.playhead, 1.5) && transport.plays.length === 0,
        { playhead: controller.session.value.playhead, plays: transport.plays })
    } finally {
      harness.dispose()
    }
  }

  // ── 20. 显式播放起点：旧语义 / 用户定位 / 预览范围 ────────────────
  {
    const harness = await createScrubHarness(catalog)
    const { controller, service, transport } = harness
    try {
      // 程序 setPlayhead 不算用户定位：普通播放仍从 0。
      service.setPlayhead(7.25)
      await settleScrub()
      controller.play()
      await settleScrub()
      check('06-13 播放：无用户定位时普通播放从 0 开始',
        transport.plays.length === 1 && closeTo(transport.plays[0]?.start ?? -1, 0), transport.plays)

      // 既有区间入口：无用户定位时预览范围决定起点 / 终点；A-B 仍归模组循环。
      controller.stop()
      controller.setPreviewRange({ start: 2, end: 8 })
      await settleScrub()
      controller.play()
      await settleScrub()
      check('06-13 播放：预览范围起点保留为播放起点',
        transport.plays.length === 2
        && closeTo(transport.plays[1]?.start ?? -1, 2)
        && closeTo(transport.plays[1]?.end ?? -1, 8), transport.plays)

      // 用户定位后显式 play 等最终 ACK，并从该目标开始；程序 playhead 不抢占。
      controller.stop()
      controller.seek(5)
      await settleScrub()
      service.setPlayhead(1)
      await settleScrub()
      const playsBefore = transport.plays.length
      controller.play()
      await settleScrub()
      check('06-13 播放：用户定位 ACK 前不开始播放',
        transport.plays.length === playsBefore, transport.plays)
      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 播放：ACK 后从用户确认的目标继续，不取程序 playhead',
        transport.plays.length === playsBefore + 1
        && closeTo(transport.plays[playsBefore]?.start ?? -1, 5), transport.plays)
    } finally {
      harness.dispose()
    }
  }

  // ── 21. 排队中的播放：新拖动后不得迟发（含旧 ACK） ────────────────
  {
    const harness = await createScrubHarness(catalog)
    const { controller, transport } = harness
    try {
      controller.seek(6)
      await settleScrub()
      controller.play()
      await settleScrub()
      const playsBefore = transport.plays.length
      controller.beginScrub(1)
      controller.endScrub(1.5)
      await settleScrub()
      transport.resolveNextSeek()
      await settleScrub()
      transport.resolveNextSeek()
      await settleScrub()
      check('06-13 播放：新拖动取消排队播放，旧 ACK 后不迟发',
        transport.plays.length === playsBefore, transport.plays)
      check('06-13 播放：取消后本地仍停在新终目标',
        closeTo(controller.session.value.playhead, 1.5), controller.session.value.playhead)
    } finally {
      harness.dispose()
    }
  }
}

main().then(() => {
  console.log(`summary ok=${ok} fail=${fail}`)
  if (fail > 0) {
    process.exitCode = 1
  }
}).catch((error: unknown) => {
  fail += 1
  console.log(`FAIL 06 自检执行异常：${format(error)}`)
  console.log(`summary ok=${ok} fail=${fail}`)
  process.exitCode = 1
})
