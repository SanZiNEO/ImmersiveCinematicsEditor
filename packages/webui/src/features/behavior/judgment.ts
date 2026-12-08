/**
 * 判定（judgment）节点：触发器条件树与规则条件树共用的第三方静态判定。
 *
 * 口径（与主模组 Java 对齐）：
 * - 脚本形态逐字为 `{ "type": "judgment", "conditions": { "id": "modid:name", "args": { ... } } }`；
 *   触发器顶层、`all_of` / `any` 子项、规则条件树顶层与任意组合器层共用该结构；
 * - `id` 命中 `triggers.judgments` 注册表；`args` 键 = 注册参数路径（ObjectDef.path），
 *   值 = 静态 JSON 值：判定参数只支持 mode=value，不接受关键帧 / `{ value: ... }` 包装；
 * - 未知 id / 未知参数 / 缺必填参数 / 越界 / 枚举 / requires 不满足都报问题，原文一律保留；
 * - 判定节点本身是轮询叶子（`TriggerRegistry.JUDGMENT_TYPE`，默认 5 tick），不是组合器。
 *
 * 本文件不写 Vue；判定定义来自 schema 目录（`CatalogIndex.judgments()`），这里只读。
 */

import type { JsonObject, JsonValue } from '../../core/doc/types.ts'
import { describe, isFiniteNumber, isJsonObject } from '../../core/doc/json.ts'
import type { TriggerTypeInfo } from '../../core/schema/catalog/behaviorTriggers.ts'
import { TRIGGER_TYPES, triggerTypeInfo } from '../../core/schema/catalog/behaviorTriggers.ts'
import type { FieldEntry, JudgmentCatalog } from '../../core/schema/types.ts'
import type { BehaviorProblem } from './shared.ts'

/** 判定节点的类型键（`JudgmentRegistry.TYPE` / `TriggerRegistry.JUDGMENT`）。 */
export const JUDGMENT_TYPE = 'judgment'

/** 判定 id 形态：`modid:name`（小写命名空间 + 小写路径）。 */
export const JUDGMENT_ID_PATTERN = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/

/** 判定节点 data 对象的合法键（`JudgmentRegistry.prepare` 只接受这两个）。 */
export const JUDGMENT_NODE_KEYS: readonly string[] = ['id', 'args']

/** Java `TriggerRegistry.JUDGMENT_TYPE`：轮询类，默认 5 tick。 */
export const JUDGMENT_DEFAULT_POLL_INTERVAL = 5

/**
 * 判定作为触发器类型的补充目录条目。
 *
 * 11 轮静态目录（`behaviorTriggers.TRIGGER_TYPES`）保持 27 种内置触发器不变；判定是
 * additive 的第三方入口，由本条目补齐类型下拉 / 时序适用性。节点字段（id / args）由
 * {@link JUDGMENT_NODE_KEYS} 与 `triggers.judgments` 参数表描述，不在这里重复声明。
 */
export const JUDGMENT_TRIGGER_INFO: TriggerTypeInfo = {
  type: JUDGMENT_TYPE,
  label: '判定',
  role: 'poll',
  defaultPollInterval: JUDGMENT_DEFAULT_POLL_INTERVAL,
  fields: [],
  combinator: false,
  region: 'none',
  timing: {
    onEnter: true,
    exitBuffer: false,
    pollInterval: true,
    sweep: false,
    dwell: true,
    window: false,
  },
  sourceRef: {
    file: 'common/src/main/java/com/immersivecinematics/immersive_cinematics/trigger/server/TriggerRegistry.java',
    line: 26,
    symbol: 'JUDGMENT_TYPE',
  },
}

/** 类型目录：静态 27 种 + 判定（若静态目录已自行登记则不重复）。 */
export function triggerTypeEntries(): readonly TriggerTypeInfo[] {
  if (TRIGGER_TYPES.some((entry) => entry.type === JUDGMENT_TYPE)) return TRIGGER_TYPES
  return [...TRIGGER_TYPES, JUDGMENT_TRIGGER_INFO]
}

