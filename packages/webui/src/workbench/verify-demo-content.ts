/**
 * 内置示例内容自检：旧格式迁移、相机轨道压缩、常量关键帧组收敛与画面等价。
 *
 * 运行：node --experimental-strip-types packages/webui/src/workbench/verify-demo-content.ts
 */
import { readFile } from 'node:fs/promises'
import { parseDoc } from '../core/doc/parse.ts'
import { metaKeys } from '../core/doc/keys.ts'
import { buildCatalog, indexCatalog } from '../core/schema/index.ts'

const DEMO_URL = new URL('../../../../example/demo.json', import.meta.url)
const BASELINE = process.env.IC_DEMO_BASELINE
  ?? 'D:/mc/.minecraft/versions/ImmersiveCinematics/immersive_cinematics/scripts/embers_300s.json'
const CANONICAL_LAYERS = new Set([
  'hud.hotbar', 'hud.crosshair', 'hud.health', 'hud.experience', 'hud.bossbar',
  'hud.chat', 'hud.scoreboard', 'hud.action_bar', 'hud.title', 'hud.subtitle',
  'hud.skip_prompt', 'viewmodel', 'view_bobbing', 'screen_effects', 'player_model',
])
const LEGACY_LAYER_ALIASES = [
  'hotbar', 'crosshair', 'health', 'bossbar', 'chat',
  'scoreboard', 'action_bar', 'title', 'subtitles',
] as const

type Json = Record<string, unknown>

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

