/**
 * WebUI 协议常量与消息形状（04-09）。
 *
 * 协议事实来自主模组 `webui/WebSocketSession.java` / `PreviewProtocol.java`；
 * 这里只有类型与常量，不含连接逻辑。信封：`{type, data, id}`，回执沿用同一 `id`，
 * 错误回执为 `{type:'error', data:{error}}`。
 */
import type { JsonObject, JsonValue } from '../../../core/doc/types.ts'

/** 默认端点；token 通过查询串追加。 */
export const WEBUI_DEFAULT_URL = 'ws://127.0.0.1:8765/ws'

/** 断线重连初始间隔（退避基数）。 */
export const WEBUI_RECONNECT_MS = 1500
/** 退避基数：首次失败后等待的毫秒数。 */
export const WEBUI_RECONNECT_BASE_MS = 1500
/** 退避上限：两次自动重连之间最长等待。 */
export const WEBUI_RECONNECT_MAX_MS = 15000
/** 连续失败达到此次数后停止自动重连，等待用户显式重试。 */
export const WEBUI_RECONNECT_MAX_ATTEMPTS = 8
export const WEBUI_EDITOR_CLOCK_CAPABILITY = 'editor.clock'
export const WEBUI_EDITOR_CLOCK_V2_CAPABILITY = 'editor.clock.v2'
/** v1 控制/样本的时钟标识。 */
export const WEBUI_CLOCK_EDITOR = 'editor'
/** v2 控制/样本的时钟标识；仅在协商 `editor.clock.v2` 后发送。 */
export const WEBUI_CLOCK_EDITOR_V2 = 'editor-v2'

/** 消息类型常量（服务端权威）。 */
export const WEBUI_MESSAGE = {
  hello: 'hello',
  helloAck: 'hello_ack',
  scriptList: 'script.list',
  scriptLoad: 'script.load',
  scriptNew: 'script.new',
  scriptSave: 'script.save',
  scriptDelete: 'script.delete',
  scriptValidate: 'script.validate',
  scriptGraph: 'script.graph',
  scriptGraphInvalidated: 'script.graph.invalidated',
  scriptRequiresMutate: 'script.requires.mutate',
  scriptRefsPreview: 'script.refs.preview',
  scriptRefsApply: 'script.refs.apply',
  graphLayoutGet: 'graph.layout.get',
  graphLayoutPut: 'graph.layout.put',
  editorPushScript: 'editor.pushScript',
  editorSeek: 'editor.seek',
  editorPlay: 'editor.play',
  editorSyncTime: 'editor.syncTime',
  editorPause: 'editor.pause',
  editorStop: 'editor.stop',
  editorAck: 'editor.ack',
  editorPreviewConfig: 'editor.previewConfig',
  flightEnter: 'flight.enter',
  flightState: 'flight.state',
  flightExit: 'flight.exit',
  playbackState: 'playback.state',
  previewStats: 'preview.stats',
  error: 'error',
} as const

export type WebUiMessageType = (typeof WEBUI_MESSAGE)[keyof typeof WEBUI_MESSAGE]

/** 信封。 */
export interface WebUiEnvelope<T = unknown> {
  type: string
  data?: T
  id?: string
}

/** `hello` → `hello_ack`。 */
export interface HelloAck {
  version?: string
  schemaHash?: string
  capabilities?: string[]
}

export interface ScriptListResult {
  files: string[]
}

export interface ScriptLoadRequest {
  path: string
}

export interface ScriptLoadResult {
  path: string
  doc: JsonValue
}

export interface ScriptSaveRequest {
  path: string
  doc: JsonObject
}

export interface ScriptSaveResult {
  path: string
  /** 服务端是否已通知播放器；编辑器不依赖该字段判断保存成功。 */
  serverNotified?: boolean
}

export interface ScriptDeleteRequest {
  path: string
}

export interface ScriptValidateRequest {
  doc: JsonObject
}

export interface ScriptValidateResult {
  ok: boolean
  /** 原始 issue 文本；警告以 `[警告] ` 开头（03 的 `ValidationBridge` 解析）。 */
  issues: string[]
}

/** `editor.pushScript` 的同步模式：首次取代当前脚本；同文档修订保留游戏时间状态。 */
export type PushScriptMode = 'replace' | 'update'

/**
 * `editor.pushScript` 请求。
 *
 * 身份字段固定随请求发送：`documentId` 是本次活跃文档打开时的唯一身份（不是 `meta.id`），
 * `revision` 单调递增。服务端在 `editor.ack` 里回显这两个字段。
 */
