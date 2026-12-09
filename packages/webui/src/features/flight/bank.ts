/**
 * 12-08 会话级九槽姿态库。
 *
 * - 按 `DocStore` 身份取库（WeakMap）；监听 store `open` 事件清空——关闭重开文档即失效；
 *   面板关闭重开不丢（同一会话同一 store 实例）。
 * - 槽内容只有姿态数值；不存绝对 / 相对标记、不存玩家基准、不存槽号以外的身份。
 * - 存槽 / 清槽 / 槽间复制都是纯会话内存操作：不产生消息、不改姿态状态、不进事务、不落盘。
 */
import type { DocStore } from '../../core/doc/store.ts'
import { cloneJson, isFiniteNumber, isJsonObject } from '../../core/doc/json.ts'
import type { JsonValue } from '../../core/doc/types.ts'
import {
  POSE_SLOT_COUNT,
  type PoseSlot,
  type PoseSlotSource,
  type PoseValue,
} from './types.ts'

/** 姿态库接口（公开形状见 `public.ts`）。 */
export interface PoseBank {
  /** 全部固定槽位（顺序即槽号 0–8）。 */
  slots(): readonly PoseSlot[]
  /** 按槽号取槽；越界返回 `null`。 */
  slot(index: number): PoseSlot | null
  /** 存槽（校验通过才写入；非法姿态静默拒绝，草稿留在调用方）。 */
  set(index: number, pose: PoseValue, source: PoseSlotSource): void
  /** 清空单个槽。 */
  clear(index: number): void
  /** 槽间复制（会话内，不经系统剪贴板）。 */
  copy(from: number, to: number): void
  /** 最近姿态（飞控到达的最近状态或退出姿态）；没有为 `null`。 */
  latest(): PoseValue | null
  /** 写入最近姿态；`null` 清除。 */
  setLatest(pose: PoseValue | null): void
  /** 库内容变化（存槽 / 清槽 / 复制 / 最近姿态 / 打开文档清空）通知；返回取消订阅。 */
  subscribe(listener: () => void): () => void
}

/** 校验姿态：三轴齐全且全部有限数字；返回拒绝原因，通过为 `null`。 */
export function validatePoseValue(pose: unknown): string | null {
  if (!isJsonObject(pose)) {
    return '姿态需要对象'
  }
  const position = pose.position
  if (!isJsonObject(position)) {
    return '缺少 position 三分量'
  }
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!isFiniteNumber(position[axis])) {
      return `position.${axis} 需要有限数字`
    }
  }
  for (const axis of ['yaw', 'pitch', 'roll', 'fov', 'zoom'] as const) {
    if (!isFiniteNumber(pose[axis])) {
      return `${axis} 需要有限数字`
    }
  }
  return null
}

function clonePose(pose: PoseValue): PoseValue {
  return cloneJson(pose as unknown as JsonValue) as unknown as PoseValue
}

/** 线上扁平数值字段；缺失 / 非有限数字返回 `null`。 */
function flightNumber(data: Record<string, unknown>, key: string): number | null {
  const value = data[key]
  return isFiniteNumber(value) ? value : null
}

/**
 * 解析线上飞控姿态（`flight.enter` / `flight.state` / 保存退出的扁平字段）。
 *
 * 线上是扁平 `x/y/z/yaw/pitch/roll/fov/zoom`；这里只构造编辑器内部嵌套 `position`，
 * 并把其余字段原样交给 `validatePoseValue`。不解释 `absolute` / 基准字段。
 */
export function parseFlightPose(data: unknown): PoseValue | null {
  if (!isJsonObject(data)) {
    return null
  }
  const x = flightNumber(data, 'x')
  const y = flightNumber(data, 'y')
  const z = flightNumber(data, 'z')
  const yaw = flightNumber(data, 'yaw')
  const pitch = flightNumber(data, 'pitch')
  const roll = flightNumber(data, 'roll')
  const fov = flightNumber(data, 'fov')
  const zoom = flightNumber(data, 'zoom')
  if (x === null || y === null || z === null
    || yaw === null || pitch === null || roll === null
    || fov === null || zoom === null) {
    return null
  }
  const pose: PoseValue = {
    position: { x, y, z },
    yaw, pitch, roll, fov, zoom,
  }
  return validatePoseValue(pose) === null ? pose : null
}

/**
 * 解析飞控退出姿态：`cancelled === true` 一律拒绝（取消退出即使带完整姿态也不得存）；
 * 否则按同一扁平姿态解析。
 */
export function parseFlightExitPose(data: unknown): PoseValue | null {
  if (!isJsonObject(data)) {
    return null
  }
  if (data.cancelled === true) {
    return null
  }
  return parseFlightPose(data)
}

function emptySlot(index: number): PoseSlot {
  return { index, pose: null, source: null }
}

const banks = new WeakMap<DocStore, PoseBank>()

/** 按 store 身份取库；同一 store 同一实例，重开文档由 `open` 事件清空。 */
export function poseBankFor(store: DocStore): PoseBank {
  const existing = banks.get(store)
  if (existing !== undefined) {
    return existing
  }

  const slots: PoseSlot[] = Array.from({ length: POSE_SLOT_COUNT }, (_, index) => emptySlot(index))
  let latest: PoseValue | null = null
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const bank: PoseBank = {
    slots: () => slots,
    slot(index) {
      return index >= 0 && index < POSE_SLOT_COUNT ? slots[index] : null
    },
    set(index, pose, source) {
      if (index < 0 || index >= POSE_SLOT_COUNT) {
        return
      }
      if (validatePoseValue(pose) !== null) {
        return
      }
      slots[index] = { index, pose: clonePose(pose), source }
      notify()
    },
    clear(index) {
      if (index < 0 || index >= POSE_SLOT_COUNT) {
        return
      }
      slots[index] = emptySlot(index)
      notify()
    },
    copy(from, to) {
      if (from < 0 || from >= POSE_SLOT_COUNT || to < 0 || to >= POSE_SLOT_COUNT) {
        return
      }
      const source = slots[from]
      slots[to] = source.pose === null
        ? emptySlot(to)
        : { index: to, pose: clonePose(source.pose), source: source.source }
      notify()
    },
    latest: () => latest,
    setLatest(pose) {
      latest = pose === null ? null : clonePose(pose)
      notify()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  // 关闭重开文档即失效；面板关闭重开不触发 `open`，槽保留。
  store.subscribe((event) => {
    if (event !== 'open') {
      return
    }
    for (let index = 0; index < POSE_SLOT_COUNT; index += 1) {
      slots[index] = emptySlot(index)
    }
    latest = null
    notify()
  })

  banks.set(store, bank)
  return bank
}

/**
 * 飞控保存退出：先更新最近姿态，再写入 0..8 首个空槽（来源 `flight`）。
 *
 * 满槽时不覆盖任何槽，只保留最近姿态；返回写入的槽号，满槽返回 `null`。
 */
export function recordFlightExit(bank: PoseBank, pose: PoseValue): number | null {
  if (validatePoseValue(pose) !== null) {
    return null
  }
  bank.setLatest(pose)
  for (let index = 0; index < POSE_SLOT_COUNT; index += 1) {
    const slot = bank.slot(index)
    if (slot !== null && slot.pose === null) {
      bank.set(index, pose, 'flight')
      return index
    }
  }
  return null
}

/** 供诊断 / 面板读取旧值用的窄类型守卫（避免在 bank 层依赖 JsonValue 细节）。 */
export function poseValueFromJson(value: JsonValue): PoseValue | null {
  if (validatePoseValue(value) !== null) {
    return null
  }
  return cloneJson(value) as unknown as PoseValue
}
