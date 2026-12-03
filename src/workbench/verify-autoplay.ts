/**
 * 打开 / 新建后自动播放验证：推送成功后从 0 秒播放；推送失败只降级预览
 * （文档仍可用），seek / play 失败仍不假装播放。
 */
import { DocIo } from '../core/doc/io.ts'
import type { DocTransport } from '../core/doc/io.ts'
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

interface FixtureOptions {
  pushOk?: boolean
  seekFails?: boolean
  playFails?: boolean
  template?: JsonValue
}

function makeIo(options: FixtureOptions = {}): { io: DocIo; calls: string[]; store: DocStore } {
  const calls: string[] = []
  const transport: DocTransport = {
    async load(path) {
      calls.push(`load:${path}`)
      return { path, doc: sample }
    },
    async save(path) {
      calls.push(`save:${path}`)
      return { path }
    },
    async validate() {
      return { ok: true, issues: [] }
    },
    async pushScript() {
      calls.push('push')
      return options.pushOk === false ? { ok: false, reason: 'parse failed' } : { ok: true }
    },
    async newScript() {
      calls.push('new')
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
  const io = new DocIo({ transport, catalog, metaKeys: keys, store, hash: async (text) => text })
  return { io, calls, store }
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

void docText
console.log(`summary ok=${ok} fail=${fail}`)
if (fail > 0) process.exit(1)