/** 取类型信息；判定走本文件的补充条目（静态目录未登记时）。 */
export function triggerTypeInfoWithJudgment(type: string): TriggerTypeInfo | undefined {
  if (type === JUDGMENT_TYPE) return triggerTypeInfo(type) ?? JUDGMENT_TRIGGER_INFO
  return triggerTypeInfo(type)
}

// ── 节点读写 ──────────────────────────────────────────────────────────────────

/**
 * 读取判定节点 data（`id` / `args` 所在对象）。
 *
 * 合法脚本是 `{ type, conditions: { id, args } }`；旧 / 非法脚本可能把字段平铺在节点上，
 * 这里也读出来供诊断与只读展示，但写回时一律产出标准 `conditions` 包装。
 */
export function judgmentDataOf(node: JsonObject): { data: JsonObject; wrapped: boolean } {
  if (isJsonObject(node.conditions)) {
    return { data: node.conditions, wrapped: true }
  }
  const data: JsonObject = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type') continue
    data[key] = value
  }
  return { data, wrapped: false }
}

/** 读判定 id；缺失 / 非字符串 / 空串返回 `undefined`（不编默认）。 */
export function readJudgmentId(data: JsonObject): string | undefined {
  return typeof data.id === 'string' && data.id.length > 0 ? data.id : undefined
}

/** 读判定参数表；缺失 / 非对象返回空对象（只读口径，不伪造）。 */
export function readJudgmentArgs(data: JsonObject): JsonObject {
  return isJsonObject(data.args) ? data.args : {}
}

/** 判定 id 在参数表里的声明（未提供目录时不判未知）。 */
export function findJudgment(
  judgments: readonly JudgmentCatalog[] | undefined,
  id: string | undefined,
): JudgmentCatalog | undefined {
  if (judgments === undefined || id === undefined) return undefined
  return judgments.find((entry) => entry.id === id)
}

/** 参数是否是可编辑的静态标量 / 结构值（非关键帧 / value 包装）。 */
export function isJudgmentArgStatic(def: FieldEntry, value: JsonValue): boolean {
  if (def.type === 'struct') return true
  return !isKeyframeEnvelope(value)
}

/** `{ value: ... }` / `{ keyframes: ... }` 时间轴包装（判定参数不接受）。 */
export function isKeyframeEnvelope(value: JsonValue): boolean {
  return isJsonObject(value)
    && (Object.prototype.hasOwnProperty.call(value, 'value')
      || Object.prototype.hasOwnProperty.call(value, 'keyframes'))
}

// ── requires / 默认值 ─────────────────────────────────────────────────────────

interface RequiresExpression {
  path: string
  literal: string
  negate: boolean
}

function parseRequires(requires: string | undefined): RequiresExpression | undefined {
  if (requires === undefined) return undefined
  const text = requires.trim()
  const notEquals = text.indexOf('!=')
  if (notEquals > 0) {
    return { path: text.slice(0, notEquals).trim(), literal: text.slice(notEquals + 2).trim(), negate: true }
  }
  const equals = text.indexOf('=')
  if (equals > 0) {
    return { path: text.slice(0, equals).trim(), literal: text.slice(equals + 1).trim(), negate: false }
  }
  return undefined
}

function equalsLiteral(def: FieldEntry | undefined, actual: JsonValue | undefined, literal: string): boolean {
  if (actual === undefined || actual === null) return false
  if (typeof actual === 'number') {
    const parsed = Number(literal)
    if (!Number.isFinite(parsed)) return false
    return def?.type === 'int' ? actual === parsed : Math.fround(actual) === Math.fround(parsed)
  }
  return String(actual) === literal
}

/** 参数在 args 中的生效值：显式值优先，其次声明默认值，再次 `undefined`。 */
export function judgmentArgEffectiveValue(def: FieldEntry, args: JsonObject): JsonValue | undefined {
  if (Object.prototype.hasOwnProperty.call(args, def.key)) {
    return args[def.key] as JsonValue
  }
  return def.hasDefault ? (def.default as JsonValue) : undefined
}

/**
 * `requires` 前置是否满足（与 Java `ObjectSchemaValidator.requirementMet` 同口径）：
 * 目标参数取显式值 / 声明默认值；数值按数值比较，其余按字符串比较。
 */
