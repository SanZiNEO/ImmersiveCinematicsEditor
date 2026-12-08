/**
 * 事件模型自检（EVENT 模组 #9 契约 / MOD_EVENT）：
 * `node --experimental-strip-types packages/webui/src/workbench/verify-event-model.ts`
 *
 * 覆盖真实公开入口：
 * - 目录：EVENT.command = mode:event + type:string + section:event；位置 / 朝向 / 观察目标字段；
 * - 文档命令：`objects.command` 静态字符串与定时关键帧的新增 / 修改 / 删除 / 撤销 / 重做；
 * - 读取：`eventRecords` 只认 `objects.command`，静态值与关键帧同存时只列关键帧；
 * - 结构：字符串命令合法、非字符串命令阻断、event 叶子不能删空关键帧；
 * - 位置 / 朝向 / 观察目标：目录缺省、关键帧写入与 `sampleValue` 求值；
 * - `look_at_target_*` 保存与 `position_mode` 无关；
 * - MOD_EVENT：独立读取、记录级 / 对象级 event_type 与 data 缺省、禁止 EVENT 键；
 * - 旧 EVENT `objects.event`：原始容器保留、新列表不回退、不能作为可写命令；
 * - 保存重开（`serializeDoc` → `parseDoc`）后读取结果一致。
 */
import { buildCatalog, indexCatalog } from '../core/schema/index.ts'
import type { CatalogIndex } from '../core/schema/index.ts'
import { metaKeys } from '../core/doc/keys.ts'
import { parseDoc } from '../core/doc/parse.ts'
import { serializeDoc } from '../core/doc/serialize.ts'
import { DocStore } from '../core/doc/store.ts'
import { cloneJson, isJsonObject, sameJson } from '../core/doc/json.ts'
import type { JsonObject, JsonValue, ScriptDoc } from '../core/doc/types.ts'
import { eventRecords, type EventRecordNode } from '../features/behavior/events.ts'
import { recordRefKey } from '../features/behavior/shared.ts'
import { buildPropertyRows, clipRowSourceOf } from '../features/effects/rows.ts'
import type { PropertyRow } from '../features/effects/types.ts'
import { sampleValue } from '../features/effects/easing.ts'
import { check, exitCode, summaryLine } from './verify-kit.ts'

const SOURCE_COMMIT = 'event-model'

function makeCatalog(): CatalogIndex {
  return indexCatalog(buildCatalog(SOURCE_COMMIT))
}

function rawDoc(tracks: JsonValue[]): JsonObject {
  return {
    meta: { id: 'event_model', name: 'Event Model', author: '' },
    timeline: { tracks },
  }
}

function eventClip(objects: JsonObject, duration = 5): JsonObject {
  return { start_time: 0, duration, objects }
}

function commandFrames(...frames: Array<[number, string]>): JsonObject {
  return { keyframes: frames.map(([time, value]) => ({ time, value })) }
}

function openDoc(catalog: CatalogIndex, raw: JsonObject): DocStore {
  const keys = metaKeys(catalog)
  const parsed = parseDoc(cloneJson(raw), { metaKeys: keys })
  if (!parsed.ok) {
    throw new Error(`夹具无法打开：${parsed.issues.map((issue) => issue.message).join('；')}`)
  }
  const store = new DocStore({ catalog, metaKeys: keys })
  store.open(parsed.doc, 'event-model.json')
  return store
}

function handleOf(store: DocStore, trackType: string) {
  return store.registry.handles().find((handle) => handle.trackType === trackType)
}

function objectsOf(store: DocStore, trackType: string): JsonObject {
  const handle = handleOf(store, trackType)
  if (handle === undefined) throw new Error(`缺少 ${trackType} 片段`)
  return handle.clip.objects as JsonObject
}

function rootOf(store: DocStore): JsonObject {
  return store.doc!.root
}

function nodesOf(store: DocStore, trackType: string): EventRecordNode[] {
  return eventRecords(rootOf(store)).filter((node) => node.trackType === trackType && !node.legacy)
}

function legacyNodesOf(store: DocStore): EventRecordNode[] {
  return eventRecords(rootOf(store)).filter((node) => node.legacy)
}

function commandsOf(store: DocStore): Array<string | null> {
  return nodesOf(store, 'EVENT').map((node) => node.command)
}

function issuePaths(store: DocStore): string[] {
  return store.derived.localIssues.map((issue) => String(issue.jsonPath ?? ''))
}

function reopen(catalog: CatalogIndex, store: DocStore): { saved: JsonObject; reopened: DocStore } {
  const saved = serializeDoc(store.doc as ScriptDoc)
  const keys = metaKeys(catalog)
  const parsed = parseDoc(saved, { metaKeys: keys })
  if (!parsed.ok) {
    throw new Error(`保存结果无法重开：${parsed.issues.map((issue) => issue.message).join('；')}`)
  }
  const reopened = new DocStore({ catalog, metaKeys: keys })
  reopened.open(parsed.doc, 'event-model.json')
  return { saved, reopened }
}

