/**
 * 0.3.5（脚本 version 3）到当前格式的纯转换。
 *
 * 规则来自模组 0.3.5 源码（c16b98e）的 MetaSchemas / ScriptParser /
 * CinematicController 与当前真实 Schema：
 * - 旧 HUD 开关三态回落 hide_hud（缺省 true = 隐藏），新 screen_layers 是「显示」极性；
 * - 旧 EVENT 记录对象 objects.event 转为新 objects.command 字符串记录；
 * - modifier 缺 channels 时只在能从六个相机通道键反推时补齐，否则拒绝；
 * - 无法证明等价的旧字段（hard_hide_hud、EVENT position 等）明确报错，不静默丢弃。
 */
import type { JsonObject, JsonValue } from '../../core/doc/types.ts'
import { cloneJson, isJsonObject } from '../../core/doc/json.ts'

export interface LegacyV3ConvertResult {
  ok: boolean
  doc: JsonObject | null
  changes: string[]
  errors: string[]
}

const LEGACY_META_KEYS = [
  'version',
  'hide_hud',
  'hide_arm',
  'suppress_bob',
  'suppress_distortion',
  'hide_chat',
  'hide_scoreboard',
  'hide_action_bar',
  'hide_title',
  'hide_subtitles',
  'hide_hotbar',
  'hide_crosshair',
  'hide_bossbar',
  'hide_skip_hud',
  'hud_layers',
  'hard_hide_hud',
  'render_player_model',
] as const

/** 旧单项开关 → 新规范层名（旧值 = 隐藏，新值 = 显示）。 */
const FIXED_HUD_LAYERS: ReadonlyArray<readonly [string, string]> = [
  ['hide_hotbar', 'hud.hotbar'],
  ['hide_crosshair', 'hud.crosshair'],
  ['hide_chat', 'hud.chat'],
  ['hide_scoreboard', 'hud.scoreboard'],
  ['hide_bossbar', 'hud.bossbar'],
  ['hide_subtitles', 'hud.subtitle'],
  ['hide_action_bar', 'hud.action_bar'],
  ['hide_title', 'hud.title'],
  ['hide_skip_hud', 'hud.skip_prompt'],
]

/** 旧 hud_layers 动态键别名（固定分类仍以单项开关为准）。 */
const LAYER_ALIASES: Readonly<Record<string, string>> = {
  hotbar: 'hud.hotbar',
  crosshair: 'hud.crosshair',
  chat: 'hud.chat',
  scoreboard: 'hud.scoreboard',
  bossbar: 'hud.bossbar',
  subtitles: 'hud.subtitle',
  action_bar: 'hud.action_bar',
  title: 'hud.title',
  skip_hud: 'hud.skip_prompt',
  health: 'hud.health',
  experience: 'hud.experience',
  arm: 'viewmodel',
  bob: 'view_bobbing',
}

const FIXED_ALIAS_KEYS = new Set(Object.keys(LAYER_ALIASES).filter((key) => key !== 'health' && key !== 'experience'))
const CAMERA_CHANNEL_NAMES = ['position', 'yaw', 'pitch', 'roll', 'fov', 'zoom'] as const

interface ClipLocation {
  clip: JsonObject
  trackType: string | null
}

function stringValue(value: JsonValue | undefined): string | null {
  return typeof value === 'string' ? value : null
}

function boolMeta(meta: JsonObject, key: string, errors: string[], nullable = false): boolean | null {
  if (!(key in meta)) return null
  const value = meta[key]
  if (value === null && nullable) return null
  if (typeof value !== 'boolean') {
    errors.push(`meta.${key} 需要布尔值`)
    return null
  }
  return value
}

