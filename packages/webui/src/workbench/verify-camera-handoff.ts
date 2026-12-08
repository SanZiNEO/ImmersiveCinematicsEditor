/**
 * 相机交接（`meta.camera_handoff`）独立自检入口。
 *
 * 运行：`node --experimental-strip-types packages/webui/src/workbench/verify-camera-handoff.ts`
 *
 * 覆盖：
 * - 02 目录登记（类型 / 缺省 / hasDefault:false / 原键拼写）与 metaKeys；
 * - `parseDoc` 接受已登记键，`buildNewDoc` 不物化未启用字段；
 * - 顶层对象 / track / enter / exit 的合法与非法边界（逐项对齐 `ScriptParser.parseCameraHandoff`）；
 * - 零 / 一 / 多 / 重复 CAMERA 轨、原始 `track.id`、缺 id、显式 null id、空字符串与大小写；
 * - JSON 逐字保持：省略不物化、显式 null、显式 false / 0、缺省字段不注入；
 * - `DocStore.commit(meta.set)` 的事务：首次启用、显式关闭、撤销关闭、撤销首次启用恢复真正缺省；
 * - `DocIo` 正常保存 / 重载（内存文件替身，走真实序列化 / 解析链路）。
 *
 * 夹具全部在本文件内，不依赖共享 verify.ts，也不写磁盘。
 */
import { buildCatalog, indexCatalog } from '../core/schema/index.ts'
import type { CatalogIndex } from '../core/schema/index.ts'
import { buildNewDoc, DocIo } from '../core/doc/io.ts'
import type { DocTransport } from '../core/doc/io.ts'
import { isJsonObject, sameJson } from '../core/doc/json.ts'
import { ClipRegistry } from '../core/doc/identity.ts'
import { metaKeys } from '../core/doc/keys.ts'
import { parseDoc } from '../core/doc/parse.ts'
import { serializeDoc } from '../core/doc/serialize.ts'
import { DocStore } from '../core/doc/store.ts'
import { validateStructure } from '../core/doc/structural.ts'
import type { DocIssue, JsonObject, JsonValue } from '../core/doc/types.ts'

const catalogFields = buildCatalog('verify-camera-handoff')
const catalog: CatalogIndex = indexCatalog(catalogFields)
const keys = metaKeys(catalog)
const CAMERA_PATH = 'meta.camera_handoff'

let ok = 0
let fail = 0

/** 实际值压成一行（不抛异常）。 */
function format(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Error) return `${value.name}: ${value.message}`
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return String(value)
    return text.length > 400 ? `${text.slice(0, 400)}…` : text
  } catch {
    return String(value)
  }
}

function check(label: string, pass: boolean, actual?: unknown): void {
  if (pass) {
    ok += 1
    console.log(`ok   ${label}`)
    return
  }
  fail += 1
  console.log(`FAIL ${label}：${format(actual)}`)
}

function checkJson(label: string, actual: JsonValue | undefined, expected: JsonValue | undefined): void {
  check(label, sameJson(actual, expected), actual)
}