function rowOf(catalog: CatalogIndex, store: DocStore, trackType: string, path: string): PropertyRow | undefined {
  const handle = handleOf(store, trackType)
  if (handle === undefined) return undefined
  return buildPropertyRows({
    clipKey: handle.key,
    clip: clipRowSourceOf(handle.clip),
    trackType,
    catalog,
  }).find((row) => row.path === path)
}

function sample(row: PropertyRow | undefined, time: number, duration = 5): unknown {
  if (row === undefined) return undefined
  const result = sampleValue({
    frames: row.keyframes,
    interp: row.interp,
    time,
    timing: { duration, infinite: duration < 0 },
  })
  return result.ok ? result.value : undefined
}

function near(actual: unknown, expected: number, tolerance = 1e-6): boolean {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
}

// ── 目录合同 ───────────────────────────────────────────────────────────────

function catalogGroup(catalog: CatalogIndex): void {
  const command = catalog.objectDef('EVENT', 'command')
  check('EVENT.command 存在', command !== undefined, command)
  check('EVENT.command mode=event', command?.mode === 'event', command?.mode)
  check('EVENT.command type=string', command?.type === 'string', command?.type)
  check('EVENT.command interp=none', command?.interp === 'none', command?.interp)
  check('EVENT.command section=event', command?.section === 'event', command?.section)
  check('EVENT.command 无目录缺省', command?.hasDefault === false, command?.default)
  check('EVENT 不再登记旧 event 对象', catalog.objectDef('EVENT', 'event') === undefined, catalog.objectDef('EVENT', 'event'))
  check('EVENT 不再登记对象级 event_type', catalog.objectDef('EVENT', 'event_type') === undefined, catalog.objectDef('EVENT', 'event_type'))

  for (const axis of ['x', 'y', 'z']) {
    const def = catalog.objectDef('EVENT', `position.${axis}`)
    check(`EVENT.position.${axis} 可动画 float 线性`, def?.mode === 'animated' && def?.type === 'float' && def?.interp === 'linear', def)
    check(`EVENT.position.${axis} section=position`, def?.section === 'position', def?.section)
  }
  const positionMode = catalog.objectDef('EVENT', 'position_mode')
  check('EVENT.position_mode value enum', positionMode?.mode === 'value' && positionMode?.type === 'enum', positionMode)
  check('EVENT.position_mode 枚举 relative/absolute', positionMode?.enumValues?.join(',') === 'relative,absolute', positionMode?.enumValues)
  check('EVENT.position_mode 缺省 relative', positionMode?.hasDefault === true && positionMode?.default === 'relative', positionMode?.default)
  check('EVENT.position_mode section=position', positionMode?.section === 'position', positionMode?.section)

  const yaw = catalog.objectDef('EVENT', 'yaw')
  check('EVENT.yaw 可动画 float angle', yaw?.mode === 'animated' && yaw?.type === 'float' && yaw?.interp === 'angle', yaw)
  check('EVENT.yaw unit=degree section=orientation', yaw?.unit === 'degree' && yaw?.section === 'orientation', yaw)
  const pitch = catalog.objectDef('EVENT', 'pitch')
  check('EVENT.pitch 可动画 float 线性', pitch?.mode === 'animated' && pitch?.type === 'float' && pitch?.interp === 'linear', pitch)
  check('EVENT.pitch unit=degree section=orientation', pitch?.unit === 'degree' && pitch?.section === 'orientation', pitch)
  const rotationMode = catalog.objectDef('EVENT', 'rotation_mode')
  check('EVENT.rotation_mode value enum', rotationMode?.mode === 'value' && rotationMode?.type === 'enum', rotationMode)
  check('EVENT.rotation_mode 枚举 direct/smooth', rotationMode?.enumValues?.join(',') === 'direct,smooth', rotationMode?.enumValues)
  check('EVENT.rotation_mode 缺省 direct', rotationMode?.hasDefault === true && rotationMode?.default === 'direct', rotationMode?.default)
  const lookAt = catalog.objectDef('EVENT', 'look_at')
  check('EVENT.look_at value bool 缺省 false', lookAt?.mode === 'value' && lookAt?.type === 'bool' && lookAt?.default === false, lookAt)
  for (const axis of ['x', 'y', 'z']) {
    const def = catalog.objectDef('EVENT', `look_at_target_${axis}`)
    check(
      `EVENT.look_at_target_${axis} 可动画 float 线性 section=orientation`,
      def?.mode === 'animated' && def?.type === 'float' && def?.interp === 'linear' && def?.section === 'orientation',
      def,
    )
  }

  const paths = catalog.paths('EVENT')
  const expected = [
    'command',
    'position.x', 'position.y', 'position.z', 'position_mode',
    'yaw', 'pitch', 'rotation_mode', 'look_at',
    'look_at_target_x', 'look_at_target_y', 'look_at_target_z',
  ]
  check('EVENT 路径集合与模组 eventObjects 一致', expected.every((path) => paths.includes(path)) && paths.length === expected.length, paths)
  check('EVENT 路径不含旧 event / event_type', !paths.includes('event') && !paths.includes('event_type'), paths)

  const modEvent = catalog.objectDef('MOD_EVENT', 'mod_event')
  check('MOD_EVENT.mod_event 仍是 event_record', modEvent?.mode === 'event' && modEvent?.type === 'event_record', modEvent)
  const modType = catalog.objectDef('MOD_EVENT', 'event_type')
  check('MOD_EVENT.event_type value string 缺省 mod_event', modType?.mode === 'value' && modType?.type === 'string' && modType?.default === 'mod_event', modType)
  check('MOD_EVENT.event_type 无固定枚举（自由事件名）', (modType?.enumValues?.length ?? 0) === 0, modType?.enumValues)
  const modData = catalog.objectDef('MOD_EVENT', 'data')
  check('MOD_EVENT.data value struct 无目录缺省', modData?.mode === 'value' && modData?.type === 'struct' && modData?.hasDefault === false, modData)
}