function eachClip(doc: JsonObject): ClipLocation[] {
  const out: ClipLocation[] = []
  const timeline = isJsonObject(doc.timeline) ? doc.timeline : null
  const tracks = timeline !== null && Array.isArray(timeline.tracks) ? timeline.tracks : []
  for (const track of tracks) {
    if (!isJsonObject(track)) continue
    const trackType = stringValue(track.type)
    const clips = Array.isArray(track.clips) ? track.clips : []
    for (const clip of clips) {
      if (isJsonObject(clip)) out.push({ clip, trackType })
    }
  }
  const standalone = Array.isArray(doc.clips) ? doc.clips : []
  for (const clip of standalone) {
    if (isJsonObject(clip)) out.push({ clip, trackType: stringValue(clip.track) })
  }
  return out
}

/** 是否值得进入旧版扫描列表：version=3，或存在当前契约已移除的旧字段/旧结构。 */
export function isLegacyV3Candidate(doc: JsonObject): boolean {
  const meta = isJsonObject(doc.meta) ? doc.meta : null
  if (meta !== null) {
    // 显式版本号优先：非 3 的版本一律不进入旧版扫描。
    if ('version' in meta) return meta.version === 3
    if (LEGACY_META_KEYS.some((key) => key in meta)) return true
  }
  for (const { clip, trackType } of eachClip(doc)) {
    const objects = isJsonObject(clip.objects) ? clip.objects : null
    if (objects !== null) {
      if ('event' in objects) return true
      const modifier = isJsonObject(objects.modifier) ? objects.modifier : null
      const value = modifier !== null && isJsonObject(modifier.value) ? modifier.value : null
      if (value !== null && !Array.isArray(value.channels)) return true
    }
    if ('event_type' in clip && trackType === 'EVENT') return true
  }
  return false
}

function buildScreenLayers(meta: JsonObject, changes: string[], errors: string[]): JsonObject {
  const baselineHidden = boolMeta(meta, 'hide_hud', errors) ?? true
  const hideArm = boolMeta(meta, 'hide_arm', errors, true)
  const suppressBob = boolMeta(meta, 'suppress_bob', errors, true)
  const suppressDistortion = boolMeta(meta, 'suppress_distortion', errors, true)
  const renderPlayerModel = boolMeta(meta, 'render_player_model', errors, true)

  const layers: JsonObject = {}
  const setLayer = (key: string, hidden: boolean): void => {
    layers[key] = !hidden
  }

  // 旧 hude_hud 同时覆盖 health / experience 等无单项开关的 HUD 层。
  setLayer('hud.health', baselineHidden)
  setLayer('hud.experience', baselineHidden)
  for (const [, layer] of FIXED_HUD_LAYERS) setLayer(layer, baselineHidden)

  for (const [legacyKey, layer] of FIXED_HUD_LAYERS) {
    const override = boolMeta(meta, legacyKey, errors, true)
    if (override !== null) setLayer(layer, override)
  }
  setLayer('viewmodel', hideArm ?? baselineHidden)
  setLayer('view_bobbing', suppressBob ?? baselineHidden)
  setLayer('screen_effects', suppressDistortion ?? suppressBob ?? baselineHidden)
  setLayer('player_model', renderPlayerModel === false)

  if ('hud_layers' in meta && meta.hud_layers !== null) {
    if (!isJsonObject(meta.hud_layers)) {
      errors.push('meta.hud_layers 需要对象 {层名: 布尔}')
    } else {
      for (const [rawKey, rawValue] of Object.entries(meta.hud_layers)) {
        if (typeof rawValue !== 'boolean') {
          errors.push(`meta.hud_layers.${rawKey} 需要布尔值`)
          continue
        }
        // 旧固定分类优先于 hud_layers；健康/经验属于动态分支，仍可覆盖。
        if (FIXED_ALIAS_KEYS.has(rawKey)) continue
        const layer = LAYER_ALIASES[rawKey] ?? rawKey
        layers[layer] = !rawValue
      }
    }
  }

  if ('hard_hide_hud' in meta && meta.hard_hide_hud !== null && meta.hard_hide_hud !== false) {
    errors.push('meta.hard_hide_hud 无法等价映射到 screen_layers，请人工确认')
  }

  changes.push('meta HUD 开关 → meta.screen_layers（显示极性）')
  return layers
}

