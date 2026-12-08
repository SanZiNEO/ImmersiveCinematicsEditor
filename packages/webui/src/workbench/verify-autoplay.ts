/**
 * 打开 / 新建后自动播放验证：推送成功后从 0 秒播放；推送失败只降级预览
 * （文档仍可用），seek / play 失败仍不假装播放。
 */
import { DocIo } from '../core/doc/io.ts'
import type { DocTransport, PushScriptResult, PushSyncRequest } from '../core/doc/io.ts'
import { DocStore } from '../core/doc/store.ts'
import { isJsonObject } from '../core/doc/json.ts'
import type { JsonObject, JsonValue } from '../core/doc/types.ts'
import { buildCatalog, indexCatalog } from '../core/schema/index.ts'
import { metaKeys } from '../core/doc/keys.ts'

let ok = 0
let fail = 0

function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    ok += 1
    return
  }
  fail += 1
  console.error(`FAIL ${label}`, detail ?? '')
}

const catalog = indexCatalog(buildCatalog('test'))
const keys = metaKeys(catalog)

const sample: JsonObject = {
  meta: { id: 'auto', name: 'Auto', author: '', description: '' },
  timeline: { tracks: [{ type: 'CAMERA', clips: [] }] },
}

function docText(doc: JsonValue): string {
  return JSON.stringify(doc)
}

/** 等待异步推送进入指定状态（只用于夹具时序，不引入测试框架）。 */
async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('等待夹具状态超时')
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

interface FixtureOptions {
  pushOk?: boolean
  /** 回执是否回显身份（`false` = 模拟旧模组：ack 缺 documentId/revision）。 */
  pushEcho?: boolean
  seekFails?: boolean
  playFails?: boolean
  template?: JsonValue
  debounceMs?: number
  /** 挂起第一次推送，用于验证切换文档时旧回执不得 seek / play。 */
  holdPush?: boolean
  /** 挂起第一次 load，用于验证更新的打开请求优先。 */
  holdFirstLoad?: boolean
  /** 挂起第一次指纹读取，用于验证旧请求不得覆盖新文档。 */
  holdFirstFingerprint?: boolean
  /** 挂起第一次 newScript，用于验证更新的打开请求优先于旧新建。 */
  holdFirstNew?: boolean
}

interface PushCall {
  script: string
  sync?: PushSyncRequest
}

function makeIo(options: FixtureOptions = {}): {
  io: DocIo
  calls: string[]
  pushes: PushCall[]
  store: DocStore
  releasePush: () => void
  releaseLoad: () => void
  releaseFingerprint: () => void
  releaseNew: () => void
} {
  const calls: string[] = []
  const pushes: PushCall[] = []
  let releasePush = (): void => undefined
  let releaseLoad = (): void => undefined
  let releaseFingerprint = (): void => undefined
  let releaseNew = (): void => undefined
  let heldPush: Promise<void> | null = options.holdPush === true
    ? new Promise<void>((resolve) => { releasePush = resolve })
    : null
  let heldLoad: Promise<void> | null = options.holdFirstLoad === true
    ? new Promise<void>((resolve) => { releaseLoad = resolve })
    : null
  let heldFingerprint: Promise<void> | null = options.holdFirstFingerprint === true
    ? new Promise<void>((resolve) => { releaseFingerprint = resolve })
    : null
  let heldNew: Promise<void> | null = options.holdFirstNew === true
    ? new Promise<void>((resolve) => { releaseNew = resolve })
    : null
  const transport: DocTransport = {
    documentSync: true,
    async load(path) {
      calls.push(`load:${path}`)
      if (heldLoad !== null) {
        const gate = heldLoad
        heldLoad = null
        await gate
      }
      return { path, doc: sample }
    },
    ...(options.holdFirstFingerprint === true
      ? {
          async loadRaw(path: string) {
            calls.push(`fingerprint:${path}`)
            if (heldFingerprint !== null) {
              const gate = heldFingerprint
              heldFingerprint = null
              await gate
            }
            return JSON.stringify(sample)
          },
        }
      : {}),
    async save(path) {
      calls.push(`save:${path}`)
      return { path }
    },
    async validate() {
      return { ok: true, issues: [] }
    },
    async pushScript(script, sync): Promise<PushScriptResult> {
      calls.push('push')
      pushes.push({ script, ...(sync === undefined ? {} : { sync }) })
      if (heldPush !== null) {
        const gate = heldPush
        heldPush = null
        await gate
      }
      if (options.pushOk === false) {
        return {
          ok: false,
          reason: 'parse failed',
          ...(sync === undefined ? {} : { documentId: sync.documentId, revision: sync.revision }),
        }
      }
      if (options.pushEcho === false || sync === undefined) {
        return { ok: true }
      }
      return { ok: true, documentId: sync.documentId, revision: sync.revision }
    },
    async newScript() {
      calls.push('new')
      if (heldNew !== null) {
        const gate = heldNew
        heldNew = null
        await gate
      }
      return { path: 'untitled-1.json', doc: sample }
    },
    async newTemplate() {
      return options.template ?? sample
    },
    async seek(time) {
      calls.push(`seek:${time}`)
      if (options.seekFails === true) throw new Error('seek refused')
    },
    async play() {
      calls.push('play')
      if (options.playFails === true) throw new Error('play refused')
    },
  }
  const store = new DocStore({ catalog, metaKeys: keys })
  const io = new DocIo({
    transport,
    catalog,
    metaKeys: keys,
    store,
    hash: async (text) => text,
    ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
  })
  return {
    io,
    calls,
    pushes,
    store,
    releasePush: () => {
      releasePush()
    },
    releaseLoad: () => {
      releaseLoad()
    },
    releaseFingerprint: () => {
      releaseFingerprint()
    },
    releaseNew: () => {
      releaseNew()
    },
  }
}

