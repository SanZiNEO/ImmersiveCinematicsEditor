/**
 * `meta.camera_handoff` 的 UI 侧读取 / 校验 / 构造。
 *
 * 契约（逐字）：`{ track?, enter?, exit? }`；`track` 只引用 CAMERA **轨道对象**原始 `id`，
 * 单条 CAMERA 轨可省略，多条 CAMERA 轨必须显式且唯一匹配；`enter` / `exit` =
 * `{ enabled?, duration? }`，`enabled` 缺省 true、`duration` 缺省 5 秒且非负有限（0 = 关闭）。
 * 顶层对象省略 = 不交接；`null` 也按模组 parser 的「不交接」处理，但面板不会自动把二者互换。
 *
 * 本模块只服务面板：不写文档、不读服务，缺省值只用于显示，绝不物化。
 */
import { isJsonObject } from '../../core/doc/json.ts'
import type { JsonObject, JsonValue } from '../../core/doc/types.ts'

export const CAMERA_HANDOFF_KEY = 'camera_handoff'
export const CAMERA_HANDOFF_DEFAULT_DURATION = 5
export const CAMERA_HANDOFF_STAGE_KEYS = ['enter', 'exit'] as const
export type CameraHandoffStageKey = (typeof CAMERA_HANDOFF_STAGE_KEYS)[number]

export const CAMERA_HANDOFF_STAGE_LABELS: Readonly<Record<CameraHandoffStageKey, string>> = {
  enter: '进入',
  exit: '退出',
}

/** 一条可引用的 CAMERA 轨道（只来自文档 `timeline.tracks` 里 `type: "CAMERA"` 的对象）。 */
export interface CameraHandoffTrack {
  /** 仅用于列表 key；不参与 track 匹配。 */
  key: string
  /** 文档原始 `track.id`；缺失为 `undefined`，空字符串是可匹配的原始值。 */
  id?: string
  label: string
}

/** 一个阶段的可编辑状态；`null` = 字段缺省（不写）。 */
export interface CameraHandoffStageDraft {
  /** 原值是否有这个阶段对象（空对象也算）。 */
  present: boolean
  enabled: boolean | null
  duration: number | null
}

export interface CameraHandoffDraft {
  /** `null` = 省略 track（仅单条 CAMERA 轨合法；多条 CAMERA 轨时提交前会被拒绝）。 */
  track: string | null
  stages: Record<CameraHandoffStageKey, CameraHandoffStageDraft>
}

export interface CameraHandoffParse {
  /** absent = 字段不存在；null = 显式 null（不交接）；object = 对象；invalid = 其它值。 */
  kind: 'absent' | 'null' | 'object' | 'invalid'
  draft: CameraHandoffDraft
  /** 原值结构问题；不写入、不自动修复，由用户动作触发重写。 */
  issues: string[]
}

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(['track', 'enter', 'exit'])
const STAGE_KEYS: ReadonlySet<string> = new Set(['enabled', 'duration'])

function hasOwn(object: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function emptyStageDraft(): CameraHandoffStageDraft {
  return { present: false, enabled: null, duration: null }
}

export function emptyCameraHandoffDraft(): CameraHandoffDraft {
  return {
    track: null,
    stages: { enter: emptyStageDraft(), exit: emptyStageDraft() },
  }
}

export function cloneCameraHandoffDraft(draft: CameraHandoffDraft): CameraHandoffDraft {
  return {
    track: draft.track,
    stages: {
      enter: { ...draft.stages.enter },
      exit: { ...draft.stages.exit },
    },
  }
}

/** 读原始值；只留下合法的已知叶子，问题单独返回。 */
export function parseCameraHandoff(value: JsonValue | undefined): CameraHandoffParse {
  const draft = emptyCameraHandoffDraft()
  if (value === undefined) {
    return { kind: 'absent', draft, issues: [] }
  }
  if (value === null) {
    return { kind: 'null', draft, issues: [] }
  }
  if (!isJsonObject(value)) {
    return {
      kind: 'invalid',
      draft,
      issues: ['camera_handoff 需要对象或 null（null = 不交接）'],
    }
  }

  const issues: string[] = []
  for (const key of Object.keys(value)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      issues.push(`未知子字段: ${key}`)
    }
  }

  if (hasOwn(value, 'track')) {
    if (typeof value.track === 'string') {
      draft.track = value.track
    } else {
      issues.push('track 需要 CAMERA 轨道 id（字符串）')
    }
  }

  for (const stageKey of CAMERA_HANDOFF_STAGE_KEYS) {
    if (!hasOwn(value, stageKey)) {
      continue
    }
    const rawStage = value[stageKey]
    if (!isJsonObject(rawStage)) {
      issues.push(`${stageKey} 需要对象（{ enabled?, duration? }）`)
      continue
    }
    const stage = draft.stages[stageKey]
    stage.present = true
    for (const key of Object.keys(rawStage)) {
      if (!STAGE_KEYS.has(key)) {
        issues.push(`${stageKey}.${key}: 未知子字段`)
      }
    }
    if (hasOwn(rawStage, 'enabled')) {
      if (typeof rawStage.enabled === 'boolean') {
        stage.enabled = rawStage.enabled
      } else {
        issues.push(`${stageKey}.enabled 需要布尔值`)
      }
    }
    if (hasOwn(rawStage, 'duration')) {
      const duration = rawStage.duration
      if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
        stage.duration = duration
      } else {
        issues.push(`${stageKey}.duration 需要非负有限数字（0 = 关闭）`)
      }
    }
  }

  return { kind: 'object', draft, issues }
}