// ── EVENT 命令：静态值与定时关键帧 ─────────────────────────────────────────

function commandGroup(catalog: CatalogIndex): void {
  {
    const store = openDoc(catalog, rawDoc([{ type: 'EVENT', clips: [eventClip({})] }]))
    const handle = handleOf(store, 'EVENT')!
    const staticWrite = store.commit({ kind: 'object.setValue', clipKey: handle.key, path: 'command', value: 'say static' })
    check('command 静态 value 字符串可写', staticWrite.ok, staticWrite.error)
    const property = objectsOf(store, 'EVENT').command as JsonObject
    check('command 静态值落在 objects.command.value', property.value === 'say static', property)
    const nodes = nodesOf(store, 'EVENT')
    check('静态命令读取为 time=0 的单条记录', nodes.length === 1 && nodes[0].time === 0 && nodes[0].command === 'say static', nodes.map((node) => ({ time: node.time, command: node.command })))
    check('静态命令无位置记录', nodes[0]?.position === null, nodes[0]?.position)
    check('command 静态结构无 block', !issuePaths(store).some((path) => path.includes('objects.command')), issuePaths(store))

    const rejected = store.commit({ kind: 'object.setValue', clipKey: handle.key, path: 'command', value: 42 })
    check('command 静态值拒绝非字符串', !rejected.ok, rejected.error)
    check('拒绝后 objects.command.value 未被改写', (objectsOf(store, 'EVENT').command as JsonObject).value === 'say static')

    const after = reopen(catalog, store)
    check('静态命令保存重开后仍读取同一条', commandsOf(after.reopened).join(',') === 'say static', commandsOf(after.reopened))
  }

  {
    const store = openDoc(catalog, rawDoc([{ type: 'EVENT', clips: [eventClip({ command: commandFrames([0, 'say a']) })] }]))
    const handle = handleOf(store, 'EVENT')!

    const add = store.commit({ kind: 'object.addKeyframe', clipKey: handle.key, path: 'command', time: 1, value: 'say b' })
    check('command 关键帧新增成功', add.ok, add.error)
    check('新增后读取顺序与原文', commandsOf(store).join('|') === 'say a|say b', commandsOf(store))

    const edit = store.commit({ kind: 'object.setKeyframeValue', clipKey: handle.key, path: 'command', time: 1, value: '/say b2' })
    check('command 关键帧修改成功', edit.ok, edit.error)
    check('修改后读取新原文', commandsOf(store).join('|') === 'say a|/say b2', commandsOf(store))
    const leading = nodesOf(store, 'EVENT').find((node) => node.command === '/say b2')
    check('带前导斜杠的命令保留原文并给出警告标记', leading?.leadingSlash === true && leading.command === '/say b2', leading)

    const remove = store.commit({ kind: 'object.removeKeyframe', clipKey: handle.key, path: 'command', time: 0 })
    check('command 关键帧删除成功', remove.ok, remove.error)
    check('删除后只剩后一条', commandsOf(store).join('|') === '/say b2', commandsOf(store))

    const last = store.commit({ kind: 'object.removeKeyframe', clipKey: handle.key, path: 'command', time: 1 })
    check('event 叶子不能删除最后一帧', !last.ok, last.error)

    check('删除后撤销回到两条', store.undo() && commandsOf(store).join('|') === 'say a|/say b2', commandsOf(store))
    check('再撤销回到修改前', store.undo() && commandsOf(store).join('|') === 'say a|say b', commandsOf(store))
    check('再撤销回到新增前', store.undo() && commandsOf(store).join('|') === 'say a', commandsOf(store))
    check('重做回到新增后', store.redo() && commandsOf(store).join('|') === 'say a|say b', commandsOf(store))

    const after = reopen(catalog, store)
    check('命令链保存重开后读取一致', commandsOf(after.reopened).join('|') === 'say a|say b', commandsOf(after.reopened))
    const savedProperty = (objectsOf(after.reopened, 'EVENT').command as JsonObject)
    const savedFrames = savedProperty.keyframes as JsonValue[]
    check(
      '保存后每帧 value 是字符串',
      savedFrames.every((frame) => isJsonObject(frame) && typeof frame.value === 'string'),
      savedFrames,
    )
  }

  {
    const store = openDoc(catalog, rawDoc([{ type: 'EVENT', clips: [eventClip({ command: commandFrames([0, 'say a'], [1, 'say b']) })] }]))
    const handle = handleOf(store, 'EVENT')!
    const coexist = store.commit({ kind: 'object.setValue', clipKey: handle.key, path: 'command', value: 'say static' })
    check('command 静态值与关键帧可同存（模组 validator 接受）', coexist.ok, coexist.error)
    const property = objectsOf(store, 'EVENT').command as JsonObject
    check('同存时静态值与关键帧都在', property.value === 'say static' && Array.isArray(property.keyframes), property)
    check('关键帧非空时读取只列关键帧（模组 runtime 口径）', commandsOf(store).join('|') === 'say a|say b', commandsOf(store))
    const after = reopen(catalog, store)
    check('同存保存重开后仍只列关键帧', commandsOf(after.reopened).join('|') === 'say a|say b', commandsOf(after.reopened))
  }

  {
    const store = openDoc(catalog, rawDoc([{
      type: 'EVENT',
      clips: [eventClip({ command: { value: 'say fallback', ...commandFrames([6, 'say late']) } })],
    }]))
    const nodes = nodesOf(store, 'EVENT')
    const frame = nodes.find((node) => !node.static)
    const fallback = nodes.find((node) => node.static)
    check(
      '关键帧全越界时呈现运行期 t=0 静态回退',
      nodes.length === 2 && fallback !== undefined && fallback.static === true
        && fallback.time === 0 && fallback.command === 'say fallback',
      nodes.map((node) => ({ time: node.time, command: node.command, static: node.static })),
    )
    check(
      '越界关键帧仍是列表行且保留 L72 诊断',
      frame !== undefined && frame.static === false && frame.overDuration === true && frame.command === 'say late'
        && frame.problems.some((problem) => problem.code === 'L72' && problem.jsonPath.endsWith('keyframes[0].time')),
      frame,
    )
    check(
      '静态回退与越界第 0 帧身份互不冲突',
      new Set(nodes.map((node) => recordRefKey(node.ref))).size === nodes.length,
      nodes.map((node) => recordRefKey(node.ref)),
    )
  }

  {
    const store = openDoc(catalog, rawDoc([{
      type: 'EVENT',
      clips: [eventClip({ command: { keyframes: [{ time: 0, value: 42 }] } })],
    }]))
    check('command 非字符串关键帧结构阻断', issuePaths(store).some((path) => path.includes('objects.command')), issuePaths(store))
    const handle = handleOf(store, 'EVENT')!
    const rejected = store.commit({ kind: 'object.addKeyframe', clipKey: handle.key, path: 'command', time: 1, value: 42 })
    check('command 非字符串关键帧写入被拒绝', !rejected.ok, rejected.error)
  }
}

