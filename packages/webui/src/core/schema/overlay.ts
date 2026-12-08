/**
 * 活动目录合成（Issue #4）：把一份导入的 `schema.get` 目录叠加到内置目录上。
 *
 * 语义固定为「内置为底、wire 为准」：
 * - wire 与内置同 `id` 的字段整条替换；wire 新增的字段按 wire 顺序追加；
 * - wire 未导出的字段保留内置值（远端 partial export 的合法事实，不是缓存）；
 * - 片段类型 / 对象扩展 / 判定按注册 id 整条替换，**永远以内置目录为底**——
 *   上一轮导入的远端注册不会在本轮继续存在；
 * - 数组型枚举 / 触发器类型取并集：wire 是追加视图，内置已声明项不能因 partial wire 消失；
 * - `screenLayers` / `discovered` 不在 `schema.get` 六段里，保留内置值；
 * - `catalogHash` 留空，由调用方对合成结果重新计算并 `sealCatalog`。
 *
 * 这不是把远端条目与「上一轮活动目录」合并：底恒为内置目录，因此第二次导入
 * 会自然替换掉第一次导入的远端注册，而不是静默保留。
 */
import type {
  ClipRegistrationCatalog,
  CurveCatalog,
  CurveParamEntry,
  FieldCatalog,
  FieldEntry,
  JudgmentCatalog,
  ModelCatalog,
  TrackCatalog,
} from './types.ts'

export interface CatalogOverlayResult {
  catalog: FieldCatalog
  /** wire 替换内置同 id 条目的数量。 */
  replaced: number
  /** wire 新增（内置没有同 id）的条目数量。 */
  added: number
  /** 因 wire 未导出而保留的内置条目数量。 */
  retained: number
}

interface MergeEntriesResult<T> {
  entries: T[]
  replaced: number
  added: number
  retained: number
}

function mergeEntries<T extends { id: string }>(
  base: readonly T[],
  remote: readonly T[],
): MergeEntriesResult<T> {
  const remoteById = new Map(remote.map((entry) => [entry.id, entry]))
  const baseIds = new Set(base.map((entry) => entry.id))
  const entries: T[] = []
  let replaced = 0
  let retained = 0
  for (const entry of base) {
    const next = remoteById.get(entry.id)
    if (next === undefined) {
      entries.push(entry)
      retained += 1
    } else {
      entries.push(next)
      replaced += 1
    }
  }
  let added = 0
  for (const entry of remote) {
    if (!baseIds.has(entry.id)) {
      entries.push(entry)
      added += 1
    }
  }
  return { entries, replaced, added, retained }
}

function mergeCurveParams(
  base: readonly CurveParamEntry[],
  remote: readonly CurveParamEntry[],
): MergeEntriesResult<CurveParamEntry> {
  const remoteByKey = new Map(remote.map((entry) => [entry.key, entry]))
  const baseKeys = new Set(base.map((entry) => entry.key))
  const entries: CurveParamEntry[] = []
  let replaced = 0
  let retained = 0
  for (const entry of base) {
    const next = remoteByKey.get(entry.key)
    if (next === undefined) {
      entries.push(entry)
      retained += 1
    } else {
      entries.push(next)
      replaced += 1
    }
  }
  let added = 0
  for (const entry of remote) {
    if (!baseKeys.has(entry.key)) {
      entries.push(entry)
      added += 1
    }
  }
  return { entries, replaced, added, retained }
}

interface MergeRegistrationsResult {
  registrations: Record<string, ClipRegistrationCatalog>
  replaced: number
  added: number
  retained: number
}

function mergeRegistrations(
  base: Record<string, ClipRegistrationCatalog>,
  remote: Record<string, ClipRegistrationCatalog>,
): MergeRegistrationsResult {
  const merged = mergeRecord(base, remote)
  return {
    registrations: merged.record,
    replaced: merged.replaced,
    added: merged.added,
    retained: merged.retained,
  }
}

function mergeJudgments(
  base: Record<string, JudgmentCatalog>,
  remote: Record<string, JudgmentCatalog>,
): {
  judgments: Record<string, JudgmentCatalog>
  replaced: number
  added: number
  retained: number
} {
  const merged = mergeRecord(base, remote)
  return {
    judgments: merged.record,
    replaced: merged.replaced,
    added: merged.added,
    retained: merged.retained,
  }
}