/** 有效显示值：缺省不写，只用于 UI。 */
export function cameraHandoffStageEnabled(stage: CameraHandoffStageDraft): boolean {
  return stage.enabled ?? true
}

export function cameraHandoffStageDuration(stage: CameraHandoffStageDraft): number {
  return stage.duration ?? CAMERA_HANDOFF_DEFAULT_DURATION
}

/** 把编辑态按契约构造成 JSON；不写任何缺省叶子。 */
export function buildCameraHandoffValue(draft: CameraHandoffDraft): JsonObject {
  const value: JsonObject = {}
  if (draft.track !== null) {
    value.track = draft.track
  }
  for (const stageKey of CAMERA_HANDOFF_STAGE_KEYS) {
    const stage = draft.stages[stageKey]
    if (!stage.present && stage.enabled === null && stage.duration === null) {
      continue
    }
    const rawStage: JsonObject = {}
    if (stage.enabled !== null) {
      rawStage.enabled = stage.enabled
    }
    if (stage.duration !== null) {
      rawStage.duration = stage.duration
    }
    value[stageKey] = rawStage
  }
  return value
}

export interface CameraHandoffTrackCheck {
  ok: boolean
  message?: string
}

/**
 * 校验 `track` 与文档 CAMERA 轨道是否一致。
 *
 * - 单条 CAMERA 轨：`track` 可省略；显式时必须是那条轨的原始 `id`（空字符串也算）；
 * - 多条 CAMERA 轨：`track` 必填，且必须唯一匹配一条 CAMERA 轨的原始 `id`；
 * - 同名非 CAMERA 轨道不参与；重复 CAMERA `id` 不唯一，拒绝。
 */
export function checkCameraHandoffTrack(
  track: string | null,
  cameraTracks: readonly CameraHandoffTrack[],
): CameraHandoffTrackCheck {
  if (cameraTracks.length === 0) {
    return { ok: false, message: '文档没有 CAMERA 轨道，不能写入镜头交接' }
  }
  if (track === null) {
    if (cameraTracks.length === 1) {
      return { ok: true }
    }
    return { ok: false, message: '有多条 CAMERA 轨道，必须显式选择 track' }
  }
  const matches = cameraTracks.filter((candidate) => candidate.id !== undefined && candidate.id === track)
  if (matches.length === 0) {
    return { ok: false, message: 'track 未匹配任何 CAMERA 轨道 id' }
  }
  if (matches.length > 1) {
    return { ok: false, message: 'track 匹配多条 CAMERA 轨道 id，引用不唯一' }
  }
  return { ok: true }
}

export interface CameraHandoffDurationParse {
  ok: boolean
  value?: number
  message?: string
}

/** 时长输入：非负有限数字；空串不算缺省，缺省由「回缺省」动作表达。 */
export function parseCameraHandoffDuration(raw: string): CameraHandoffDurationParse {
  const text = raw.trim()
  if (text === '') {
    return { ok: false, message: '需要一个非负有限数字；回缺省请用「回缺省」' }
  }
  const value = Number(text)
  if (!Number.isFinite(value)) {
    return { ok: false, message: '需要有限数字' }
  }
  if (value < 0) {
    return { ok: false, message: 'duration 不能为负（0 = 关闭）' }
  }
  return { ok: true, value }
}