// ── 位置 / 朝向 / 观察目标：缺省、写入、求值、保存 ─────────────────────────

function motionGroup(catalog: CatalogIndex): void {
  const store = openDoc(catalog, rawDoc([{
    type: 'EVENT',
    clips: [eventClip({ command: commandFrames([0, 'say move']) })],
  }]))
  const handle = handleOf(store, 'EVENT')!

  check('position_mode 缺省 relative', rowOf(catalog, store, 'EVENT', 'position_mode')?.defaultValue === 'relative')
  check('rotation_mode 缺省 direct', rowOf(catalog, store, 'EVENT', 'rotation_mode')?.defaultValue === 'direct')
  check('look_at 缺省 false', rowOf(catalog, store, 'EVENT', 'look_at')?.defaultValue === false)

  const writes = [
    { path: 'position.x', frames: [{ time: 0, value: 0 }, { time: 2, value: 10 }] },
    { path: 'position.y', frames: [{ time: 0, value: 1 }, { time: 2, value: 5 }] },
    { path: 'position.z', frames: [{ time: 0, value: 0 }, { time: 2, value: -10 }] },
    { path: 'yaw', frames: [{ time: 0, value: 170 }, { time: 2, value: -170 }] },
    { path: 'pitch', frames: [{ time: 0, value: 10 }, { time: 2, value: 30 }] },
    { path: 'look_at_target_x', frames: [{ time: 0, value: 100 }, { time: 2, value: 200 }] },
    { path: 'look_at_target_y', frames: [{ time: 0, value: 64 }, { time: 2, value: 128 }] },
    { path: 'look_at_target_z', frames: [{ time: 0, value: -100 }, { time: 2, value: -200 }] },
  ]
  for (const write of writes) {
    const result = store.commit({ kind: 'object.setKeyframes', clipKey: handle.key, path: write.path, keyframes: write.frames })
    check(`${write.path} 关键帧写入成功`, result.ok, result.error)
  }

  check('position.x 线性求值', near(sample(rowOf(catalog, store, 'EVENT', 'position.x'), 1), 5), sample(rowOf(catalog, store, 'EVENT', 'position.x'), 1))
  check('yaw 角度最短路径求值', near(Math.abs(Number(sample(rowOf(catalog, store, 'EVENT', 'yaw'), 1))), 180), sample(rowOf(catalog, store, 'EVENT', 'yaw'), 1))
  check('pitch 线性求值', near(sample(rowOf(catalog, store, 'EVENT', 'pitch'), 1), 20), sample(rowOf(catalog, store, 'EVENT', 'pitch'), 1))
  check('look_at_target_x 线性求值', near(sample(rowOf(catalog, store, 'EVENT', 'look_at_target_x'), 1), 150), sample(rowOf(catalog, store, 'EVENT', 'look_at_target_x'), 1))

  const absolute = store.commit({ kind: 'object.setValue', clipKey: handle.key, path: 'position_mode', value: 'absolute' })
  check('position_mode 可切到 absolute', absolute.ok, absolute.error)
  check('absolute 下观察目标世界坐标不变', near(sample(rowOf(catalog, store, 'EVENT', 'look_at_target_x'), 1), 150), sample(rowOf(catalog, store, 'EVENT', 'look_at_target_x'), 1))
  const targetBefore = cloneJson(objectsOf(store, 'EVENT').look_at_target_x as JsonValue)

  const relative = store.commit({ kind: 'object.setValue', clipKey: handle.key, path: 'position_mode', value: 'relative' })
  check('position_mode 可切回 relative', relative.ok, relative.error)
  check('切回 relative 后观察目标关键帧原样', sameJson(objectsOf(store, 'EVENT').look_at_target_x as JsonValue, targetBefore), objectsOf(store, 'EVENT').look_at_target_x)

  check('位置 / 朝向字段结构无 block', !issuePaths(store).some((path) => path.includes('objects.position') || path.includes('objects.yaw') || path.includes('objects.look_at')), issuePaths(store))

  const after = reopen(catalog, store)
  check('重开后 position_mode 仍为 relative', (objectsOf(after.reopened, 'EVENT').position_mode as JsonObject).value === 'relative')
  check('重开后观察目标关键帧原样', sameJson(objectsOf(after.reopened, 'EVENT').look_at_target_x as JsonValue, targetBefore), objectsOf(after.reopened, 'EVENT').look_at_target_x)
  check('重开后观察目标求值不变', near(sample(rowOf(catalog, after.reopened, 'EVENT', 'look_at_target_x'), 1), 150), sample(rowOf(catalog, after.reopened, 'EVENT', 'look_at_target_x'), 1))
  check('重开后命令记录未被运动字段影响', commandsOf(after.reopened).join('|') === 'say move', commandsOf(after.reopened))
}