const opened = makeIo()
const openResult = await opened.io.open('demo.json')
check('打开成功', openResult.ok, openResult.error)
check('打开顺序 push -> seek0 -> play', opened.calls.filter((call) => call !== 'load:demo.json').join(',') === 'push,seek:0,play', opened.calls)
check('打开后文档路径保留', opened.store.session.currentPath === 'demo.json', opened.store.session.currentPath)

const created = makeIo()
const newResult = await created.io.newDocument()
check('新建成功', newResult.ok, newResult.error)
check('新建顺序 new -> push -> seek0 -> play', created.calls.join(',') === 'new,push,seek:0,play', created.calls)
check('新建使用示例模板', (created.store.doc as unknown as JsonObject).meta !== undefined)

const pushFailed = makeIo({ pushOk: false })
const pushResult = await pushFailed.io.open('offline.json')
check('推送失败时文档仍打开', pushResult.ok, pushResult.error)
check('推送失败给出 previewError', typeof pushResult.previewError === 'string' && pushResult.previewError.includes('推送失败'), pushResult)
check('推送失败后文档路径保留且可用', pushFailed.io.hasDocument() && pushFailed.store.session.currentPath === 'offline.json', pushFailed.calls)
check('推送失败标预览过期', pushFailed.store.derived.previewStale)
check('推送失败状态 rejected', pushFailed.store.derived.previewSync?.status === 'rejected', pushFailed.store.derived.previewSync)
check('推送失败不 seek/play', !pushFailed.calls.includes('seek:0') && !pushFailed.calls.includes('play'), pushFailed.calls)

const newPushFailed = makeIo({ pushOk: false })
const newPushResult = await newPushFailed.io.newDocument()
check('新建推送失败时仍可用', newPushResult.ok && newPushFailed.io.hasDocument(), newPushResult)
check('新建推送失败仍为脏', newPushFailed.store.dirty)
check('新建推送失败不 seek/play', !newPushFailed.calls.includes('seek:0') && !newPushFailed.calls.includes('play'), newPushFailed.calls)

const seekFailed = makeIo({ seekFails: true })
const seekResult = await seekFailed.io.open('seek.json')
check('seek 失败明确报错', !seekResult.ok && String(seekResult.error).includes('0 秒'), seekResult)
check('seek 失败不 play', !seekFailed.calls.includes('play'), seekFailed.calls)

const playFailed = makeIo({ playFails: true })
const playResult = await playFailed.io.open('play.json')
check('play 失败明确报错', !playResult.ok && String(playResult.error).includes('自动播放'), playResult)
check('play 失败前已 seek', playFailed.calls.includes('seek:0'), playFailed.calls)

const replay = makeIo()
await replay.io.open('replay.json')
replay.calls.length = 0
await replay.io.playFromZero()
check('重放顺序 seek0 -> play', replay.calls.join(',') === 'seek:0,play', replay.calls)
check('无文档时 hasDocument=false', makeIo().io.hasDocument() === false)
check('有文档时 hasDocument=true', replay.io.hasDocument())

