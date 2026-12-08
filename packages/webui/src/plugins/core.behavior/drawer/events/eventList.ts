/**
 * EVENT 命令记录读取与命令构造（#3 契约，行为抽屉事件页）。
 *
 * 主模组事实（`TrackSchemas.eventObjects` / `EventClipRuntime.compile`）：
 * - EVENT 的唯一记录对象是 `objects.command`：`PropertyMode.EVENT` + `PropertyType.STRING`；
 *   每条关键帧只写字符串 `value`，没有记录体对象；
 * - 命令对象没有有效时序记录时，静态 `objects.command.value` 是 t=0 的一条命令；
 *   一旦有范围内关键帧，运行时忽略静态值；
 * - 位置 / 朝向 / 观察目标是对象级普通属性（`position.*` / `position_mode` / `yaw` /
 *   `pitch` / `rotation_mode` / `look_at*`），不是记录体字段，本模块不写它们；
 * - 旧脚本的 `objects.event` 只原样保留：读取模型标为 `legacy`，本模块只读展示，
 *   绝不把它当可写命令，也不把 MOD_EVENT 转成 EVENT。
 *
 * 记录读取保持 `features/behavior/events.ts` 的 `eventRecords(root)` 单一来源；
 * 本模块只补命令构造与纯展示助手，是纯函数：不提交、不读会话。
 */
import type { DocCommand } from '../../../../core/doc/commands.ts'
import { isFiniteNumber, isJsonObject } from '../../../../core/doc/json.ts'
import type { JsonObject, JsonValue } from '../../../../core/doc/types.ts'
import type { EventRecordNode } from '../../../../features/behavior/events.ts'
import { eventRecords } from '../../../../features/behavior/events.ts'

/** EVENT 命令对象路径（`TrackSchemas.eventObjects`）。 */
export const COMMAND_PATH = 'command'

/** 旧 EVENT 记录对象路径（只读兼容）。 */
export const LEGACY_EVENT_PATH = 'event'

/** 复制 / 新增记录时相对原记录的默认偏移（秒）。 */
export const COMMAND_COPY_OFFSET = 0.1

/** 时间比较容差：与命令层关键帧查找同一口径。 */
const TIME_EPSILON = 1e-6

/** 事件页一次读取的全部条目。 */
export interface EventListSnapshot {
  /** 新 `objects.command` 记录（可编辑）。 */
  commands: EventRecordNode[]
  /** 旧 `objects.event` 记录（只读兼容）。 */
  legacy: EventRecordNode[]
  /** MOD_EVENT 记录（字段白名单 / 缺省保持既有行为）。 */
  modEvents: EventRecordNode[]
  /** 平铺列表（行为树摘要复用）。 */
  nodes: EventRecordNode[]
}

/** 新命令记录：`objectPath === 'command'` 且非旧格式。 */
export function isCommandNode(node: EventRecordNode): boolean {
  return node.objectPath === 'command' && !node.legacy
}

/** 旧 EVENT 记录：只读兼容，不得作为可写命令。 */
export function isLegacyNode(node: EventRecordNode): boolean {
  return node.legacy
}

/** MOD_EVENT 记录。 */
export function isModEventNode(node: EventRecordNode): boolean {
  return node.objectPath === 'mod_event'
}

/** 一次扫描：保持 `eventRecords(root)` 为唯一读取来源。 */
export function collectEventList(root: JsonObject | null): EventListSnapshot {
  if (root === null) {
    return { commands: [], legacy: [], modEvents: [], nodes: [] }
  }
  const nodes = eventRecords(root)
  const commands: EventRecordNode[] = []
  const legacy: EventRecordNode[] = []
  const modEvents: EventRecordNode[] = []
  for (const node of nodes) {
    if (isLegacyNode(node)) legacy.push(node)
    else if (isModEventNode(node)) modEvents.push(node)
    else if (isCommandNode(node)) commands.push(node)
  }
  return { commands, legacy, modEvents, nodes }
}

