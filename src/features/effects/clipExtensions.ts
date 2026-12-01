/**
 * 片段附件（`clip_type` / `extensions`）的只读编辑视图（Issue #4）。
 *
 * 面板只经 `DocumentService.root()` / `CatalogService` 取数据；本模块把原始片段 JSON 与
 * 02 目录的 `ClipRegistrationCatalog` 折成可渲染行，不写文档、不猜默认值：
 * - 已登记片段类型 / 扩展：行来自目录 `objects`（与内置轨道同一 `FieldEntry` 形状）；
 * - 未知 id / 作用域不符：保留原始载荷，给只读行与诊断状态，绝不删除；
 * - 路径存在性只看原始 JSON；值控件写回走 `extension.*` / `clip.setClipType` 命令。
 */
import type { CatalogIndex } from '../../core/schema/index.ts'
import { resolveClipExtension } from '../../core/schema/index.ts'
import type { ClipRegistrationCatalog, FieldEntry } from '../../core/schema/types.ts'
import { selectedClipType } from '../../core/doc/extensions.ts'
import { isFiniteNumber, isJsonObject } from '../../core/doc/json.ts'
import type { JsonObject, JsonValue, ObjectKeyframe } from '../../core/doc/types.ts'

/** 一个附件条目在 UI 里的状态。 */
export type ClipExtensionStatus = 'clip_type' | 'extension' | 'unknown' | 'type_not_extension' | 'scope_mismatch'

/** 附件里的一个对象行。 */
export interface ClipExtensionRow {
  path: string
  /** 已登记声明；未知路径为 `undefined`（只读）。 */
  def?: FieldEntry
  label: string
  type: string
  mode: 'value' | 'animated' | 'event' | 'unknown'
  hasValue: boolean
  value?: JsonValue
  keyframes: ObjectKeyframe[]
  hasDefault: boolean
  defaultValue?: JsonValue
  required: boolean
  nullable: boolean
  enumValues?: readonly string[]
  min?: number
  max?: number
  unit?: string
  /** 目录 `section`（组归类提示；第三方声明与内置轨道同构）。 */
  section?: string
  unknown: boolean
}

/** 一个已启用 / 未知附件条目。 */
export interface ClipExtensionEntry {
  id: string
  status: ClipExtensionStatus
  /** 原始 `extensions` 里是否已有该键（`false` = 仅因 `clip_type` 选择而展示的虚拟载荷）。 */
  present: boolean
  /** 已登记条目（`unknown` / 作用域不符时也可能给原始登记，便于展示作用域）。 */
  registration?: ClipRegistrationCatalog
  /** 作用域说明（scope_mismatch / unknown 时展示）。 */
  scopeText: string
  rows: ClipExtensionRow[]
}

/** 片段附件编辑视图。 */
export interface ClipAttachmentView {
  clipType?: string
  /** 该轨道登记的全部片段类型（选择器选项）。 */
  clipTypeOptions: readonly ClipRegistrationCatalog[]
  /** 当前片段类型下可新增的扩展（不含已启用）。 */
  addable: readonly ClipRegistrationCatalog[]
  /** 已启用的扩展（含未知 / 作用域不符，原文保留）。 */
  entries: ClipExtensionEntry[]
}

function labelOf(path: string, def: FieldEntry | undefined): string {
  const labelKey = def?.labelKey
  if (labelKey !== undefined && labelKey.length > 0) {
    const dot = labelKey.lastIndexOf('.')
    return dot < 0 ? labelKey : labelKey.slice(dot + 1)
  }
  const dot = path.lastIndexOf('.')
  return dot < 0 ? path : path.slice(dot + 1)
}

function readProperty(raw: JsonValue | undefined): {
  hasValue: boolean
  value?: JsonValue
  keyframes: ObjectKeyframe[]
} {
  if (!isJsonObject(raw)) {
    return { hasValue: false, keyframes: [] }
  }
  const hasValue = Object.prototype.hasOwnProperty.call(raw, 'value')
  const frames: ObjectKeyframe[] = []
  if (Array.isArray(raw.keyframes)) {
    for (const frame of raw.keyframes) {
      if (isJsonObject(frame) && isFiniteNumber(frame.time)) {
        frames.push({ time: frame.time, value: frame.value })
      }
    }
  }
  return {
    hasValue,
    ...(hasValue ? { value: raw.value } : {}),
    keyframes: frames,
  }
}

function rowOf(path: string, def: FieldEntry | undefined, raw: JsonValue | undefined): ClipExtensionRow {
  const property = readProperty(raw)
  return {
    path,
    ...(def === undefined ? {} : { def }),
    label: labelOf(path, def),
    type: def?.type ?? 'unknown',
    mode: def?.mode ?? 'unknown',
    hasValue: property.hasValue,
    ...(property.hasValue ? { value: property.value } : {}),
    keyframes: property.keyframes,
    hasDefault: def?.hasDefault ?? false,
    ...(def?.hasDefault ? { defaultValue: def.default as JsonValue } : {}),
    required: def?.required ?? false,
    nullable: def?.type === 'nullable_float',
    ...(def?.enumValues === undefined ? {} : { enumValues: def.enumValues }),
    ...(def?.min === undefined ? {} : { min: def.min }),
    ...(def?.max === undefined ? {} : { max: def.max }),
    ...(def?.unit === undefined ? {} : { unit: def.unit }),
    ...(def?.section === undefined ? {} : { section: def.section }),
    unknown: def === undefined,
  }
}

