/**
 * 片段附件（`clip_type` / `extensions`）的文档侧读取与校验（Issue #4）。
 *
 * 与运行时 `ClipExtensions.parse` / `ScriptParser` 同口径：
 * - `clip_type` 键存在 → 值必须是非空已注册片段类型 id；片段类型自身的对象载荷写在
 *   `extensions.<clip_type>`（可省略 = 全部取声明缺省，必填项照常校验）；
 * - `extensions` 键存在 → 必须是对象；每个键必须是该轨道已登记、且适用于当前
 *   `clip_type` 的扩展。普通扩展（`clipType === null`）只能挂在没有 `clip_type` 的片段上；
 *   片段类型扩展只能挂在其 `clipType` 与片段当前选择一致的片段上；
 * - 载荷（路径 → `{value? / keyframes?}`）走与内置轨道相同的 `ObjectDef` 读取器
 *   （默认值 / 类型 / 枚举 / 范围 / 关键帧顺序 / 必填 / `requires`）；
 * - 未知 id、未知路径、作用域不符都明确报问题，**从不删除**原始键；
 * - 旧 Schema（没有 `clipTypes` / `extensions` 注册表）下，带附件的片段得到「未注册」诊断，
 *   不带附件的片段完全不受影响。
 */
import type { CatalogIndex } from '../schema/index.ts'
import { resolveClipExtension, resolveClipType } from '../schema/index.ts'
import type { ClipRegistrationCatalog, FieldEntry } from '../schema/types.ts'
import { isJsonObject, memberPath } from './json.ts'
import { readAnimObject, readAnimObjectShape } from './object.ts'
import { isValidObjectPath } from './path.ts'
import { pushProblem } from './problems.ts'
import type { AnimObjectShape, JsonObject, JsonValue, LocalProblem, Severity } from './types.ts'

/** 附件 id 命名空间形态（`TrackRegistry.EXTENSION_ID`）。 */
export const CLIP_EXTENSION_ID_PATTERN = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/

/** 一个片段上读出的附件载荷（未知 / 作用域不符的键也保留形状，便于只读展示）。 */
export interface ClipAttachments {
  clipType?: string
  extensions: Record<string, Record<string, AnimObjectShape>>
}

/** 附件读取上下文。 */
export interface ClipAttachmentContext {
  jsonPath: string
  trackType: string
  catalog: CatalogIndex
  /** 片段时长（秒）；负数 = 无限（决定「范围内关键帧」）。 */
  duration: number
  infinite: boolean
}

export interface ClipAttachmentReadResult {
  ok: boolean
  attachments: ClipAttachments
  problems: LocalProblem[]
}

/**
 * `ScriptParser.declaresAttachmentContent`：独立片段空 `objects` 是否可被附件替代。
 * `clip_type` 键存在即算；`extensions` 只有非空对象（或非法形态，交给附件读取报错）才算。
 */
export function declaresAttachmentContent(clip: JsonObject): boolean {
  if (Object.prototype.hasOwnProperty.call(clip, 'clip_type')) {
    return true
  }
  const extensions = clip.extensions
  return extensions !== undefined
    && (!isJsonObject(extensions) || Object.keys(extensions).length > 0)
}