/** 旧 EVENT 键残留：`objects.event` 与对象级 `objects.event_type` 都需清理。 */
export interface LegacyResidue {
  hasEvent: boolean
  hasEventType: boolean
}

/** 读一个片段的旧 EVENT 残留（任一存在都会触发新模组的未知路径拒绝）。 */
export function readLegacyResidue(objects: JsonObject | null): LegacyResidue {
  if (objects === null) return { hasEvent: false, hasEventType: false }
  return {
    hasEvent: Object.prototype.hasOwnProperty.call(objects, LEGACY_EVENT_PATH),
    hasEventType: Object.prototype.hasOwnProperty.call(objects, 'event_type'),
  }
}

// ── 摘要 ────────────────────────────────────────────────────────────────

function preview(command: string): string {
  return command.length > 24 ? `${command.slice(0, 24)}…` : command
}

/** 命令记录列表摘要（时间、命令原文 / 占位、静态标记、超时长）。 */
export function describeCommandNode(node: EventRecordNode, staticCommand: boolean): string {
  const timeLabel = Number.isFinite(node.time) ? `t=${node.time.toFixed(3)}` : 't=—'
  if (node.command === null) return `${timeLabel} · 命令值不是字符串`
  const body = node.command.length === 0 ? '占位（已触发但不执行）' : `命令 ${preview(node.command)}`
  const staticLabel = staticCommand ? ' · 静态' : ''
  const over = node.overDuration ? ' · 超出时长（运行时丢弃）' : ''
  return `${timeLabel} · ${body}${staticLabel}${over}`
}

/** 旧 EVENT 记录列表摘要（明确标注只读兼容）。 */
export function describeLegacyNode(node: EventRecordNode): string {
  const timeLabel = Number.isFinite(node.time) ? `t=${node.time.toFixed(3)}` : 't=—'
  const command = node.command === null
    ? '无命令'
    : node.command.length === 0
      ? '空命令'
      : `命令 ${preview(node.command)}`
  const position = node.position === null
    ? ''
    : node.position.kind === 'absolute'
      ? ` · 世界 (${node.position.x}, ${node.position.z})`
      : ` · 相对 (${node.position.x}, ${node.position.z})`
  return `${timeLabel} · ${command}${position} · 旧格式（只读）`
}

// ── 命令构造 ────────────────────────────────────────────────────────────

interface CommandFrame {
  time: number
  value: JsonValue
}

/** 一次命令构造结果：成功带真实 `DocCommand` 与定位信息。 */
export type CommandEdit =
  | { ok: true; command: DocCommand; time?: number; frameIndex?: number }
  | { ok: false; message: string }

/** 读 `objects.command` 的当前关键帧；形状不可安全重建时返回 `null`。 */
export function readCommandFrames(objects: JsonObject | null): CommandFrame[] | null {
  const property = objects?.[COMMAND_PATH]
  if (!isJsonObject(property)) return []
  const rawFrames = property.keyframes
  if (!Array.isArray(rawFrames)) return []
  const frames: CommandFrame[] = []
  for (const rawFrame of rawFrames) {
    if (!isJsonObject(rawFrame) || !isFiniteNumber(rawFrame.time) || rawFrame.time < 0) return null
    if (!Object.prototype.hasOwnProperty.call(rawFrame, 'value')) return null
    frames.push({ time: rawFrame.time, value: rawFrame.value })
  }
  return frames
}

/** 读静态命令值（只在没有关键帧时才是运行时记录）。 */
export function readStaticCommand(objects: JsonObject | null): string | null {
  const property = objects?.[COMMAND_PATH]
  if (!isJsonObject(property)) return null
  return typeof property.value === 'string' ? property.value : null
}

function hasFrameAt(frames: readonly CommandFrame[], time: number, ignoreTime?: number): boolean {
  return frames.some((frame) =>
    Math.abs(frame.time - time) <= TIME_EPSILON
    && (ignoreTime === undefined || Math.abs(frame.time - ignoreTime) > TIME_EPSILON))
}