// ── MOD_EVENT：独立读取与字段 / 对象缺省 ──────────────────────────────────

function modEventGroup(catalog: CatalogIndex): void {
  const modObjects: JsonObject = {
    mod_event: {
      value: { event_type: 'chapter', data: { from: 'object' } },
      keyframes: [
        { time: 0, value: {} },
        { time: 1, value: { event_type: 'recorded', data: {} } },
      ],
    },
  }
  const store = openDoc(catalog, rawDoc([{ type: 'MOD_EVENT', clips: [eventClip(modObjects)] }]))
  const nodes = nodesOf(store, 'MOD_EVENT')
  check('MOD_EVENT 独立读取两条记录', nodes.length === 2, nodes.map((node) => node.time))
  check('MOD_EVENT 不产生 EVENT 记录', nodesOf(store, 'EVENT').length === 0, nodesOf(store, 'EVENT').length)

  const inherited = nodes.find((node) => node.time === 0)
  check('记录级省略 event_type 时回落 mod_event.value 对象级缺省', inherited?.resolvedEventType === 'chapter', inherited)
  check('对象级缺省回退标记 inheritedEventType', inherited?.inheritedEventType === true, inherited)
  check('记录级省略 data 时 hasData=false（与显式空对象区分）', inherited?.hasData === false, inherited)

  const explicit = nodes.find((node) => node.time === 1)
  check('记录级 event_type 优先于对象级', explicit?.resolvedEventType === 'recorded', explicit)
  check('记录级自带 event_type 时 inheritedEventType=false', explicit?.inheritedEventType === false, explicit)
  check('显式空 data 对象 hasData=true 且键数 0', explicit?.hasData === true && explicit?.dataKeyCount === 0, explicit)

  const nested = openDoc(catalog, rawDoc([{
    type: 'MOD_EVENT',
    clips: [eventClip({
      mod_event: {
        value: { event_type: 'demo:chapter', data: { speed: 1 } },
        keyframes: [
          { time: 0, value: {} },
          {
            time: 1,
            value: {
              data: {
                title: 'chapter_one',
                speed: 1.5,
                flags: ['a', 'b'],
                nested: { depth: 2 },
                active: true,
                note: null,
              },
            },
          },
        ],
      },
    })],
  }]))
  const nestedNode = nodesOf(nested, 'MOD_EVENT').find((node) => node.time === 1)
  check(
    'MOD_EVENT 继承 mod_event.value 缺省 + 嵌套 data 合法',
    nestedNode?.resolvedEventType === 'demo:chapter' && nestedNode?.dataKeyCount === 6 && (nestedNode?.problems.length ?? 1) === 0,
    nestedNode,
  )

  const after = reopen(catalog, store)
  check('MOD_EVENT 保存重开后仍为 MOD_EVENT', trackTypeAt(after.saved, 0) === 'MOD_EVENT', trackTypeAt(after.saved, 0))
  check('MOD_EVENT 保存后 mod_event.value 对象级缺省仍在', sameJson((objectsOf(after.reopened, 'MOD_EVENT').mod_event as JsonObject).value as JsonValue, { event_type: 'chapter', data: { from: 'object' } }), (objectsOf(after.reopened, 'MOD_EVENT').mod_event as JsonObject).value)
  check('MOD_EVENT 保存后 event_type 读取不变', nodesOf(after.reopened, 'MOD_EVENT').find((node) => node.time === 0)?.resolvedEventType === 'chapter')

  const handle = handleOf(store, 'MOD_EVENT')!
  const commandOnMod = store.commit({ kind: 'object.addKeyframe', clipKey: handle.key, path: 'command', time: 2, value: 'say' })
  check('MOD_EVENT 不能写 EVENT command', !commandOnMod.ok, commandOnMod.error)
  check('MOD_EVENT 不静默转成 EVENT', nodesOf(store, 'EVENT').length === 0 && nodesOf(store, 'MOD_EVENT').length === 2)

  const missing = openDoc(catalog, rawDoc([{
    type: 'MOD_EVENT',
    clips: [eventClip({ mod_event: { keyframes: [{ time: 0, value: {} }] } })],
  }]))
  const missingNode = nodesOf(missing, 'MOD_EVENT')[0]
  check('MOD_EVENT 记录与对象级都缺 event_type 时为 null', missingNode?.resolvedEventType === null, missingNode)
  check('MOD_EVENT 缺事件名给出问题', (missingNode?.problems.length ?? 0) > 0, missingNode?.problems)

  const forbidden = openDoc(catalog, rawDoc([{
    type: 'MOD_EVENT',
    clips: [eventClip({ mod_event: { keyframes: [{ time: 0, value: { event_type: 'x', command: 'say' } }] } })],
  }]))
  check(
    'MOD_EVENT 记录出现 EVENT 键被阻断',
    forbidden.derived.localIssues.some((issue) => issue.severity === 'block' && issue.message.includes('command')),
    forbidden.derived.localIssues.map((issue) => `${issue.code}:${issue.message}`),
  )

  const recordOnly = openDoc(catalog, rawDoc([{
    type: 'MOD_EVENT',
    clips: [eventClip({ mod_event: { keyframes: [{ time: 0, value: { event_type: 'weather.change' } }] } })],
  }]))
  const recordOnlyNode = nodesOf(recordOnly, 'MOD_EVENT')[0]
  check('MOD_EVENT 记录级自由事件名合法', recordOnlyNode?.resolvedEventType === 'weather.change', recordOnlyNode)
  check('MOD_EVENT 记录级自由事件名无问题', (recordOnlyNode?.problems.length ?? 1) === 0, recordOnlyNode?.problems)
  const recordOnlyAfter = reopen(catalog, recordOnly)
  check(
    'MOD_EVENT 自由事件名单独保存重开不变',
    nodesOf(recordOnlyAfter.reopened, 'MOD_EVENT')[0]?.resolvedEventType === 'weather.change',
    nodesOf(recordOnlyAfter.reopened, 'MOD_EVENT')[0],
  )
}

