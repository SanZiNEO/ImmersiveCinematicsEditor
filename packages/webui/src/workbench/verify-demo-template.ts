/**
 * 示例脚本资源自检：文件可编辑、随包分发，并验证首次新建消费模板。
 *
 * 运行：node --experimental-strip-types packages/webui/src/workbench/verify-demo-template.ts
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { DocIo, setPendingNewTemplate } from '../core/doc/io.ts'
import type { DocTransport } from '../core/doc/io.ts'
import type { JsonObject, JsonValue, ScriptDoc } from '../core/doc/types.ts'
import { metaKeys } from '../core/doc/keys.ts'
import { DocStore } from '../core/doc/store.ts'
import { buildCatalog, indexCatalog } from '../core/schema/index.ts'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const DEMO_URL = new URL('../../../../example/demo.json', import.meta.url)
const BUILDER_URL = new URL('../../../../hosts/desktop/electron-builder.yml', import.meta.url)

let ok = 0
let fail = 0

function check(label: string, condition: boolean, actual?: unknown): void {
  if (condition) {
    ok += 1
    console.log(`ok   ${label}`)
    return
  }
  fail += 1
  const detail = actual instanceof Error
    ? `${actual.message}\n${actual.stack ?? ''}`
    : JSON.stringify(actual) ?? String(actual)
  console.log(`FAIL ${label}：${detail}`)
}

function fakeTransport(): DocTransport {
  return {
    async load() {
      throw new Error('not used')
    },
    async save(path) {
      return { path }
    },
    async validate() {
      return { ok: true, issues: [] }
    },
    async pushScript() {
      return { ok: true }
    },
    async newScript() {
      return {
        path: 'untitled-1.json',
        doc: { meta: {}, timeline: { tracks: [] } } as unknown as JsonObject,
      }
    },
    async seek() {
      // no-op
    },
  }
}

async function main(): Promise<void> {
  const text = await readFile(DEMO_URL, 'utf8')
  const demo = JSON.parse(text) as JsonObject
  const meta = demo.meta as JsonObject
  const timeline = demo.timeline as JsonObject
  check('example/demo.json 可 JSON.parse', timeline !== undefined, timeline)
  check('meta.author 为山枝sanzi', meta.author === '山枝sanzi', meta.author)
  check('保留原脚本 id', meta.id === 'embers_300s', meta.id)
  const builder = await readFile(BUILDER_URL, 'utf8')
  check('electron-builder 只包含 example/demo.json', builder.includes('example/demo.json'), builder)

  const catalog = indexCatalog(buildCatalog('test'))
  const keys = metaKeys(catalog)
  const store = new DocStore({ catalog, metaKeys: keys })
  const io = new DocIo({
    transport: fakeTransport(),
    catalog,
    metaKeys: keys,
    store,
    hash: async () => 'test-hash',
  })

  setPendingNewTemplate(demo)
  const first = await io.newDocument()
  check('首次新建成功', first.ok, first)
  check('首次新建使用示例作者', (store.doc as ScriptDoc | null)?.meta.author === '山枝sanzi')
  check('首次新建使用示例轨道', (((store.doc as ScriptDoc | null)?.timeline.tracks as JsonValue[] | undefined)?.length ?? 0) === 44)
  check('首次新建为 dirty', store.dirty === true)

  setPendingNewTemplate(null)
  const second = await io.newDocument()
  check('后续新建成功', second.ok, second)
  check('后续新建回落空骨架', (store.doc as ScriptDoc | null)?.meta.author === '')
  check('后续新建不再使用示例', (((store.doc as ScriptDoc | null)?.timeline.tracks as JsonValue[] | undefined)?.length ?? 0) !== 44)
}

main()
  .catch((error: unknown) => {
    check('verify-demo-template 未抛出未捕获异常', false, error)
  })
  .finally(() => {
    console.log(`summary ok=${ok} fail=${fail}`)
    if (fail > 0) process.exitCode = 1
  })