function nextFreeTime(times: readonly number[], start: number): number {
  let candidate = Math.max(0, Math.round(start * 1000) / 1000)
  let guard = 0
  while (times.some((time) => Math.abs(time - candidate) <= TIME_EPSILON) && guard < 1000) {
    candidate = Math.round((candidate + COMMAND_COPY_OFFSET) * 1000) / 1000
    guard += 1
  }
  return candidate
}

/**
 * 新增一条命令记录。
 *
 * 静态命令对象没有关键帧：若在 t>0 新增，先把静态值落成 t=0 关键帧，保证原命令不丢；
 * 若在 t=0 新增，新命令就是 t=0 记录（显式替换该时刻）。静态 `value` 原样保留，
 * 运行时有范围内关键帧时本就忽略静态值。
 */
export function buildAddCommandRecordCommand(input: {
  clipKey: string
  objects: JsonObject | null
  time: number
  command: string
}): CommandEdit {
  if (!isFiniteNumber(input.time) || input.time < 0) {
    return { ok: false, message: '命令时间必须是非负有限数字' }
  }
  if (typeof input.command !== 'string') {
    return { ok: false, message: '命令记录只接受字符串' }
  }
  const frames = readCommandFrames(input.objects)
  if (frames === null) {
    return { ok: false, message: '命令对象含无效关键帧，请先在原始 JSON 修正后再新增' }
  }
  const next = frames.map((frame) => ({ ...frame }))
  if (next.length === 0) {
    const staticCommand = readStaticCommand(input.objects)
    if (staticCommand !== null && input.time > TIME_EPSILON) {
      next.push({ time: 0, value: staticCommand })
    }
  }
  if (hasFrameAt(next, input.time)) {
    return { ok: false, message: `该时间已有命令记录（t=${input.time}），请先移动或删除原记录` }
  }
  next.push({ time: input.time, value: input.command })
  next.sort((left, right) => left.time - right.time)
  const frameIndex = next.findIndex((frame) => Math.abs(frame.time - input.time) <= TIME_EPSILON)
  return {
    ok: true,
    command: { kind: 'object.setKeyframes', clipKey: input.clipKey, path: COMMAND_PATH, keyframes: next },
    time: input.time,
    frameIndex,
  }
}

/** 改一条定时命令的字符串（不动时间、不动其他帧）。 */
export function buildSetCommandFrameValueCommand(input: {
  clipKey: string
  time: number
  value: string
}): CommandEdit {
  if (!isFiniteNumber(input.time) || input.time < 0) {
    return { ok: false, message: '命令时间必须是非负有限数字' }
  }
  if (typeof input.value !== 'string') {
    return { ok: false, message: '命令记录只接受字符串' }
  }
  return {
    ok: true,
    command: { kind: 'object.setKeyframeValue', clipKey: input.clipKey, path: COMMAND_PATH, time: input.time, value: input.value },
  }
}

/** 改静态命令值（不创建关键帧，不让静态记录变成定时记录）。 */
export function buildSetStaticCommandValueCommand(input: {
  clipKey: string
  value: string
}): CommandEdit {
  if (typeof input.value !== 'string') {
    return { ok: false, message: '命令记录只接受字符串' }
  }
  return {
    ok: true,
    command: { kind: 'object.setValue', clipKey: input.clipKey, path: COMMAND_PATH, value: input.value },
  }
}