/** 片段当前选择的 `clip_type`（只认非空字符串）。 */
export function selectedClipType(clip: JsonObject): string | undefined {
  const value = clip.clip_type
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function problem(
  problems: LocalProblem[],
  severity: Severity,
  code: string,
  message: string,
  jsonPath: string,
  objectPath?: string,
): void {
  pushProblem(problems, severity, code, message, {
    jsonPath,
    ...(objectPath === undefined ? {} : { objectPath }),
  })
}

/** 一条附件登记的 id（片段类型或对象扩展）。 */
function registrationId(registration: ClipRegistrationCatalog): string {
  return registration.id
}

/** 解析 `path=value` / `path!=value`（运行时 `ObjectSchemaValidator.requiresTarget` 形态）。 */
function parseRequires(expression: string): { path: string; value: string; negate: boolean } | undefined {
  const text = expression.trim()
  const notEquals = text.indexOf('!=')
  if (notEquals > 0) {
    return { path: text.slice(0, notEquals).trim(), value: text.slice(notEquals + 2).trim(), negate: true }
  }
  const equals = text.indexOf('=')
  if (equals > 0) {
    return { path: text.slice(0, equals).trim(), value: text.slice(equals + 1).trim(), negate: false }
  }
  return undefined
}

function tokenOf(value: JsonValue | undefined): string {
  if (value === undefined || value === null) {
    return 'null'
  }
  if (typeof value === 'string') {
    return value
  }
  return String(value)
}

/** 显式值 / 首帧 > 声明默认值（与内置轨道 `staticToken` 同口径的简化版）。 */
function initialToken(def: FieldEntry, object: AnimObjectShape | undefined): string {
  if (object !== undefined) {
    const frames = object.keyframes ?? []
    if (frames.length > 0) {
      return tokenOf(frames[0].value)
    }
    if (Object.prototype.hasOwnProperty.call(object, 'value')) {
      return tokenOf(object.value as JsonValue)
    }
  }
  return tokenOf(def.default as JsonValue)
}

/** 声明依赖是否满足（链式求值，防御声明已拒绝的环）。 */
function requirementMet(
  def: FieldEntry,
  defs: ReadonlyMap<string, FieldEntry>,
  objects: Readonly<Record<string, AnimObjectShape>>,
  visiting: Set<string> = new Set(),
): boolean {
  const requires = def.requires
  if (requires === undefined) {
    return true
  }
  const parsed = parseRequires(requires)
  if (parsed === undefined || parsed.value.length === 0 || !isValidObjectPath(parsed.path)) {
    return true
  }
  const referenced = defs.get(parsed.path)
  if (referenced === undefined) {
    return true
  }
  if (!visiting.add(parsed.path)) {
    return true
  }
  try {
    if (!requirementMet(referenced, defs, objects, visiting)) {
      return false
    }
    const equal = initialToken(referenced, objects[parsed.path]) === parsed.value
    return parsed.negate ? !equal : equal
  } finally {
    visiting.delete(parsed.path)
  }
}

/** 一个附件登记的对象声明表（key = 对象路径）。 */
function defsOf(registration: ClipRegistrationCatalog): Map<string, FieldEntry> {
  const map = new Map<string, FieldEntry>()
  for (const def of registration.objects) {
    map.set(def.key, def)
  }
  return map
}

/** 读取一个附件载荷（`extensions.<id>` 的对象表）。 */
function readPayload(
  registration: ClipRegistrationCatalog,
  raw: JsonValue | undefined,
  basePath: string,
  ctx: ClipAttachmentContext,
  problems: LocalProblem[],
): Record<string, AnimObjectShape> {
  const objects: Record<string, AnimObjectShape> = {}
  if (raw === undefined) {
    raw = {}
  }
  if (!isJsonObject(raw)) {
    problem(problems, 'block', 'L94', '扩展载荷必须是对象（点分路径 → 属性对象）', basePath)
    return objects
  }
  const defs = defsOf(registration)
  for (const [path, propertyRaw] of Object.entries(raw)) {
    const propertyPath = memberPath(basePath, path)
    if (!isValidObjectPath(path)) {
      problem(problems, 'block', 'L94', `非法属性路径: ${path}`, propertyPath, path)
      continue
    }
    const def = ctx.catalog.clipObjectDef(ctx.trackType, registrationId(registration), path)
    if (def === undefined) {
      problem(problems, 'block', 'L94', `未登记的对象路径: ${path}（${registrationId(registration)}）`, propertyPath, path)
      const shaped = readAnimObjectShape(propertyRaw, {
        jsonPath: propertyPath,
        duration: ctx.duration,
        infinite: ctx.infinite,
      })
      for (const item of shaped.problems) {
        problems.push({ ...item, objectPath: path })
      }
      objects[path] = shaped.object
      continue
    }
    const result = readAnimObject(def, propertyRaw, {
      jsonPath: propertyPath,
      duration: ctx.duration,
      infinite: ctx.infinite,
    })
    for (const item of result.problems) {
      problems.push({ ...item, objectPath: path })
    }
    objects[path] = result.object
  }

  // 声明约束：依赖不满足的字段若写了 → 拒绝；未写则跳过必填。
  for (const [path, def] of defs) {
    const property = objects[path]
    const met = requirementMet(def, defs, objects)
    if (!met) {
      if (property !== undefined) {
        problem(
          problems,
          'block',
          'L94',
          `写了但前置条件不满足（requires=${def.requires ?? ''}）`,
          memberPath(basePath, path),
          path,
        )
      }
      continue
    }
    if (property === undefined) {
      if (def.required && !def.hasDefault) {
        problem(
          problems,
          'block',
          'L94',
          `必填对象没有值/关键帧/默认值: ${path}（${registrationId(registration)}）`,
          memberPath(basePath, path),
          path,
        )
      }
      continue
    }
  }
  return objects
}

/**
 * 读取 / 校验一个片段上的 `clip_type` 与 `extensions`。
 *
 * 返回的 `attachments` 只用于编辑视图；原始 JSON 不被修改、未知键不被删除。
 */
export function readClipAttachments(raw: JsonObject, ctx: ClipAttachmentContext): ClipAttachmentReadResult {
  const problems: LocalProblem[] = []
  const attachments: ClipAttachments = { extensions: {} }
  const hasClipType = Object.prototype.hasOwnProperty.call(raw, 'clip_type')
  let clipType: string | undefined

  let clipTypeRegistration: ClipRegistrationCatalog | undefined
  if (hasClipType) {
    const value = raw.clip_type
    if (typeof value !== 'string' || value.length === 0) {
      problem(problems, 'block', 'L94', 'clip_type 需要已注册片段类型 id 字符串', memberPath(ctx.jsonPath, 'clip_type'))
    } else {
      clipType = value
      attachments.clipType = value
      const lookup = resolveClipType(ctx.catalog, ctx.trackType, value)
      if (!lookup.ok) {
        problem(
          problems,
          'block',
          'L94',
          lookup.diagnostic,
          memberPath(ctx.jsonPath, 'clip_type'),
        )
      } else {
        clipTypeRegistration = lookup.value
      }
    }
  }

  const extensionsRaw = raw.extensions
  if (extensionsRaw === undefined) {
    if (clipTypeRegistration !== undefined) {
      readPayload(
        clipTypeRegistration,
        undefined,
        memberPath(memberPath(ctx.jsonPath, 'extensions'), clipTypeRegistration.id),
        ctx,
        problems,
      )
    }
    return { ok: problems.every((item) => item.severity !== 'block'), attachments, problems }
  }
  if (!isJsonObject(extensionsRaw)) {
    problem(problems, 'block', 'L94', 'extensions 必须是对象（键 = 已注册片段类型 / 对象扩展 id）', memberPath(ctx.jsonPath, 'extensions'))
    return { ok: false, attachments, problems }
  }

  const extensionsBase = memberPath(ctx.jsonPath, 'extensions')
  for (const [id, payloadRaw] of Object.entries(extensionsRaw)) {
    const payloadPath = memberPath(extensionsBase, id)
    if (clipType !== undefined && id === clipType) {
      const registration = clipTypeRegistration
      if (registration === undefined) {
        attachments.extensions[id] = readPayload(
          { id, kind: 'clip_type', scope: 'clip_type', clipType: id, objects: [] },
          payloadRaw,
          payloadPath,
          ctx,
          problems,
        )
        continue
      }
      attachments.extensions[id] = readPayload(registration, payloadRaw, payloadPath, ctx, problems)
      continue
    }

    const asClipType = ctx.catalog.clipType(ctx.trackType, id)
    if (asClipType !== undefined) {
      problem(
        problems,
        'block',
        'L94',
        `${id} 是片段类型，不能作为扩展键（片段类型自身载荷写在 extensions.<clip_type>）`,
        payloadPath,
      )
      attachments.extensions[id] = readPayload(asClipType, payloadRaw, payloadPath, ctx, problems)
      continue
    }

    const lookup = resolveClipExtension(ctx.catalog, ctx.trackType, id, clipType ?? null)
    if (!lookup.ok) {
      problem(problems, 'block', 'L94', lookup.diagnostic, payloadPath)
      attachments.extensions[id] = readPayload(
        { id, kind: 'extension', scope: 'ordinary_clip', clipType: null, objects: [] },
        payloadRaw,
        payloadPath,
        ctx,
        problems,
      )
      continue
    }
    attachments.extensions[id] = readPayload(lookup.value, payloadRaw, payloadPath, ctx, problems)
  }

  if (clipTypeRegistration !== undefined
    && !Object.prototype.hasOwnProperty.call(extensionsRaw, clipTypeRegistration.id)) {
    // 片段类型自身的载荷可省略；必填 / requires 仍按声明校验（运行时同一口径）。
    readPayload(
      clipTypeRegistration,
      undefined,
      memberPath(extensionsBase, clipTypeRegistration.id),
      ctx,
      problems,
    )
  }

  return { ok: problems.every((item) => item.severity !== 'block'), attachments, problems }
}

/**
 * 分割片段时把 `extensions.<id>` 的关键帧按局部时间分组（右侧减偏移）。
 *
 * 与 `core/timeline/clipEdit.ts` 的 `partitionKeyframes` 同口径，但作用在附件载荷上；
 * 只对 `keyframes` 数组动手，`value` / 未知成员原样保留。
 */
export function partitionAttachmentKeyframes(
  left: JsonObject,
  right: JsonObject,
  splitOffset: number,
): void {
  const leftExtensions = isJsonObject(left.extensions) ? left.extensions : undefined
  const rightExtensions = isJsonObject(right.extensions) ? right.extensions : undefined
  if (leftExtensions === undefined || rightExtensions === undefined) {
    return
  }
  for (const [id, leftPayload] of Object.entries(leftExtensions)) {
    const rightPayload = rightExtensions[id]
    if (!isJsonObject(leftPayload) || !isJsonObject(rightPayload)) {
      continue
    }
    for (const [path, leftProperty] of Object.entries(leftPayload)) {
      const rightProperty = rightPayload[path]
      if (!isJsonObject(leftProperty) || !isJsonObject(rightProperty)) {
        continue
      }
      const frames = leftProperty.keyframes
      if (!Array.isArray(frames)) {
        continue
      }
      const leftFrames: JsonValue[] = []
      const rightFrames: JsonValue[] = []
      for (const frame of frames) {
        if (!isJsonObject(frame) || typeof frame.time !== 'number' || !Number.isFinite(frame.time)) {
          continue
        }
        if (frame.time < splitOffset) {
          leftFrames.push(frame)
          continue
        }
        rightFrames.push({ ...frame, time: frame.time - splitOffset })
      }
      leftProperty.keyframes = leftFrames
      rightProperty.keyframes = rightFrames
    }
  }
}