function mergeRecord<T>(
  base: Record<string, T>,
  remote: Record<string, T>,
): { record: Record<string, T>; replaced: number; added: number; retained: number } {
  const record: Record<string, T> = {}
  let replaced = 0
  let retained = 0
  for (const [key, value] of Object.entries(base)) {
    if (Object.prototype.hasOwnProperty.call(remote, key)) {
      record[key] = remote[key]!
      replaced += 1
    } else {
      record[key] = value
      retained += 1
    }
  }
  let added = 0
  for (const [key, value] of Object.entries(remote)) {
    if (!Object.prototype.hasOwnProperty.call(base, key)) {
      record[key] = value
      added += 1
    }
  }
  return { record, replaced, added, retained }
}

function unionStrings(base: readonly string[], remote: readonly string[]): string[] {
  const values = [...base]
  const seen = new Set(base)
  for (const value of remote) {
    if (!seen.has(value)) {
      values.push(value)
      seen.add(value)
    }
  }
  return values
}

function mergeTrack(base: TrackCatalog | undefined, remote: TrackCatalog): {
  track: TrackCatalog
  replaced: number
  added: number
  retained: number
} {
  const playControl = base === undefined
    ? { entries: [...remote.playControl], replaced: 0, added: remote.playControl.length, retained: 0 }
    : mergeEntries(base.playControl, remote.playControl)
  const objects = base === undefined
    ? { entries: [...remote.objects], replaced: 0, added: remote.objects.length, retained: 0 }
    : mergeEntries(base.objects, remote.objects)
  const clipTypes = mergeRegistrations(base?.clipTypes ?? {}, remote.clipTypes ?? {})
  const extensions = mergeRegistrations(base?.extensions ?? {}, remote.extensions ?? {})
  return {
    track: {
      playControl: playControl.entries,
      objects: objects.entries,
      clipTypes: clipTypes.registrations,
      extensions: extensions.registrations,
    },
    replaced: playControl.replaced + objects.replaced + clipTypes.replaced + extensions.replaced,
    added: playControl.added + objects.added + clipTypes.added + extensions.added,
    retained: playControl.retained + objects.retained + clipTypes.retained + extensions.retained,
  }
}

function mergeModel(base: ModelCatalog | undefined, remote: ModelCatalog): {
  model: ModelCatalog
  replaced: number
  added: number
  retained: number
} {
  const params = base === undefined
    ? { entries: [...remote.params], replaced: 0, added: remote.params.length, retained: 0 }
    : mergeEntries(base.params, remote.params)
  return {
    model: {
      params: params.entries,
      // wire 没有 domains / maxDepth / maxNodes / fallback：远端占位为空时保留内置。
      domains: remote.domains.length > 0 ? remote.domains : base?.domains ?? [],
      maxDepth: remote.maxDepth > 0 ? remote.maxDepth : base?.maxDepth ?? 0,
      maxNodes: remote.maxNodes > 0 ? remote.maxNodes : base?.maxNodes ?? 0,
      fallback: remote.fallback !== '' ? remote.fallback : base?.fallback ?? '',
    },
    replaced: params.replaced,
    added: params.added,
    retained: params.retained,
  }
}