/** 移动一条定时命令的时间。 */
export function buildMoveCommandFrameCommand(input: {
  clipKey: string
  objects: JsonObject | null
  from: number
  to: number
}): CommandEdit {
  if (!isFiniteNumber(input.to) || input.to < 0) {
    return { ok: false, message: '目标时间必须是非负有限数字' }
  }
  const frames = readCommandFrames(input.objects)
  if (frames === null) {
    return { ok: false, message: '命令对象含无效关键帧，请先在原始 JSON 修正后再移动' }
  }
  if (!frames.some((frame) => Math.abs(frame.time - input.from) <= TIME_EPSILON)) {
    return { ok: false, message: '记录已不存在（可能已被删除或撤销）' }
  }
  if (hasFrameAt(frames, input.to, input.from)) {
    return { ok: false, message: `该时间已有一条命令记录（t=${input.to}），同刻冲突被拒绝` }
  }
  return {
    ok: true,
    command: { kind: 'object.moveKeyframe', clipKey: input.clipKey, path: COMMAND_PATH, from: input.from, to: input.to },
  }
}

/** 删除一条定时命令；最后一条由调用方改为「移除整个命令对象」。 */
export function buildRemoveCommandFrameCommand(input: {
  clipKey: string
  time: number
  remaining: number
}): CommandEdit {
  if (input.remaining <= 1) {
    return { ok: false, message: '最后一条命令记录不能单独删除；请使用「移除整个命令对象」' }
  }
  return {
    ok: true,
    command: { kind: 'object.removeKeyframe', clipKey: input.clipKey, path: COMMAND_PATH, time: input.time },
  }
}

/** 移除整个 `objects.command`（最后一条记录 / 静态命令的显式删除路径）。 */
export function buildRemoveCommandObjectCommand(input: { clipKey: string }): CommandEdit {
  return {
    ok: true,
    command: { kind: 'object.remove', clipKey: input.clipKey, path: COMMAND_PATH },
  }
}

/** 复制一条命令记录；静态命令先落成 t=0 关键帧再复制，原值不丢。 */
export function buildDuplicateCommandRecordCommand(input: {
  clipKey: string
  objects: JsonObject | null
  from: number
}): CommandEdit {
  const frames = readCommandFrames(input.objects)
  if (frames === null) {
    return { ok: false, message: '命令对象含无效关键帧，请先在原始 JSON 修正后再复制' }
  }
  let next = frames.map((frame) => ({ ...frame }))
  if (next.length === 0) {
    const staticCommand = readStaticCommand(input.objects)
    if (staticCommand === null) {
      return { ok: false, message: '命令对象没有可复制的记录' }
    }
    next = [{ time: 0, value: staticCommand }]
  }
  const source = next.find((frame) => Math.abs(frame.time - input.from) <= TIME_EPSILON)
  if (source === undefined) {
    return { ok: false, message: '记录已不存在（可能已被删除或撤销）' }
  }
  const target = nextFreeTime(next.map((frame) => frame.time), source.time + COMMAND_COPY_OFFSET)
  next.push({ time: target, value: source.value })
  next.sort((left, right) => left.time - right.time)
  const frameIndex = next.findIndex((frame) => Math.abs(frame.time - target) <= TIME_EPSILON)
  return {
    ok: true,
    command: { kind: 'object.setKeyframes', clipKey: input.clipKey, path: COMMAND_PATH, keyframes: next },
    time: target,
    frameIndex,
  }
}

/**
 * 新增按钮的默认时间：静态命令视为 t=0；否则最后一条 +0.1s。
 * 有限片段不强行夹到时长内（超出由列表标红提示，用户可再移动）。
 */
export function nextCommandRecordTime(objects: JsonObject | null, duration: number, infinite: boolean): number {
  const frames = readCommandFrames(objects)
  const times: number[] = []
  if (frames !== null) {
    times.push(...frames.map((frame) => frame.time))
  }
  if (times.length === 0 && readStaticCommand(objects) !== null) {
    times.push(0)
  }
  if (times.length === 0) return 0
  const max = Math.max(...times)
  const base = max + COMMAND_COPY_OFFSET
  if (!infinite && duration > 0 && base > duration) {
    return nextFreeTime(times, Math.max(0, duration))
  }
  return nextFreeTime(times, base)
}