// 显式创建：只落一次骨架（由宿主独占创建），随后走正常打开。
const createdAt = makeIo()
const createdFiles = new Map<string, string>()
let createCalls = 0
const createScript = async (path: string, text: string): Promise<boolean> => {
  createCalls += 1
  if (createdFiles.has(path)) return false
  createdFiles.set(path, text)
  return true
}
const createResult = await createdAt.io.createAt('new/one.json', createScript)
check('createAt 成功打开', createResult.ok && createdAt.io.hasDocument(), createResult)
check('createAt 只写一次且无二次保存', createCalls === 1 && !createdAt.calls.some((call) => call.startsWith('save:')), { createCalls, calls: createdAt.calls })
check('createAt 骨架是 7 轨脚本', (() => {
  const raw = createdFiles.get('new/one.json')
  if (raw === undefined) return false
  const parsed = JSON.parse(raw) as JsonObject
  const tracks = parsed.timeline
  return isJsonObject(tracks) && Array.isArray(tracks.tracks) && tracks.tracks.length === 7
})())
const overwriteAttempt = await createdAt.io.createAt('new/one.json', createScript)
check('createAt 已存在不覆盖', !overwriteAttempt.ok && createCalls === 2, overwriteAttempt)

// ── 桌面活跃脚本推送：身份 / 修订 / 模式 ─────────────────────
const identity = makeIo()
await identity.io.open('doc.json')
const firstPush = identity.pushes.at(-1)
check('推送携带 documentId', typeof firstPush?.sync?.documentId === 'string'
  && (firstPush?.sync?.documentId.length ?? 0) > 0, firstPush?.sync)
check('documentId 不是 meta.id', firstPush?.sync?.documentId !== identity.store.doc?.meta.id, firstPush?.sync)
check('首次推送 mode=replace', firstPush?.sync?.mode === 'replace', firstPush?.sync)
check('首次推送修订与文档修订一致',
  firstPush?.sync?.revision === identity.store.revision,
  { push: firstPush?.sync, revision: identity.store.revision })
check('回显匹配后同步状态 ready',
  identity.store.derived.previewSync?.status === 'ready',
  identity.store.derived.previewSync)

identity.calls.length = 0
const edited = identity.store.commit({ kind: 'meta.set', key: 'name', value: 'Edited' })
check('编辑提交成功', edited.ok, edited)
await identity.io.flushPendingPush()
const editPush = identity.pushes.at(-1)
check('编辑推送 mode=update', editPush?.sync?.mode === 'update', editPush?.sync)
check('编辑推送沿用同一 documentId',
  editPush?.sync?.documentId === firstPush?.sync?.documentId, editPush?.sync)
check('编辑推送修订递增',
  (editPush?.sync?.revision ?? -1) > (firstPush?.sync?.revision ?? -1),
  { first: firstPush?.sync, edit: editPush?.sync })
check('编辑推送不 seek/play',
  identity.calls.filter((call) => call.startsWith('seek') || call === 'play').length === 0,
  identity.calls)

identity.calls.length = 0
const pushCountBeforeExternal = identity.pushes.length
const externalRoot = JSON.parse(JSON.stringify(identity.store.doc?.root ?? {})) as JsonObject
const externalMeta = isJsonObject(externalRoot.meta) ? externalRoot.meta : null
if (externalMeta !== null) externalMeta.name = 'External'
check('外部同步 applyExternal 成功',
  externalMeta !== null && identity.store.applyExternal(externalRoot), externalRoot)
const externalPush = await identity.io.flushPendingPush()
check('外部同步后推送成功', externalPush.ok, externalPush)
check('外部同步仍推送同一文档',
  identity.pushes.length === pushCountBeforeExternal + 1
  && identity.pushes.at(-1)?.sync?.documentId === firstPush?.sync?.documentId,
  identity.pushes.map((push) => push.sync))
check('外部同步推送 mode=update',
  identity.pushes.at(-1)?.sync?.mode === 'update', identity.pushes.at(-1)?.sync)
check('外部同步不 seek/play',
  identity.calls.filter((call) => call.startsWith('seek') || call === 'play').length === 0,
  identity.calls)

// ── 回执缺身份：模组不支持此同步，前端不宣告成功 ─────────────
const noEcho = makeIo({ pushEcho: false })
const noEchoResult = await noEcho.io.open('no-echo.json')
check('ack 缺身份：文档仍可用', noEchoResult.ok && noEcho.io.hasDocument(), noEchoResult)
check('ack 缺身份：不宣告成功',
  typeof noEchoResult.previewError === 'string' && noEchoResult.previewError.includes('不支持'),
  noEchoResult)