function nonEmptyPosition(value: JsonValue | undefined): boolean {
  if (value === undefined || value === null) return false
  if (isJsonObject(value)) return Object.keys(value).length > 0
  return true
}

function convertOldEventObjects(
  clip: JsonObject,
  objects: JsonObject,
  clipEventType: string | null,
  changes: string[],
  errors: string[],
): void {
  const oldEvent = objects.event
  if (!isJsonObject(oldEvent)) {
    errors.push('objects.event 需要对象')
    return
  }
  if ('command' in objects) {
    errors.push('objects.event 与 objects.command 同时存在，无法判断以哪份为准')
    return
  }
  for (const key of Object.keys(oldEvent)) {
    if (key !== 'value' && key !== 'keyframes') {
      errors.push(`objects.event 存在未知键 ${key}`)
    }
  }

  const staticValue = isJsonObject(oldEvent.value) ? oldEvent.value : null
  if ('value' in oldEvent && !isJsonObject(oldEvent.value)) {
    errors.push('objects.event.value 需要对象')
  }
  const defaultEventType = clipEventType
    ?? stringValue(staticValue?.event_type)
    ?? 'command'
  if (defaultEventType !== 'command') {
    errors.push(`旧 EVENT 仅支持 event_type=command，实际 ${defaultEventType}`)
  }

  const records: JsonValue[] = []
  const rawKeyframes = oldEvent.keyframes
  if (rawKeyframes !== undefined && !Array.isArray(rawKeyframes)) {
    errors.push('objects.event.keyframes 需要数组')
  }
  const keyframes = Array.isArray(rawKeyframes) ? rawKeyframes : []
  let lastTime = Number.NEGATIVE_INFINITY
  for (let index = 0; index < keyframes.length; index += 1) {
    const item = keyframes[index]
    const path = `objects.event.keyframes[${index}]`
    if (!isJsonObject(item)) {
      errors.push(`${path} 需要对象`)
      continue
    }
    const time = item.time
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) {
      errors.push(`${path}.time 需要非负有限数字`)
      continue
    }
    if (time < lastTime) errors.push(`${path}.time 必须按升序排列`)
    lastTime = time
    const value = item.value
    let command = ''
    if (typeof value === 'string') {
      command = value
    } else if (isJsonObject(value)) {
      const eventType = value.event_type === undefined ? defaultEventType : value.event_type
      if (eventType !== 'command') {
        errors.push(`${path}.value.event_type 仅支持 command`)
      }
      if (value.command !== undefined) {
        if (typeof value.command !== 'string') {
          errors.push(`${path}.value.command 需要字符串`)
        } else {
          command = value.command
        }
      }
      if (nonEmptyPosition(value.position)) {
        errors.push(`${path}.value.position 无法自动迁移到新 EVENT，请人工处理`)
      }
      for (const key of Object.keys(value)) {
        if (key !== 'event_type' && key !== 'command' && key !== 'position') {
          errors.push(`${path}.value 存在未知键 ${key}`)
        }
      }
    } else if (value !== undefined) {
      errors.push(`${path}.value 需要字符串或对象`)
    }
    records.push({ time, value: command })
  }

  if (records.length === 0 && staticValue !== null) {
    if (nonEmptyPosition(staticValue.position)) {
      errors.push('objects.event.value.position 无法自动迁移到新 EVENT，请人工处理')
    }
    if (staticValue.command !== undefined && typeof staticValue.command !== 'string') {
      errors.push('objects.event.value.command 需要字符串')
    }
    const command = typeof staticValue.command === 'string' ? staticValue.command : ''
    if (command !== '') records.push({ time: 0, value: command })
  }

  delete objects.event
  if (records.length > 0) {
    objects.command = { keyframes: records }
    changes.push(`EVENT objects.event → objects.command（${records.length} 条）`)
  } else {
    changes.push('删除空 EVENT objects.event 占位')
  }
  if ('event_type' in clip) delete clip.event_type
}

