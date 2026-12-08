/**
 * 旧版手写目录（仅开发期生成器使用）。
 *
 * 运行期目录已经改为读取 `generated/catalog.json`；本文件保留旧目录的组装方式，
 * 让 `scripts/sync-schema-catalog.mjs` 在重新生成时仍能按字段 id 继承
 * `sourceRef` / `doc` / `min` / `max` 等导出物没有的编辑期元数据。
 *
 * 新增字段以 `schema.json` 为准，不需要再往这里抄字段声明；这里只作为
 * 一次性元数据补丁，字段在导出物里消失后补丁自然失效。
 */
import type {
  DiscoveredType,
  FieldCatalog,
  ModelCatalog,
  TrackCatalog,
} from './types.ts'
import { META_FIELDS } from './catalog/meta.ts'
import {
  SCREEN_LAYER_DYNAMIC,
  SCREEN_LAYER_SPACE,
  SCREEN_LAYERS,
  SCREEN_LAYER_VALUE_TYPE,
} from './catalog/screenLayers.ts'
import { PLAY_CONTROL_FIELDS, TRACK_OBJECTS, TRACK_ORDER } from './catalog/tracks.ts'
import { TRIGGER_CONDITIONS, TRIGGER_FIELDS, TRIGGER_TYPES } from './catalog/triggers.ts'
import {
  MODEL_DOMAINS,
  MODEL_FALLBACK,
  MODEL_MAX_DEPTH,
  MODEL_MAX_NODES,
  MODEL_PARAMS,
  MODEL_TYPES,
} from './catalog/models.ts'
import { CURVE_CAPABILITIES, CURVE_PARAMS, CURVE_TYPES } from './catalog/curveTypes.ts'
import { SCRIPT_ENUMS, SCRIPT_SECTIONS } from './catalog/scriptStructure.ts'

function cloneDiscovered(items: readonly DiscoveredType[]): DiscoveredType[] {
  return items.map((item) => ({ type: item.type, sourceRef: item.sourceRef }))
}

/** 组装旧版手写目录；不冻结，供生成器读取元数据。 */
export function buildLegacyCatalog(
  sourceCommit: string,
  discovered: FieldCatalog['discovered'] = { tracks: [], triggers: [] },
): FieldCatalog {
  const tracks: Record<string, TrackCatalog> = {}
  for (const type of TRACK_ORDER) {
    tracks[type] = {
      playControl: PLAY_CONTROL_FIELDS,
      objects: TRACK_OBJECTS[type] ?? [],
      clipTypes: {},
      extensions: {},
    }
  }

  const models: Record<string, ModelCatalog> = {}
  for (const type of MODEL_TYPES) {
    models[type] = {
      params: MODEL_PARAMS[type] ?? [],
      domains: [...MODEL_DOMAINS],
      maxDepth: MODEL_MAX_DEPTH,
      maxNodes: MODEL_MAX_NODES,
      fallback: MODEL_FALLBACK,
    }
  }

  const curveTypes: FieldCatalog['curveTypes'] = {}
  for (const type of CURVE_TYPES) {
    curveTypes[type] = {
      capabilities: [...(CURVE_CAPABILITIES[type] ?? [])],
      params: CURVE_PARAMS[type] ?? [],
    }
  }

  const catalog: FieldCatalog = {
    catalogHash: '',
    sourceCommit,
    meta: META_FIELDS,
    screenLayers: {
      fixed: [...SCREEN_LAYERS],
      spaces: { ...SCREEN_LAYER_SPACE },
      valueType: SCREEN_LAYER_VALUE_TYPE,
      dynamic: SCREEN_LAYER_DYNAMIC,
    },
    tracks,
    triggers: {
      types: [...TRIGGER_TYPES],
      conditions: TRIGGER_CONDITIONS,
      triggerFields: TRIGGER_FIELDS,
      judgments: {},
    },
    models,
    curveTypes,
    scriptStructure: { sections: SCRIPT_SECTIONS, enums: SCRIPT_ENUMS },
    discovered: {
      tracks: cloneDiscovered(discovered.tracks),
      triggers: cloneDiscovered(discovered.triggers),
    },
  }

  return catalog
}
