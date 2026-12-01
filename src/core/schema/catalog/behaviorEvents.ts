/**
 * 事件字段目录（EVENT 命令记录 / MOD_EVENT 扩展事件）。
 *
 * 两类记录体的事实全部以主模组代码为准：
 * - EVENT：`objects.command` 是 `PropertyMode.EVENT` + `PropertyType.STRING` 的离散字符串
 *   （`TrackSchemas.eventObjects`）；关键帧 `value` 是命令原文，静态 `value` 是 time=0 的命令
 *   （`EventClipRuntime.compile`）。旧的 `objects.event`（EVENT_RECORD）与对象级 `event_type`
 *   已从契约删除：当前解码器只接受以 `mod_event` 结尾的事件记录路径
 *   （`ObjectCodec.readEventRecord`），旧结构不再参与加载。
 * - MOD_EVENT：`objects.mod_event` 记录体的 `event_type` / `data` 白名单与缺省不变
 *   （`ObjectCodec.readModEvent` / `ObjectValidator.checkModEvent`）。
 * - 运行时取值与缺省回退：`script/event/EventClipRuntime.java`（`compile` / `modRecord`）。
 *
 * 本目录只描述字段事实，不做校验、不读文档；校验函数在 `src/features/behavior/events.ts`。
 * 位置 / 朝向（`position.x/y/z`、`position_mode`、`yaw`、`pitch`、`rotation_mode`、`look_at`、
 * `look_at_target_*`）是 EVENT 的对象级属性，登记在 `tracks.ts` 的 `eventObjects()`，
 * 不属于离散记录；此处不重复第二套字段表。
 */

/** 主模组出处（与 `features/behavior/shared.ts` 的 `SourceRef` 同构；核心层不反向依赖 features）。 */
export interface CatalogSourceRef {
  /** 相对主模组仓库根的文件路径。 */
  file: string
  /** 1 起的行号。 */
  line: number
  /** 该处的 Java 符号名（类 / 方法 / 常量），便于二次核对。 */
  symbol?: string
}

/** 轨道类型（记录体归属）。 */
export type EventTrackType = 'EVENT' | 'MOD_EVENT'

/** 记录体字段的取值类型。`position` 只用于旧 EVENT 记录对象的只读展示。 */
export type EventFieldKind = 'string' | 'position' | 'data'

/** 一条记录体字段的目录声明。 */
export interface EventFieldSpec {
  track: EventTrackType
  /** 记录体键名（Java 成员名逐字，不翻译）。 */
  key: string
  kind: EventFieldKind
  /** 记录级是否允许省略。 */
  optional: boolean
  /** 省略后是否回退到对象级（`objects.<path>.value`）显式写出的值。 */
  inheritsObjectFallback: boolean
  /** 取值域（人类可读；不是枚举白名单时写清边界）。 */
  valueDomain: string
  /** 互斥 / 共存 / 边界约束说明。 */
  constraints?: string
  sourceRef: CatalogSourceRef
  doc: string
}

const CODEC = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/script/object/ObjectCodec.java'
const VALIDATOR = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/script/object/ObjectValidator.java'
const RUNTIME = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/script/event/EventClipRuntime.java'
const RECORD = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/script/event/EventRecord.java'
const KEY = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/script/event/EventKey.java'
const SCHEMAS = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/script/schema/TrackSchemas.java'
const PLAYER = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/script/ModEventTrackPlayer.java'
const EVENT_MGR = 'common/src/main/java/com/immersivecinematics/immersive_cinematics/trigger/server/ScriptEventManager.java'

/** EVENT 新记录的 JSON 路径：`objects.command`。 */
export const EVENT_COMMAND_PATH = 'command'

/** 旧 EVENT 记录对象的 JSON 路径：`objects.event`（已删除，只读保留）。 */
export const EVENT_LEGACY_RECORD_PATH = 'event'

/** 旧 EVENT 记录对象里唯一合法的 `event_type` 值；新结构没有 `event_type`。 */
export const EVENT_COMMAND_TYPE = 'command'

/** 旧 EVENT 记录对象的绝对位置键（世界坐标 x/z）。仅用于只读展示。 */
export const POSITION_ABSOLUTE_KEYS = ['x', 'z'] as const

/** 旧 EVENT 记录对象的相对位置键（相对脚本激活位置的 dx/dz）。仅用于只读展示。 */
export const POSITION_RELATIVE_KEYS = ['dx', 'dz'] as const

/** 旧 EVENT 记录对象一条位置允许的键集合（恰好两个，两套互斥）。仅用于只读展示。 */
export const POSITION_KEYS: readonly string[] = [...POSITION_ABSOLUTE_KEYS, ...POSITION_RELATIVE_KEYS]

/**
 * EVENT 命令属性的字段事实（`TrackSchemas.eventObjects:383` + `EventClipRuntime.compile`）。
 *
 * 记录值本身是字符串，没有成员键，因此 `EVENT_RECORD_FIELDS` 为空。
 */