function convertModifier(objects: JsonObject, path: string, changes: string[], errors: string[]): void {
  if (!('modifier' in objects)) return
  if (!isJsonObject(objects.modifier)) {
    errors.push(`${path}.objects.modifier 需要对象`)
    return
  }
  const modifier = objects.modifier
  if (!isJsonObject(modifier.value)) {
    errors.push(`${path}.objects.modifier.value 需要对象`)
    return
  }
  const value = modifier.value
  if (Array.isArray(value.channels)) return
  const channels = CAMERA_CHANNEL_NAMES.filter((name) => name in value)
  if (channels.length === 0) {
    errors.push(`${path}.objects.modifier 缺少 channels，且无法从通道值反推，请人工处理`)
    return
  }
  value.channels = channels
  changes.push(`${path}.objects.modifier.channels 补为 ${channels.join('/')}`)
}

/**
 * 把 0.3.5 脚本转换为当前格式。输入不会被修改。
 *
 * 只要出现无法证明等价的旧数据就返回 ok=false；调用方不得落盘半成品。
 */
export function convertLegacyV3(input: JsonObject): LegacyV3ConvertResult {
  const changes: string[] = []
  const errors: string[] = []
  if (!isLegacyV3Candidate(input)) {
    return { ok: false, doc: null, changes, errors: ['不是旧版 version 3 脚本（无可识别的旧字段）'] }
  }
  const doc = cloneJson(input) as JsonObject
  const meta = isJsonObject(doc.meta) ? doc.meta : null
  if (meta === null) {
    return { ok: false, doc: null, changes, errors: ['缺少 meta 对象'] }
  }

  const wasVersion3 = meta.version === 3
  if ('version' in meta) {
    if (!wasVersion3) errors.push(`meta.version 不是 3（实际 ${String(meta.version)}）`)
    delete meta.version
    changes.push('删除 meta.version')
  }

  const hasLegacyHud = LEGACY_META_KEYS.some((key) => key !== 'version' && key in meta)
  // 只有显式 version 3 或确实声明了旧 HUD 字段时才合成 screen_layers；
  // 仅因旧 EVENT 结构命中的 0.3.6 测试脚本保持当前默认显示。
  if (wasVersion3 || hasLegacyHud) {
    const screenLayers = buildScreenLayers(meta, changes, errors)
    meta.screen_layers = screenLayers
    for (const key of LEGACY_META_KEYS) {
      if (key !== 'version') delete meta[key]
    }
  }

  for (const { clip, trackType } of eachClip(doc)) {
    const objects = isJsonObject(clip.objects) ? clip.objects : null
    const clipEventType = stringValue(clip.event_type)
    if (objects !== null && 'event' in objects) {
      if (trackType !== null && trackType !== 'EVENT') {
        errors.push(`${trackType} 轨道出现 objects.event，无法判断类型`)
      } else {
        convertOldEventObjects(clip, objects, clipEventType, changes, errors)
      }
    } else if (clipEventType !== null) {
      if (trackType === 'EVENT') {
        if (clipEventType !== 'command') {
          errors.push(`EVENT clip.event_type 仅支持 command，实际 ${clipEventType}`)
        } else {
          delete clip.event_type
          changes.push('删除 EVENT clip 级 event_type')
        }
      } else if (trackType === 'MOD_EVENT' && objects !== null) {
        if (!('event_type' in objects)) {
          objects.event_type = { value: clipEventType }
          changes.push('MOD_EVENT clip.event_type → objects.event_type.value')
        }
        delete clip.event_type
      }
    }
    if (objects !== null) convertModifier(objects, 'clip', changes, errors)
  }

  if (errors.length > 0) {
    return { ok: false, doc: null, changes, errors }
  }
  return { ok: true, doc, changes, errors }
}