export function judgmentArgAvailable(
  def: FieldEntry,
  args: JsonObject,
  defs: readonly FieldEntry[] = [],
): boolean {
  if (def.requires === undefined || def.requires.trim().length === 0) return true
  const expression = parseRequires(def.requires)
  if (expression === undefined) return false
  const target = defs.find((candidate) => candidate.key === expression.path)
  const actual = target === undefined
    ? (Object.prototype.hasOwnProperty.call(args, expression.path)
      ? args[expression.path] as JsonValue
      : undefined)
    : judgmentArgEffectiveValue(target, args)
  const equals = equalsLiteral(target, actual, expression.literal)
  return expression.negate ? !equals : equals
}

// ── 校验 ─────────────────────────────────────────────────────────────────────

function problem(
  code: string,
  severity: BehaviorProblem['severity'],
  message: string,
  jsonPath: string,
): BehaviorProblem {
  return { code, severity, message, jsonPath }
}

function argumentTypeError(def: FieldEntry, value: JsonValue): string | null {
  switch (def.type) {
    case 'float':
      return isFiniteNumber(value) ? null : `需要有限数字，实际: ${describe(value)}`
    case 'nullable_float':
      return value === null || isFiniteNumber(value) ? null : `需要 null 或有限数字，实际: ${describe(value)}`
    case 'int':
      return isFiniteNumber(value) && Math.floor(value) === value
        ? null
        : `需要整数，实际: ${describe(value)}`
    case 'bool':
      return typeof value === 'boolean' ? null : `需要布尔值，实际: ${describe(value)}`
    case 'string':
      return typeof value === 'string' ? null : `需要字符串，实际: ${describe(value)}`
    case 'ref':
      return typeof value === 'string' ? null : `需要引用字符串，实际: ${describe(value)}`
    case 'enum':
      return typeof value === 'string' ? null : `需要枚举字符串，实际: ${describe(value)}`
    case 'struct':
      return null
    default:
      return null
  }
}

/**
 * 校验判定 data（`{ id, args? }`）。返回问题列表；不修改原始 JSON。
 * `judgments` 缺省时不判未知 id（旧目录 / 无 schema 会话保持宽容）。
 */
