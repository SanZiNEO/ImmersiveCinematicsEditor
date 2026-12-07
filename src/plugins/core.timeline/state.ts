/**
 * `core.timeline` 的面板 / 命令共享控制器（05-09 / 05-10 / 05-11 / 05-12）。
 *
 * 唯一事实来源仍是 03 文档：
 * - 读：`DocumentService.view()/sessionView()/clipObjects()`；
 * - 写文档：`DocumentCommands.commit()`；
 * - 写会话：`DocumentService.setPlayhead/setPxPerSecond/...`；
 * - 选区：`DocumentCommands.select/selectMany`（与 03 的 `clipKeys` 同源）。
 *
 * 这里不复制几何算法，也不缓存跨 revision 的文档数据；`view` 只在 revision 变化时重取，
 * `session` 每次宿主 emit 都刷新（播放头 / 缩放 / 标记 / 轨道可见性）。
 */
import { computed, ref, shallowRef, type ComputedRef, type Ref, type ShallowRef } from 'vue'
import type { DocCommand } from '../../core/doc/commands.ts'
import { cloneJson } from '../../core/doc/json.ts'
import type { JsonObject, JsonValue } from '../../core/doc/types.ts'
import type { CatalogIndex } from '../../core/schema/index.ts'
import { documentSnapshot } from '../../features/paths/docAccess.ts'
import { pathsOfClip } from '../../features/paths/integrity.ts'
import type { AffectedPath } from '../../features/paths/integrity.ts'
import {
  clampPxPerSecond,
  computeDisplayRange,
  fitPxPerSecond,
  screenXToTime,
  snapTime,
  SNAP_THRESHOLD_PX,
  type DisplayRange,
  type SnapContext,
  type TimelineScale,
} from '../../core/timeline/geometry.ts'
import type { PanelContext, StatusApi } from '../../workbench/api/context.ts'
import type {
  ClipViewEntry,
  CommitOutcome,
  DocumentCommands,
  DocumentService,
  DocumentSummary,
  PreviewRange,
  ScriptView,
  SelectionSnapshot,
  SessionView,
  TrackSessionView,
  TrackViewEntry,
} from '../../workbench/api/documents.ts'
import type {
  EditorPlaybackDocument,
  EditorPlaybackState,
  EditorPreviewClockPort,
  EditorPreviewClockV2Port,
  PlaybackState,
  PreviewServicePort,
} from '../../workbench/api/preview.ts'
import type { SelectionServicePort } from '../../workbench/api/selection.ts'
import type { ServiceRegistry } from '../../workbench/api/services.ts'
import {
  CATALOG_SERVICE,
  CATALOG_SESSION_SERVICE,
  DOCUMENT_COMMANDS,
  DOCUMENT_SERVICE,
  PREVIEW_SERVICE,
  SELECTION_SERVICE,
  STATUS_SERVICE,
} from '../../workbench/api/tokens.ts'
import {
  BUILTIN_TRACK_TYPES,
  clipBodyEnd,
  findClip,
  findTrack,
  formatSeconds,
  isBuiltinTrackType,
  nextClipId,
  trackLabel,
  visibleClipKeys,
  type BuiltinTrackType,
  type TrackTypeOption,
} from './model.ts'
import { TimelineViewState } from './viewState.ts'
import { TimelineInteractionState } from './interactionState.ts'
import type { TimelineClipboardEntry, TimelineTool } from './interactionState.ts'
import {
  eventMarkers,
  eventRecords,
  markerDrag,
  SEEK_SEMANTICS,
  type EventRecordNode,
} from '../../features/behavior/events.ts'
import { requestFocus } from '../../features/behavior/focus.ts'
import { propertyRowsFor } from '../../features/effects/clipContext.ts'
import { moveRecordCommand } from '../../features/effects/eventRecords.ts'
import {
  canPreview,
  groupMarkers,
  previewStartOf,
  resolveMarkers,
  type EventMarkerGroup,
  type EventMarkerView,
} from './eventMarkers.ts'

// 06-12 拆分后，这两类状态的唯一定义在各自模块；这里 re-export 保持调用点不变。
export type { TimelineClipboardEntry, TimelineTool } from './interactionState.ts'
export { TimelineViewState } from './viewState.ts'
export { TimelineInteractionState } from './interactionState.ts'

/** 新建片段能力检查结果。 */
export interface AddClipCheck {
  ok: boolean
  reason?: string
}

/** 一次标记拖动的会话态（只改局部时间；松手提交一条命令或取消）。 */
interface MarkerDragSession {
  view: EventMarkerView
  pointerId: number
  pendingLocalTime: number | null
  invalidReason: string | null
  moved: boolean
}

const NO_SELECTION: SelectionSnapshot = {
  selection: { domain: 'none' },
  clipKeys: [],
  revision: 0,
}

const DEFAULT_TRACK_SESSION: TrackSessionView = { visible: true, locked: false, muted: false }

// 状态包短暂延迟时继续显示，长时间收不到新时间时停在最后估计的位置。
const PLAYHEAD_SAMPLE_TIMEOUT_MS = 1000
const EDITOR_CLOCK_SYNC_INTERVAL_MS = 1000 / 60
const EDITOR_CLOCK_SYNC_EPSILON_MS = 0.5
const EDITOR_SESSION_SNAPSHOT_INTERVAL_MS = 100

interface PlaybackFrameClock {
  now(): number
  request(callback: FrameRequestCallback): number
  cancel(id: number): void
}

interface EditorPlaybackSession {
  clock: EditorPreviewClockPort
  start: number
  startedAt: number
  end: number | null
  followsFiniteEnd: boolean
  lastSyncAt: number
  lastSnapshotAt: number
}

/** v2 一轮播放：范围在开播时固定，同文档成功 update 只推进 revision。 */
interface EditorV2Round {
  documentId: string
  revision: number
  playbackId: string
  epoch: number
  start: number
  end: number | null
}

/** v2 本地权威推进：只在成功 ACK 后建立；到固定末帧即结束，不再发 pause/seek/stop。 */
interface EditorV2Session {
  round: EditorV2Round
  /** ACK 确认的实际起始秒（续播时是服务端停住的位置）。 */
  origin: number
  startedAt: number
  lastSyncAt: number
  lastSnapshotAt: number
}

const browserPlaybackClock: PlaybackFrameClock | undefined = typeof requestAnimationFrame === 'function'
  ? {
      now: () => performance.now(),
      request: (callback) => requestAnimationFrame(callback),
      cancel: (id) => cancelAnimationFrame(id),
    }
  : undefined

/** 建一条默认会话快照（服务缺失 / 首次渲染前的占位，不是文档数据）。 */
function emptySession(): SessionView {
  return {
    playhead: 0,
    pxPerSecond: 80,
    markers: [],
    previewRange: null,
    trackView: {},
  }
}

/** 取字段目录里的默认值；没有可用默认值时用调用方给的固定值。 */
function defaultValueOf(
  catalog: CatalogIndex | undefined,
  type: string,
  path: string,
  fallback: JsonValue,
): JsonValue {
  const def = catalog?.objectDef(type, path)
  if (def !== undefined && def.hasDefault && def.default !== null && def.default !== undefined) {
    return def.default as JsonValue
  }
  return fallback
}

/** 目录没有可用缺省、但新建片段必须携带的安全初值。 */
const SAFE_CLIP_VALUES: Readonly<Record<BuiltinTrackType, Readonly<Record<string, JsonValue>>>> = {
  CAMERA: {},
  LETTERBOX: {},
  AUDIO: { source: 'minecraft' },
  EVENT: {},
  MOD_EVENT: {},
  OVERLAY: { opacity: 0 },
  ADJUST: {},
}

/** 新建片段只写渲染所需的最小值；其余路径优先读取字段目录默认值。 */
const TRACK_CLIP_DEFAULTS: Readonly<Record<BuiltinTrackType, ReadonlyArray<readonly [string, JsonValue]>>> = {
  CAMERA: [
    ['position_mode', 'relative'],
    ['position_space', 'world'],
    ['position.y', 0],
    ['yaw', 0],
    ['pitch', 0],
    ['roll', 0],
    ['fov', 70],
    ['zoom', 1],
    ['transition', 'cut'],
  ],
  LETTERBOX: [
    ['aspect_ratio', 2.35],
    ['opacity', 1],
  ],
  AUDIO: [
    ['sound', 'minecraft:ambient.cave'],
    ['source', 'file'],
    ['volume', 1],
  ],
  EVENT: [],
  MOD_EVENT: [],
  OVERLAY: [
    ['layer_type', 'fade'],
    ['opacity', 1],
  ],
  ADJUST: [['exposure', 0]],
}

/** 中间目标最小发送间隔（毫秒）；最终目标不受此节流。 */
const SEEK_INTERVAL_MS = 80
/** 视为「已在同一位置」的时间阈值（秒）。 */
const SEEK_SAME_EPSILON = 1e-6

interface PreviewSeekHooks {
  /** 物理发送一次（串行，一次一个在途）。 */
  send(time: number): Promise<void>
  /** 当前连接是否可发；断线时定位只本地生效。 */
  available(): boolean
  /** 失败可见；同一失败连续段只报一次。 */
  failed(reason: string): void
  /** 无手势 / 无在途 / 无待发：恢复服务端播放态同步。 */
  idle(): void
}

/**
 * 预览定位队列（05-12）。
 *
 * 模组 `editor.seek` 自带「暂停 + 定位 + 补帧」，ACK 在 `playback.state` 之后、
 * 为可靠消息；因此这里用 ACK 作为状态接管边界：在最终 ACK 前屏蔽旧播放态。
 * 中间目标 latest-only 且限频；最终目标不节流、不被旧 ACK 吞掉。
 * 同一连接内已有物理请求在途时，换拖动 / 换文档只卸掉逻辑尾项，不并发发送。
 */
class PreviewSeekFlow {
  private readonly hooks: PreviewSeekHooks
  /** 逻辑代际：文档 / 连接变化后旧回调只释放物理闸门，不写状态。 */
  private generation = 0
  /** 意图代际：新手势 / 离散定位 / 取消会换代；同一次拖动的 end 不换代。 */
  private intent = 0
  private gesture = false
  private desired: number | null = null
  private finalTarget: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastDispatchAt = 0
  /** 服务端最近一次成功 ACK 的物理位置（仅用于中间目标去重）。 */
  private lastSent: number | null = null
  /** 本意图内成功 ACK 的目标：只允许它省掉同一次拖动的重复最终定位。 */
  private deliveredTarget: number | null = null
  /** 新拖动首帧在旧闸门释放后仍应立即发送。 */
  private headUrgent = false
  /** 最近一段连续失败（供显式播放前恢复）。 */
  private failed = false
  private failureReported = false
  private inFlight = false
  private inFlightToken = 0
  private waiters: Array<(delivered: boolean) => void> = []
  private wasActive = false

  constructor(hooks: PreviewSeekHooks) {
    this.hooks = hooks
  }

  /** 是否有手势 / 在途 / 待发：期间屏蔽旧播放态的播放头与 playing 回写。 */
  get busy(): boolean {
    return this.gesture || this.inFlight || this.desired !== null
      || this.finalTarget !== null || this.timer !== null
  }

  /** 开始拖动播放头：立即给首帧目标；后续中间目标限频。 */
  begin(time: number): void {
    this.supersedeIntent()
    this.gesture = true
    this.failureReported = false
    this.desired = time
    this.headUrgent = true
    this.pump(true)
  }

  /** 拖动中：只保留最新中间目标。 */
  update(time: number): void {
    if (!this.gesture) {
      // 没有 begin 的运动按一次新的最终定位处理，避免丢最后位置。
      void this.requestFinal(time, true)
      return
    }
    this.schedule(time)
  }

  /**
   * 松手 / 离散 seek：最终目标立即排队，等 ACK。
   * `continueGesture` 仅由同一次拖动的 end 传入；其余定位一律换代去重。
   */
  finish(time: number, continueGesture = false): Promise<boolean> {
    return this.requestFinal(time, !(continueGesture && this.gesture))
  }

  /** 取消拖动：卸掉尾项与计时器，保留最后本地位置；在途请求继续占闸门。 */
  cancel(): void {
    this.supersedeIntent()
    this.gesture = false
    this.syncIdle()
  }

  /**
   * 连接 / 文档边界：旧逻辑结果（含等待者）全部失效。
   * `unlocked`（断线）立即释放物理闸门；同连接则等旧请求 settle 后再发新目标。
   */
  reset(unlocked: boolean): void {
    this.generation += 1
    this.supersedeIntent()
    this.gesture = false
    this.lastSent = null
    this.lastDispatchAt = 0
    this.failed = false
    this.failureReported = false
    if (unlocked) {
      this.inFlight = false
      this.inFlightToken += 1
    }
    // 调用方自己决定边界后的状态同步，这里不触发 idle 回调。
    this.wasActive = this.inFlight
  }

  /** 显式播放前：若上次最终定位失败，用当前本地位置重试一次再继续。 */
  recover(time: number): Promise<boolean> | null {
    if (!this.failed) {
      return null
    }
    this.failureReported = false
    return this.requestFinal(time, true)
  }

  /** 等当前最终定位 ACK；空闲时返回 null。 */
  whenSettled(): Promise<boolean> | null {
    if (!this.busy) {
      return null
    }
    return new Promise<boolean>((resolve) => {
      this.waiters.push(resolve)
    })
  }

  private requestFinal(time: number, newIntent: boolean): Promise<boolean> {
    if (newIntent) {
      this.supersedeIntent()
    } else {
      this.clearTail()
    }
    this.gesture = false
    if (!this.inFlight && this.desired === null && this.same(this.deliveredTarget, time)) {
      // 同一次拖动中该目标已成功 ACK：最终定位不必重复发送。
      this.failed = false
      this.failureReported = false
      this.syncIdle()
      return Promise.resolve(true)
    }
    this.finalTarget = time
    this.desired = time
    const delivered = new Promise<boolean>((resolve) => {
      this.waiters.push(resolve)
    })
    this.pump()
    return delivered
  }

  private schedule(time: number): void {
    this.desired = time
    this.pump()
  }

  private pump(urgentOverride?: boolean): void {
    if (this.inFlight || this.desired === null) {
      this.syncIdle()
      return
    }
    const urgent = urgentOverride ?? (this.finalTarget !== null || this.headUrgent)
    if (this.timer !== null) {
      if (!urgent) {
        this.syncIdle()
        return
      }
      this.clearTimer()
    }
    if (!urgent) {
      const wait = SEEK_INTERVAL_MS - (Date.now() - this.lastDispatchAt)
      if (wait > 0) {
        this.setTimer(wait)
        this.syncIdle()
        return
      }
    }
    this.dispatch()
  }

  private dispatch(): void {
    if (this.inFlight) {
      return
    }
    const time = this.desired
    if (time === null) {
      this.syncIdle()
      return
    }
    this.desired = null
    this.headUrgent = false
    this.clearTimer()
    if (this.finalTarget === null && this.same(this.lastSent, time)) {
      // 中间目标已在服务端：不重复发。
      this.syncIdle()
      return
    }
    if (!this.hooks.available()) {
      // 断线：只保留本地位置；最终目标视为本地完成，不排队、不报错。
      if (this.finalTarget !== null) {
        this.finalTarget = null
        this.failed = false
        this.failureReported = false
        this.resolveWaiters(true)
      }
      this.syncIdle()
      return
    }
    this.lastDispatchAt = Date.now()
    this.inFlight = true
    const token = ++this.inFlightToken
    const generation = this.generation
    const intent = this.intent
    this.hooks.send(time).then(
      () => this.settle(token, generation, intent, time, null),
      (error: unknown) => this.settle(token, generation, intent, time, error),
    )
    this.syncIdle()
  }

