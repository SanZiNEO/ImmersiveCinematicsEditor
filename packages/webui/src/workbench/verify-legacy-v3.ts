/**
 * 旧版（version 3 / 0.3.5）脚本扫描转换自检。
 *
 * 不触碰真实工作区：转换用内存 fixture，备份/写回用系统临时目录。
 * 运行：node --experimental-strip-types packages/webui/src/workbench/verify-legacy-v3.ts
 */
import { createRequire } from 'node:module'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCatalog, indexCatalog } from '../core/schema/index.ts'
import { metaKeys } from '../core/doc/keys.ts'
import { parseDoc } from '../core/doc/parse.ts'
import type { JsonObject } from '../core/doc/types.ts'
import { convertLegacyV3, isLegacyV3Candidate } from '../features/migration/legacyV3.ts'

const require = createRequire(import.meta.url)
const { scanWorkspace, convertFiles } = require('../../electron/legacyV3Fs.cjs') as {
  scanWorkspace(root: string): Promise<{ backupRoot: string; files: Array<{ path: string; text: string }> }>
  convertFiles(root: string, items: Array<{ path: string; text: string }>): Promise<{
    ok: boolean
    converted: string[]
    backupRoot: string
    errors: Array<{ path: string; error: string }>
  }>
}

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

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null
}

function oldMetaDoc(metaExtra: JsonObject): JsonObject {
  return {
    meta: { id: 'old_meta', name: 'Old Meta', author: '山枝sanzi', ...metaExtra },
    timeline: { tracks: [] },
  }
}

function oldEventDoc(objects: JsonObject): JsonObject {
  return {
    meta: { id: 'old_event', name: 'Old Event', author: '山枝sanzi' },
    timeline: {
      tracks: [{
        type: 'EVENT',
        id: 'evt',
        clips: [{ id: 'c1', start_time: 0, duration: 2, objects }],
      }],
    },
  }
}