function rowsOf(
  id: string,
  registration: ClipRegistrationCatalog | undefined,
  payload: JsonValue | undefined,
  catalog: CatalogIndex,
  trackType: string,
): ClipExtensionRow[] {
  const rows: ClipExtensionRow[] = []
  const payloadObject = isJsonObject(payload) ? payload : {}
  if (registration !== undefined) {
    for (const def of registration.objects) {
      if (!Object.prototype.hasOwnProperty.call(payloadObject, def.key)) {
        rows.push(rowOf(def.key, def, undefined))
        continue
      }
      rows.push(rowOf(def.key, def, payloadObject[def.key]))
    }
    for (const path of Object.keys(payloadObject)) {
      if (registration.objects.some((def) => def.key === path)) {
        continue
      }
      rows.push(rowOf(path, catalog.clipObjectDef(trackType, registration.id, path), payloadObject[path]))
    }
    return rows
  }
  for (const path of Object.keys(payloadObject)) {
    rows.push(rowOf(path, catalog.clipObjectDef(trackType, id, path), payloadObject[path]))
  }
  return rows
}

/** 组装一个片段的附件编辑视图（纯函数；不写文档）。 */
export function attachmentViewOf(
  clip: JsonObject,
  trackType: string,
  catalog: CatalogIndex,
): ClipAttachmentView {
  const clipType = selectedClipType(clip)
  const clipTypeOptions = catalog.clipTypes(trackType)
  const registeredExtensions = catalog.extensions(trackType)
  const extensionsRaw = isJsonObject(clip.extensions) ? clip.extensions : {}
  const activeIds = Object.keys(extensionsRaw)
  const entries: ClipExtensionEntry[] = []

  for (const id of activeIds) {
    const payload = extensionsRaw[id]
    if (clipType !== undefined && id === clipType) {
      const registration = catalog.clipType(trackType, id)
      entries.push({
        id,
        present: true,
        status: registration === undefined ? 'unknown' : 'clip_type',
        ...(registration === undefined ? {} : { registration }),
        scopeText: registration === undefined ? '未注册的片段类型' : '片段类型自身载荷',
        rows: rowsOf(id, registration, payload, catalog, trackType),
      })
      continue
    }
    const registration = catalog.extension(trackType, id)
    if (registration === undefined) {
      entries.push({
        id,
        present: true,
        status: 'unknown',
        scopeText: '未注册的片段扩展（原文保留）',
        rows: rowsOf(id, undefined, payload, catalog, trackType),
      })
      continue
    }
    if (registration.kind !== 'extension') {
      entries.push({
        id,
        present: true,
        status: 'type_not_extension',
        registration,
        scopeText: '该 id 是片段类型，不能作为扩展键',
        rows: rowsOf(id, registration, payload, catalog, trackType),
      })
      continue
    }
    const scope = resolveClipExtension(catalog, trackType, id, clipType ?? null)
    if (!scope.ok) {
      const target = registration.clipType
      entries.push({
        id,
        present: true,
        status: 'scope_mismatch',
        registration,
        scopeText: target === null || target === undefined
          ? '仅适用于普通片段（未选择 clip_type）'
          : `仅适用于片段类型 ${target}`,
        rows: rowsOf(id, registration, payload, catalog, trackType),
      })
      continue
    }
    entries.push({
      id,
      present: true,
      status: 'extension',
      registration,
      scopeText: registration.clipType === null || registration.clipType === undefined
        ? '普通片段扩展'
        : `片段类型扩展 · ${registration.clipType}`,
      rows: rowsOf(id, registration, payload, catalog, trackType),
    })
  }

  const addable = registeredExtensions.filter(
    (registration) => registration.kind === 'extension'
      && resolveClipExtension(catalog, trackType, registration.id, clipType ?? null).ok
      && !activeIds.includes(registration.id),
  )

  // 选了 clip_type 但没写 extensions.<clip_type>：运行时按空载荷 + 声明缺省 / 必填校验，
  // 编辑器必须能看到并写入该类型的对象，所以补一个虚拟载荷条目（present=false）。
  if (clipType !== undefined && !activeIds.includes(clipType)) {
    const registration = catalog.clipType(trackType, clipType)
    entries.unshift({
      id: clipType,
      present: false,
      status: registration === undefined ? 'unknown' : 'clip_type',
      ...(registration === undefined ? {} : { registration }),
      scopeText: registration === undefined ? '未注册的片段类型' : '片段类型自身载荷（尚未写 extensions 键）',
      rows: rowsOf(clipType, registration, undefined, catalog, trackType),
    })
  }

  return {
    ...(clipType === undefined ? {} : { clipType }),
    clipTypeOptions,
    addable,
    entries,
  }
}