/** 把导入目录叠加到内置目录；返回合成目录与替换 / 新增 / 保留计数。 */
export function overlayCatalog(base: FieldCatalog, remote: FieldCatalog): CatalogOverlayResult {
  let replaced = 0
  let added = 0
  let retained = 0

  const meta = mergeEntries(base.meta, remote.meta)
  replaced += meta.replaced
  added += meta.added
  retained += meta.retained

  const tracks: Record<string, TrackCatalog> = {}
  for (const [type, track] of Object.entries(base.tracks)) {
    const remoteTrack = remote.tracks[type]
    if (remoteTrack === undefined) {
      tracks[type] = track
      retained += track.playControl.length + track.objects.length
      continue
    }
    const merged = mergeTrack(track, remoteTrack)
    tracks[type] = merged.track
    replaced += merged.replaced
    added += merged.added
    retained += merged.retained
  }
  for (const [type, track] of Object.entries(remote.tracks)) {
    if (Object.prototype.hasOwnProperty.call(base.tracks, type)) {
      continue
    }
    const merged = mergeTrack(undefined, track)
    tracks[type] = merged.track
    added += merged.added
  }

  const conditions: Record<string, FieldEntry[]> = {}
  for (const [type, entries] of Object.entries(base.triggers.conditions)) {
    const remoteEntries = remote.triggers.conditions[type]
    if (remoteEntries === undefined) {
      conditions[type] = entries
      retained += entries.length
      continue
    }
    const merged = mergeEntries(entries, remoteEntries)
    conditions[type] = merged.entries
    replaced += merged.replaced
    added += merged.added
    retained += merged.retained
  }
  for (const [type, entries] of Object.entries(remote.triggers.conditions)) {
    if (Object.prototype.hasOwnProperty.call(base.triggers.conditions, type)) {
      continue
    }
    conditions[type] = [...entries]
    added += entries.length
  }

  const triggerFields = mergeEntries(base.triggers.triggerFields, remote.triggers.triggerFields)
  replaced += triggerFields.replaced
  added += triggerFields.added
  retained += triggerFields.retained

  const judgments = mergeJudgments(base.triggers.judgments ?? {}, remote.triggers.judgments ?? {})
  replaced += judgments.replaced
  added += judgments.added
  retained += judgments.retained

  const models: Record<string, ModelCatalog> = {}
  for (const [type, model] of Object.entries(base.models)) {
    const remoteModel = remote.models[type]
    if (remoteModel === undefined) {
      models[type] = model
      retained += model.params.length
      continue
    }
    const merged = mergeModel(model, remoteModel)
    models[type] = merged.model
    replaced += merged.replaced
    added += merged.added
    retained += merged.retained
  }
  for (const [type, model] of Object.entries(remote.models)) {
    if (Object.prototype.hasOwnProperty.call(base.models, type)) {
      continue
    }
    const merged = mergeModel(undefined, model)
    models[type] = merged.model
    added += merged.added
  }

  const curveTypes: Record<string, CurveCatalog> = {}
  for (const [type, curve] of Object.entries(base.curveTypes)) {
    const remoteCurve = remote.curveTypes[type]
    if (remoteCurve === undefined) {
      curveTypes[type] = curve
      retained += curve.params.length
      continue
    }
    const params = mergeCurveParams(curve.params, remoteCurve.params)
    curveTypes[type] = {
      capabilities: remoteCurve.capabilities.length > 0 ? remoteCurve.capabilities : curve.capabilities,
      params: params.entries,
    }
    replaced += params.replaced
    added += params.added
    retained += params.retained
  }
  for (const [type, curve] of Object.entries(remote.curveTypes)) {
    if (Object.prototype.hasOwnProperty.call(base.curveTypes, type)) {
      continue
    }
    curveTypes[type] = { capabilities: [...curve.capabilities], params: [...curve.params] }
    added += curve.params.length
  }

  const sections: Record<string, FieldEntry[]> = {}
  for (const [section, entries] of Object.entries(base.scriptStructure.sections)) {
    const remoteEntries = remote.scriptStructure.sections[section]
    if (remoteEntries === undefined) {
      sections[section] = entries
      retained += entries.length
      continue
    }
    const merged = mergeEntries(entries, remoteEntries)
    sections[section] = merged.entries
    replaced += merged.replaced
    added += merged.added
    retained += merged.retained
  }
  for (const [section, entries] of Object.entries(remote.scriptStructure.sections)) {
    if (Object.prototype.hasOwnProperty.call(base.scriptStructure.sections, section)) {
      continue
    }
    sections[section] = [...entries]
    added += entries.length
  }

  const enums: Record<string, string[]> = {}
  for (const [name, values] of Object.entries(base.scriptStructure.enums)) {
    enums[name] = Object.prototype.hasOwnProperty.call(remote.scriptStructure.enums, name)
      ? unionStrings(values, remote.scriptStructure.enums[name]!)
      : [...values]
  }
  for (const [name, values] of Object.entries(remote.scriptStructure.enums)) {
    if (!Object.prototype.hasOwnProperty.call(enums, name)) {
      enums[name] = [...values]
    }
  }

  const catalog: FieldCatalog = {
    catalogHash: '',
    sourceCommit: remote.sourceCommit !== '' ? remote.sourceCommit : base.sourceCommit,
    meta: meta.entries,
    screenLayers: base.screenLayers,
    tracks,
    triggers: {
      types: unionStrings(base.triggers.types, remote.triggers.types),
      conditions,
      triggerFields: triggerFields.entries,
      judgments: judgments.judgments,
    },
    models,
    curveTypes,
    scriptStructure: { sections, enums },
    discovered: base.discovered,
  }

  return { catalog, replaced, added, retained }
}