export function validateJudgmentData(
  data: JsonObject,
  path: string,
  judgments?: readonly JudgmentCatalog[],
): BehaviorProblem[] {
  const issues: BehaviorProblem[] = []

  for (const key of Object.keys(data)) {
    if (!JUDGMENT_NODE_KEYS.includes(key)) {
      issues.push(problem('JUDGMENT_UNKNOWN_KEY', 'error',
        `未知键（判定节点只有 id / args）: ${key}`, `${path}.${key}`))
    }
  }

  const rawId = data.id
  const id = readJudgmentId(data)
  if (rawId === undefined) {
    issues.push(problem('JUDGMENT_ID_MISSING', 'block', '判定缺少 id（modid:name）', `${path}.id`))
  } else if (typeof rawId !== 'string' || rawId.length === 0) {
    issues.push(problem('JUDGMENT_ID_TYPE', 'error',
      `判定 id 需要非空字符串（modid:name），实际: ${describe(rawId)}`, `${path}.id`))
  } else if (!JUDGMENT_ID_PATTERN.test(rawId)) {
    issues.push(problem('JUDGMENT_ID_PATTERN', 'error',
      `判定 id 必须匹配 ${JUDGMENT_ID_PATTERN.source}，实际: ${rawId}`, `${path}.id`))
  }

  const entry = id === undefined ? undefined : findJudgment(judgments, id)
  if (judgments !== undefined && id !== undefined && entry === undefined) {
    issues.push(problem('JUDGMENT_ID_UNKNOWN', 'error',
      `未知判定 id: ${id}（未在 triggers.judgments 注册；参数原文保留）`, `${path}.id`))
  }

  const rawArgs = data.args
  if (rawArgs !== undefined && !isJsonObject(rawArgs)) {
    issues.push(problem('JUDGMENT_ARGS_TYPE', 'error',
      `args 需要对象（键 = 判定参数路径），实际: ${describe(rawArgs)}`, `${path}.args`))
    return issues
  }

  if (entry === undefined) return issues

  const args = isJsonObject(rawArgs) ? rawArgs : {}
  const byKey = new Map(entry.args.map((def) => [def.key, def]))

  for (const key of Object.keys(args)) {
    if (!byKey.has(key)) {
      issues.push(problem('JUDGMENT_ARG_UNKNOWN', 'error',
        `未知判定参数: ${key}（可用: ${entry.args.map((def) => def.key).join(' / ') || '（无参数）'}）`,
        `${path}.args.${key}`))
    }
  }

  for (const def of entry.args) {
    const argPath = `${path}.args.${def.key}`
    const provided = Object.prototype.hasOwnProperty.call(args, def.key)
    const expression = parseRequires(def.requires)
    if (expression !== undefined && !entry.args.some((candidate) => candidate.key === expression.path)) {
      issues.push(problem('JUDGMENT_ARG_REQUIRES_UNKNOWN', 'error',
        `参数 ${def.key} 的 requires 引用未知参数: ${expression.path}（schema 注册期应已拒绝）`, argPath))
    }
    if (!judgmentArgAvailable(def, args, entry.args)) {
      if (provided) {
        issues.push(problem('JUDGMENT_ARG_REQUIRES', 'error',
          `写了但前置条件不满足（requires=${def.requires}）`, argPath))
      }
      continue
    }
    if (!provided) {
      if (def.required && !def.hasDefault) {
        issues.push(problem('JUDGMENT_ARG_REQUIRED', 'error',
          `缺失必填参数（无默认值）: ${def.key}`, argPath))
      }
      continue
    }

    const value = args[def.key] as JsonValue
    if (!isJudgmentArgStatic(def, value)) {
      issues.push(problem('JUDGMENT_ARG_KEYFRAMES', 'error',
        `判定参数只接受静态值，不接受关键帧 / { value: ... } 包装`, argPath))
      continue
    }

    const typeError = argumentTypeError(def, value)
    if (typeError !== null) {
      issues.push(problem('JUDGMENT_ARG_TYPE', 'error',
        `参数 ${def.key} ${typeError}`, argPath))
      continue
    }

    if (typeof value === 'number') {
      if (isFiniteNumber(def.min) && value < def.min) {
        issues.push(problem('JUDGMENT_ARG_RANGE', 'error',
          `参数 ${def.key} 低于下界 ${def.min}，实际: ${value}`, argPath))
      }
      if (isFiniteNumber(def.max) && value > def.max) {
        issues.push(problem('JUDGMENT_ARG_RANGE', 'error',
          `参数 ${def.key} 高于上界 ${def.max}，实际: ${value}`, argPath))
      }
    }

    if (def.type === 'enum' && (def.enumValues === undefined || !def.enumValues.includes(String(value)))) {
      issues.push(problem('JUDGMENT_ARG_ENUM', 'error',
        `参数 ${def.key} 取值非法: ${String(value)}（接受 ${(def.enumValues ?? []).join(' / ') || '（无枚举）'}）`,
        argPath))
    }
  }

  return issues
}

// ── 摘要 ─────────────────────────────────────────────────────────────────────

/** 判定摘要：id 原文不截断；未知 id 明确标注但不吞原文。 */
export function describeJudgmentData(
  data: JsonObject,
  judgments?: readonly JudgmentCatalog[],
): string {
  const id = readJudgmentId(data)
  if (id === undefined) return '判定（未选择）'
  if (judgments !== undefined && findJudgment(judgments, id) === undefined) {
    return `判定 ${id}（未注册）`
  }
  const count = Object.keys(readJudgmentArgs(data)).length
  return count > 0 ? `判定 ${id}（${count} 参数）` : `判定 ${id}`
}

// ── 编辑助手 ─────────────────────────────────────────────────────────────────

/** 就地替换对象内容（保留目标对象身份，供触发器草稿的嵌套原位编辑）。 */
export function replaceJsonObject(target: JsonObject, next: JsonObject): void {
  for (const key of Object.keys(target)) {
    delete target[key]
  }
  for (const [key, value] of Object.entries(next)) {
    target[key] = value
  }
}