function trackTypeAt(raw: JsonObject, index: number): string | undefined {
  const timeline = raw.timeline
  if (!isJsonObject(timeline) || !Array.isArray(timeline.tracks)) return undefined
  const track = timeline.tracks[index]
  return isJsonObject(track) && typeof track.type === 'string' ? track.type : undefined
}

// ── 旧 EVENT：原始容器保留、新列表不回退、不可写 ─────────────────────────

const LEGACY_BODY: JsonObject = { command: 'say legacy', event_type: 'command', position: { x: 1, z: 2 }, id: 'legacy-1' }

const LEGACY_EVENT: JsonObject = {
  keyframes: [
    { time: 0, value: LEGACY_BODY },
  ],
}

function legacyGroup(catalog: CatalogIndex): void {
  {
    const legacyOnly = openDoc(catalog, rawDoc([{
      type: 'EVENT',
      clips: [eventClip({ event: cloneJson(LEGACY_EVENT), event_type: { value: 'command' } })],
    }]))
    check('旧 EVENT 不产生任何新命令记录', commandsOf(legacyOnly).length === 0, commandsOf(legacyOnly))
    check('旧 EVENT 原始容器保留', sameJson(objectsOf(legacyOnly, 'EVENT').event as JsonValue, LEGACY_EVENT), objectsOf(legacyOnly, 'EVENT').event)

    const legacyNodes = legacyNodesOf(legacyOnly)
    check('旧 EVENT 以 legacy=true 只读行暴露原始 body', legacyNodes.length === 1
      && legacyNodes[0].objectPath === 'event'
      && legacyNodes[0].legacy === true
      && sameJson(legacyNodes[0].body as JsonValue, LEGACY_BODY), legacyNodes)

    const issues = legacyOnly.derived.localIssues.map((issue) => `${issue.code}/${issue.severity}:${issue.message}`)
    check('旧 objects.event 命中 L34 block（新模组未知对象，不能保存导出）', legacyOnly.derived.localIssues.some(
      (issue) => issue.code === 'L34' && issue.severity === 'block' && String(issue.jsonPath ?? '').includes('objects.event'),
    ), issues)
    check('旧 objects.event 命中 L90 info 迁移提示（只读兼容可见）', legacyOnly.derived.localIssues.some(
      (issue) => issue.code === 'L90' && issue.severity === 'info' && String(issue.jsonPath ?? '').includes('objects.event'),
    ), issues)

    const rows = buildPropertyRows({
      clipKey: handleOf(legacyOnly, 'EVENT')!.key,
      clip: clipRowSourceOf(handleOf(legacyOnly, 'EVENT')!.clip),
      trackType: 'EVENT',
      catalog,
    })
    const legacyRow = rows.find((row) => row.path === 'event')
    check('旧 EVENT 在属性行中以只读未知行可见', legacyRow?.unknown === true && legacyRow.mode === 'unknown', legacyRow)
    check('新 command 行仍是可编辑 event 行', rows.find((row) => row.path === 'command')?.mode === 'event')

    const saved = reopen(catalog, legacyOnly).saved
    const savedObjects = (((((saved.timeline as JsonObject).tracks as JsonValue[])[0] as JsonObject).clips as JsonValue[])[0] as JsonObject).objects as JsonObject
    check('序列化输出保留旧容器原文（仅数据保留，旧脚本仍因 L34 不能保存导出）', sameJson(savedObjects.event as JsonValue, LEGACY_EVENT), savedObjects.event)
  }

  {
    const store = openDoc(catalog, rawDoc([{
      type: 'EVENT',
      clips: [eventClip({
        command: commandFrames([0, 'say new']),
        event: cloneJson(LEGACY_EVENT),
        event_type: { value: 'command' },
      })],
    }]))
    check('新旧同存时新列表只列 command', commandsOf(store).join('|') === 'say new', commandsOf(store))
    check('新旧同存时旧只读行仍暴露旧命令', legacyNodesOf(store).some((node) => node.command === 'say legacy'), legacyNodesOf(store).map((node) => node.command))
    check('新旧同存时旧容器仍在', sameJson(objectsOf(store, 'EVENT').event as JsonValue, LEGACY_EVENT), objectsOf(store, 'EVENT').event)

    const handle = handleOf(store, 'EVENT')!
    const before = cloneJson(rootOf(store))
    const depth = store.undoDepth()
    const commandBefore = cloneJson(objectsOf(store, 'EVENT').command as JsonValue)
    const add = store.commit({ kind: 'object.addKeyframe', clipKey: handle.key, path: 'command', time: 1, value: 'say next' })
    check('旧脚本含未迁移旧键时新命令写入被结构校验拦截', !add.ok && String(add.error).includes('未登记的对象路径'), add.error)
    check('被拦截后新命令列表保持原内容', sameJson(objectsOf(store, 'EVENT').command as JsonValue, commandBefore), objectsOf(store, 'EVENT').command)
    check('被拦截后旧容器逐字段不变', sameJson(objectsOf(store, 'EVENT').event as JsonValue, LEGACY_EVENT), objectsOf(store, 'EVENT').event)
    check('被拦截后文档不变', sameJson(rootOf(store), before))
    check('被拦截后撤销栈不变', store.undoDepth() === depth, store.undoDepth())

    const editLegacy = store.commit({ kind: 'object.setValue', clipKey: handle.key, path: 'event', value: { command: 'say tampered' } })
    check('旧 EVENT 容器不能作为可写命令', !editLegacy.ok, editLegacy.error)
    check('拒绝写旧容器后文档不变', sameJson(rootOf(store), before))
    check('拒绝写旧容器后撤销栈不变', store.undoDepth() === depth, store.undoDepth())

    check('旧 event_type 未被当作新命令回退', commandsOf(store).join('|') === 'say new', commandsOf(store))

    const after = reopen(catalog, store)
    check('序列化重开后旧容器逐字段一致（数据保留）', sameJson(objectsOf(after.reopened, 'EVENT').event as JsonValue, LEGACY_EVENT), objectsOf(after.reopened, 'EVENT').event)
    check('序列化重开后新列表仍不含旧命令', commandsOf(after.reopened).join('|') === 'say new', commandsOf(after.reopened))
  }

  {
    // 手动迁移前后的可见 JSON 模型：旧键移除后新列表独立保存重开，且从不回退旧 event_type。
    const beforeMigration: JsonObject = eventClip({
      command: commandFrames([0, 'say new']),
      event: cloneJson(LEGACY_EVENT),
      event_type: { value: 'command' },
    })
    const afterMigration: JsonObject = eventClip({
      command: commandFrames([0, 'say new']),
    })

    const legacyDoc = openDoc(catalog, rawDoc([{ type: 'EVENT', clips: [beforeMigration] }]))
    check('迁移前新列表只列 command', commandsOf(legacyDoc).join('|') === 'say new', commandsOf(legacyDoc))
    check('迁移前旧 event / event_type 都命中 L34 block', legacyDoc.derived.localIssues.some(
      (issue) => issue.code === 'L34' && issue.severity === 'block' && String(issue.jsonPath ?? '').endsWith('objects.event'),
    ) && legacyDoc.derived.localIssues.some(
      (issue) => issue.code === 'L34' && issue.severity === 'block' && String(issue.jsonPath ?? '').endsWith('objects.event_type'),
    ), legacyDoc.derived.localIssues.map((issue) => `${issue.code}/${issue.severity}:${issue.jsonPath}`))

    const migrated = openDoc(catalog, rawDoc([{ type: 'EVENT', clips: [afterMigration] }]))
    check('迁移后新列表与迁移前一致（不回退旧 event_type）', commandsOf(migrated).join('|') === 'say new', commandsOf(migrated))
    check('迁移后无旧只读行', legacyNodesOf(migrated).length === 0, legacyNodesOf(migrated))
    check('迁移后无 L34 block', !migrated.derived.localIssues.some((issue) => issue.code === 'L34' && issue.severity === 'block'), migrated.derived.localIssues.map((issue) => `${issue.code}/${issue.severity}:${issue.jsonPath}`))

    const handle = handleOf(migrated, 'EVENT')!
    const add = migrated.commit({ kind: 'object.addKeyframe', clipKey: handle.key, path: 'command', time: 1, value: 'say next' })
    check('迁移后加新命令成功', add.ok, add.error)
    check('迁移后新列表追加且不回退', commandsOf(migrated).join('|') === 'say new|say next', commandsOf(migrated))

    const after = reopen(catalog, migrated)
    check('迁移后独立保存重开新列表完整', commandsOf(after.reopened).join('|') === 'say new|say next', commandsOf(after.reopened))
    check('迁移后保存重开不含旧键', objectsOf(after.reopened, 'EVENT').event === undefined && objectsOf(after.reopened, 'EVENT').event_type === undefined, objectsOf(after.reopened, 'EVENT'))
  }
}

// ── 入口 ───────────────────────────────────────────────────────────────────

function main(): void {
  const catalog = makeCatalog()
  catalogGroup(catalog)
  commandGroup(catalog)
  motionGroup(catalog)
  modEventGroup(catalog)
  legacyGroup(catalog)
  console.log(summaryLine())
  process.exitCode = exitCode()
}

main()