function hasOwn(object: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function makeTrack(type: string, id?: string | null): JsonObject {
  const track: JsonObject = { type, clips: [] }
  if (id !== undefined) {
    track.id = id
  }
  return track
}

/** 最小可解析文档：一条 CAMERA 轨（空 clips 足够结构检查通过）；handoff 用 `undefined` 表示省略。 */
function baseDoc(handoff?: JsonValue, tracks: JsonValue[] = [makeTrack('CAMERA', 'cam_main')]): JsonObject {
  const meta: JsonObject = { id: 'handoff_demo', name: 'Handoff Demo', author: '' }
  if (handoff !== undefined) {
    meta.camera_handoff = handoff
  }
  return { meta, timeline: { tracks } }
}

function isHandoffPath(jsonPath: string): boolean {
  return jsonPath === CAMERA_PATH || jsonPath.startsWith(`${CAMERA_PATH}.`)
}

function handoffIssues(issues: readonly DocIssue[]): DocIssue[] {
  return issues.filter((issue) => isHandoffPath(issue.jsonPath))
}

function issuesFor(raw: JsonObject): DocIssue[] {
  const parsed = parseDoc(raw, { metaKeys: keys })
  if (!parsed.ok) {
    return parsed.issues
  }
  const registry = new ClipRegistry()
  registry.sync(parsed.doc)
  return [...parsed.issues, ...validateStructure(parsed.doc, { catalog, metaKeys: keys, registry })]
}

function expectValid(label: string, handoff: JsonValue | undefined, tracks?: JsonValue[]): void {
  const issues = issuesFor(baseDoc(handoff, tracks))
  check(`${label}：无结构 issue`, issues.length === 0, issues)
}

function expectBlock(
  label: string,
  handoff: JsonValue,
  path: string,
  tracks?: JsonValue[],
): void {
  const issues = handoffIssues(issuesFor(baseDoc(handoff, tracks)))
  const hit = issues.find((issue) => issue.code === 'L04' && issue.severity === 'block' && issue.jsonPath === path)
  check(`${label}：L04 block @ ${path}`, hit !== undefined, issues)
}

function serialized(raw: JsonObject): JsonObject | undefined {
  const parsed = parseDoc(raw, { metaKeys: keys })
  if (!parsed.ok) {
    return undefined
  }
  return serializeDoc(parsed.doc)
}

function handoffOf(root: JsonObject | undefined): JsonValue | undefined {
  if (root === undefined || !isJsonObject(root.meta)) {
    return undefined
  }
  return root.meta.camera_handoff
}

// ── 目录登记 ──────────────────────────────────────────────────────────────────

function catalogGroup(): void {
  const entry = catalog.meta('camera_handoff')
  check('目录登记 meta.camera_handoff', entry !== undefined, entry)
  check('camera_handoff type=object', entry?.type === 'object', entry?.type)
  check('camera_handoff default=null', entry?.default === null, entry?.default)
  check('camera_handoff hasDefault=false（新文档不物化）', entry?.hasDefault === false, entry?.hasDefault)
  check('camera_handoff required=false', entry?.required === false, entry?.required)
  check('camera_handoff section=runtime', entry?.section === 'runtime', entry?.section)
  check('camera_handoff sourceRef=MetaSchemas#all:38', entry?.sourceRef === 'MetaSchemas#all:38', entry?.sourceRef)

  check('metaKeys 含 camera_handoff', keys.includes('camera_handoff'), keys)
  check(
    'metaKeys 覆盖 02 目录全部 meta 键',
    [...keys].sort().join(',') === catalogFields.meta.map((entry) => entry.key).sort().join(','),
    keys,
  )

  const fresh = buildNewDoc(catalog)
  const freshMeta = isJsonObject(fresh.meta) ? fresh.meta : undefined
  check(
    'buildNewDoc 不物化 camera_handoff（从未启用）',
    freshMeta !== undefined && !hasOwn(freshMeta, 'camera_handoff'),
    freshMeta,
  )
}

// ── 打开与合法边界 ────────────────────────────────────────────────────────────

function validGroup(): void {
  const parsed = parseDoc(baseDoc({}), { metaKeys: keys })
  check('parseDoc 接受已登记 camera_handoff', parsed.ok, parsed.issues)
  check(
    'parseDoc 不把 camera_handoff 报为未知 meta 字段',
    parsed.issues.every((issue) => issue.code !== 'L02'),
    parsed.issues,
  )

  expectValid('整个对象省略', undefined)
  expectValid('显式 null（模组原生禁用表示）', null)
  expectValid('显式 null 且无 CAMERA 轨', null, [])
  expectValid('单 CAMERA 省略 track', {})
  expectValid('单 CAMERA 显式同一 id', { track: 'cam_main' })
  expectValid('单 CAMERA 缺 id 省略 track', {}, [makeTrack('CAMERA')])
  expectValid('单 CAMERA 显式 null id 省略 track', {}, [makeTrack('CAMERA', null)])
  expectValid('单 CAMERA 空字符串 id 省略 track', {}, [makeTrack('CAMERA', '')])
  expectValid('单 CAMERA 空字符串 id 显式空串', { track: '' }, [makeTrack('CAMERA', '')])
  expectValid('多 CAMERA 显式唯一 id', { track: 'cam_b' }, [makeTrack('CAMERA', 'cam_a'), makeTrack('CAMERA', 'cam_b')])
  expectValid('多 CAMERA 显式空串命中唯一空 id', { track: '' }, [makeTrack('CAMERA', ''), makeTrack('CAMERA', 'cam_b')])
  expectValid('多 CAMERA 含缺 id，显式命中另一条', { track: 'cam_a' }, [makeTrack('CAMERA'), makeTrack('CAMERA', 'cam_a')])
  expectValid('同名 AUDIO 不参与 CAMERA 匹配', { track: 'cam_a' }, [makeTrack('CAMERA', 'cam_a'), makeTrack('AUDIO', 'cam_a')])
  expectValid('enter / exit 空对象', { enter: {}, exit: {} })
  expectValid('enabled 显式 true', { enter: { enabled: true } })
  expectValid('enabled 显式 false', { enter: { enabled: false } })
  expectValid('duration 显式 0（关闭）', { exit: { duration: 0 } })
  expectValid('duration 小数', { enter: { duration: 2.5 } })
  expectValid('显式 false / 0 同时存在', { enter: { enabled: false, duration: 0 }, exit: { enabled: false } })
}

// ── 非法形状 ──────────────────────────────────────────────────────────────────

function invalidShapeGroup(): void {
  const cases: ReadonlyArray<readonly [string, JsonValue, string]> = [
    ['顶层字符串', 'x', CAMERA_PATH],
    ['顶层数组', [], CAMERA_PATH],
    ['顶层数字', 1, CAMERA_PATH],
    ['顶层布尔', true, CAMERA_PATH],
    ['顶层未知字段', { bogus: true }, `${CAMERA_PATH}.bogus`],
    ['track 为数字', { track: 1 }, `${CAMERA_PATH}.track`],
    ['track 为布尔', { track: true }, `${CAMERA_PATH}.track`],
    ['track 为对象', { track: {} }, `${CAMERA_PATH}.track`],
    ['track 为数组', { track: [] }, `${CAMERA_PATH}.track`],
    ['track 为显式 null', { track: null }, `${CAMERA_PATH}.track`],
    ['enter 为显式 null', { enter: null }, `${CAMERA_PATH}.enter`],
    ['enter 为数组', { enter: [] }, `${CAMERA_PATH}.enter`],
    ['enter 为字符串', { enter: 'x' }, `${CAMERA_PATH}.enter`],
    ['exit 为布尔', { exit: false }, `${CAMERA_PATH}.exit`],
    ['enter 未知子键', { enter: { bogus: 1 } }, `${CAMERA_PATH}.enter.bogus`],
    ['exit 未知子键', { exit: { bogus: 1 } }, `${CAMERA_PATH}.exit.bogus`],
    ['enabled 为字符串', { enter: { enabled: 'true' } }, `${CAMERA_PATH}.enter.enabled`],
    ['enabled 为数字', { exit: { enabled: 1 } }, `${CAMERA_PATH}.exit.enabled`],
    ['enabled 为显式 null', { enter: { enabled: null } }, `${CAMERA_PATH}.enter.enabled`],
    ['duration 为字符串', { enter: { duration: '5' } }, `${CAMERA_PATH}.enter.duration`],
    ['duration 为布尔', { exit: { duration: false } }, `${CAMERA_PATH}.exit.duration`],
    ['duration 为显式 null', { enter: { duration: null } }, `${CAMERA_PATH}.enter.duration`],
    ['duration 为负数', { enter: { duration: -1 } }, `${CAMERA_PATH}.enter.duration`],
    ['duration 为 Infinity', { exit: { duration: Number.POSITIVE_INFINITY } }, `${CAMERA_PATH}.exit.duration`],
    ['duration 为 NaN', { enter: { duration: Number.NaN } }, `${CAMERA_PATH}.enter.duration`],
  ]
  for (const [label, handoff, path] of cases) {
    expectBlock(label, handoff, path)
  }
}

// ── CAMERA 轨道引用 ───────────────────────────────────────────────────────────

function trackReferenceGroup(): void {
  expectBlock('零 CAMERA 省略 track', {}, CAMERA_PATH, [])
  expectBlock('零 CAMERA 显式 id', { track: 'cam_main' }, `${CAMERA_PATH}.track`, [])
  expectBlock('仅 AUDIO 显式其 id', { track: 'cam_main' }, `${CAMERA_PATH}.track`, [makeTrack('AUDIO', 'cam_main')])
  expectBlock(
    '多 CAMERA 省略 track',
    {},
    CAMERA_PATH,
    [makeTrack('CAMERA', 'cam_a'), makeTrack('CAMERA', 'cam_b')],
  )
  expectBlock(
    '多 CAMERA 显式未命中',
    { track: 'nope' },
    `${CAMERA_PATH}.track`,
    [makeTrack('CAMERA', 'cam_a'), makeTrack('CAMERA', 'cam_b')],
  )
  expectBlock(
    '多 CAMERA 含缺 id 省略 track',
    {},
    CAMERA_PATH,
    [makeTrack('CAMERA'), makeTrack('CAMERA', 'cam_a')],
  )
  expectBlock(
    '重复空字符串 CAMERA id 显式空串',
    { track: '' },
    `${CAMERA_PATH}.track`,
    [makeTrack('CAMERA', ''), makeTrack('CAMERA', '')],
  )
  expectBlock(
    '重复 CAMERA 同 id 省略 track',
    {},
    CAMERA_PATH,
    [makeTrack('CAMERA', 'dup'), makeTrack('CAMERA', 'dup')],
  )
  expectBlock(
    '重复 CAMERA 同 id 显式匹配两条',
    { track: 'dup' },
    `${CAMERA_PATH}.track`,
    [makeTrack('CAMERA', 'dup'), makeTrack('CAMERA', 'dup')],
  )
  expectBlock('内部 type#index 不是原始 track.id', { track: 'CAMERA#0' }, `${CAMERA_PATH}.track`)
  expectBlock('原始 track.id 大小写敏感', { track: 'CAM_MAIN' }, `${CAMERA_PATH}.track`)
  expectBlock('缺 id 时显式空串不匹配', { track: '' }, `${CAMERA_PATH}.track`, [makeTrack('CAMERA')])
  expectBlock('显式 null id 时空串不匹配', { track: '' }, `${CAMERA_PATH}.track`, [makeTrack('CAMERA', null)])
}

// ── JSON 逐字保持 ─────────────────────────────────────────────────────────────

function jsonPreservationGroup(): void {
  const explicitRaw = baseDoc({
    track: 'cam_main',
    enter: { enabled: false, duration: 0 },
    exit: { enabled: false },
  })
  const explicitRound = serialized(explicitRaw)
  checkJson('显式 false / 0 保存序列化逐字保持', explicitRound, explicitRaw)

  const explicitHandoff = handoffOf(explicitRound)
  let explicitEnter: JsonObject | undefined
  let explicitExit: JsonObject | undefined
  if (isJsonObject(explicitHandoff)) {
    if (isJsonObject(explicitHandoff.enter)) {
      explicitEnter = explicitHandoff.enter
    }
    if (isJsonObject(explicitHandoff.exit)) {
      explicitExit = explicitHandoff.exit
    }
  }
  check('显式 enabled:false 未被缺省 true 替换', explicitEnter?.enabled === false, explicitEnter)
  check('显式 duration:0 未被缺省 5 替换', explicitEnter?.duration === 0, explicitEnter)
  check('缺省 duration 未被物化为 5', explicitExit !== undefined && !hasOwn(explicitExit, 'duration'), explicitExit)

  const omittedRaw = baseDoc()
  const omittedRound = serialized(omittedRaw)
  check(
    '整个对象省略时保存不物化 camera_handoff',
    omittedRound !== undefined && isJsonObject(omittedRound.meta) && !hasOwn(omittedRound.meta, 'camera_handoff'),
    omittedRound,
  )

  const nullRaw = baseDoc(null)
  const nullRound = serialized(nullRaw)
  checkJson('显式 null 保存序列化逐字保持', nullRound, nullRaw)
  check(
    '显式 null 保留为 null（不是删除键）',
    nullRound !== undefined && isJsonObject(nullRound.meta) && hasOwn(nullRound.meta, 'camera_handoff')
      && nullRound.meta.camera_handoff === null,
    nullRound,
  )
}

// ── 命令事务 ──────────────────────────────────────────────────────────────────

function newStore(raw: JsonObject): DocStore {
  const parsed = parseDoc(raw, { metaKeys: keys })
  if (!parsed.ok) {
    throw new Error(`夹具无法解析: ${parsed.issues.map((issue) => `${issue.jsonPath}: ${issue.message}`).join('；')}`)
  }
  const store = new DocStore({ catalog, metaKeys: keys })
  store.open(parsed.doc, null)
  return store
}

function currentMeta(store: DocStore): JsonObject {
  const doc = store.doc
  if (doc === null) {
    throw new Error('文档未打开')
  }
  return doc.meta
}

function currentHandoff(store: DocStore): JsonValue | undefined {
  return currentMeta(store).camera_handoff
}

function commandGroup(): void {
  const store = newStore(baseDoc())
  check('从未启用时没有 camera_handoff 键', !hasOwn(currentMeta(store), 'camera_handoff'), currentMeta(store))

  const first: JsonObject = { track: 'cam_main', enter: { enabled: false, duration: 0 }, exit: { enabled: false } }
  const firstCommit = store.commit({ kind: 'meta.set', key: 'camera_handoff', value: first })
  check('meta.set 首次启用提交成功', firstCommit.ok, firstCommit)
  checkJson('首次启用写入原对象', currentHandoff(store), first)
  check('首次启用后无 camera_handoff 结构 issue', handoffIssues(store.validateLocal()).length === 0, store.validateLocal())

  const closeCommit = store.commit({ kind: 'meta.set', key: 'camera_handoff', value: null })
  check('meta.set 显式关闭（null）提交成功', closeCommit.ok, closeCommit)
  check(
    '显式关闭保留键且值为 null',
    hasOwn(currentMeta(store), 'camera_handoff') && currentHandoff(store) === null,
    currentMeta(store),
  )
  check('显式关闭后无 camera_handoff 结构 issue', handoffIssues(store.validateLocal()).length === 0, store.validateLocal())

  const undoClose = store.undo()
  check('撤销关闭恢复首次启用的原对象', undoClose && sameJson(currentHandoff(store), first), currentHandoff(store))
  const redoClose = store.redo()
  check('重做关闭恢复显式 null', redoClose && currentHandoff(store) === null, currentHandoff(store))

  store.undo()
  const undoEnable = store.undo()
  check(
    '撤销首次启用恢复真正的缺省（删除键，不写 null）',
    undoEnable && !hasOwn(currentMeta(store), 'camera_handoff'),
    currentMeta(store),
  )
  const redoEnable = store.redo()
  check('重做首次启用恢复原对象', redoEnable && sameJson(currentHandoff(store), first), currentHandoff(store))
  const redoAgain = store.redo()
  check('再次重做恢复关闭态 null', redoAgain && currentHandoff(store) === null, currentHandoff(store))

  const closeOnly = newStore(baseDoc())
  const closeFromAbsent = closeOnly.commit({ kind: 'meta.set', key: 'camera_handoff', value: null })
  check('从未启用可直接用 meta.set null 关闭', closeFromAbsent.ok, closeFromAbsent)
  check(
    '直接关闭保留显式 null',
    hasOwn(currentMeta(closeOnly), 'camera_handoff') && currentHandoff(closeOnly) === null,
    currentMeta(closeOnly),
  )
  const undoDirectClose = closeOnly.undo()
  check(
    '撤销直接关闭恢复真正的缺省（删除键）',
    undoDirectClose && !hasOwn(currentMeta(closeOnly), 'camera_handoff'),
    currentMeta(closeOnly),
  )

  const rawIdStore = newStore(baseDoc(undefined, [makeTrack('CAMERA', 'cam_main')]))
  const rawIdCommit = rawIdStore.commit({ kind: 'meta.set', key: 'camera_handoff', value: { track: 'cam_main' } })
  check(
    'DocStore 加载后按原始 track.id 引用成功',
    rawIdCommit.ok && handoffIssues(rawIdStore.validateLocal()).length === 0,
    rawIdStore.validateLocal(),
  )
  const internalCommit = rawIdStore.commit({ kind: 'meta.set', key: 'camera_handoff', value: { track: 'CAMERA#0' } })
  check('内部 type#index 的 meta.set 事务成功但结构检查拒绝', internalCommit.ok, internalCommit)
  const internalIssues = handoffIssues(rawIdStore.validateLocal())
  check(
    '内部 type#index 不作为轨道 id 匹配',
    internalIssues.some((issue) => issue.code === 'L04' && issue.jsonPath === `${CAMERA_PATH}.track`),
    internalIssues,
  )
  const undoInternal = rawIdStore.undo()
  check('撤销内部 id 提交恢复原始 id 对象', undoInternal && sameJson(currentHandoff(rawIdStore), { track: 'cam_main' }), currentHandoff(rawIdStore))
}

// ── 保存 / 重载（真实 DocIo + 内存文件替身）────────────────────────────────────

function createTransport(files: Map<string, string>): DocTransport {
  return {
    async load(path) {
      const text = files.get(path)
      if (text === undefined) {
        throw new Error(`文件不存在: ${path}`)
      }
      return { path, doc: JSON.parse(text) as JsonValue }
    },
    async loadRaw(path) {
      const text = files.get(path)
      if (text === undefined) {
        throw new Error(`文件不存在: ${path}`)
      }
      return text
    },
    async save(path, doc) {
      files.set(path, JSON.stringify(doc))
      return { path }
    },
    async validate() {
      return { ok: true, issues: [] }
    },
    async pushScript() {
      return { ok: true }
    },
    async newScript() {
      return { path: 'mem://new.json', doc: { meta: {}, timeline: { tracks: [] } } }
    },
    async seek() {
      return undefined
    },
    async exists(path) {
      return files.has(path)
    },
  }
}

function createStoreIo(files: Map<string, string>): { store: DocStore; io: DocIo } {
  const store = new DocStore({ catalog, metaKeys: keys })
  const io = new DocIo({ transport: createTransport(files), catalog, metaKeys: keys, store, debounceMs: 0 })
  return { store, io }
}

function savedRoot(files: Map<string, string>, path: string): JsonObject | undefined {
  const text = files.get(path)
  if (text === undefined) {
    return undefined
  }
  const parsed = JSON.parse(text) as JsonValue
  return isJsonObject(parsed) ? parsed : undefined
}

async function saveReloadGroup(): Promise<void> {
  const path = 'mem://handoff.json'
  const files = new Map<string, string>()
  files.set(path, JSON.stringify(baseDoc()))
  const first = createStoreIo(files)
  const opened = await first.io.open(path)
  check('DocIo 正常打开最小文档', opened.ok, opened)
  check('打开后从未启用字段保持缺失', !hasOwn(currentMeta(first.store), 'camera_handoff'), currentMeta(first.store))

  const value: JsonObject = { track: 'cam_main', enter: { enabled: false, duration: 0 }, exit: { enabled: false } }
  const committed = first.store.commit({ kind: 'meta.set', key: 'camera_handoff', value })
  check('保存前提交成功', committed.ok, committed)
  check('保存前无结构 issue', handoffIssues(first.store.validateLocal()).length === 0, first.store.validateLocal())
  const saved = await first.io.save()
  check('正常保存成功', saved.ok, saved)
  const disk = savedRoot(files, path)
  checkJson('保存文件 camera_handoff 逐字保持', handoffOf(disk), value)
  first.io.dispose()

  const second = createStoreIo(files)
  const reopened = await second.io.open(path)
  check('保存后正常重载成功', reopened.ok, reopened)
  checkJson('重载后显式 false / 0 保持', currentHandoff(second.store), value)
  check('重载后无 camera_handoff 结构 issue', handoffIssues(second.store.validateLocal()).length === 0, second.store.validateLocal())

  const closed = second.store.commit({ kind: 'meta.set', key: 'camera_handoff', value: null })
  check('重载后显式关闭提交成功', closed.ok, closed)
  check(
    '重载后关闭保留显式 null',
    hasOwn(currentMeta(second.store), 'camera_handoff') && currentHandoff(second.store) === null,
    currentMeta(second.store),
  )
  const closeSave = await second.io.save()
  check('关闭态正常保存成功', closeSave.ok, closeSave)
  second.io.dispose()

  const third = createStoreIo(files)
  const reopenedNull = await third.io.open(path)
  check('关闭态重载成功', reopenedNull.ok, reopenedNull)
  check(
    '关闭态重载后保留显式 null（不是删除键）',
    hasOwn(currentMeta(third.store), 'camera_handoff') && currentHandoff(third.store) === null,
    currentMeta(third.store),
  )
  check('关闭态重载后无结构 issue', handoffIssues(third.store.validateLocal()).length === 0, third.store.validateLocal())
  third.io.dispose()

  const invalidPath = 'mem://invalid.json'
  const invalidFiles = new Map<string, string>()
  invalidFiles.set(invalidPath, JSON.stringify(baseDoc()))
  const invalid = createStoreIo(invalidFiles)
  const invalidOpen = await invalid.io.open(invalidPath)
  check('不合法形状夹具打开成功（结构层才拦截）', invalidOpen.ok, invalidOpen)
  const invalidCommit = invalid.store.commit({
    kind: 'meta.set',
    key: 'camera_handoff',
    value: { track: 42 },
  })
  check('不合法 track 的 meta.set 事务成功', invalidCommit.ok, invalidCommit)
  check(
    '不合法 track 产生 L04 block',
    handoffIssues(invalid.store.validateLocal()).some(
      (issue) => issue.code === 'L04' && issue.severity === 'block' && issue.jsonPath === `${CAMERA_PATH}.track`,
    ),
    invalid.store.validateLocal(),
  )
  const invalidSave = await invalid.io.save()
  check('不合法 handoff 保存被 blocked 中止', invalidSave.ok === false && invalidSave.reason === 'blocked', invalidSave)
  const invalidDisk = savedRoot(invalidFiles, invalidPath)
  check(
    'blocked 保存未写盘',
    invalidDisk !== undefined && isJsonObject(invalidDisk.meta) && !hasOwn(invalidDisk.meta, 'camera_handoff'),
    invalidDisk,
  )
  invalid.io.dispose()

  const omittedPath = 'mem://omitted.json'
  const omittedFiles = new Map<string, string>()
  omittedFiles.set(omittedPath, JSON.stringify(baseDoc()))
  const omitted = createStoreIo(omittedFiles)
  const omittedOpen = await omitted.io.open(omittedPath)
  check('省略对象打开成功', omittedOpen.ok, omittedOpen)
  const omittedSave = await omitted.io.save()
  check('省略对象正常保存成功', omittedSave.ok, omittedSave)
  omitted.io.dispose()

  const omittedReload = createStoreIo(omittedFiles)
  const omittedReopen = await omittedReload.io.open(omittedPath)
  check('省略对象重载成功', omittedReopen.ok, omittedReopen)
  check(
    '省略对象保存 / 重载后仍不物化缺省',
    !hasOwn(currentMeta(omittedReload.store), 'camera_handoff'),
    currentMeta(omittedReload.store),
  )
  omittedReload.io.dispose()
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

function group(title: string): void {
  console.log(`── ${title}`)
}

group('目录登记')
catalogGroup()
group('打开与合法边界')
validGroup()
group('非法形状')
invalidShapeGroup()
group('CAMERA 轨道引用')
trackReferenceGroup()
group('JSON 逐字保持')
jsonPreservationGroup()
group('命令事务')
commandGroup()
group('保存 / 重载')
await saveReloadGroup()

console.log(`summary ok=${ok} fail=${fail}`)
if (fail > 0) {
  process.exitCode = 1
}