  private settle(
    token: number,
    generation: number,
    intent: number,
    time: number,
    error: unknown,
  ): void {
    if (token !== this.inFlightToken) {
      return
    }
    this.inFlight = false
    if (generation === this.generation && intent === this.intent) {
      if (error !== null) {
        this.failed = true
        if (this.hooks.available() && !this.failureReported) {
          this.failureReported = true
          this.hooks.failed(errorText(error))
        }
        // 最终目标且没有更新的尾项：明确失败，不无限重试。
        if (this.finalTarget !== null && this.desired === null) {
          this.finalTarget = null
          this.resolveWaiters(false)
        }
      } else {
        this.lastSent = time
        this.deliveredTarget = time
        this.failed = false
        this.failureReported = false
        if (this.desired !== null && this.same(this.desired, time)) {
          this.desired = null
        }
        if (this.finalTarget !== null && this.desired === null
          && this.same(this.finalTarget, time)) {
          this.finalTarget = null
          this.resolveWaiters(true)
        }
      }
    }
    // 旧代际 / 旧意图只释放物理闸门；若新意图已排了目标，接着发。
    this.pump()
    this.syncIdle()
  }

  /** 换代：旧 ACK / reject 不再写去重、成功或失败状态，只释放物理闸门。 */
  private supersedeIntent(): void {
    this.intent += 1
    this.deliveredTarget = null
    this.clearTail()
    this.resolveWaiters(false)
  }

  /** 卸掉尾项但保留本次拖动已交付的目标与等待者（同手势 end 共用 ACK）。 */
  private clearTail(): void {
    this.desired = null
    this.finalTarget = null
    this.headUrgent = false
    this.clearTimer()
  }

  private resolveWaiters(delivered: boolean): void {
    const waiters = this.waiters.splice(0)
    for (const resolve of waiters) {
      resolve(delivered)
    }
  }

  private syncIdle(): void {
    const active = this.busy
    if (this.wasActive && !active) {
      this.wasActive = false
      this.resolveWaiters(true)
      this.hooks.idle()
    } else if (active) {
      this.wasActive = true
    }
  }

  private same(value: number | null, time: number): boolean {
    return value !== null && Math.abs(value - time) <= SEEK_SAME_EPSILON
  }

  private setTimer(delay: number): void {
    if (this.timer !== null) {
      return
    }
    this.timer = setTimeout(() => {
      this.timer = null
      this.pump()
    }, Math.max(0, delay))
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}

/** 失败原因尽量可读；不把异常对象直接塞给通知。 */
function errorText(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message
  }
  if (typeof error === 'string' && error.length > 0) {
    return error
  }
  return '未知原因'
}

/** 播放态值相等（transport 每次返回新对象）。 */
function samePlayback(a: PlaybackState, b: PlaybackState): boolean {
  return a.playing === b.playing && Math.abs(a.time - b.time) <= SEEK_SAME_EPSILON
}

/** 控制器依赖（激活时注入；面板 / 命令共用同一实例）。 */
export class TimelineController {
  private readonly commands: DocumentCommands
  private readonly documents: DocumentService
  private readonly selectionService: SelectionServicePort | undefined
  private readonly preview: PreviewServicePort | undefined
  private readonly status: StatusApi | undefined
  private readonly catalog: CatalogIndex | undefined
  private readonly frameClock: PlaybackFrameClock | undefined
  private readonly unsubscribers: Array<() => void> = []
  private disposed = false
  private lastRevision = Number.NaN
  /** 活动目录发布信号：让 `addTrackOptions` 这类目录派生 computed 重新求值。 */
  private readonly catalogRevision = ref(0)

  /** 当前文档只读视图（revision 变化才重取）。 */
  readonly view: ShallowRef<ScriptView | null>
  /** 会话快照（每次 emit 重新读）。 */
  readonly session: ShallowRef<SessionView>
  /** 03 共享选区快照。 */
  readonly selection: ShallowRef<SelectionSnapshot>

  /** 选择工具 / 刀片工具。 */
  readonly tool: Ref<TimelineTool>
  /** 吸附开关（会话级）。 */
  readonly snapEnabled: Ref<boolean>
  /** 会话剪贴板（不写系统剪贴板、不写文件）。 */
  readonly clipboard: ShallowRef<readonly TimelineClipboardEntry[]>

  /** 07-05 §四：删除被路径引用片段前的待确认计划（非空时暂停提交）。 */
  readonly pendingDelete = ref<{
    affected: AffectedPath[]
    command: unknown
    clipboard: readonly TimelineClipboardEntry[] | null
  } | null>(null)

  /** 轨道区横向滚动（像素）；只属于主轴视图。 */
  readonly scrollLeft: Ref<number>
  /** 轨道区可视宽度（像素）。 */
  readonly viewportWidth: Ref<number>
  /** 面板高度（像素；<240 切紧凑档）。 */
  readonly panelHeight: Ref<number>
  /** 当前活动轨道（工具栏「新建片段」的目标）。 */
  readonly activeTrackId: Ref<string | null>

  /** 事件标记层开关（会话态：不进文档 / 撤销 / localStorage）。 */
  readonly markersVisible: Ref<boolean> = ref(true)
  /** 当前选中记录身份键（面板会话态，不写主选择）。 */
  readonly selectedRefKey: Ref<string | null> = ref(null)
  /** 已展开的聚合分组键（会话态）。 */
  readonly expandedGroups: Ref<Set<string>> = ref(new Set())
  /** 标记拖动态（会话态；松手提交一次命令或取消）。 */
  readonly markerDragState: Ref<MarkerDragSession | null> = ref(null)

  /** 视图状态（06-12 拆分：滚动 / 尺寸 / 紧凑档）。 */
  private readonly viewState = new TimelineViewState()
  /** 交互状态（06-12 拆分：工具 / 吸附 / 活动轨 / 剪贴板）。 */
  private readonly interaction = new TimelineInteractionState()

  /** 预览播放状态（只读；时间仍以服务端 playback 为准）。 */
  readonly playing: Ref<boolean> = ref(false)
  readonly previewConnected: Ref<boolean> = ref(false)
  private readonly animatedPlayhead = ref<number | null>(null)
  readonly displayPlayhead = computed(() => this.animatedPlayhead.value ?? this.session.value.playhead)
  private playbackSample: { time: number; receivedAt: number } | null = null
  private playheadFrame: number | undefined
  private playheadFrameAt = 0
  private playbackPauseUntil: number | null = null
  private editorPlayback: EditorPlaybackSession | null = null
  private pendingEditorClock: EditorPreviewClockPort | null = null
  private editorPlaybackToken = 0

  /** v2：最近一次成功确认的文档身份（由 ready 回执 / 成功快照推进）。 */
  private v2Context: { documentId: string; revision: number } | null = null
  /** v2：当前轮次（含自然结束后的最后身份，供 stop 收口）。 */
  private v2Round: EditorV2Round | null = null
  private v2State: EditorPlaybackState['state'] = 'idle'
  private v2Session: EditorV2Session | null = null
  /** 意图代际：pause / stop / seek / 文档或连接边界会撤销尚未落地的开播计时。 */
  private v2Intent = 0
  /**
   * 文档 / 连接边界代际：入队、flush 后、收到 ACK 后都须与捕获值一致。
   *
   * 意图（`v2Intent`）只描述用户最新操作，边界描述文档与连接本身；旧文档 /
   * 旧连接的迟到回执按边界丢弃，同一边界内的迟到 ACK 仍保留轮次身份供收口。
   */
  private v2Boundary = 0
  /** 离散 v2 命令单一队列（与边界绑定；reset 换新尾巴释放新边界任务）。 */
  private v2Queue: Promise<void> = Promise.resolve()
  private v2QueueBoundary = 0
  /** 当前订阅的 v2 端口（握手前为 `null`，不缓存空端口）。 */
  private v2SubscribedPort: EditorPreviewClockV2Port | null = null
  private unsubscribeV2: (() => void) | null = null
  private v2PlaybackIdSeq = 0
  private v2PendingPlay: Promise<void> | null = null
  private readonly v2Available: Ref<boolean> = ref(false)

  /** 预览定位队列（本地即时更新 + 单在途 + 最终 ACK 边界）。 */
  private readonly seekFlow: PreviewSeekFlow
  private scrubbing = false
  /** 用户定位（seek / scrub）后待显式播放的目标；程序 setPlayhead 不写入。 */
  private playTarget: number | null = null
  private playQueued = false
  /** 显式播放等待 ACK 的代际：pause / stop / 边界变化后旧闸门不得再 play。 */
  private playGateToken = 0
  /** ACK 边界时的播放态快照：只让值发生变化（=ACK 之后的新通知）接管 UI。 */
  private playbackHold: PlaybackState | null = null
  /** 文档身份（路径 / meta.id）：变化时旧定位与旧回写失效。 */
  private lastDocPath: string | null | undefined = undefined
  private lastDocId: string | null | undefined = undefined

  private fittedDocId: string | null = null

  constructor(services: ServiceRegistry, frameClock = browserPlaybackClock) {
    const documents = services.get(DOCUMENT_SERVICE)
    const commands = services.get(DOCUMENT_COMMANDS)
    if (documents === undefined || commands === undefined) {
      throw new Error('core.timeline 需要文档服务与文档命令面')
    }
    this.documents = documents
    this.commands = commands
    this.selectionService = services.get(SELECTION_SERVICE)
    this.preview = services.get(PREVIEW_SERVICE)
    this.catalog = services.get(CATALOG_SERVICE)
    this.status = services.get(STATUS_SERVICE)
    this.frameClock = frameClock

    this.seekFlow = new PreviewSeekFlow({
      // v2 有独立轮次身份：定位直接走 v2 队列，避免退回旧 editor.seek 形状。
      send: (time) => this.v2Port() !== null
        ? this.v2SendSeek(time)
        : this.documents.seekPreview(time),
      available: () => this.preview !== undefined && this.preview.connected(),
      failed: (reason) => this.notify(`跳转失败：${reason}`, 'warning'),
      idle: () => {
        if (this.disposed) {
          return
        }
        // ACK 是接管边界，但 ACK 之前的 playback.state 可能已积存在 transport
        // 缓存里（这次 seek 的 state 也可能被丢）；只记录快照，不主动应用到 UI。
        // 之后只有缓存值变化（= ACK 之后的新通知）才允许接管。
        this.scrubbing = false
        this.playbackHold = this.preview?.playback() ?? null
      },
    })

    this.view = shallowRef<ScriptView | null>(documents.view())
    this.session = shallowRef<SessionView>(documents.sessionView())
    this.selection = shallowRef<SelectionSnapshot>(
      this.selectionService?.snapshot() ?? NO_SELECTION,
    )
    this.tool = this.interaction.tool
    this.snapEnabled = this.interaction.snapEnabled
    this.clipboard = this.interaction.clipboard
    this.activeTrackId = this.interaction.activeTrackId
    this.scrollLeft = this.viewState.scrollLeft
    this.viewportWidth = this.viewState.viewportWidth
    this.panelHeight = this.viewState.panelHeight

    this.unsubscribers.push(documents.subscribe((summary) => this.applySummary(summary)))
    const catalogSession = services.get(CATALOG_SESSION_SERVICE)
    if (catalogSession !== undefined) {
      this.unsubscribers.push(catalogSession.subscribe(() => {
        this.catalogRevision.value += 1
      }))
    }
    if (this.selectionService !== undefined) {
      this.unsubscribers.push(
        this.selectionService.subscribe((snapshot) => {
          this.selection.value = snapshot
        }),
      )
    }
    if (this.preview !== undefined) {
      this.unsubscribers.push(this.preview.subscribe(() => this.syncPlayback()))
      this.ensureV2Subscription()
      this.syncPlayback()
    }
    this.applySummary(documents.summary())
  }