export interface EventCommandSpec {
  /** 对象级属性路径。 */
  path: typeof EVENT_COMMAND_PATH
  mode: 'event'
  valueType: 'string'
  /** 没有关键帧时，静态 `value` 作为该局部时间的命令。 */
  staticValueTime: number
  sourceRef: CatalogSourceRef
}

export const EVENT_COMMAND_FIELD: EventCommandSpec = {
  path: EVENT_COMMAND_PATH,
  mode: 'event',
  valueType: 'string',
  staticValueTime: 0,
  sourceRef: { file: SCHEMAS, line: 383, symbol: 'eventObjects' },
}

/** EVENT 记录体成员表：新结构没有成员键（值是字符串）。 */
export const EVENT_RECORD_FIELDS: readonly EventFieldSpec[] = []

/** EVENT 记录体允许的键（白名单）：新结构为空。 */
export const EVENT_RECORD_KEYS: readonly string[] = []

/**
 * 旧 EVENT 记录对象（`objects.event`）的字段表，只用于只读兼容 / 迁移提示。
 *
 * 当前解码器只接受 `mod_event` 路径的事件记录（`ObjectCodec.readEventRecord:107`），
 * 旧对象一出现就会被加载器拒绝；编辑器原样保留原文、不读取、不转换、不允许写。
 */
export const LEGACY_EVENT_RECORD_FIELDS: readonly EventFieldSpec[] = [
  {
    track: 'EVENT',
    key: 'command',
    kind: 'string',
    optional: true,
    inheritsObjectFallback: false,
    valueDomain: '旧结构的命令原文字符串；当前加载器不读取',
    constraints: '只读保留；不得作为新结构的 `objects.command` 写回',
    sourceRef: { file: CODEC, line: 107, symbol: 'readEventRecord' },
    doc: '新结构把命令放在 `objects.command` 的离散字符串里。',
  },
  {
    track: 'EVENT',
    key: 'event_type',
    kind: 'string',
    optional: true,
    inheritsObjectFallback: true,
    valueDomain: '旧结构记录级事件类型；缺省取旧对象级 `objects.event.value.event_type`',
    constraints: '只读展示；新结构没有 event_type，也不允许对象级回退',
    sourceRef: { file: SCHEMAS, line: 381, symbol: 'eventObjects' },
    doc: '新 EVENT 没有 `event_type`，也不允许用对象级 `event_type` 回退；旧值仅用于迁移提示。',
  },
  {
    track: 'EVENT',
    key: 'position',
    kind: 'position',
    optional: true,
    inheritsObjectFallback: false,
    valueDomain: '旧结构恰好两个键：{x,z} 或 {dx,dz}；当前加载器不读取',
    constraints: '只读展示；新结构的位置是对象级 `position.x/y/z` + `position_mode`',
    sourceRef: { file: RUNTIME, line: 61, symbol: 'compile' },
    doc: '位置与朝向不再属于离散记录。',
  },
  {
    track: 'EVENT',
    key: 'id',
    kind: 'string',
    optional: true,
    inheritsObjectFallback: false,
    valueDomain: '旧结构可选字符串；当前契约已删除',
    constraints: '运行时身份从来与记录 id 无关（EventKey）',
    sourceRef: { file: KEY, line: 22, symbol: 'EventKey' },
    doc: '新结构用帧位序作为记录下标。',
  },
]

/** 旧 EVENT 记录对象允许的键（只读展示用）。 */
export const LEGACY_EVENT_RECORD_KEYS: readonly string[] = LEGACY_EVENT_RECORD_FIELDS.map((field) => field.key)

/**
 * MOD_EVENT 记录体字段（`ObjectCodec.readModEvent`）。
 *
 * `command` / `position` / `id` 属于旧 EVENT，出现在 MOD_EVENT 记录里一律按未知成员拒绝。
 */
export const MOD_EVENT_RECORD_FIELDS: readonly EventFieldSpec[] = [
  {
    track: 'MOD_EVENT',
    key: 'event_type',
    kind: 'string',
    optional: true,
    inheritsObjectFallback: true,
    valueDomain: '任意非空字符串（自由事件名，无固定枚举：天气变化、章节名、带命名空间的自定义名等）',
    constraints: '记录级省略时取对象级显式写出的值；对象级也没有 = 缺少事件名；空串非法，不落回默认值',
    sourceRef: { file: VALIDATOR, line: 747, symbol: 'checkModEvent' },
    doc: '不吃 schema 缺省：对象级只回落显式写出的 value-only 字段。',
  },
  {
    track: 'MOD_EVENT',
    key: 'data',
    kind: 'data',
    optional: true,
    inheritsObjectFallback: true,
    valueDomain: '顶层必须是 JSON 对象；内部任意嵌套（对象 / 数组 / 字符串 / 有限数 / 布尔 / null）',
    constraints: '数字必须有限；记录级写空对象 {} 是显式空对象，省略 data 才回退对象级；两者落盘结果不同',
    sourceRef: { file: CODEC, line: 117, symbol: 'readModEvent' },
    doc: '数据是自由结构，编辑器不建 schema、不解释消费方含义。',
  },
]