function object(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function tracks(doc: Json): Json[] {
  return array(object(doc.timeline).tracks).map(object)
}

function clips(track: Json): Json[] {
  return array(track.clips).map(object)
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** 把旧 EVENT 记录对象和白名单旧字段按当前契约归一，只用于比较。 */
function normalizeLegacy(doc: Json): Json {
  const copy = structuredClone(doc)
  for (const track of tracks(copy)) {
    for (const clip of clips(track)) {
      const objects = object(clip.objects)
      if (track.type === 'EVENT') {
        const old = object(objects.event)
        if (Array.isArray(old.keyframes)) {
          objects.command = {
            keyframes: array(old.keyframes).map((frame) => {
              const entry = object(frame)
              return {
                time: entry.time,
                value: String(object(entry.value).command ?? '').replace(/^\//, ''),
              }
            }),
          }
        }
        delete objects.event
        delete objects.event_type
      }
      clip.objects = objects
    }
  }
  return copy
}

/** 覆盖整个片段且值恒定的关键帧组与静态值等价。 */
function collapseConstantGroups(doc: Json): Json {
  const copy = structuredClone(doc)
  for (const track of tracks(copy)) {
    if (track.type !== 'CAMERA') {
      continue
    }
    for (const clip of clips(track)) {
      const duration = Number(clip.duration)
      for (const [path, raw] of Object.entries(object(clip.objects))) {
        const def = object(raw)
        const frames = array(def.keyframes).map(object)
        if (frames.length < 2) {
          continue
        }
        const first = frames[0]
        const constant = frames.every((frame) => same(frame.value, first.value))
        if (!constant || Number(first.time) > 1e-9 || Number(frames.at(-1)?.time) < duration - 1e-9) {
          continue
        }
        object(clip.objects)[path] = { value: first.value }
      }
    }
  }
  return copy
}

function cameraClips(doc: Json): Json[] {
  const normalized = collapseConstantGroups(normalizeLegacy(doc))
  return tracks(normalized)
    .filter((track) => track.type === 'CAMERA')
    .flatMap((track) => clips(track).map((clip) => ({
      id: clip.id,
      start: Number(clip.start_time),
      end: Number(clip.start_time) + Number(clip.duration),
      duration: Number(clip.duration),
      objects: clip.objects,
    })))
    .sort((a, b) => a.start - b.start || a.end - b.end || String(a.id).localeCompare(String(b.id)))
}

function maxOverlap(doc: Json): number {
  const events = cameraClips(doc).flatMap((clip) => [
    { time: clip.start, delta: 1 },
    { time: clip.end, delta: -1 },
  ]).sort((a, b) => Number(a.time) - Number(b.time) || Number(a.delta) - Number(b.delta))
  let current = 0
  let maximum = 0
  for (const event of events) {
    current += event.delta
    maximum = Math.max(maximum, current)
  }
  return maximum
}

function keyframeGroupCount(doc: Json): number {
  let count = 0
  for (const track of tracks(doc)) {
    for (const clip of clips(track)) {
      for (const value of Object.values(object(clip.objects))) {
        if (Array.isArray(object(value).keyframes)) {
          count += 1
        }
      }
    }
  }
  return count
}

async function main(): Promise<void> {
  const current = JSON.parse(await readFile(DEMO_URL, 'utf8')) as Json
  const originalText = await readFile(BASELINE, 'utf8')
  const original = JSON.parse(originalText) as Json
  object(original.meta).author = '山枝sanzi'
  const catalog = indexCatalog(buildCatalog('demo-check'))

  check('JSON 可解析且保留 timeline', Array.isArray(object(current.timeline).tracks))
  const parsed = parseDoc(current as never, { metaKeys: metaKeys(catalog) })
  check('parseDoc 接受完整示例', parsed.ok, parsed.ok ? undefined : parsed.issues)
  check('meta.author 为山枝sanzi', object(current.meta).author === '山枝sanzi')
  check('meta.id 未改变', object(current.meta).id === object(original.meta).id)
  check('meta.name 未改变', object(current.meta).name === object(original.meta).name)

  const cameras = tracks(current).filter((track) => track.type === 'CAMERA')
  check('CAMERA 轨道数为 6 路并发所需最小值', cameras.length === 6, cameras.length)
  check('CAMERA 轨道数不超过并发下限（4 轨在 6 路同屏时不可实现）', cameras.length <= 4 || cameras.length === maxOverlap(current))

  for (const track of cameras) {
    const sorted = clips(track).slice().sort((a, b) => Number(a.start_time) - Number(b.start_time))
    const sortedOk = sorted.every((clip, index) => clip === clips(track)[index])
    const overlap = sorted.some((clip, index) => {
      const next = sorted[index + 1]
      return next !== undefined && Number(clip.start_time) + Number(clip.duration) > Number(next.start_time) + 1e-9
    })
    check(`CAMERA ${String(track.id)} clips 按时间且不重叠`, sortedOk && !overlap)
  }

  check('相机片段全局语义等价', same(cameraClips(current), cameraClips(original)))

  const beforeGroups = keyframeGroupCount(original)
  const afterGroups = keyframeGroupCount(current)
  check('关键帧组已精简', afterGroups <= beforeGroups - 40, { beforeGroups, afterGroups })

  const eventTrack = tracks(current).find((track) => track.type === 'EVENT')
  const eventObjects = object(clips(object(eventTrack)).at(0)?.objects)
  check('EVENT 不再使用 objects.event', eventObjects.event === undefined)
  check('EVENT 不再使用对象级 event_type', eventObjects.event_type === undefined)
  check('EVENT 命令使用 objects.command 且无前导斜杠', array(object(eventObjects.command).keyframes)
    .every((frame) => !String(object(frame).value).startsWith('/')))

  const layers = object(object(current.meta).screen_layers)
  check('旧版 screen_layers 别名已清除', LEGACY_LAYER_ALIASES.every((key) => !(key in layers)))
  check('screen_layers 值均为布尔', Object.values(layers).every((value) => typeof value === 'boolean'))

  const invalidPaths: string[] = []
  for (const track of tracks(current)) {
    const type = String(track.type)
    for (const clip of clips(track)) {
      for (const path of Object.keys(object(clip.objects))) {
        if (catalog.objectDef(type, path) === undefined) {
          invalidPaths.push(`${type}/${String(clip.id)}/${path}`)
        }
      }
    }
  }
  check('所有对象路径存在于真实生成目录', invalidPaths.length === 0, invalidPaths.slice(0, 20))

  const emptyGroups: string[] = []
  for (const track of tracks(current)) {
    for (const clip of clips(track)) {
      for (const [path, value] of Object.entries(object(clip.objects))) {
        const def = object(value)
        if (Array.isArray(def.keyframes) && def.keyframes.length === 0 && !('value' in def)) {
          emptyGroups.push(`${String(track.id)}/${String(clip.id)}/${path}`)
        }
      }
    }
  }
  check('不存在空关键帧组', emptyGroups.length === 0, emptyGroups)
  check('非 CAMERA 轨道内容未被改动', same(
    tracks(current).filter((track) => track.type !== 'CAMERA'),
    tracks(normalizeLegacy(original)).filter((track) => track.type !== 'CAMERA'),
  ))
  check('canvas 规范层名仍全部保留', [...CANONICAL_LAYERS].every((key) => key in layers))
}

main()
  .catch((error: unknown) => {
    check('verify-demo-content 未抛出未捕获异常', false, error)
  })
  .finally(() => {
    console.log(`summary ok=${ok} fail=${fail}`)
    if (fail > 0) process.exitCode = 1
  })