export interface PushScriptRequest {
  script: string
  documentId: string
  revision: number
  mode: PushScriptMode
}

/**
 * `editor.ack` 回执（`op: 'pushScript'`）。
 *
 * `documentId` / `revision` 必须是请求身份的原样回显；缺字段说明该模组不支持此同步，
 * 编辑器不得宣告成功。
 */
export interface EditorAckPayload {
  op?: string
  ok?: boolean
  documentId?: string
  revision?: number
  reason?: string
  issues?: string[]
  /** v2 播放标识；初始静态定位/终止后可能为空。 */
  playbackId?: string | null
  epoch?: number | null
  /** 成功后的脚本绝对秒（暂停回执为停住的秒数）。 */
  time?: number
  state?: EditorPlaybackStateName
}

/** `editor.ack.state` 的所有者状态。 */
export type EditorPlaybackStateName = 'idle' | 'playing' | 'paused' | 'ended'

/** v2 控制与样本共有的线上字段。 */
export interface EditorClockV2Fields {
  clock: typeof WEBUI_CLOCK_EDITOR_V2
  documentId: string
  revision: number
}

/** `editor.play` 开播：`end: null` 表示无限内容且无显式范围。 */
export interface EditorPlayStartRequest extends EditorClockV2Fields {
  mode: 'start'
  playbackId: string
  start: number
  end: number | null
}

/** `editor.play` 续播：保留本轮上限与实际暂停位置，不重新 seek。 */
export interface EditorPlayResumeRequest extends EditorClockV2Fields {
  mode: 'resume'
  playbackId: string
  epoch: number
}

/** `editor.pause`：冻结实际播放头，不 seek。 */
export interface EditorPauseRequest extends EditorClockV2Fields {
  playbackId: string
  epoch: number
}

/** `editor.seek`：初始静态定位使用 `playbackId: null`、`epoch: null`。 */
export interface EditorSeekV2Request extends EditorClockV2Fields {
  playbackId: string | null
  epoch: number | null
  time: number
}

/** `editor.stop`：结束本轮并归零；可继续显示第 0 帧。 */
export interface EditorStopRequest extends EditorClockV2Fields {
  playbackId: string
  epoch: number
}

/** `editor.syncTime`：无回执样本，可合并/丢弃。 */
export interface EditorSyncTimeV2Request extends EditorClockV2Fields {
  playbackId: string
  epoch: number
  time: number
}

/** `editor.pushScript` 回执解析结果（`ok` 只代表服务端接受，不代表已出帧）。 */
export interface PushScriptResult {
  ok: boolean
  reason?: string
  /** 服务端回显的身份；缺省 = 不支持身份同步。 */
  documentId?: string
  revision?: number
  issues?: string[]
}

export interface SeekRequest {
  time: number
}

/** 服务端忽略请求字段，回执固定 1080p60。 */
export interface PreviewConfigResult {
  mode: string
  width: number
  height: number
  fps: number
  encoder: boolean
  keyframeIntervalSeconds: number
}

export interface PlaybackStatePayload {
  time: number
  playing: boolean
  /** v2 所有者状态补充字段；v1 推送只有 `time` / `playing`。 */
  clock?: string
  documentId?: string
  revision?: number
  playbackId?: string | null
  epoch?: number | null
  state?: EditorPlaybackStateName
}

/**
 * 飞控线上姿态字段（`flight.enter` / `flight.state` / 保存退出的公共部分）。
 *
 * 线上是扁平数值；`absolute` 只说明玩家姿态的参考系，编辑器槽位不存该标记。
 */
export interface FlightPoseFields {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  roll: number
  fov: number
  zoom: number
  absolute: boolean
}

/** `flight.enter` / `flight.state` 推送（10Hz 状态与进入共用形状）。 */
export type FlightEnterPayload = FlightPoseFields
export type FlightStatePayload = FlightPoseFields

/** 取消退出：只带 `cancelled: true`，不得写槽。 */
export interface FlightExitCancelledPayload {
  cancelled: true
}

/** 保存退出：完整姿态 + 玩家基准点。 */
export interface FlightExitSavedPayload extends FlightPoseFields {
  cancelled: false
  baseX: number
  baseY: number
  baseZ: number
}

/** `flight.exit` 的可辨识联合：取消 / 保存退出。 */
export type FlightExitPayload = FlightExitCancelledPayload | FlightExitSavedPayload

export interface ErrorPayload {
  error?: string
}