/** MOD_EVENT 记录体允许的键（白名单）。 */
export const MOD_EVENT_RECORD_KEYS: readonly string[] = MOD_EVENT_RECORD_FIELDS.map((field) => field.key)

/** MOD_EVENT 记录里被禁止的 EVENT 键（出现即 block）。 */
export const MOD_EVENT_FORBIDDEN_KEYS: readonly string[] = ['command', 'position', 'id']

/**
 * 按轨道类型取记录体成员字段目录。
 *
 * EVENT 的记录值是字符串、没有成员键（返回空）；旧 `objects.event` 结构见
 * `LEGACY_EVENT_RECORD_FIELDS`，只读、不可写。
 */
export function recordFields(track: EventTrackType): readonly EventFieldSpec[] {
  return track === 'EVENT' ? EVENT_RECORD_FIELDS : MOD_EVENT_RECORD_FIELDS
}

/** 按轨道类型取允许键白名单；EVENT 返回空表。 */
export function recordAllowedKeys(track: EventTrackType): readonly string[] {
  return track === 'EVENT' ? EVENT_RECORD_KEYS : MOD_EVENT_RECORD_KEYS
}

/**
 * 旧结构位置对象的键是否成对且不混写；返回解析结果。仅用于旧 `objects.event` 的只读展示。
 */
export function classifyPosition(
  value: unknown,
):
  | { ok: true; kind: 'absolute' | 'relative'; keys: readonly ['x', 'z'] | readonly ['dx', 'dz'] }
  | { ok: false; reason: 'not-object' | 'shape' | 'non-finite' } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'not-object' }
  }
  const object = value as Record<string, unknown>
  const keys = Object.keys(object)
  const absolute = POSITION_ABSOLUTE_KEYS.every((key) => Object.prototype.hasOwnProperty.call(object, key))
  const relative = POSITION_RELATIVE_KEYS.every((key) => Object.prototype.hasOwnProperty.call(object, key))
  if (keys.length !== 2 || absolute === relative) {
    return { ok: false, reason: 'shape' }
  }
  for (const key of keys) {
    const item = object[key]
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      return { ok: false, reason: 'non-finite' }
    }
  }
  return absolute
    ? { ok: true, kind: 'absolute', keys: POSITION_ABSOLUTE_KEYS }
    : { ok: true, kind: 'relative', keys: POSITION_RELATIVE_KEYS }
}

/** 事件记录的运行时身份事实（供面板说明，不写盘）。 */
export const RUNTIME_IDENTITY_SOURCE: CatalogSourceRef = {
  file: KEY,
  line: 22,
  symbol: 'EventKey',
}

/** MOD_EVENT 内置播放器不消费该轨的事实出处。 */
export const MOD_EVENT_NOT_CONSUMED_SOURCE: CatalogSourceRef = {
  file: PLAYER,
  line: 11,
  symbol: 'ModEventTrackPlayer',
}

/** 空命令 = 占位、非 command 类型跳过的运行时出处。 */
export const COMMAND_RUNTIME_SOURCE: CatalogSourceRef = {
  file: EVENT_MGR,
  line: 420,
  symbol: 'fireEvent',
}

/** `&&` 拆段执行的运行时出处。 */
export const COMMAND_SPLIT_SOURCE: CatalogSourceRef = {
  file: EVENT_MGR,
  line: 590,
  symbol: 'executeCommand',
}

/** schema 声明：EVENT 对象（command + 对象级运动 / 朝向）。 */
export const EVENT_SCHEMA_SOURCE: CatalogSourceRef = {
  file: SCHEMAS,
  line: 381,
  symbol: 'eventObjects',
}

/** EVENT 记录只从 `objects.command` 编译的运行时出处。 */
export const EVENT_COMMAND_COMPILE_SOURCE: CatalogSourceRef = {
  file: RUNTIME,
  line: 57,
  symbol: 'compile',
}

/** schema 声明：MOD_EVENT 对象、对象级 event_type 缺省与 data 结构。 */
export const MOD_EVENT_SCHEMA_SOURCE: CatalogSourceRef = {
  file: SCHEMAS,
  line: 405,
  symbol: 'modEventObjects',
}

/** 记录组件事实出处（time / eventType / command / data；不含位置与朝向）。 */
export const RECORD_COMPONENTS_SOURCE: CatalogSourceRef = {
  file: RECORD,
  line: 14,
  symbol: 'EventRecord',
}

/** 运行时回退链出处（MOD_EVENT event_type / data 的对象级缺省取值）。 */
export const RUNTIME_FALLBACK_SOURCE: CatalogSourceRef = {
  file: RUNTIME,
  line: 184,
  symbol: 'modRecord',
}