check('ack 缺身份：不 seek/play',
  !noEcho.calls.includes('seek:0') && !noEcho.calls.includes('play'), noEcho.calls)
check('ack 缺身份：同步状态 unsupported',
  noEcho.store.derived.previewSync?.status === 'unsupported',
  noEcho.store.derived.previewSync)
check('ack 缺身份：预览标过期', noEcho.store.derived.previewStale)

// ── 快速切换：旧回执不得 seek / play 新文档 ─────────────────
const switching = makeIo({ holdPush: true })
const firstOpen = switching.io.open('first.json')
await waitUntil(() => switching.pushes.length === 1)
const secondOpen = switching.io.open('second.json')
switching.releasePush()
const [firstSettled, secondSettled] = await Promise.all([firstOpen, secondOpen])
check('快速切换：新文档打开成功', secondSettled.ok, secondSettled)
check('快速切换：只启动一次预览',
  switching.calls.filter((call) => call === 'seek:0').length === 1
  && switching.calls.filter((call) => call === 'play').length === 1,
  switching.calls)
check('快速切换：旧文档回执不再启动预览', firstSettled.ok, firstSettled)
check('快速切换：最后一次推送属于新文档',
  switching.pushes.at(-1)?.sync?.documentId === switching.io.currentDocumentId(),
  switching.pushes.map((push) => push.sync))

// ── 打开 / 新建竞态：后发请求优先，旧异步阶段不得覆盖新文档 ─────
const loadRace = makeIo({ holdFirstLoad: true })
const staleLoadOpen = loadRace.io.open('stale-load.json')
await waitUntil(() => loadRace.calls.includes('load:stale-load.json'))
const newerLoadOpen = await loadRace.io.open('newer-load.json')
loadRace.releaseLoad()
const staleLoadResult = await staleLoadOpen
check('旧打开请求被更新请求取代', !staleLoadResult.ok, staleLoadResult)
check('旧打开请求不覆盖新文档', loadRace.store.session.currentPath === 'newer-load.json'
  && newerLoadOpen.ok, { path: loadRace.store.session.currentPath, newerLoadOpen })
check('旧打开请求不重复启动预览',
  loadRace.calls.filter((call) => call === 'seek:0').length === 1
  && loadRace.calls.filter((call) => call === 'play').length === 1,
  loadRace.calls)

const fingerprintRace = makeIo({ holdFirstFingerprint: true })
const staleFingerprintOpen = fingerprintRace.io.open('stale-fingerprint.json')
await waitUntil(() => fingerprintRace.calls.includes('fingerprint:stale-fingerprint.json'))
const newerFingerprintOpen = await fingerprintRace.io.open('newer-fingerprint.json')
fingerprintRace.releaseFingerprint()
const staleFingerprintResult = await staleFingerprintOpen
check('旧指纹回执被更新请求取代', !staleFingerprintResult.ok, staleFingerprintResult)
check('旧指纹回执不覆盖新文档', fingerprintRace.store.session.currentPath === 'newer-fingerprint.json'
  && newerFingerprintOpen.ok, { path: fingerprintRace.store.session.currentPath, newerFingerprintOpen })
check('旧指纹回执不重复启动预览',
  fingerprintRace.calls.filter((call) => call === 'seek:0').length === 1
  && fingerprintRace.calls.filter((call) => call === 'play').length === 1,
  fingerprintRace.calls)

const newRace = makeIo({ holdFirstNew: true })
const staleNew = newRace.io.newDocument()
await waitUntil(() => newRace.calls.includes('new'))
const newerOpen = await newRace.io.open('wins-over-new.json')
newRace.releaseNew()
const staleNewResult = await staleNew
check('旧新建请求被更新打开请求取代', !staleNewResult.ok, staleNewResult)
check('旧新建请求不覆盖新文档', newRace.store.session.currentPath === 'wins-over-new.json'
  && newerOpen.ok, { path: newRace.store.session.currentPath, newerOpen })
check('旧新建请求不重复启动预览',
  newRace.calls.filter((call) => call === 'seek:0').length === 1
  && newRace.calls.filter((call) => call === 'play').length === 1,
  newRace.calls)

void docText
console.log(`summary ok=${ok} fail=${fail}`)
if (fail > 0) process.exit(1)