  // ── 生命周期 ─────────────────────────────────────────────────

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.scrubbing = false
    this.leaveEditorPlayback(null)
    this.v2ResetBoundary(null)
    this.unsubscribeV2?.()
    this.unsubscribeV2 = null
    this.v2SubscribedPort = null
    this.v2Available.value = false
    this.resetPlaybackDisplay()
    this.cancelPendingPlay()
    // 销毁：等待中的播放 / 旧定位结果全部作废，物理闸门立即释放。
    this.seekFlow.reset(true)
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      unsubscribe()
    }
  }

  // ── 派生只读状态 ─────────────────────────────────────────────

  readonly hasDocument: ComputedRef<boolean> = computed(() => this.view.value !== null)

  readonly tracks: ComputedRef<readonly TrackViewEntry[]> = computed(
    () => this.view.value?.tracks ?? [],
  )

  readonly clipKeys: ComputedRef<readonly string[]> = computed(() => this.selection.value.clipKeys)

  readonly primaryClipKey: ComputedRef<string | undefined> = computed(() => {
    const selection = this.selection.value.selection
    return selection.domain === 'clip' ? selection.clipKey : undefined
  })

  readonly pxPerSecond: ComputedRef<number> = computed(() =>
    clampPxPerSecond(this.session.value.pxPerSecond),
  )

  readonly scale: ComputedRef<TimelineScale> = computed(() => ({
    pxPerSecond: this.pxPerSecond.value,
    scrollLeft: this.scrollLeft.value,
    viewportWidth: Math.max(1, this.viewportWidth.value),
  }))

  readonly displayRange: ComputedRef<DisplayRange> = computed(() => {
    const clips: Array<{ start: number; duration: number; loop?: boolean; loopCount?: number }> = []
    for (const track of this.tracks.value) {
      for (const clip of track.clips) {
        clips.push({
          start: clip.start,
          duration: clip.duration,
          loop: clip.loop,
          ...(clip.loopCount === undefined ? {} : { loopCount: clip.loopCount }),
        })
      }
    }
    return computeDisplayRange({
      clips,
      viewportWidth: Math.max(1, this.viewportWidth.value),
      pxPerSecond: this.pxPerSecond.value,
      macroInfinite: this.view.value?.infinite ?? false,
      scrollLeft: this.scrollLeft.value,
    })
  })

  readonly contentWidth: ComputedRef<number> = computed(() =>
    Math.max(this.displayRange.value.end * this.pxPerSecond.value, this.viewportWidth.value),
  )

  readonly compact: ComputedRef<boolean> = computed(() => this.viewState.compact.value)

  readonly visibleTracks: ComputedRef<readonly TrackViewEntry[]> = computed(() =>
    this.tracks.value.filter((track) => this.trackState(track.trackId).visible),
  )

  readonly activeTrack: ComputedRef<TrackViewEntry | undefined> = computed(() => {
    const id = this.activeTrackId.value
    if (id !== null) {
      const found = this.tracks.value.find((track) => track.trackId === id)
      if (found !== undefined) {
        return found
      }
    }
    return this.visibleTracks.value[0]
  })

  readonly canPlay: ComputedRef<boolean> = computed(
    () =>
      this.preview !== undefined &&
      this.previewConnected.value &&
      (this.v2Available.value || typeof this.preview.play === 'function'),
  )

  readonly transportReason: ComputedRef<string | undefined> = computed(() => {
    if (this.preview === undefined) {
      return '未连接播放端'
    }
    if (!this.previewConnected.value) {
      return '未连接播放端'
    }
    if (!this.v2Available.value && typeof this.preview.play !== 'function') {
      return '播放端不支持 transport'
    }
    return undefined
  })

  readonly addTrackOptions: ComputedRef<readonly TrackTypeOption[]> = computed(() => {
    void this.catalogRevision.value
    const options: TrackTypeOption[] = []
    const letterboxExists = this.tracks.value.some((track) => track.type === 'LETTERBOX')
    for (const type of BUILTIN_TRACK_TYPES) {
      const disabled = type === 'LETTERBOX' && letterboxExists
      options.push({
        type,
        label: trackLabel(type, true),
        disabled,
        ...(disabled ? { reason: '遮幅轨道已存在（最多一条）' } : {}),
      })
    }
    const extras = new Set<string>()
    const catalog = this.catalog
    if (catalog !== undefined) {
      for (const entry of catalog.search({ segment: 'tracks' })) {
        const scope = entry.scope[0]
        if (scope !== undefined && scope.length > 0) {
          extras.add(scope)
        }
      }
    }
    for (const track of this.tracks.value) {
      extras.add(track.type)
    }
    for (const type of [...extras].sort()) {
      if (isBuiltinTrackType(type)) {
        continue
      }
      const known = catalog?.track(type) !== undefined
      options.push({ type, label: trackLabel(type, known), disabled: false })
    }
    return options
  })

  readonly selectionInfo: ComputedRef<string> = computed(() => {
    const keys = this.clipKeys.value
    if (keys.length === 0) {
      return '未选择'
    }
    const primary = this.primaryClipKey.value
    const found = primary === undefined ? undefined : findClip(this.view.value, primary)
    const primaryLabel = found?.clip.label ?? '未命名片段'
    return `已选 ${keys.length} 个片段 · 主选 ${primaryLabel}`
  })

  /** 主选 / 多选是否全部落在未锁定轨道。 */
  readonly selectionLocked: ComputedRef<boolean> = computed(() => {
    for (const key of this.clipKeys.value) {
      const found = findClip(this.view.value, key)
      if (found !== undefined && this.trackState(found.track.trackId).locked) {
        return true
      }
    }
    return false
  })

  readonly canAddClipToActive: ComputedRef<AddClipCheck> = computed(() => {
    const track = this.activeTrack.value
    if (track === undefined) {
      return { ok: false, reason: '先添加轨道' }
    }
    if (this.trackState(track.trackId).locked) {
      return { ok: false, reason: '轨道已锁定，不能新建片段' }
    }
    return this.canCreateClip(track.type)
  })

  readonly canPaste: ComputedRef<boolean> = computed(
    () => this.hasDocument.value && this.clipboard.value.length > 0,
  )

  // ── 事件标记层（11-14：标记是派生视图，不存盘） ──────────────

  private readonly rootSnapshot: ComputedRef<JsonObject | null> = computed(() =>
    this.documents.root(),
  )

  /** 全脚本事件记录（只读；身份 / 校验来自 `features/behavior/events.ts`）。 */
  readonly eventNodes: ComputedRef<readonly EventRecordNode[]> = computed(() => {
    const root = this.rootSnapshot.value
    return root === null ? [] : eventRecords(root)
  })

  /** 标记对齐到活片段几何后的可渲染视图。 */
  readonly markerViews: ComputedRef<readonly EventMarkerView[]> = computed(() => {
    const root = this.rootSnapshot.value
    if (root === null) {
      return []
    }
    return resolveMarkers(eventMarkers(root), root, this.view.value, this.documents.clips())
  })

  /** 聚合分组（同轨同位置合并；展开 / 收起是会话态）。 */
  readonly markerGroups: ComputedRef<readonly EventMarkerGroup[]> = computed(() =>
    groupMarkers(this.markerViews.value),
  )

  /** 取不到活片段起点 / 时长的记录：不画横坐标，只进无起点提示区。 */
  readonly unpositionedMarkers: ComputedRef<readonly EventMarkerView[]> = computed(() =>
    this.markerViews.value.filter((view) => !view.positioned),
  )

  readonly markerCount: ComputedRef<number> = computed(
    () => this.markerViews.value.length,
  )

  /** seek / 触发语义常量表（面板图例只读展示，不模拟运行时）。 */
  readonly seekSemantics = SEEK_SEMANTICS

  // ── 会话 / 视图读取 ──────────────────────────────────────────

  /** `trackId` → 会话状态；缺失时用默认可见/未锁定/未静音。 */
  trackState(trackId: string): TrackSessionView {
    return this.session.value.trackView[trackId] ?? DEFAULT_TRACK_SESSION
  }

  /** 第三方轨道是否已在字段目录登记（显示名用）。 */
  trackKnown(type: string): boolean {
    return isBuiltinTrackType(type) || this.catalog?.track(type) !== undefined
  }

  /** 显示名（未知第三方显示「未知轨道（type）」）。 */
  trackName(track: TrackViewEntry): string {
    const named = track.name.trim()
    if (named.length > 0) {
      return named
    }
    return trackLabel(track.type, this.trackKnown(track.type))
  }

  /** 活动轨道 / 任意轨道上的片段。 */
  clipOf(clipKey: string): { track: TrackViewEntry; clip: ClipViewEntry } | undefined {
    return findClip(this.view.value, clipKey)
  }

  // ── 会话写入 ─────────────────────────────────────────────────

  setScrollLeft(value: number): void {
    this.viewState.setScrollLeft(value)
  }

  setViewportWidth(value: number): void {
    this.viewState.setViewportWidth(value)
  }

  setPanelHeight(value: number): void {
    this.viewState.setPanelHeight(value)
  }

  setActiveTrack(trackId: string): void {
    this.interaction.setActiveTrack(trackId)
  }

  setTool(tool: TimelineTool): void {
    this.interaction.setTool(tool)
  }

  toggleBlade(): void {
    this.interaction.toggleBlade()
  }

  toggleSnap(): void {
    this.interaction.toggleSnap()
  }

  /**
   * 用户离散定位（键盘、时间输入、标记点击）：本地立即移动，并走同一
   * 单在途队列；程序 / 播放态回写只走 `documents.setPlayhead`，不经过这里。
   */
  seek(time: number): void {
    const target = this.clampSeekTime(time)
    if (target === null) {
      return
    }
    this.v2NoteIntent()
    this.interruptEditorPlayback()
    this.cancelPendingPlay()
    this.scrubbing = false
    this.playing.value = false
    this.resetPlaybackDisplay()
    this.documents.setPlayhead(target)
    this.playTarget = target
    void this.seekFlow.finish(target)
  }

  /** 开始拖动播放头：本地立即跟手，服务端首帧目标立即排队。 */
  beginScrub(time: number): void {
    if (this.disposed) {
      return
    }
    const target = this.clampSeekTime(time)
    if (target === null) {
      return
    }
    // 新拖动取消排队中的显式播放，避免 ACK 后在拖动中迟发。
    this.v2NoteIntent()
    this.interruptEditorPlayback()
    this.cancelPendingPlay()
    this.scrubbing = true
    this.playing.value = false
    this.resetPlaybackDisplay()
    this.documents.setPlayhead(target)
    this.playTarget = target
    this.seekFlow.begin(target)
  }

  /** 拖动中：本地每帧更新，在线只保最新中间目标且限频。 */
  updateScrub(time: number): void {
    if (this.disposed || !this.scrubbing) {
      return
    }
    const target = this.clampSeekTime(time)
    if (target === null) {
      return
    }
    this.documents.setPlayhead(target)
    this.playTarget = target
    this.seekFlow.update(target)
  }

  /** 松手：本地停在最终位置；最终目标不节流，ACK 前不接管旧播放态。 */
  endScrub(time: number): void {
    if (this.disposed || !this.scrubbing) {
      return
    }
    const target = this.clampSeekTime(time)
    if (target !== null) {
      this.documents.setPlayhead(target)
    }
    const final = target ?? this.session.value.playhead
    this.scrubbing = false
    this.playTarget = final
    void this.seekFlow.finish(final, true)
  }

  /** 取消拖动（Escape / pointercancel / 卸载）：保留最后本地位置，不恢复自动播放。 */
  cancelScrub(): void {
    if (this.disposed) {
      return
    }
    this.scrubbing = false
    this.cancelPendingPlay()
    this.seekFlow.cancel()
  }

  private clampSeekTime(time: number): number | null {
    if (!Number.isFinite(time)) {
      return null
    }
    return Math.max(0, time)
  }

  // ── 事件标记层交互（11-14） ──────────────────────────────────

  /** 标记层开关：只隐藏 / 显示，不删记录（会话态）。 */
  toggleMarkersVisible(): void {
    this.markersVisible.value = !this.markersVisible.value
  }

  /** 记录是否被选中（面板会话态，不进主选择）。 */
  isMarkerSelected(refKey: string): boolean {
    return this.selectedRefKey.value === refKey
  }

  /**
   * 单击标记：只选中记录并经行为定位通道交给行为页抽屉；
   * 不 seek、不播放、不改主选择之外的任何状态。
   */
  selectMarker(view: EventMarkerView): void {
    this.selectedRefKey.value = view.refKey
    requestFocus({
      target: view.ref,
      surface: 'behavior-drawer',
      origin: 'core.timeline.main',
    })
  }

  /** 双击 / 「定位到事件」：seek 到标记全局时间，不自动播放；该时刻记录本身不触发。 */
  seekToMarker(view: EventMarkerView): void {
    this.seek(view.globalTime)
  }

  /**
   * 「预览此事件」：seek 到标记之前一小段再播放；时间为 0 或取不到几何的记录不可预览。
   * 越界 / 不可预览时就地提示，不静默夹取。
   */
  previewMarker(view: EventMarkerView): void {
    if (!view.positioned) {
      this.notify('该记录所属片段无起点，无法预览事件', 'warning')
      return
    }
    if (!canPreview(view)) {
      this.notify('时间为 0 的记录无法通过 seek 预览，只能在新实例或首次推进时触发', 'warning')
      return
    }
    if (!this.canPlay.value) {
      this.notify(this.transportReason.value ?? '未连接播放端', 'warning')
      return
    }
    const start = previewStartOf(view)
    const end = view.infinite || view.duration <= 0
      ? this.displayRange.value.end
      : Math.max(start, view.start + view.duration)
    const preview = this.preview
    if (preview === undefined) {
      return
    }
    this.v2NoteIntent()
    this.interruptEditorPlayback()
    this.scrubbing = false
    this.playing.value = false
    this.resetPlaybackDisplay()
    this.cancelPendingPlay()
    const token = this.playGateToken
    void this.seekFlow.finish(start).then((delivered) => {
      if (token !== this.playGateToken || !delivered || this.disposed || !preview.connected()) {
        return
      }
      this.startRangeWhenSynced(preview, start, end)
    })
  }

  /** 展开 / 收起聚合分组（会话态）。 */
  toggleGroup(groupKey: string): void {
    const next = new Set(this.expandedGroups.value)
    if (next.has(groupKey)) {
      next.delete(groupKey)
    } else {
      next.add(groupKey)
    }
    this.expandedGroups.value = next
  }

  isGroupExpanded(groupKey: string): boolean {
    return this.expandedGroups.value.has(groupKey)
  }

  /** 开始拖动标记（只改局部时间；几何跟随片段，不拖动片段本身）。 */
  beginMarkerDrag(view: EventMarkerView, pointerId: number): void {
    // 静态 value 记录没有关键帧，只有定位语义：保留点击 / 定位，不进入拖动会话。
    if (view.static) {
      return
    }
    if (!view.attached) {
      this.notify('该片段不在主轴轨道上，不能拖动标记', 'warning')
      return
    }
    this.markerDragState.value = {
      view,
      pointerId,
      pendingLocalTime: null,
      invalidReason: null,
      moved: false,
    }
  }

  /** 拖动中：按全局时间换算局部时间，只做判定不落盘。 */
  moveMarkerDrag(globalTime: number): void {
    const session = this.markerDragState.value
    if (session === null) {
      return
    }
    const root = this.rootSnapshot.value
    if (root === null) {
      return
    }
    const targetLocalTime = globalTime - session.view.start
    const result = markerDrag({ ref: session.view.ref, root, targetLocalTime })
    session.moved = true
    if (result.ok) {
      session.pendingLocalTime = result.localTime
      session.invalidReason = null
    } else {
      session.pendingLocalTime = null
      session.invalidReason = result.reason
    }
  }

  /** 松手：合法则走记录级命令一次拖动一条；越界 / 冲突不落盘并提示。 */
  commitMarkerDrag(): void {
    const session = this.markerDragState.value
    this.markerDragState.value = null
    if (session === null) {
      return
    }
    const { view } = session
    if (!session.moved || session.pendingLocalTime === null) {
      if (session.invalidReason !== null) {
        this.notify(`拖动被拒绝：${session.invalidReason}`, 'warning')
      }
      return
    }
    const to = session.pendingLocalTime
    if (Math.abs(to - view.localTime) <= 1e-6) {
      return
    }
    const objects = this.documents.clipObjects(view.registryKey)
    if (objects === null || this.catalog === undefined) {
      this.notify('片段对象不可用，不能移动记录', 'error')
      return
    }
    const rows = propertyRowsFor({
      clipKey: view.registryKey,
      trackType: view.trackType,
      objects,
      catalog: this.catalog,
      panel: 'effects',
    })
    const row = rows.find((item) => item.path === view.objectPath)
    if (row === undefined) {
      this.notify('事件行不存在，不能移动记录', 'error')
      return
    }
    const edit = moveRecordCommand({
      clipKey: view.registryKey,
      row,
      from: view.localTime,
      to,
    })
    if (!edit.ok) {
      this.notify(`拖动被拒绝：${edit.message}`, 'warning')
      return
    }
    this.commit(edit.command)
  }

  /** 取消拖动：不落盘。 */
  cancelMarkerDrag(): void {
    this.markerDragState.value = null
  }

  setPreviewRange(range: PreviewRange | null): void {
    this.documents.setPreviewRange(range)
  }

  addMarkerAtPlayhead(): void {
    this.documents.addMarker(this.displayPlayhead.value)
  }

  /** 在指定时间添加标记（标尺右键用）。 */
  addMarkerAt(time: number): void {
    if (!Number.isFinite(time) || time < 0) {
      return
    }
    this.documents.addMarker(time)
  }

  /** 拖动标记：会话内删除旧点 + 添加新点，不写文档、不进撤销。 */
  moveMarker(from: number, to: number): void {
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < 0) {
      return
    }
    this.documents.removeMarker(from)
    this.documents.addMarker(to)
  }

  removeMarkerNear(time: number): void {
    const markers = this.session.value.markers
    const threshold = SNAP_THRESHOLD_PX / Math.max(1, this.pxPerSecond.value)
    let nearest: number | undefined
    for (const marker of markers) {
      const distance = Math.abs(marker - time)
      if (distance > threshold) {
        continue
      }
      if (nearest === undefined || distance < Math.abs(nearest - time)) {
        nearest = marker
      }
    }
    if (nearest === undefined) {
      this.notify('附近没有标记', 'info')
      return
    }
    this.documents.removeMarker(nearest)
  }

  clearMarkers(): void {
    this.documents.clearMarkers()
  }

  setTrackView(trackId: string, patch: Partial<TrackSessionView>): void {
    this.documents.setTrackView(trackId, patch)
  }

  toggleTrackVisible(trackId: string): void {
    this.documents.setTrackView(trackId, { visible: !this.trackState(trackId).visible })
  }

  toggleTrackLocked(trackId: string): void {
    this.documents.setTrackView(trackId, { locked: !this.trackState(trackId).locked })
  }

  toggleTrackMuted(trackId: string): void {
    this.documents.setTrackView(trackId, { muted: !this.trackState(trackId).muted })
  }

  // ── 选择 ─────────────────────────────────────────────────────

  /** 替换选择 / Ctrl 切换 / Shift 区间；`order` 为可见片段顺序。 */
  selectClip(clipKey: string, mode: 'replace' | 'toggle' | 'range', order?: readonly string[]): void {
    if (mode === 'replace') {
      this.commands.selectMany([clipKey])
      return
    }
    const current = this.selection.value.clipKeys
    if (mode === 'toggle') {
      if (current.includes(clipKey)) {
        this.commands.selectMany(current.filter((key) => key !== clipKey))
      } else {
        this.commands.selectMany([clipKey, ...current])
      }
      return
    }
    const keys = order ?? visibleClipKeys(this.view.value, (trackId) => this.trackState(trackId).visible)
    const anchor = this.primaryClipKey.value
    const anchorKey = anchor !== undefined && keys.includes(anchor) ? anchor : clipKey
    const anchorIndex = keys.indexOf(anchorKey)
    const targetIndex = keys.indexOf(clipKey)
    if (anchorIndex < 0 || targetIndex < 0) {
      this.commands.selectMany([clipKey])
      return
    }
    const from = Math.min(anchorIndex, targetIndex)
    const to = Math.max(anchorIndex, targetIndex)
    const range = keys.slice(from, to + 1)
    this.commands.selectMany([clipKey, ...range.filter((key) => key !== clipKey)])
  }

  selectClips(clipKeys: readonly string[], primary?: string): void {
    if (clipKeys.length === 0) {
      this.commands.selectMany([])
      return
    }
    if (primary === undefined || !clipKeys.includes(primary)) {
      this.commands.selectMany(clipKeys)
      return
    }
    this.commands.selectMany([primary, ...clipKeys.filter((key) => key !== primary)])
  }

  clearSelection(): void {
    this.commands.selectMany([])
  }

  // ── 吸附上下文 ───────────────────────────────────────────────

  /** 构造吸附上下文；`excludeClipKeys` 用于拖动/裁切时排除被操作片段的自身边界。 */
  snapContext(excludeClipKeys: readonly string[] = []): SnapContext {
    const excluded = new Set(excludeClipKeys)
    const edges: number[] = []
    for (const track of this.tracks.value) {
      for (const clip of track.clips) {
        if (excluded.has(clip.clipKey) || clip.infinite || clip.duration < 0) {
          continue
        }
        edges.push(clip.start, clipBodyEnd(clip))
      }
    }
    const preview = this.session.value.previewRange
    return {
      enabled: this.snapEnabled.value,
      thresholdPx: SNAP_THRESHOLD_PX,
      playhead: this.displayPlayhead.value,
      clipEdges: edges,
      markers: [...this.session.value.markers],
      loopStart: this.view.value?.loopStart ?? null,
      loopEnd: this.view.value?.loopEnd ?? null,
      previewStart: preview?.start ?? null,
      previewEnd: preview?.end ?? null,
      gridInterval: 0.5,
      pxPerSecond: this.pxPerSecond.value,
    }
  }

  /** 只对时间值吸附（标尺 / 裁切用）。 */
  snap(time: number, excludeClipKeys: readonly string[] = [], altKey = false): number {
    const context = this.snapContext(excludeClipKeys)
    if (altKey) {
      context.altKey = true
    }
    return snapTime(time, context)
  }

  // ── 轨道命令 ─────────────────────────────────────────────────

  addTrack(type: string): CommitOutcome {
    const outcome = this.commit({ kind: 'timeline.addTrack', type })
    return outcome
  }

  removeTrack(trackId: string): CommitOutcome {
    const track = findTrack(this.view.value, trackId)
    if (track === undefined) {
      return this.fail('轨道不存在')
    }
    if (track.clips.length > 0) {
      return this.fail('只能删除空轨道（先删除或移动片段）')
    }
    return this.commit({ kind: 'timeline.removeTrack', trackId })
  }

  reorderTrack(trackId: string, toIndex: number): CommitOutcome {
    return this.commit({ kind: 'timeline.reorderTracks', trackId, toIndex })
  }

  renameTrack(trackId: string, name: string): CommitOutcome {
    return this.commit({ kind: 'timeline.renameTrack', trackId, name })
  }

  // ── 片段命令 ─────────────────────────────────────────────────

  /** 新建片段能力：内置七轨有确定性默认片段，扩展轨保留原片段复制入口。 */
  canCreateClip(type: string): AddClipCheck {
    if (!isBuiltinTrackType(type)) {
      return { ok: false, reason: `未知扩展轨道 ${type} 没有本地默认片段，请复制已有片段` }
    }
    return { ok: true }
  }

  /** 在指定轨道新建片段；`atTime` 省略时追加到该轨最后一个片段末端。 */
  addClip(trackId: string, atTime?: number): CommitOutcome {
    const track = findTrack(this.view.value, trackId)
    if (track === undefined) {
      return this.fail('轨道不存在')
    }
    if (this.trackState(track.trackId).locked) {
      return this.fail('轨道已锁定，不能新建片段')
    }
    const check = this.canCreateClip(track.type)
    if (!check.ok) {
      return this.fail(check.reason ?? '不能新建片段')
    }
    const start = atTime !== undefined && Number.isFinite(atTime)
      ? Math.max(0, atTime)
      : this.appendTime(track)
    const existing = new Set<string>()
    for (const entry of this.tracks.value) {
      for (const clip of entry.clips) {
        if (clip.clipId !== undefined) {
          existing.add(clip.clipId)
        }
      }
    }
    const id = nextClipId(existing)
    const clip = this.buildMinimalClip(track.type, start, id)
    const outcome = this.commit({ kind: 'clip.add', trackIndex: track.index, clip })
    if (!outcome.ok) {
      return outcome
    }
    this.setActiveTrack(track.trackId)
    const fresh = this.view.value
    if (fresh !== null) {
      for (const entry of fresh.tracks) {
        const created = entry.clips.find((candidate) => candidate.clipId === id)
        if (created !== undefined) {
          this.commands.selectMany([created.clipKey])
          break
        }
      }
    }
    return outcome
  }

  moveClips(clipKeys: readonly string[], deltaSeconds: number, targetTrackId?: string): CommitOutcome {
    if (clipKeys.length === 0) {
      return this.fail('没有选中片段')
    }
    if (this.selectionLocked.value) {
      return this.fail('轨道已锁定，不能移动片段')
    }
    return this.commit({
      kind: 'timeline.moveClips',
      clipKeys: [...clipKeys],
      deltaSeconds,
      ...(targetTrackId === undefined ? {} : { targetTrackId }),
    })
  }

  trimClip(clipKey: string, edge: 'left' | 'right', newTime: number): CommitOutcome {
    const found = this.clipOf(clipKey)
    if (found === undefined) {
      return this.fail('片段不存在')
    }
    if (this.trackState(found.track.trackId).locked) {
      return this.fail('轨道已锁定，不能裁切片段')
    }
    if (edge === 'right' && (found.clip.infinite || found.clip.duration < 0)) {
      return this.fail('无限片段不能右裁切')
    }
    return this.commit({ kind: 'timeline.trimClip', clipKey, edge, newTime })
  }

  splitClip(clipKey: string, splitTime: number): CommitOutcome {
    const found = this.clipOf(clipKey)
    if (found === undefined) {
      return this.fail('片段不存在')
    }
    if (this.trackState(found.track.trackId).locked) {
      return this.fail('轨道已锁定，不能分割片段')
    }
    const clip = found.clip
    if (clip.infinite || clip.duration < 0) {
      return this.fail('无限片段不能分割')
    }
    const start = clip.start
    const end = clip.start + clip.duration
    if (!(splitTime > start + 0.01 && splitTime < end - 0.01)) {
      return this.fail('分割点必须距片段端点至少 0.01s')
    }
    const outcome = this.commit({ kind: 'timeline.splitClip', clipKey, splitTime })
    if (!outcome.ok) {
      return outcome
    }
    const fresh = this.view.value
    if (fresh !== null) {
      const track = fresh.tracks.find((entry) => entry.trackId === found.track.trackId)
      const right = track?.clips.find(
        (candidate) => Math.abs(candidate.start - splitTime) < 0.001 && candidate.duration > 0,
      )
      if (right !== undefined) {
        this.commands.selectMany([right.clipKey])
      }
    }
    return outcome
  }

  splitSelectionAtPlayhead(): CommitOutcome {
    const primary = this.primaryClipKey.value
    if (primary === undefined) {
      return this.fail('没有选中片段')
    }
    return this.splitClip(primary, this.displayPlayhead.value)
  }

  deleteSelection(ripple = false): CommitOutcome {
    const keys = this.selection.value.clipKeys
    if (keys.length === 0) {
      return this.fail('没有选中片段')
    }
    if (this.selectionLocked.value) {
      return this.fail('轨道已锁定，不能删除片段')
    }
    if (ripple) {
      for (const key of keys) {
        const found = this.clipOf(key)
        if (found !== undefined && (found.clip.infinite || found.clip.duration < 0)) {
          return this.fail('无限片段不能波纹删除')
        }
      }
    }
    const affected = this.inspectDeletion(keys)
    if (affected.length > 0) {
      this.pendingDelete.value = {
        affected,
        command: this.deletionCommand(keys, ripple, affected),
        clipboard: null,
      }
      return this.fail(`片段被 ${affected.length} 条路径引用，需要确认后删除`)
    }
    return this.commit(
      ripple ? { kind: 'timeline.rippleDelete', clipKeys: [...keys] } : { kind: 'timeline.deleteClips', clipKeys: [...keys] },
    )
  }

  /** 07-05 §四：删除前扫描选中片段被哪些路径引用（按路径 id 去重）。 */
  private inspectDeletion(keys: readonly string[]): AffectedPath[] {
    const doc = documentSnapshot(this.documents, this.catalog)
    if (doc === null) {
      return []
    }
    const affected: AffectedPath[] = []
    for (const key of keys) {
      const clipId = this.clipOf(key)?.clip.clipId
      if (clipId === undefined || clipId === '') {
        continue
      }
      for (const item of pathsOfClip(doc, clipId)) {
        if (!affected.some((existing) => existing.id === item.id)) {
          affected.push(item)
        }
      }
    }
    return affected
  }

  /** 合成「删路径 + 删片段」的一次 compound（一次撤销全回退）。 */
  private deletionCommand(
    keys: readonly string[],
    ripple: boolean,
    affected: readonly AffectedPath[],
  ): DocCommand {
    const ids = [...new Set(affected.map((item) => item.id))]
    const removal: DocCommand | null = ids.length === 0
      ? null
      : { kind: 'path.writeBatch', removeIds: ids, entries: [] }
    const deleteCommand: DocCommand = ripple
      ? { kind: 'timeline.rippleDelete', clipKeys: [...keys] }
      : { kind: 'timeline.deleteClips', clipKeys: [...keys] }
    if (removal === null) {
      return deleteCommand
    }
    // 先删路径再删片段：片段删除预检看不到路径引用；其余引用仍由命令层如实拦下。
    return { kind: 'compound', commands: [removal, deleteCommand] }
  }

  /** 作者确认：删除受影响路径并继续（片段与路径同一次 compound）。 */
  confirmDelete(): void {
    const pending = this.pendingDelete.value
    if (pending === null) {
      return
    }
    this.pendingDelete.value = null
    const outcome = this.commit(pending.command as DocCommand)
    if (outcome.ok && pending.clipboard !== null) {
      this.clipboard.value = pending.clipboard
    }
  }

  /** 作者取消：片段与路径都不改。 */
  cancelDelete(): void {
    this.pendingDelete.value = null
    this.notify('已取消（路径与片段都没有改动）', 'info')
  }

  toggleLoopSelection(): CommitOutcome {
    const keys = this.selection.value.clipKeys
    if (keys.length === 0) {
      return this.fail('没有选中片段')
    }
    if (this.selectionLocked.value) {
      return this.fail('轨道已锁定，不能切换循环')
    }
    const first = this.clipOf(keys[0])
    if (first === undefined) {
      return this.fail('片段不存在')
    }
    if (!first.clip.loop && (first.clip.infinite || first.clip.duration < 0)) {
      return this.fail('无限片段不能开启循环')
    }
    return this.commit({ kind: 'timeline.toggleLoop', clipKeys: [...keys] })
  }

  compactSelection(): CommitOutcome {
    const keys = this.selection.value.clipKeys
    if (keys.length === 0) {
      return this.fail('没有选中片段')
    }
    if (this.selectionLocked.value) {
      return this.fail('轨道已锁定，不能顺排片段')
    }
    for (const key of keys) {
      const found = this.clipOf(key)
      if (found !== undefined && (found.clip.infinite || found.clip.duration < 0)) {
        return this.fail('无限片段不能参与顺排')
      }
    }
    return this.commit({ kind: 'timeline.compactSelection', clipKeys: [...keys] })
  }

  // ── 剪贴板 ───────────────────────────────────────────────────

  copySelection(): boolean {
    const entries = this.buildClipboard(this.selection.value.clipKeys)
    if (entries === null) {
      return false
    }
    this.clipboard.value = entries
    return true
  }

  cutSelection(): boolean {
    const keys = this.selection.value.clipKeys
    const entries = this.buildClipboard(keys)
    if (entries === null) {
      return false
    }
    if (this.selectionLocked.value) {
      this.notify('轨道已锁定，不能剪切片段', 'warning')
      return false
    }
    const affected = this.inspectDeletion(keys)
    if (affected.length > 0) {
      this.pendingDelete.value = {
        affected,
        command: this.deletionCommand(keys, false, affected),
        clipboard: entries,
      }
      this.notify(`片段被 ${affected.length} 条路径引用，需要确认后剪切`, 'warning')
      return false
    }
    const outcome = this.commit({ kind: 'timeline.deleteClips', clipKeys: [...keys] })
    if (!outcome.ok) {
      return false
    }
    this.clipboard.value = entries
    return true
  }

  pasteAt(atTime: number, targetTrackId?: string): boolean {
    const entries = this.clipboard.value
    if (entries.length === 0) {
      this.notify('剪贴板为空', 'info')
      return false
    }
    return this.pasteEntries(entries, atTime, targetTrackId)
  }

  duplicateSelection(): boolean {
    const keys = this.selection.value.clipKeys
    if (keys.length === 0) {
      this.notify('没有选中片段', 'info')
      return false
    }
    const entries = this.buildClipboard(keys)
    if (entries === null) {
      return false
    }
    const target = this.targetTrackFor(entries)
    if (target === undefined) {
      return false
    }
    return this.pasteEntries(entries, this.displayPlayhead.value, target.trackId)
  }

  // ── 视图 / 缩放 ──────────────────────────────────────────────

  setPxPerSecond(value: number): void {
    this.documents.setPxPerSecond(clampPxPerSecond(value))
  }

  /** 指针锚定缩放：缩放前后指针下的时间不变。 */
  zoomAt(pointerX: number, nextPxPerSecond: number): void {
    const anchor = screenXToTime(pointerX, this.scale.value)
    const pps = clampPxPerSecond(nextPxPerSecond)
    const nextScroll = Math.max(0, anchor * pps - pointerX)
    this.documents.setPxPerSecond(pps)
    this.session.value = this.documents.sessionView()
    this.setScrollLeft(nextScroll)
  }

  zoomBy(factor: number, anchorX?: number): void {
    const pointer = anchorX ?? Math.max(1, this.viewportWidth.value) / 2
    this.zoomAt(pointer, this.pxPerSecond.value * factor)
  }

  /** `Ctrl+滚轮`：deltaY 指数映射，一次事件一次更新。 */
  zoomByWheel(pointerX: number, deltaY: number): void {
    const factor = Math.pow(1.0015, -deltaY)
    this.zoomBy(factor, pointerX)
  }

  fit(): void {
    const pps = fitPxPerSecond(this.displayRange.value, Math.max(1, this.viewportWidth.value))
    this.documents.setPxPerSecond(pps)
    this.scrollLeft.value = 0
  }

  /** 打开文档后首次适配（刷新 / 切文档不重复 fit）。 */
  ensureFittedForDoc(): void {
    const docId = this.view.value?.docId ?? null
    if (docId === null) {
      this.fittedDocId = null
      return
    }
    if (this.fittedDocId === docId) {
      return
    }
    this.fittedDocId = docId
    this.fit()
  }

  // ── 脚本 A-B ────────────────────────────────────────────────

  setLoopInAtPlayhead(): boolean {
    return this.setLoopEndpoint('start', this.displayPlayhead.value)
  }

  setLoopOutAtPlayhead(): boolean {
    return this.setLoopEndpoint('end', this.displayPlayhead.value)
  }

  clearLoop(): boolean {
    return this.commit({ kind: 'timeline.setLoop', loopStart: null, loopEnd: null }).ok
  }

  /** 标尺 A-B 拖动松手时调用（一次 commit）。 */
  applyLoopRange(start: number | null, end: number | null): boolean {
    const finite = this.displayRange.value.finiteEnd
    const infinite = this.displayRange.value.infinite
    const existingStart = this.view.value?.loopStart ?? null
    const existingEnd = this.view.value?.loopEnd ?? null
    const nextStart = start ?? existingStart
    const nextEnd = end ?? existingEnd
    if (nextStart === null && nextEnd === null) {
      return this.clearLoop()
    }
    if (finite !== null && finite <= 0 && !infinite) {
      this.notify('没有有限内容，不能设置 A-B', 'warning')
      return false
    }
    if (nextStart !== null && !(nextStart >= 0)) {
      this.notify('循环入点不能小于 0', 'warning')
      return false
    }
    if (nextStart !== null && nextEnd !== null) {
      const clampedEnd = infinite
        ? Math.min(nextEnd, this.displayRange.value.end)
        : finite !== null && finite > 0
          ? Math.min(nextEnd, finite)
          : nextEnd
      if (!(clampedEnd > nextStart)) {
        this.notify('循环出点必须晚于循环入点', 'warning')
        return false
      }
      if (infinite && clampedEnd < nextStart + 0.5) {
        this.notify('无限内容的 A-B 长度至少 0.5s', 'warning')
        return false
      }
      return this.commit({ kind: 'timeline.setLoop', loopStart: nextStart, loopEnd: clampedEnd }).ok
    }
    if (nextStart !== null) {
      return this.commit({ kind: 'timeline.setLoop', loopStart: nextStart }).ok
    }
    if (nextEnd !== null) {
      return this.commit({ kind: 'timeline.setLoop', loopEnd: nextEnd }).ok
    }
    return false
  }

  // ── 播放 ─────────────────────────────────────────────────────

  /**
   * 宿主已完成推送 / 定位后的统一预览入口。
   *
   * 成功等待编辑器时钟的 `play()` ACK 后 resolve；没有有限内容且未给显式终点时
   * 直接停在起始点。旧传输层没有 `editorClock()` 时仍调用原 `play()`。
   */
  async playFromPreview(start: number, end?: number): Promise<void> {
    if (this.v2Port() !== null) {
      await this.v2PlayFromPreview(start, end)
      return
    }
    const preview = this.preview
    if (!this.canPlay.value || preview === undefined) {
      throw new Error(this.transportReason.value ?? '未连接播放端')
    }
    if (!Number.isFinite(start)) {
      throw new RangeError('播放起点必须是有限数字')
    }
    const target = Math.max(0, start)
    this.cancelPendingPlay()
    this.interruptEditorPlayback()

    const plan = this.editorPlaybackPlan(target, end)
    if (plan.empty) {
      this.documents.setPlayhead(target)
      this.resetPlaybackDisplay()
      return
    }
    const clock = this.preview?.editorClock?.() ?? null
    if (clock === null) {
      if (plan.end === null) {
        preview.play(target)
      } else {
        preview.play(target, plan.end)
      }
      return
    }
    await this.startEditorPlayback(clock, target, plan.end, plan.followsFiniteEnd)
  }

  play(): boolean {
    const v2 = this.v2Port()
    if (v2 !== null) {
      if (!this.canPlay.value || this.preview === undefined) {
        this.notify(this.transportReason.value ?? '未连接播放端', 'warning')
        return false
      }
      if (this.v2PendingPlay !== null) {
        return true
      }
      const target = this.playTarget
        ?? this.session.value.previewRange?.start
        ?? 0
      const task = this.v2PlayFromPreview(target).catch((error: unknown) => {
        this.notify(`播放失败：${errorText(error)}`, 'warning')
      })
      this.v2PendingPlay = task
      void task.finally(() => {
        if (this.v2PendingPlay === task) {
          this.v2PendingPlay = null
        }
      })
      return true
    }
    const preview = this.preview
    if (!this.canPlay.value || preview === undefined) {
      this.notify(this.transportReason.value ?? '未连接播放端', 'warning')
      return false
    }
    if (this.playQueued) {
      return true
    }
    if (this.scrubbing) {
      // 显式播放在拖动中触发：先把当前本地位置作为最终目标排队。
      this.endScrub(this.session.value.playhead)
    }
    // 只认用户定位（seek / scrub）留下的目标；程序 setPlayhead 不算。
    const target = this.playTarget
    const gate = (target === null ? null : this.seekFlow.recover(target))
      ?? this.seekFlow.whenSettled()
    if (gate === null) {
      return this.startWhenSynced(preview, target)
    }
    // 最终定位 ACK 之后再继续，从最终位置开始；失败 / 被新意图取代则不播放。
    const token = ++this.playGateToken
    this.playQueued = true
    void gate.then((delivered) => {
      if (token !== this.playGateToken) {
        return
      }
      this.playQueued = false
      if (!delivered || this.disposed) {
        return
      }
      if (!this.canPlay.value) {
        this.notify(this.transportReason.value ?? '未连接播放端', 'warning')
        return
      }
      this.startWhenSynced(preview, target)
    })
    return true
  }

  /**
   * 先推送待发修订再播放。
   *
   * 没有待发修订时同步启动（保持原有播放语义）；有待发修订时等推送完成再播，
   * 避免游戏播放旧脚本。推送失败 / 被新意图取代则不播放。
   */
  private startWhenSynced(preview: PreviewServicePort, target: number | null): boolean {
    return this.runAfterPreviewFlush(() => {
      void this.startPlay(preview, target)
    })
  }

  /** 事件预览保留自己的起止范围，但同样先推送待发修订并经过播放门。 */
  private startRangeWhenSynced(preview: PreviewServicePort, start: number, end: number): boolean {
    if (this.v2Port() !== null) {
      void this.v2PlayFromPreview(start, end).catch((error: unknown) => {
        this.notify(`播放失败：${errorText(error)}`, 'warning')
      })
      return true
    }
    return this.runAfterPreviewFlush(() => {
      void this.startResolvedPlay(preview, start, end)
    })
  }

  private runAfterPreviewFlush(start: () => void): boolean {
    const flush = this.documents.flushPreview?.()
    if (flush === null || flush === undefined) {
      start()
      return true
    }
    const token = ++this.playGateToken
    this.playQueued = true
    void flush.then((result) => {
      if (token !== this.playGateToken || this.disposed) {
        return
      }
      this.playQueued = false
      if (!result.ok) {
        this.notify(`推送当前修订失败：${result.reason ?? '未知原因'}`, 'warning')
        return
      }
      if (!this.canPlay.value) {
        this.notify(this.transportReason.value ?? '未连接播放端', 'warning')
        return
      }
      start()
    }, (error: unknown) => {
      if (token !== this.playGateToken || this.disposed) {
        return
      }
      this.playQueued = false
      this.notify(`推送当前修订失败：${errorText(error)}`, 'warning')
    })
    return true
  }

  private cancelPendingPlay(): void {
    this.playGateToken += 1
    this.playQueued = false
  }

  private async startPlay(preview: PreviewServicePort, target: number | null): Promise<void> {
    // 用户定位后显式播放用该目标；否则沿用旧起点：预览范围起点或 0。
    // A-B 是模组循环，不改变预览 play 的起点；预览范围只额外约束结束点。
    const range = this.session.value.previewRange
    const start = Math.max(0, target ?? range?.start ?? 0)
    this.playTarget = null
    this.playbackPauseUntil = null
    const clock = this.preview?.editorClock?.() ?? null
    if (clock === null) {
      const end = range === null || range.end <= start
        ? this.displayRange.value.end
        : range.end
      preview.play(start, end)
      return
    }
    const plan = this.editorPlaybackPlan(start)
    if (plan.empty) {
      this.documents.setPlayhead(start)
      this.playing.value = false
      this.resetPlaybackDisplay()
      return
    }
    try {
      await this.startEditorPlayback(clock, start, plan.end, plan.followsFiniteEnd)
    } catch (error: unknown) {
      this.notify(`播放失败：${errorText(error)}`, 'warning')
    }
  }

  private async startResolvedPlay(
    preview: PreviewServicePort,
    start: number,
    end: number,
  ): Promise<void> {
    const clock = this.preview?.editorClock?.() ?? null
    if (clock === null) {
      preview.play(start, end)
      return
    }
    if (end <= start) {
      this.documents.setPlayhead(start)
      this.playing.value = false
      this.resetPlaybackDisplay()
      return
    }
    try {
      await this.startEditorPlayback(clock, start, end, false)
    } catch (error: unknown) {
      this.notify(`播放失败：${errorText(error)}`, 'warning')
    }
  }

  private editorPlaybackPlan(
    start: number,
    explicitEnd?: number,
  ): { end: number | null; empty: boolean; followsFiniteEnd: boolean } {
    if (explicitEnd !== undefined && Number.isFinite(explicitEnd)) {
      return {
        end: Math.max(start, explicitEnd),
        empty: explicitEnd <= start,
        followsFiniteEnd: false,
      }
    }
    const range = this.session.value.previewRange
    if (range !== null && Number.isFinite(range.end) && range.end > start) {
      return { end: range.end, empty: false, followsFiniteEnd: false }
    }
    const display = this.displayRange.value
    if (display.infinite) {
      return { end: null, empty: false, followsFiniteEnd: true }
    }
    const finiteEnd = display.finiteEnd
    if (finiteEnd === null || finiteEnd <= start) {
      return { end: null, empty: true, followsFiniteEnd: true }
    }
    return { end: finiteEnd, empty: false, followsFiniteEnd: true }
  }

  private async startEditorPlayback(
    clock: EditorPreviewClockPort,
    start: number,
    end: number | null,
    followsFiniteEnd: boolean,
  ): Promise<void> {
    const token = ++this.editorPlaybackToken
    this.pendingEditorClock = clock
    this.editorPlayback = null
    this.playing.value = false
    this.resetPlaybackDisplay()
    try {
      await clock.play(start)
    } catch (error: unknown) {
      if (token === this.editorPlaybackToken) {
        this.pendingEditorClock = null
        this.playing.value = false
        this.resetPlaybackDisplay()
      }
      throw error
    }
    if (token !== this.editorPlaybackToken || this.disposed) {
      return
    }
    this.pendingEditorClock = null
    if (!this.preview?.connected()) {
      throw new Error('播放连接已断开')
    }
    const now = this.frameClock?.now() ?? 0
    this.documents.setPlayhead(start)
    this.animatedPlayhead.value = start
    const playback: EditorPlaybackSession = {
      clock,
      start,
      startedAt: now,
      end,
      followsFiniteEnd,
      lastSyncAt: now,
      lastSnapshotAt: now,
    }
    this.editorPlayback = playback
    this.refreshEditorPlaybackEnd()
    if (this.editorPlayback !== playback) {
      return
    }
    this.playing.value = true
    this.playbackHold = this.preview.playback()
    try {
      clock.sync(start)
    } catch {
      // 样本同步失败由下一次帧和 pause() 的可靠终点继续收口。
    }
    if (this.frameClock !== undefined) {
      this.playheadFrameAt = now
      this.playheadFrame = this.frameClock.request(this.renderEditorPlayback)
    }
  }

  /**
   * 只撤销控制器自己的权威播放，不取消内部 seek ACK 的 play gate，
   * 也不向游戏发 stop / pause。下一次真实 seek 会接管物理位置。
   */
  interruptEditorPlayback(): void {
    const time = this.clampSeekTime(this.displayPlayhead.value)
    const clock = this.editorPlayback?.clock ?? this.pendingEditorClock
    if (clock !== null) {
      this.leaveEditorPlayback(time)
    }
    if (this.v2Session !== null || this.v2PendingPlay !== null) {
      this.v2Intent += 1
      this.v2PendingPlay = null
      this.cancelV2LocalClock(time)
      this.playing.value = false
    }
  }

  private leaveEditorPlayback(commitTime: number | null): EditorPreviewClockPort | null {
    const clock = this.editorPlayback?.clock ?? this.pendingEditorClock
    if (clock === null) {
      return null
    }
    this.editorPlaybackToken += 1
    this.editorPlayback = null
    this.pendingEditorClock = null
    this.playing.value = false
    this.cancelPlaybackFrame()
    if (commitTime !== null) {
      this.documents.setPlayhead(commitTime)
    }
    this.animatedPlayhead.value = null
    this.playbackPauseUntil = null
    this.playbackHold = this.preview?.playback() ?? null
    return clock
  }

  pause(): void {
    if (this.v2Port() !== null) {
      void this.v2Pause().catch((error: unknown) => {
        this.notify(`暂停失败：${errorText(error)}`, 'warning')
      })
      return
    }
    if (this.preview === undefined || typeof this.preview.pause !== 'function') {
      this.notify('未连接播放端', 'warning')
      return
    }
    this.cancelPendingPlay()
    const clock = this.editorPlayback?.clock ?? this.pendingEditorClock
    if (clock !== null) {
      const time = this.clampSeekTime(this.displayPlayhead.value) ?? 0
      this.leaveEditorPlayback(time)
      void clock.pause(time).catch((error: unknown) => {
        this.notify(`暂停失败：${errorText(error)}`, 'warning')
      })
      return
    }
    this.holdPlaybackDisplay()
    this.preview.pause()
  }

  stop(): void {
    if (this.v2Port() !== null) {
      void this.v2Stop().catch((error: unknown) => {
        this.notify(`停止失败：${errorText(error)}`, 'warning')
      })
      return
    }
    if (this.preview === undefined || typeof this.preview.stop !== 'function') {
      this.notify('未连接播放端', 'warning')
      return
    }
    this.cancelPendingPlay()
    this.playTarget = null
    const clock = this.leaveEditorPlayback(0) ?? this.preview.editorClock?.() ?? null
    if (clock !== null) {
      this.resetPlaybackDisplay()
      if (this.session.value.playhead !== 0) this.documents.setPlayhead(0)
      void clock.pause(0).catch((error: unknown) => {
        this.notify(`停止失败：${errorText(error)}`, 'warning')
      })
      return
    }
    this.holdPlaybackDisplay()
    this.preview.stop()
  }

  // ── 提示 ─────────────────────────────────────────────────────

  notify(message: string, severity: 'info' | 'warning' | 'error' = 'info'): void {
    this.status?.notify(message, severity)
  }

  // ── 内部：状态同步 ───────────────────────────────────────────

  private applySummary(summary: DocumentSummary): void {
    if (this.disposed) {
      return
    }
    const documentChanged = this.lastDocPath !== undefined
      && (summary.path !== this.lastDocPath || summary.docId !== this.lastDocId)
    if (documentChanged) {
      const clock = this.editorPlayback?.clock ?? this.pendingEditorClock
      this.leaveEditorPlayback(null)
      if (clock !== null) {
        void clock.pause(0).catch((error: unknown) => {
          this.notify(`切换文档时停止预览失败：${errorText(error)}`, 'warning')
        })
      }
      this.abandonSeek()
    }
    this.lastDocPath = summary.path
    this.lastDocId = summary.docId
    if (summary.revision !== this.lastRevision) {
      this.lastRevision = summary.revision
      this.view.value = this.documents.view()
    }
    this.session.value = this.documents.sessionView()
    this.selection.value = this.selectionService?.snapshot() ?? this.selection.value
    const sync = this.documents.previewSync?.()
    // v2：同文档成功 update 推进 revision 但保留轮次与上限；拒绝不暂停、不丢弃上次成功轮次。
    if (!documentChanged && sync?.status === 'ready') {
      this.v2AdoptIdentity(sync.documentId, sync.revision)
    }
    if (this.v2Port() === null
      && sync?.status === 'rejected' && sync.revision === summary.revision
      && (this.editorPlayback !== null || this.pendingEditorClock !== null)) {
      this.pause()
    }
    this.refreshEditorPlaybackEnd()
  }

  /** 文档窗口变化：卸掉旧定位尾项 / 等待者；断线时立即解锁。 */
  private abandonSeek(): void {
    this.scrubbing = false
    this.playTarget = null
    this.cancelPendingPlay()
    this.playing.value = false
    this.leaveEditorPlayback(null)
    this.v2ResetBoundary(null)
    this.resetPlaybackDisplay()
    // 旧文档的播放态缓存不能回填到新文档。
    this.playbackHold = this.preview?.playback() ?? null
    this.seekFlow.reset(!(this.preview?.connected() ?? false))
  }

  private syncPlayback(): void {
    if (this.preview === undefined) {
      return
    }
    this.ensureV2Subscription()
    const connected = this.preview.connected()
    const changed = connected !== this.previewConnected.value
    this.previewConnected.value = connected
    if (changed) {
      // 连接边界：旧回执 / 旧播放态失效；重连后等新的 playback.state。
      if (!connected) {
        const time = this.clampSeekTime(this.displayPlayhead.value) ?? 0
        this.leaveEditorPlayback(time)
        this.v2ResetBoundary(time)
      } else {
        this.leaveEditorPlayback(null)
        this.v2ResetBoundary(null)
      }
      this.scrubbing = false
      this.playTarget = null
      this.cancelPendingPlay()
      this.playing.value = false
      this.playbackHold = connected ? this.preview.playback() : null
      this.seekFlow.reset(!connected)
      this.resetPlaybackDisplay()
      return
    }
    if (!connected) {
      // 断线时旧的 playing/time 不能把本地 UI 拉回去。
      this.playing.value = false
      return
    }
    if (this.v2Port() !== null) {
      // v2 的播放态只经独立 playback.state 订阅（按身份 / epoch 门控），
      // 常规状态推送不能回写本地头或 playing。
      return
    }
    if ((this.preview.editorClock?.() ?? null) !== null) {
      // 编辑器权威时钟存在时，playback.state 只是模组回报，不能回写本地头或 playing。
      return
    }
    if (this.seekFlow.busy) {
      // 手势 / 定位 ACK 之前：旧 playing/time 不允许夺回播放头。
      this.playing.value = false
      return
    }
    const state = this.preview.playback()
    if (this.playbackHold !== null) {
      if (samePlayback(state, this.playbackHold)) {
        // 缓存还是 ACK 前的旧值（seek 的新 state 可能被丢）：不接管。
        return
      }
      this.playbackHold = null
    }
    const wasPlaying = this.playing.value
    if (!Number.isFinite(state.time)) return
    const next = Math.max(0, state.time)
    const clock = this.frameClock
    if (!state.playing) {
      this.playing.value = false
      if (wasPlaying || this.playbackPauseUntil !== null) {
        this.documents.setPlayhead(next)
        this.resetPlaybackDisplay()
      }
      return
    }

    if (clock !== undefined && this.playbackPauseUntil !== null && clock.now() < this.playbackPauseUntil) {
      return
    }
    this.playbackPauseUntil = null
    this.playing.value = true
    if (Math.abs(next - this.session.value.playhead) > 0.0005) {
      this.documents.setPlayhead(next)
    }
    if (clock === undefined || this.playbackSample?.time === next) return

    const now = clock.now()
    const previous = this.playbackSample
    const resumedAfterGap = previous !== null && now - previous.receivedAt >= PLAYHEAD_SAMPLE_TIMEOUT_MS
      && next - (this.animatedPlayhead.value ?? next) > PLAYHEAD_SAMPLE_TIMEOUT_MS / 1000
    if (previous === null || next < previous.time || resumedAfterGap) {
      this.animatedPlayhead.value = next
      this.playheadFrameAt = now
    }
    this.playbackSample = { time: next, receivedAt: now }
    if (this.playheadFrame === undefined) {
      this.playheadFrameAt = now
      this.playheadFrame = clock.request(this.renderPlayback)
    }
  }

  /** 本地权威播放的逐帧显示与量化到帧时钟间隔的模组同步。 */
  private readonly renderEditorPlayback = (timestamp: number): void => {
    this.playheadFrame = undefined
    const playback = this.editorPlayback
    if (playback === null || this.disposed) {
      return
    }
    const at = Math.max(playback.startedAt, timestamp)
    this.refreshEditorPlaybackEnd(playback)
    if (this.editorPlayback !== playback) {
      return
    }
    const raw = playback.start + (at - playback.startedAt) / 1000
    if (playback.end !== null && raw >= playback.end) {
      this.finishEditorPlaybackAtEnd(playback, playback.end)
      return
    }
    this.animatedPlayhead.value = raw
    const snapshotSlots = Math.floor((at - playback.lastSnapshotAt + EDITOR_CLOCK_SYNC_EPSILON_MS)
      / EDITOR_SESSION_SNAPSHOT_INTERVAL_MS)
    if (snapshotSlots > 0) {
      playback.lastSnapshotAt += snapshotSlots * EDITOR_SESSION_SNAPSHOT_INTERVAL_MS
      this.documents.setPlayhead(raw)
      if (this.editorPlayback !== playback) {
        return
      }
    }
    const syncSlots = Math.floor((at - playback.lastSyncAt + EDITOR_CLOCK_SYNC_EPSILON_MS)
      / EDITOR_CLOCK_SYNC_INTERVAL_MS)
    if (syncSlots > 0) {
      // 跳过过期时间槽，避免掉帧后补发旧样本，也避免 60fps 下被亚毫秒抖动拖成隔帧发送。
      playback.lastSyncAt += syncSlots * EDITOR_CLOCK_SYNC_INTERVAL_MS
      try {
        playback.clock.sync(raw)
      } catch {
        // 非阻塞样本失败不改变本地权威时间，下一次帧继续采样本。
      }
    }
    if (this.frameClock !== undefined) {
      this.playheadFrameAt = at
      this.playheadFrame = this.frameClock.request(this.renderEditorPlayback)
    }
  }

  private refreshEditorPlaybackEnd(playback = this.editorPlayback): void {
    if (playback === null || !playback.followsFiniteEnd) {
      return
    }
    const display = this.displayRange.value
    playback.end = display.infinite ? null : display.finiteEnd
    if (playback.end !== null && this.displayPlayhead.value >= playback.end) {
      this.finishEditorPlaybackAtEnd(playback, playback.end)
    }
  }

  private finishEditorPlaybackAtEnd(playback: EditorPlaybackSession, end: number): void {
    if (this.editorPlayback !== playback) {
      return
    }
    this.editorPlaybackToken += 1
    this.editorPlayback = null
    this.pendingEditorClock = null
    this.playing.value = false
    this.cancelPlaybackFrame()
    try {
      playback.clock.sync(end)
    } catch {
      // pause(end) 仍是终点的可靠路径。
    }
    this.documents.setPlayhead(end)
    this.animatedPlayhead.value = null
    this.playbackPauseUntil = null
    this.playbackHold = this.preview?.playback() ?? null
    void playback.clock.pause(end).catch((error: unknown) => {
      this.notify(`到达播放终点后暂停失败：${errorText(error)}`, 'warning')
    })
  }

  // ── v2 播放状态机（editor.clock.v2） ───────────────────────

  /** 每次现取，不缓存握手前的空端口。 */
  private v2Port(): EditorPreviewClockV2Port | null {
    return this.preview?.editorClockV2?.() ?? null
  }

  /** 协商结果变化时重建 `playback.state` 订阅；旧端口不继续写新状态。 */
  private ensureV2Subscription(): void {
    const port = this.v2Port()
    this.v2Available.value = port !== null
    if (port === this.v2SubscribedPort) {
      return
    }
    const lost = this.v2SubscribedPort !== null && port === null
    this.unsubscribeV2?.()
    this.unsubscribeV2 = null
    this.v2SubscribedPort = port
    if (port !== null) {
      // 首次协商出 v2 时，旧编辑时钟的本地权威让位给 v2。
      if (this.editorPlayback !== null || this.pendingEditorClock !== null) {
        this.leaveEditorPlayback(null)
      }
      this.unsubscribeV2 = port.subscribe((state) => this.onV2PlaybackState(state))
    } else if (lost) {
      this.v2ResetBoundary(null)
    }
  }

  /** 用户 / 文档意图换代：撤销尚未落地的开播计时，不向游戏发命令。 */
  private v2NoteIntent(): void {
    this.v2Intent += 1
    this.v2PendingPlay = null
  }

  /**
   * 离散命令单一队列：同一时刻只有一个 v2 控制 / 定位在途。
   *
   * 队列与边界绑定：入队时跨过边界的任务不再执行；reset 直接换新尾巴，
   * 新文档 / 新连接的任务不必等旧连接的迟到回执。任务内部还须在 flush 后
   * 与收到 ACK 后复核同一个边界。
   */
  private v2Run(task: (boundary: number) => Promise<void>): Promise<void> {
    const boundary = this.v2Boundary
    const prior = this.v2QueueBoundary === boundary ? this.v2Queue : Promise.resolve()
    const invoke = async (): Promise<void> => {
      if (this.disposed || boundary !== this.v2Boundary) {
        return
      }
      await task(boundary)
    }
    const result = prior.then(invoke, invoke)
    const tail = result.then(() => undefined, () => undefined)
    // reset 已换上新尾巴时，旧边界的完成不得把它覆盖回去。
    if (this.v2Boundary === boundary) {
      this.v2Queue = tail
      this.v2QueueBoundary = boundary
    }
    return result
  }

  private v2NextPlaybackId(): string {
    this.v2PlaybackIdSeq += 1
    return `pb-${Date.now().toString(36)}-${this.v2PlaybackIdSeq.toString(36)}`
  }

  /** 成功确认的身份推进：同文档只更新 revision，不中断轮次 / 上限。 */
  private v2AdoptIdentity(documentId: string, revision: number): void {
    const previous = this.v2Context
    if (previous !== null && previous.documentId === documentId && previous.revision === revision) {
      if (this.v2Round !== null && this.v2Round.documentId === documentId) {
        this.v2Round.revision = revision
      }
      return
    }
    if (previous !== null && previous.documentId !== documentId) {
      // 换文档也是边界：旧队列 / 旧定位尾项 / 迟到 ACK 都不得到新文档上执行。
      this.abandonSeek()
    }
    this.v2Context = { documentId, revision }
    if (this.v2Round !== null && this.v2Round.documentId === documentId) {
      this.v2Round.revision = revision
    }
  }

  /** 文档 / 连接边界：清掉旧轮次与身份；迟到 ACK / 状态不得写回新状态。 */
  private v2ResetBoundary(commitTime: number | null): void {
    this.v2Boundary += 1
    this.v2Queue = Promise.resolve()
    this.v2QueueBoundary = this.v2Boundary
    this.v2Intent += 1
    this.v2PendingPlay = null
    this.cancelV2LocalClock(commitTime)
    this.playing.value = false
    this.v2Round = null
    this.v2State = 'idle'
    this.v2Context = null
  }

  /** 只撤本地权威计时，不发 pause / stop / seek。 */
  private cancelV2LocalClock(commitTime: number | null): void {
    const session = this.v2Session
    const round = session?.round ?? this.v2Round
    if (session === null) {
      return
    }
    this.v2Session = null
    this.cancelPlaybackFrame()
    this.playing.value = false
    this.animatedPlayhead.value = null
    this.playbackPauseUntil = null
    this.playbackHold = this.preview?.playback() ?? null
    if (commitTime !== null && round !== null) {
      this.documents.setPlayhead(this.v2ClampTime(commitTime, round))
    }
  }

  private v2ClampTime(time: number, round: EditorV2Round | null): number {
    const finite = Number.isFinite(time) ? Math.max(0, time) : 0
    if (round !== null && round.end !== null) {
      return Math.min(finite, round.end)
    }
    return finite
  }

  /**
   * 发离散 v2 命令前把待发修订排空，并采用**最近成功**的精确 revision。
   *
   * 推送被拒 / 离线时保留上次成功身份（不 pause、不丢弃轮次）；此时队列已稳定，
   * 命令按旧 revision 排在拒收之后，不会带旧 revision 越过已接受的 update。
   *
   * 四次排空后仍不精确成功时 `settled === false`：已有轮次仍可继续控制，
   * 但调用方不得用它开新轮（新轮必须等最新 push 成功）。
   */
  private async v2SyncDocument(): Promise<{
    documentId: string
    revision: number
    /** 最新修订已成功推送且快照就绪；只有它为真才允许开新轮。 */
    settled: boolean
  } | null> {
    const prior = this.documents.previewSync?.() ?? null
    const summary = this.documents.summary()
    // 当前修订已被明确拒收且没有更新编辑：保留上次成功轮次，不重复送同一修订。
    if (prior !== null && prior.status === 'rejected' && prior.revision === summary.revision) {
      return this.v2Context === null ? null : { ...this.v2Context, settled: false }
    }
    // 排空文档推送队列：命令不能排在已发送的 update 之后却带旧 revision。
    for (let round = 0; round < 4; round += 1) {
      const flush = this.documents.flushPreview?.() ?? null
      if (flush === null) {
        break
      }
      try {
        const result = await flush
        // 拒收 / 离线：保留上次成功状态；不再重试同一修订，队列此时已稳定。
        if (!result.ok) {
          break
        }
      } catch {
        // 失败保留上次成功状态，由命令层如实呈现；队列此时已稳定。
        break
      }
    }
    const sync = this.documents.previewSync?.() ?? null
    const snapshot = this.documents.previewSnapshot?.() ?? null
    const exact = sync !== null && sync.status === 'ready'
      && snapshot !== null
      && snapshot.documentId === sync.documentId
      && snapshot.revision === sync.revision
    if (sync !== null && exact) {
      this.v2AdoptIdentity(sync.documentId, sync.revision)
    }
    const context = this.v2Context
    if (context === null) {
      return null
    }
    // 四次排空后仍可能有过时 revision（在途 / 拒收 / 有新编辑）：旧轮次仍可
    // 继续 pause / resume / stop，但新开播必须等最新 push 成功。
    const latest = this.documents.summary()
    const settled = sync !== null && exact && latest.revision === sync.revision
    return { ...context, settled }
  }

  /**
   * 本轮范围：显式范围 → 实际成功推送快照的内容范围。
   * 有限端点必须 `0 <= start < end`；有限空区间不发送 play。
   * 没有与当前成功身份匹配的快照时不得用实时草稿推长度，按空区间处理。
   */
  private v2Plan(
    start: number,
    explicitEnd?: number,
    extent?: { contentEnd: number | null; infinite: boolean },
  ): { end: number | null; empty: boolean } {
    if (explicitEnd !== undefined && Number.isFinite(explicitEnd)) {
      return { end: Math.max(start, explicitEnd), empty: !(explicitEnd > start) }
    }
    const range = this.session.value.previewRange
    if (range !== null && Number.isFinite(range.end)) {
      return { end: Math.max(start, range.end), empty: !(range.end > start) }
    }
    let contentEnd: number | null = null
    let infinite = false
    if (extent !== undefined) {
      contentEnd = extent.contentEnd
      infinite = extent.infinite
    } else {
      const snapshot = this.documents.previewSnapshot?.() ?? null
      const context = this.v2Context
      if (snapshot !== null && context !== null
        && snapshot.documentId === context.documentId
        && snapshot.revision === context.revision) {
        contentEnd = snapshot.contentEnd
        infinite = snapshot.infinite
      } else {
        // 实时草稿里的内容长度不是游戏已接受的脚本，不能用来定本轮终点。
        return { end: null, empty: true }
      }
    }
    if (infinite) {
      return { end: null, empty: false }
    }
    if (contentEnd === null || contentEnd <= start) {
      return { end: null, empty: true }
    }
    return { end: contentEnd, empty: false }
  }

  private async v2PlayFromPreview(start: number, explicitEnd?: number): Promise<void> {
    if (!Number.isFinite(start)) {
      throw new RangeError('播放起点必须是有限数字')
    }
    const target = Math.max(0, start)
    this.cancelPendingPlay()
    const token = ++this.playGateToken
    const lifecycle = this.v2Intent
    // 最终定位 ACK 之后才继续播放；上次最终定位失败时先按用户目标重试一次。
    const recoverTarget = this.playTarget
    const gate = (recoverTarget !== null ? this.seekFlow.recover(recoverTarget) : null)
      ?? this.seekFlow.whenSettled()
    if (gate !== null) {
      const delivered = await gate
      if (!delivered || token !== this.playGateToken || this.disposed) {
        return
      }
    }
    await this.v2Run(async (boundary) => {
      if (this.disposed) {
        return
      }
      const port = this.v2Port()
      if (port === null) {
        return
      }
      const context = await this.v2SyncDocument()
      if (context === null) {
        throw new Error('模组尚未确认当前脚本')
      }
      // 同步期间换了文档 / 连接：这次播放请求不属于新边界。
      if (boundary !== this.v2Boundary) {
        return
      }
      if (!this.preview?.connected()) {
        throw new Error('播放连接已断开')
      }
      if (lifecycle !== this.v2Intent) {
        return
      }
      const round = this.v2Round
      if (explicitEnd === undefined
        && round !== null
        && round.documentId === context.documentId
        && this.v2State === 'paused') {
        await this.v2ResumeNow(port, context, round, lifecycle, boundary)
        return
      }
      if (this.v2State === 'playing' && this.v2Session !== null) {
        return
      }
      // 普通重播沿用原计算目标（显式预览起点 / 用户定位），不把 ended 改成 0。
      const startAt = target
      const plan = this.v2Plan(startAt, explicitEnd)
      if (plan.empty) {
        await this.v2StaticSeekNow(port, context, startAt, lifecycle, boundary)
        return
      }
      // 新轮必须等最新修订成功推送；旧身份只够继续控制已有轮次。
      if (!context.settled) {
        throw new Error('最新脚本尚未推送成功')
      }
      await this.v2StartNewNow(port, context, startAt, plan.end, lifecycle, boundary)
    })
  }

  private async v2StartNewNow(
    port: EditorPreviewClockV2Port,
    context: EditorPlaybackDocument,
    start: number,
    end: number | null,
    lifecycle: number,
    boundary: number,
  ): Promise<void> {
    this.leaveEditorPlayback(null)
    const round: EditorV2Round = {
      documentId: context.documentId,
      revision: context.revision,
      playbackId: this.v2NextPlaybackId(),
      epoch: 0,
      start,
      end,
    }
    const state = await port.start({
      documentId: round.documentId,
      revision: round.revision,
      playbackId: round.playbackId,
      start: round.start,
      end: round.end,
    })
    this.v2ApplyStartAck(state, round, lifecycle, boundary)
  }

  private async v2ResumeNow(
    port: EditorPreviewClockV2Port,
    context: EditorPlaybackDocument,
    round: EditorV2Round,
    lifecycle: number,
    boundary: number,
  ): Promise<void> {
    round.revision = context.revision
    const state = await port.resume({
      documentId: round.documentId,
      revision: round.revision,
      playbackId: round.playbackId,
      epoch: round.epoch,
    })
    this.v2ApplyStartAck(state, round, lifecycle, boundary)
  }

  /** 开播 / 续播 ACK：只有同一文档边界 + 最新意图才能建立本地计时；旧 ACK 只更新轮次身份。 */
  private v2ApplyStartAck(
    state: EditorPlaybackState,
    round: EditorV2Round,
    lifecycle: number,
    boundary: number,
  ): void {
    if (this.disposed || boundary !== this.v2Boundary) {
      return
    }
    const context = this.v2Context
    if (context === null || state.documentId !== context.documentId) {
      return
    }
    // 同文档 update 可能在命令往返中成功；round 用最新成功 revision，不回退。
    round.revision = Math.max(state.revision, context.revision)
    if (typeof state.playbackId === 'string' && state.playbackId.length > 0) {
      round.playbackId = state.playbackId
    }
    if (state.epoch !== null) {
      round.epoch = state.epoch
    }
    if (state.state === 'ended') {
      // 晚到的 ended 仍确认轮次结束（保留身份与 epoch），但不抢新 scrub 的显示。
      this.v2FinishAtEnd(round, round.end ?? state.time, lifecycle === this.v2Intent)
      return
    }
    this.v2Round = round
    this.v2State = state.state
    if (state.state !== 'playing') {
      this.cancelV2LocalClock(null)
      this.playing.value = false
      // 开播被拒成 idle：不保留一个无法续播的轮次身份。
      if (state.state === 'idle') {
        this.v2Round = null
      }
      // 只有最新意图才回写显示；旧 ACK 的停住位置不覆盖新 scrub。
      if (lifecycle === this.v2Intent) {
        this.documents.setPlayhead(this.v2ClampTime(state.time, round))
      }
      return
    }
    if (lifecycle !== this.v2Intent || this.disposed) {
      // 后续 pause / stop / seek 已排队：不启动本地计时，等后续 ACK 收口。
      this.playing.value = false
      return
    }
    this.playTarget = null
    this.v2BeginLocalClock(round, state.time)
  }

  private v2BeginLocalClock(round: EditorV2Round, origin: number): void {
    if (this.v2Session !== null) {
      this.cancelV2LocalClock(null)
    }
    const now = this.frameClock?.now() ?? 0
    this.v2Session = {
      round,
      origin,
      startedAt: now,
      lastSyncAt: now,
      lastSnapshotAt: now,
    }
    this.v2State = 'playing'
    this.playing.value = true
    this.animatedPlayhead.value = origin
    this.documents.setPlayhead(this.v2ClampTime(origin, round))
    this.playbackHold = this.preview?.playback() ?? null
    const port = this.v2Port()
    try {
      port?.sync({
        documentId: round.documentId,
        revision: round.revision,
        playbackId: round.playbackId,
        epoch: round.epoch,
        time: this.v2ClampTime(origin, round),
      })
    } catch {
      // 样本失败不影响本地权威计时。
    }
    if (this.frameClock !== undefined) {
      this.playheadFrameAt = now
      this.playheadFrame = this.frameClock.request(this.renderV2Playback)
    }
  }

  /** v2 本地推进：只做有界速率校准与固定末帧收口。 */
  private readonly renderV2Playback = (timestamp: number): void => {
    this.playheadFrame = undefined
    const session = this.v2Session
    if (session === null || this.disposed) {
      return
    }
    const at = Math.max(session.startedAt, timestamp)
    const raw = session.origin + (at - session.startedAt) / 1000
    const end = session.round.end
    if (end !== null && raw >= end) {
      this.v2FinishAtEnd(session.round, end)
      return
    }
    this.animatedPlayhead.value = raw
    const snapshotSlots = Math.floor((at - session.lastSnapshotAt + EDITOR_CLOCK_SYNC_EPSILON_MS)
      / EDITOR_SESSION_SNAPSHOT_INTERVAL_MS)
    if (snapshotSlots > 0) {
      session.lastSnapshotAt += snapshotSlots * EDITOR_SESSION_SNAPSHOT_INTERVAL_MS
      this.documents.setPlayhead(raw)
      if (this.v2Session !== session) {
        return
      }
    }
    const syncSlots = Math.floor((at - session.lastSyncAt + EDITOR_CLOCK_SYNC_EPSILON_MS)
      / EDITOR_CLOCK_SYNC_INTERVAL_MS)
    if (syncSlots > 0) {
      session.lastSyncAt += syncSlots * EDITOR_CLOCK_SYNC_INTERVAL_MS
      try {
        this.v2Port()?.sync({
          documentId: session.round.documentId,
          revision: session.round.revision,
          playbackId: session.round.playbackId,
          epoch: session.round.epoch,
          time: raw,
        })
      } catch {
        // 样本失败不改变本地时间；下一帧继续。
      }
    }
    if (this.frameClock !== undefined) {
      this.playheadFrameAt = at
      this.playheadFrame = this.frameClock.request(this.renderV2Playback)
    }
  }

  /** 自然末帧：停止本地计时并保留末帧；不发 seek / pause / stop。 */
  private v2FinishAtEnd(round: EditorV2Round, end: number, commitDisplay = true): void {
    if (this.v2Session !== null && this.v2Session.round !== round) {
      return
    }
    this.v2Session = null
    this.cancelPlaybackFrame()
    this.playing.value = false
    this.v2State = 'ended'
    this.v2Round = round
    if (commitDisplay) {
      this.documents.setPlayhead(end)
    }
    this.animatedPlayhead.value = null
    this.playbackPauseUntil = null
    this.playbackHold = this.preview?.playback() ?? null
  }

  /** v2 `playback.state`：只用于自然结束 / 远端竞态与迟到状态忽略，绝不当命令 ACK。 */
  private onV2PlaybackState(state: EditorPlaybackState): void {
    if (this.disposed || this.v2Port() === null) {
      return
    }
    const context = this.v2Context
    if (context === null
      || state.documentId !== context.documentId
      || state.revision !== context.revision) {
      return
    }
    const round = this.v2Round
    if (round !== null) {
      if (state.playbackId !== round.playbackId) {
        return
      }
      if (state.epoch !== null && state.epoch !== round.epoch) {
        // 自然结束可能带回游戏推进后的 epoch；更旧的迟到样本仍丢弃。
        if (state.state !== 'ended' || state.epoch < round.epoch) {
          return
        }
      }
    } else if (state.playbackId !== null) {
      return
    }
    if (state.state === 'ended') {
      if (round !== null) {
        // 自然结束时游戏也推进 epoch；保留它供后续 stop 使用同一轮身份。
        if (state.epoch !== null) {
          round.epoch = state.epoch
        }
        this.v2FinishAtEnd(round, round.end ?? state.time)
      }
      return
    }
    if (state.state === 'paused') {
      // 本地已先到末帧：远端 pause 竞态不得复活或改写结束状态。
      if (this.v2State === 'ended') {
        return
      }
      if (this.v2State === 'playing') {
        this.cancelV2LocalClock(null)
        this.v2State = 'paused'
        if (round !== null && state.epoch !== null) {
          round.epoch = state.epoch
        }
        this.documents.setPlayhead(this.v2ClampTime(state.time, round))
        this.playbackHold = this.preview?.playback() ?? null
      }
      return
    }
    if (state.state === 'idle') {
      if (this.v2State === 'ended') {
        return
      }
      this.cancelV2LocalClock(null)
      this.v2State = 'idle'
      this.v2Round = null
      this.documents.setPlayhead(0)
      this.playbackHold = this.preview?.playback() ?? null
    }
    // 'playing' 状态推送绝不启动本地计时：开播边界只认命令 ACK。
  }

  /**
   * v2 定位：有活动轮次用轮次身份并钳在 [0,end]；停止 / 结束 / 无轮次用静态身份。
   * 串行队列保证它排在已发送 update 之后且采用最新成功 revision。
   */
  private v2SendSeek(time: number): Promise<void> {
    const lifecycle = this.v2Intent
    return this.v2Run(async (boundary) => {
      const port = this.v2Port()
      if (port === null || this.disposed) {
        return
      }
      const context = await this.v2SyncDocument()
      if (context === null) {
        return
      }
      // flush 期间换了文档 / 连接：这个目标不属于新边界。
      if (boundary !== this.v2Boundary) {
        return
      }
      this.cancelV2LocalClock(null)
      this.playing.value = false
      const active = this.v2Round !== null
        && this.v2Round.documentId === context.documentId
        && this.v2State !== 'ended'
        && this.v2State !== 'idle'
      const round = active ? this.v2Round : null
      const target = this.v2ClampTime(time, round)
      const state = await port.seek({
        documentId: context.documentId,
        revision: context.revision,
        playbackId: round?.playbackId ?? null,
        epoch: round?.epoch ?? null,
        time: target,
      })
      this.v2ApplySeekAck(state, round, lifecycle, boundary, time)
    })
  }

  /**
   * 定位 ACK：轮次身份总是按成功回执推进（后续 pause / stop 要用）；
   * 只有最新意图 + 当前最终目标才允许把回执位置写回显示，晚到 / 中间目标
   * 的 ACK 不能覆盖新 scrub。
   */
  private v2ApplySeekAck(
    state: EditorPlaybackState,
    round: EditorV2Round | null,
    lifecycle: number,
    boundary: number,
    requested: number,
  ): void {
    if (this.disposed || boundary !== this.v2Boundary) {
      return
    }
    const context = this.v2Context
    if (context === null || state.documentId !== context.documentId) {
      return
    }
    // 最新意图且回执就是当前最终目标（拖动中间目标不抢显示）。
    const current = lifecycle === this.v2Intent
      && (this.playTarget === null || Math.abs(this.playTarget - requested) <= SEEK_SAME_EPSILON)
    this.cancelV2LocalClock(null)
    this.playing.value = false
    let nextRound = round
    if (typeof state.playbackId === 'string' && state.playbackId.length > 0) {
      if (nextRound !== null && nextRound.documentId === context.documentId) {
        nextRound.revision = Math.max(state.revision, context.revision)
        nextRound.playbackId = state.playbackId
        if (state.epoch !== null) {
          nextRound.epoch = state.epoch
        }
      } else {
        // 初始静态定位不应返回轮次；不凭空构造没有固定上限的轮次。
        nextRound = null
      }
    } else {
      // 终止 / 静态定位可能返回空标识。
      nextRound = null
    }
    if (state.state === 'ended') {
      this.v2State = 'ended'
      this.v2Round = nextRound
      if (current) {
        this.documents.setPlayhead(this.v2ClampTime(nextRound?.end ?? state.time, nextRound))
        this.animatedPlayhead.value = null
      }
      return
    }
    this.v2State = state.state === 'playing' ? 'paused' : state.state
    this.v2Round = nextRound
    if (current) {
      this.documents.setPlayhead(this.v2ClampTime(state.time, nextRound))
      this.animatedPlayhead.value = null
    }
    this.playbackPauseUntil = null
    this.playbackHold = this.preview?.playback() ?? null
  }

  /** 初始 / 无活动轮次的静态定位：`playbackId:null`、`epoch:null`。 */
  private async v2StaticSeekNow(
    port: EditorPreviewClockV2Port,
    context: EditorPlaybackDocument,
    time: number,
    lifecycle: number,
    boundary: number,
  ): Promise<EditorPlaybackState | null> {
    if (this.disposed || boundary !== this.v2Boundary || lifecycle !== this.v2Intent) {
      return null
    }
    this.leaveEditorPlayback(null)
    this.cancelV2LocalClock(null)
    this.playing.value = false
    this.v2Round = null
    this.v2State = 'idle'
    const state = await port.seek({
      documentId: context.documentId,
      revision: context.revision,
      playbackId: null,
      epoch: null,
      time: this.v2ClampTime(time, null),
    })
    this.v2ApplySeekAck(state, null, lifecycle, boundary, this.v2ClampTime(time, null))
    return state
  }

  private async v2Pause(): Promise<void> {
    this.v2NoteIntent()
    this.cancelPendingPlay()
    const frozen = this.clampSeekTime(this.displayPlayhead.value) ?? 0
    this.cancelV2LocalClock(frozen)
    this.playing.value = false
    const lifecycle = this.v2Intent
    await this.v2Run(async (boundary) => {
      const port = this.v2Port()
      if (port === null || this.disposed) {
        return
      }
      const context = await this.v2SyncDocument()
      if (context === null) {
        return
      }
      if (boundary !== this.v2Boundary) {
        return
      }
      const round = this.v2Round
      if (round === null || round.documentId !== context.documentId) {
        return
      }
      // 同一轮已暂停 / 已结束：不重复发 pause；本地计时已由入口冻结。
      if (this.v2State === 'ended' || this.v2State === 'idle' || this.v2State === 'paused') {
        return
      }
      const state = await port.pause({
        documentId: context.documentId,
        revision: context.revision,
        playbackId: round.playbackId,
        epoch: round.epoch,
      })
      this.v2ApplyPauseAck(state, round, lifecycle, boundary)
    })
  }

  private v2ApplyPauseAck(
    state: EditorPlaybackState,
    round: EditorV2Round,
    lifecycle: number,
    boundary: number,
  ): void {
    if (this.disposed || boundary !== this.v2Boundary) {
      return
    }
    const context = this.v2Context
    if (context === null || state.documentId !== context.documentId) {
      return
    }
    round.revision = Math.max(state.revision, context.revision)
    if (typeof state.playbackId === 'string' && state.playbackId.length > 0) {
      round.playbackId = state.playbackId
    }
    if (state.epoch !== null) {
      round.epoch = state.epoch
    }
    this.v2Round = round
    this.cancelV2LocalClock(null)
    const current = lifecycle === this.v2Intent
    if (state.state === 'ended') {
      this.v2State = 'ended'
      if (current) {
        this.documents.setPlayhead(this.v2ClampTime(round.end ?? state.time, round))
      }
      return
    }
    if (state.state === 'idle') {
      if (current) {
        this.v2ResetLocalIdle()
      } else {
        this.v2Round = null
        this.v2State = 'idle'
        this.playbackHold = this.preview?.playback() ?? null
      }
      return
    }
    // 自然结束已确认：迟到的 pause ACK 不得把 ended 倒退成 paused。
    if (this.v2State === 'ended') {
      return
    }
    this.v2State = 'paused'
    // 被后续意图取代时不回写旧停住位置；epoch 仍按成功 ACK 更新。
    if (current) {
      this.documents.setPlayhead(this.v2ClampTime(state.time, round))
    }
    this.animatedPlayhead.value = null
    this.playbackHold = this.preview?.playback() ?? null
  }

  private async v2Stop(): Promise<void> {
    this.v2NoteIntent()
    this.cancelPendingPlay()
    this.playTarget = null
    // 停止也卸掉旧的定位尾项与等待者：停止后的 ACK 不再回写新意图。
    this.seekFlow.reset(false)
    this.cancelV2LocalClock(null)
    this.playing.value = false
    const lifecycle = this.v2Intent
    await this.v2Run(async (boundary) => {
      const port = this.v2Port()
      if (port === null || this.disposed) {
        return
      }
      const context = await this.v2SyncDocument()
      if (boundary !== this.v2Boundary) {
        return
      }
      const round = this.v2Round
      if (context === null || round === null || round.documentId !== context.documentId) {
        this.v2ResetLocalIdle(lifecycle === this.v2Intent)
        return
      }
      const state = await port.stop({
        documentId: context.documentId,
        revision: context.revision,
        playbackId: round.playbackId,
        epoch: round.epoch,
      })
      this.v2ApplyStopAck(state, round, boundary, lifecycle)
    })
  }

  private v2ApplyStopAck(
    state: EditorPlaybackState,
    round: EditorV2Round,
    boundary: number,
    lifecycle: number,
  ): void {
    if (this.disposed || boundary !== this.v2Boundary) {
      return
    }
    const context = this.v2Context
    // 身份门：旧文档 / 旧轮的 stop 回执不得清零已经接管的新状态。
    if (context === null || context.documentId !== state.documentId) {
      return
    }
    const active = this.v2Round
    if (active !== null && active.playbackId !== round.playbackId) {
      return
    }
    this.cancelV2LocalClock(null)
    this.playing.value = false
    this.v2Round = null
    this.v2State = 'idle'
    // 停止往返中同文档 update 仍可能成功；身份只前进不回退。
    this.v2Context = {
      documentId: state.documentId,
      revision: Math.max(state.revision, context.revision),
    }
    // 停止归零只属于最新意图；停止在途时的新 scrub 显示不被旧 ACK 抹掉。
    if (lifecycle === this.v2Intent) {
      this.documents.setPlayhead(0)
      this.animatedPlayhead.value = null
    }
    this.playbackPauseUntil = null
    this.playbackHold = this.preview?.playback() ?? null
  }

  private v2ResetLocalIdle(commitDisplay = true): void {
    this.cancelV2LocalClock(null)
    this.playing.value = false
    this.v2Round = null
    this.v2State = 'idle'
    if (commitDisplay) {
      this.documents.setPlayhead(0)
      this.animatedPlayhead.value = null
    }
    this.playbackPauseUntil = null
  }

  /**
   * 文档工作流（打开 / 新建 / 重连重推）承接。
   *
   * 总是先按同一 v2 状态机做静态定位（`playbackId:null` / `epoch:null`），
   * ACK 后复核意图与边界才允许开播；定位期间同文档 update 成功时用精确成功
   * revision 与其快照重算范围，绝不用实时编辑草稿推长度。
   */
  async startDocumentPreview(input: {
    documentId: string
    revision: number
    contentEnd: number | null
    infinite: boolean
    start: number
    play: boolean
  }): Promise<void> {
    const port = this.v2Port()
    if (port === null) {
      throw new Error('模组未协商 editor.clock.v2')
    }
    this.v2NoteIntent()
    this.cancelPendingPlay()
    this.playTarget = null
    this.seekFlow.reset(false)
    this.cancelV2LocalClock(null)
    this.playing.value = false
    const lifecycle = this.v2Intent
    await this.v2Run(async (boundary) => {
      if (this.disposed || boundary !== this.v2Boundary) {
        return
      }
      if (!this.preview?.connected()) {
        throw new Error('播放连接已断开')
      }
      const context = await this.v2SyncDocument()
      // 等待握手 / 推送期间已换文档 / 连接：旧请求不能定位或开新轮。
      if (this.disposed || boundary !== this.v2Boundary) {
        return
      }
      if (context === null) {
        throw new Error('模组尚未确认当前脚本')
      }
      if (context.documentId !== input.documentId) {
        return
      }
      if (lifecycle !== this.v2Intent) {
        return
      }
      const start = Math.max(0, Number.isFinite(input.start) ? input.start : 0)
      // 打开 / 新建 / 重推统一先静态定位；最终定位 ACK 之前不开播。
      const ack = await this.v2StaticSeekNow(port, context, start, lifecycle, boundary)
      if (ack === null) {
        return
      }
      if (this.disposed || boundary !== this.v2Boundary || lifecycle !== this.v2Intent) {
        return
      }
      if (!input.play) {
        return
      }
      if (!this.preview?.connected()) {
        throw new Error('播放连接已断开')
      }
      const fresh = this.v2ExactPreview(input.documentId)
      if (fresh === null) {
        throw new Error('最新推送快照尚未就绪')
      }
      if (!fresh.context.settled) {
        throw new Error('最新脚本尚未推送成功')
      }
      const plan = this.v2Plan(start, undefined, fresh.extent)
      if (plan.empty) {
        return
      }
      await this.v2StartNewNow(port, fresh.context, start, plan.end, lifecycle, boundary)
    })
  }

  /**
   * 精确成功身份 + 其实际 payload 快照。
   *
   * 只认 `previewSync === ready` 且与 `previewSnapshot` 同修订的快照；不匹配
   * 时返回 `null`（调用方不得用实时草稿补长度）。`settled` 要求本地最新修订
   * 就是这次成功推送的修订。
   */
  private v2ExactPreview(documentId: string): {
    context: { documentId: string; revision: number; settled: boolean }
    extent: { contentEnd: number | null; infinite: boolean }
  } | null {
    const context = this.v2Context
    if (context === null || context.documentId !== documentId) {
      return null
    }
    const sync = this.documents.previewSync?.() ?? null
    const snapshot = this.documents.previewSnapshot?.() ?? null
    if (sync === null || sync.status !== 'ready'
      || snapshot === null
      || sync.documentId !== documentId
      || snapshot.documentId !== sync.documentId
      || snapshot.revision !== sync.revision) {
      return null
    }
    this.v2AdoptIdentity(sync.documentId, sync.revision)
    const latest = this.v2Context
    if (latest === null || latest.documentId !== documentId || latest.revision !== sync.revision) {
      return null
    }
    const summary = this.documents.summary()
    return {
      context: {
        documentId: latest.documentId,
        revision: latest.revision,
        settled: summary.revision === sync.revision,
      },
      extent: { contentEnd: snapshot.contentEnd, infinite: snapshot.infinite },
    }
  }

  /** 文档工作流 / 飞行检查的离散定位（走 v2 轮次身份或静态身份）。 */
  async seekDocumentPreview(time: number): Promise<void> {
    const target = Math.max(0, Number.isFinite(time) ? time : 0)
    this.v2NoteIntent()
    this.cancelPendingPlay()
    this.playTarget = target
    this.cancelV2LocalClock(this.clampSeekTime(this.displayPlayhead.value))
    this.playing.value = false
    this.documents.setPlayhead(target)
    await this.v2SendSeek(target)
  }

  /** 刷新显示用的时间；模组时间仍按原样写进会话。 */
  private readonly renderPlayback = (timestamp: number): void => {
    this.playheadFrame = undefined
    const sample = this.playbackSample
    const current = this.animatedPlayhead.value
    if (sample === null || current === null) return

    const deadline = sample.receivedAt + PLAYHEAD_SAMPLE_TIMEOUT_MS
    const at = Math.max(this.playheadFrameAt, Math.min(timestamp, deadline))
    const elapsed = (at - this.playheadFrameAt) / 1000
    const target = sample.time + Math.max(0, at - sample.receivedAt) / 1000
    // 小幅调速校准抖动，不用每条状态包直接跳到新位置。
    const rate = Math.max(0.5, Math.min(1.5, 1 + (target - current - elapsed) / 0.25))
    this.animatedPlayhead.value = current + elapsed * rate
    this.playheadFrameAt = at
    if (timestamp < deadline) {
      this.playheadFrame = this.frameClock?.request(this.renderPlayback)
    }
  }

  private holdPlaybackDisplay(): void {
    const clock = this.frameClock
    if (clock === undefined) return
    this.playbackPauseUntil = clock.now() + PLAYHEAD_SAMPLE_TIMEOUT_MS
    this.cancelPlaybackFrame()
  }

  private resetPlaybackDisplay(): void {
    this.cancelPlaybackFrame()
    this.animatedPlayhead.value = null
    this.playbackPauseUntil = null
  }

  private cancelPlaybackFrame(): void {
    if (this.playheadFrame !== undefined) {
      this.frameClock?.cancel(this.playheadFrame)
      this.playheadFrame = undefined
    }
    this.playbackSample = null
  }

  // ── 内部：提交 ───────────────────────────────────────────────

  private commit(command: DocCommand): CommitOutcome {
    const outcome = this.commands.commit(command)
    if (!outcome.ok) {
      const detail = outcome.error ?? '未知原因'
      this.notify(`操作被拒绝：${detail}`, 'error')
    } else if (outcome.warnings.length > 0) {
      this.notify(outcome.warnings[0], 'warning')
    }
    return outcome
  }

  private fail(reason: string): CommitOutcome {
    this.notify(reason, 'warning')
    return { ok: false, error: reason, warnings: [] }
  }

  // ── 内部：片段构造 ───────────────────────────────────────────

  private appendTime(track: TrackViewEntry): number {
    if (track.clips.length === 0) {
      return Math.max(0, this.displayPlayhead.value)
    }
    let end = 0
    for (const clip of track.clips) {
      const candidate = clip.duration > 0 ? clip.start + clip.duration : clip.start
      end = Math.max(end, candidate)
    }
    return Math.max(0, end)
  }

  /** 构造内置七轨的最小可编辑片段；事件轨用目录初值建安全占位记录。 */
  private buildMinimalClip(type: string, atTime: number, id: string): JsonObject {
    const objects: JsonObject = {}
    for (const [path, fallback] of this.defaultObjectsFor(type)) {
      objects[path] = {
        value: SAFE_CLIP_VALUES[type as BuiltinTrackType]?.[path]
          ?? defaultValueOf(this.catalog, type, path, fallback),
      }
    }
    if (type === 'EVENT' || type === 'MOD_EVENT') {
      this.seedEventRecord(type, objects)
    }
    return {
      id,
      start_time: Math.max(0, atTime),
      duration: 5,
      loop: false,
      loop_count: -1,
      loop_mode: 'repeat',
      objects,
    }
  }

  /** 事件记录初值：EVENT 写新结构的空命令占位；MOD_EVENT 仍取 `event_type` 目录默认。 */
  private seedEventRecord(type: 'EVENT' | 'MOD_EVENT', objects: JsonObject): void {
    if (type === 'EVENT') {
      objects.command = { keyframes: [{ time: 0, value: '' }] }
      return
    }
    const eventType = defaultValueOf(this.catalog, type, 'event_type', 'mod_event')
    objects.mod_event = { keyframes: [{ time: 0, value: { event_type: eventType, data: {} } }] }
  }

  private defaultObjectsFor(type: string): ReadonlyArray<readonly [string, JsonValue]> {
    return TRACK_CLIP_DEFAULTS[type as BuiltinTrackType] ?? []
  }

  // ── 内部：剪贴板 ─────────────────────────────────────────────

  private buildClipboard(keys: readonly string[]): TimelineClipboardEntry[] | null {
    if (keys.length === 0) {
      this.notify('没有选中片段', 'info')
      return null
    }
    const entries: TimelineClipboardEntry[] = []
    for (const key of keys) {
      const found = this.clipOf(key)
      if (found === undefined) {
        continue
      }
      const objects = this.documents.clipObjects(key)
      if (objects === null) {
        continue
      }
      entries.push({
        trackType: found.track.type,
        start: found.clip.start,
        duration: found.clip.duration,
        loop: found.clip.loop,
        ...(found.clip.loopCount === undefined ? {} : { loopCount: found.clip.loopCount }),
        label: found.clip.label,
        objects,
      })
    }
    if (entries.length === 0) {
      this.notify('选中的片段已不存在', 'warning')
      return null
    }
    return entries
  }

  private targetTrackFor(entries: readonly TimelineClipboardEntry[]): TrackViewEntry | undefined {
    const primary = this.primaryClipKey.value
    const primaryFound = primary === undefined ? undefined : this.clipOf(primary)
    const target = primaryFound?.track ?? this.activeTrack.value
    if (target === undefined) {
      this.notify('没有目标轨道', 'warning')
      return undefined
    }
    const type = entries[0]?.trackType
    for (const entry of entries) {
      if (entry.trackType !== type) {
        this.notify('多选片段跨轨道类型，不能一次粘贴', 'warning')
        return undefined
      }
    }
    if (type !== target.type) {
      this.notify(`目标轨道类型不匹配：${trackLabel(target.type)} ≠ ${trackLabel(type ?? '')}`, 'warning')
      return undefined
    }
    return target
  }

  private pasteEntries(
    entries: readonly TimelineClipboardEntry[],
    atTime: number,
    targetTrackId?: string,
  ): boolean {
    const target = targetTrackId === undefined
      ? this.targetTrackFor(entries)
      : findTrack(this.view.value, targetTrackId)
    if (target === undefined) {
      if (targetTrackId !== undefined) {
        this.notify('目标轨道不存在', 'warning')
      }
      return false
    }
    const type = entries[0]?.trackType
    for (const entry of entries) {
      if (entry.trackType !== target.type) {
        this.notify(`目标轨道类型不匹配：${trackLabel(target.type)} ≠ ${trackLabel(entry.trackType)}`, 'warning')
        return false
      }
    }
    const earliest = Math.min(...entries.map((entry) => entry.start))
    const existing = new Set<string>()
    for (const track of this.tracks.value) {
      for (const clip of track.clips) {
        if (clip.clipId !== undefined) {
          existing.add(clip.clipId)
        }
      }
    }
    const clips: JsonObject[] = []
    const ids: string[] = []
    for (const entry of entries) {
      const id = nextClipId(existing)
      existing.add(id)
      ids.push(id)
      const start = Math.max(0, atTime + (entry.start - earliest))
      clips.push({
        id,
        start_time: start,
        duration: entry.duration,
        loop: entry.loop,
        ...(entry.loopCount === undefined ? {} : { loop_count: entry.loopCount }),
        loop_mode: 'repeat',
        objects: cloneJson(entry.objects),
      })
    }
    const outcome = this.commit({
      kind: 'timeline.pasteClips',
      targetTrackId: target.trackId,
      atTime: Math.max(0, atTime),
      clips,
    })
    if (!outcome.ok) {
      return false
    }
    this.setActiveTrack(target.trackId)
    const fresh = this.view.value
    if (fresh !== null) {
      const created: string[] = []
      for (const track of fresh.tracks) {
        for (const clip of track.clips) {
          if (clip.clipId !== undefined && ids.includes(clip.clipId)) {
            created.push(clip.clipKey)
          }
        }
      }
      if (created.length > 0) {
        this.commands.selectMany(created)
      }
    }
    return true
  }

  // ── 内部：脚本 A-B ───────────────────────────────────────────

  private setLoopEndpoint(edge: 'start' | 'end', time: number): boolean {
    if (!Number.isFinite(time)) {
      return false
    }
    const finite = this.displayRange.value.finiteEnd
    const infinite = this.displayRange.value.infinite
    if (!infinite && (finite === null || finite <= 0)) {
      this.notify('没有有限内容，不能设置 A-B', 'warning')
      return false
    }
    const existingStart = this.view.value?.loopStart ?? null
    const existingEnd = this.view.value?.loopEnd ?? null
    if (edge === 'start') {
      const start = Math.max(0, time)
      if (existingEnd !== null && start >= existingEnd) {
        this.notify('循环入点必须早于循环出点', 'warning')
        return false
      }
      return this.commit({ kind: 'timeline.setLoop', loopStart: start }).ok
    }
    const start = existingStart ?? 0
    let end = Math.max(0, time)
    if (finite !== null && finite > 0) {
      end = Math.min(end, finite)
    }
    if (infinite && end < start + 0.5) {
      this.notify('无限内容的 A-B 长度至少 0.5s', 'warning')
      return false
    }
    if (end <= start) {
      this.notify('循环出点必须晚于循环入点', 'warning')
      return false
    }
    return this.commit({ kind: 'timeline.setLoop', loopEnd: end }).ok
  }
}

// ── 单例（命令与面板共用） ─────────────────────────────────────

let installed: TimelineController | null = null

/** 取/建插件级控制器；服务缺失时抛错（由调用方的 enabled 守卫先拦住）。 */
export function ensureTimelineController(services: ServiceRegistry): TimelineController {
  if (installed !== null) {
    return installed
  }
  installed = new TimelineController(services)
  return installed
}

/** 面板使用：与命令共用同一实例。 */
export function useTimelineController(ctx: PanelContext): TimelineController {
  return ensureTimelineController(ctx.services)
}

/** 已安装的控制器（自检 / 调试；没有返回 null）。 */
export function peekTimelineController(): TimelineController | null {
  return installed
}

/** 插件卸载：只释放自己安装的实例。 */
export function disposeTimelineController(controller: TimelineController): void {
  if (installed !== controller) {
    controller.dispose()
    return
  }
  controller.dispose()
  installed = null
}