function firstClip(doc: JsonObject | null): JsonObject | null {
  const timeline = asObject(doc?.timeline)
  const tracks = timeline !== null && Array.isArray(timeline.tracks) ? timeline.tracks : []
  const track = asObject(tracks[0])
  const clips = track !== null && Array.isArray(track.clips) ? track.clips : []
  return asObject(clips[0])
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function testConverter(): Promise<void> {
  const explicit = oldMetaDoc({
    version: 3,
    hide_hud: false,
    hide_arm: true,
    suppress_bob: true,
    hide_chat: false,
    render_player_model: true,
  })
  const converted = convertLegacyV3(explicit)
  const meta = asObject(converted.doc?.meta)
  const layers = asObject(meta?.screen_layers)
  check('version 3 可识别为旧版', isLegacyV3Candidate(explicit))
  check('version 3 转换成功', converted.ok, converted.errors)
  check('删除 meta.version', meta !== null && !('version' in meta))
  check('产生 screen_layers', layers !== null)
  check('hide_hud=false → hud.hotbar 显示', layers?.['hud.hotbar'] === true, layers)
  check('hide_chat=false → hud.chat 显示', layers?.['hud.chat'] === true, layers)
  check('hide_arm=true → viewmodel 隐藏', layers?.viewmodel === false, layers)
  check('suppress_bob=true → view_bobbing 隐藏', layers?.view_bobbing === false, layers)
  check('render_player_model=true → player_model 显示', layers?.player_model === true, layers)
  check('旧 HUD 字段全部移除',
    meta !== null && !('hide_hud' in meta) && !('hide_arm' in meta) && !('render_player_model' in meta),
    meta)

  const hiddenDefault = convertLegacyV3(oldMetaDoc({ hide_chat: false }))
  const hiddenLayers = asObject(asObject(hiddenDefault.doc?.meta)?.screen_layers)
  check('hide_hud 缺省沿用 0.3.5 的隐藏',
    hiddenLayers?.['hud.hotbar'] === false && hiddenLayers?.['hud.chat'] === true,
    hiddenLayers)

  const event = convertLegacyV3(oldEventDoc({
    event: {
      keyframes: [
        { time: 0, value: { event_type: 'command', command: 'say hi' } },
        { time: 1, value: { command: 'say bye' } },
      ],
    },
  }))
  const eventClip = firstClip(event.doc)
  const newObjects = asObject(eventClip?.objects)
  const command = asObject(newObjects?.command)
  const keyframes = Array.isArray(command?.keyframes) ? command?.keyframes as JsonObject[] : []
  check('旧 EVENT 转换成功', event.ok, event.errors)
  check('objects.event 已删除', newObjects !== null && !('event' in newObjects))
  check('objects.command 记录值转为字符串',
    keyframes.length === 2 && keyframes[0].value === 'say hi' && keyframes[1].value === 'say bye',
    keyframes)
  check('仅 EVENT 旧结构命中时不合成 screen_layers',
    !('screen_layers' in (asObject(event.doc?.meta) ?? {})))

  const catalog = indexCatalog(buildCatalog('legacy-v3-test'))
  const parsed = parseDoc(event.doc as JsonObject, { metaKeys: metaKeys(catalog) })
  check('转换结果可通过 parseDoc', parsed.ok, parsed.issues)
  check('转换结果无 meta/timeline 未知键告警',
    parsed.ok && parsed.issues.every((issue) => issue.code !== 'L02'), parsed.issues)

  const positioned = convertLegacyV3(oldEventDoc({
    event: { keyframes: [{ time: 0, value: { command: 'say x', position: { x: 1 } } }] },
  }))
  check('旧 EVENT position 拒绝自动转换',
    !positioned.ok && positioned.errors.some((error) => error.includes('position')),
    positioned.errors)

  const modifierInfer = convertLegacyV3({
    meta: { id: 'mod', name: 'Mod', author: 'a' },
    timeline: {
      tracks: [{
        type: 'CAMERA',
        clips: [{ id: 'c', start_time: 0, duration: 1, objects: { modifier: { value: { fov: 10, priority: 0 } } } }],
      }],
    },
  })
  const modifierClip = firstClip(modifierInfer.doc)
  const modifierValue = asObject(asObject(modifierClip?.objects)?.modifier)?.value
  check('modifier 缺 channels 时从通道键反推',
    modifierInfer.ok && Array.isArray(asObject(modifierValue)?.channels)
      && (asObject(modifierValue)?.channels as unknown[])[0] === 'fov',
    modifierInfer.errors)
  const modifierReject = convertLegacyV3({
    meta: { id: 'mod2', name: 'Mod2', author: 'a' },
    timeline: {
      tracks: [{
        type: 'CAMERA',
        clips: [{ id: 'c', start_time: 0, duration: 1, objects: { modifier: { value: { kind: 'hold', priority: 0 } } } }],
      }],
    },
  })
  check('modifier 无法反推通道时拒绝',
    !modifierReject.ok && modifierReject.errors.some((error) => error.includes('channels')),
    modifierReject.errors)

  const hard = convertLegacyV3(oldMetaDoc({ version: 3, hard_hide_hud: true }))
  check('hard_hide_hud 拒绝静默映射',
    !hard.ok && hard.errors.some((error) => error.includes('hard_hide_hud')),
    hard.errors)

  const version4: JsonObject = {
    meta: { id: 'v4', name: 'V4', author: 'a', version: 4, hide_hud: true },
    timeline: { tracks: [] },
  }
  check('非 version 3 不进入扫描', !isLegacyV3Candidate(version4))
  check('非 version 3 转换拒绝', !convertLegacyV3(version4).ok)
}

async function testFileLayer(): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), 'ic-legacy-v3-'))
  try {
    const root = join(temp, 'immersive_cinematics')
    const script = join(root, 'scripts', 'nested', 'old.json')
    await mkdir(join(root, 'scripts', 'nested'), { recursive: true })
    await writeFile(script, '{"old":true}\n', 'utf8')
    const scan = await scanWorkspace(root)
    check('扫描找到嵌套脚本', scan.files.some((file) => file.path === 'nested/old.json'), scan.files)

    const first = await convertFiles(root, [{ path: 'nested/old.json', text: '{"new":true}\n' }])
    check('首次转换成功', first.ok && first.converted[0] === 'nested/old.json', first)
    check('原文件备份到 legacy-v3-backup',
      await readFile(join(root, 'legacy-v3-backup', 'nested', 'old.json'), 'utf8') === '{"old":true}\n')
    check('目标文件已写回新内容', await readFile(script, 'utf8') === '{"new":true}\n')
    check('未生成 .bak 文件', !(await exists(join(root, 'scripts', 'nested', 'old.json.bak'))))

    const second = await convertFiles(root, [{ path: 'nested/old.json', text: '{"again":true}\n' }])
    check('已有备份时拒绝覆盖', !second.ok && second.errors.some((error) => error.error.includes('备份已存在')), second)
    check('拒绝覆盖后目标文件不变', await readFile(script, 'utf8') === '{"new":true}\n')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  await testConverter()
  await testFileLayer()
}

main()
  .catch((error: unknown) => {
    check('verify-legacy-v3 未抛出未捕获异常', false, error)
  })
  .finally(() => {
    console.log(`summary ok=${ok} fail=${fail}`)
    if (fail > 0) process.exitCode = 1
  })
