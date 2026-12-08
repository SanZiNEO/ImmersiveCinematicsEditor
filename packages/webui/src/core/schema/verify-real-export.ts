/**
 * 真实模组导出回归：`SchemaExporter.exportAll()` → `importSchemaText()` → 本地目录叠加。
 *
 * 夹具 `fixtures/import/real-export.json` 是 2026-12-01 从 ImmersiveCinematics
 * 客户端命令 `/icinematics_export_schema` 的产物原样复制（模组 main
 * `e19ae6a963ed9bea6476fb11ac4f59a97fc1025f`）。文件不手改；下面的 SHA-256
 * 把回归输入钉死，避免“看起来像真实导出”的夹具悄悄替换事实。
 *
 * 覆盖：
 * - 导出容器与代表性事实：六段、七轨（含 ADJUST）、28 种触发器、
 *   `meta.camera_handoff`、EVENT 新命令模型、`clip_extensions` / `judgment`；
 * - 导入来源：原始导出不带版本 / 提交，必须全部标 `未知`，不得伪造；
 * - 转换：远端目录可自检、可建索引，ADJUST / judgment / 扩展结构可查询；
 * - 对账：与由同一份导出生成的本地目录逐字段对账；导出条目不得出现
 *   `added` / 字段变更，只允许本地补充的 parse-only meta 与结构容器以
 *   `missing` 出现；
 * - 叠加：以本地目录为底合成后仍通过自检，且不丢失导出条目；
 * - 快照：缺版本来源经 `saveSnapshot` / `loadSnapshot` 往返仍自洽。
 *
 * 运行：`node --experimental-strip-types src/core/schema/verify-real-export.ts`
 *
 * 本入口只读夹具与既有 API；不访问真实游戏目录、不写仓库内快照。
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { DriftReport, FieldCatalog } from './types.ts'
import { buildCatalog, computeCatalogHash, indexCatalog, sealCatalog } from './index.ts'
import { UNKNOWN_SOURCE, importSchemaText } from './import.ts'
import type { SchemaImportResult } from './import.ts'
import { overlayCatalog } from './overlay.ts'
import { loadSnapshot, saveSnapshot, snapshotFileName } from './snapshots.ts'
import { validateCatalog } from './validate.ts'

/** 夹具来源：主模组 `main` 的提交；导出 JSON 本身不带提交号。 */
const SOURCE_COMMIT = 'e19ae6a963ed9bea6476fb11ac4f59a97fc1025f'
/** 原始导出文件的 SHA-256；夹具被改写时直接失败。 */
const FIXTURE_SHA256 = '22b8aa857a1857705f0feb3178d88868c67a4a3b805a2ea5de14e8ac56dc97a2'
const FIXTURE_URL = new URL('./fixtures/import/real-export.json', import.meta.url)

const EXPECTED_SEGMENTS = [
  'meta',
  'tracks',
  'triggers',
  'models',
  'curveTypes',
  'script_structure',
] as const

const EXPECTED_TRACKS = [
  'CAMERA',
  'LETTERBOX',
  'AUDIO',
  'EVENT',
  'MOD_EVENT',
  'OVERLAY',
  'ADJUST',
] as const

let ok = 0
let fail = 0

function format(value: unknown): string {
  if (value === undefined) {
    return 'undefined'
  }
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`
  }
  if (typeof value === 'string') {
    return value
  }
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > 320 ? `${text.slice(0, 320)}…` : text
}

function check(label: string, condition: boolean, actual?: unknown): void {
  if (condition) {
    ok += 1
    console.log(`ok   ${label}`)
    return
  }
  fail += 1
  console.log(`FAIL ${label}：${format(actual)}`)
}

function equal<T>(label: string, actual: T, expected: T): void {
  check(label, isDeepStrictEqual(actual, expected), { actual, expected })
}

function sameList(label: string, actual: readonly string[], expected: readonly string[]): void {
  const same = actual.length === expected.length
    && actual.every((value, index) => value === expected[index])
  check(label, same, { actual, expected })
}

function objectKeys(value: unknown): string[] {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value)
    : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 导出物不带 `min` / `max` 时，补充目录补上的编辑期限值不算回归。 */
function isSupplementedRange(entry: { kind: string; local?: unknown; remote?: unknown }): boolean {
  return entry.kind === 'rangeChanged'
    && isRecord(entry.local)
    && (entry.local.min !== undefined || entry.local.max !== undefined)
    && isRecord(entry.remote)
    && entry.remote.min === undefined
    && entry.remote.max === undefined
}

/** 夹具层：文件指纹与导出容器事实；不经过编辑器转换。 */
function verifyFixture(text: string, parsed: unknown): void {
  equal('夹具 SHA-256 与真实导出一致', createHash('sha256').update(text).digest('hex'), FIXTURE_SHA256)

  const root = isRecord(parsed) ? parsed : {}
  sameList('顶层只有六段', Object.keys(root), [...EXPECTED_SEGMENTS])

  const meta = isRecord(root.meta) ? root.meta : {}
  equal('meta 字段数 = 22', Object.keys(meta).length, 22)
  check('meta.camera_handoff 已导出', isRecord(meta.camera_handoff))
  check('meta.screen_layers 已导出', isRecord(meta.screen_layers))

  const tracks = isRecord(root.tracks) ? root.tracks : {}
  sameList('七条轨道（含 ADJUST）', Object.keys(tracks), [...EXPECTED_TRACKS])
  const eventObjects = isRecord(tracks.EVENT) && isRecord(tracks.EVENT.objects)
    ? tracks.EVENT.objects
    : {}
  check('EVENT 导出 objects.command', isRecord(eventObjects.command))
  check('EVENT 导出 position.x', isRecord(eventObjects['position.x']))

  const triggers = isRecord(root.triggers) ? root.triggers : {}
  equal('触发器类型数 = 28', Array.isArray(triggers.types) ? triggers.types.length : -1, 28)
  check('triggers.judgments 是对象表', isRecord(triggers.judgments))
  check('triggers.conditions.judgment 已导出', isRecord(
    isRecord(triggers.conditions) ? triggers.conditions.judgment : undefined,
  ))

  equal('数学模型类型数 = 11', objectKeys(root.models).length, 11)
  equal('曲线类型数 = 11', objectKeys(root.curveTypes).length, 11)

  const structure = isRecord(root.script_structure) ? root.script_structure : {}
  check('script_structure.clip_extensions 已导出', isRecord(structure.clip_extensions))
  check('script_structure.judgment 已导出', isRecord(structure.judgment))
  check('script_structure.clip_extensions 含 clip_type', isRecord(
    isRecord(structure.clip_extensions) ? structure.clip_extensions.clip_type : undefined,
  ))
}

/** 导入层：来源标记、转换结果与目录查询面。 */
function verifyImport(result: SchemaImportResult): void {
  equal('原始导出无游戏版本，标未知', result.source.gameVersion, UNKNOWN_SOURCE)
  equal('原始导出无模组版本，标未知', result.source.modVersion, UNKNOWN_SOURCE)
  equal('原始导出无源码提交，标未知', result.source.sourceCommit, UNKNOWN_SOURCE)
  check('capturedAt 是本次导入的 ISO 时间', /^\d{4}-\d{2}-\d{2}T/.test(result.source.capturedAt))
  check('catalogHash 是 64 位小写 hex', /^[0-9a-f]{64}$/.test(result.source.catalogHash))
  equal('来源与目录 hash 一致', result.source.catalogHash, result.catalog.catalogHash)

  const remote = result.catalog
  sameList('转换后仍是七轨', Object.keys(remote.tracks), [...EXPECTED_TRACKS])
  equal('转换后 meta 字段数 = 22', remote.meta.length, 22)
  equal('转换后触发器类型数 = 28', remote.triggers.types.length, 28)
  check('转换后保留 judgments 键', isRecord(remote.triggers.judgments))
  check('转换后保留 clip_extensions 段', remote.scriptStructure.sections.clip_extensions !== undefined)
  check('转换后保留 judgment 段', remote.scriptStructure.sections.judgment !== undefined)

  const issues = validateCatalog(remote)
  check('远端目录自检 issues=0', issues.length === 0, issues)

  try {
    const index = indexCatalog(remote)
    check('远端目录 ADJUST 可查询', index.track('ADJUST') !== undefined)
    check('远端目录 meta.camera_handoff 可查询', index.meta('camera_handoff')?.type === 'object')
    check('远端目录 EVENT.command 可查询', index.objectDef('EVENT', 'command')?.type === 'string')
    check('远端目录 judgment 段可查询', (index.scriptSection('judgment')?.length ?? 0) > 0)
    check('远端目录 action_types 可查询', (index.scriptEnum('action_types')?.length ?? 0) > 0)
  } catch (error) {
    check('远端目录可建索引', false, error)
  }
}

/** 对账 / 叠加层：本地目录必须与这份导出逐字段一致。 */
async function verifyReconcile(local: FieldCatalog, result: SchemaImportResult): Promise<void> {
  const diff: DriftReport = result.diff
  const changed = diff.entries.filter((entry) => entry.kind !== 'missing' && !isSupplementedRange(entry))
  equal('导出条目没有新增 / 类型 / 缺省 / 范围 / 依赖差异', changed.length, 0)
  const unexpected = diff.entries.filter((entry) => {
    if (isSupplementedRange(entry)) {
      return false
    }
    if (entry.kind !== 'missing') {
      return true
    }
    if (entry.segment === 'meta') {
      return entry.key !== 'triggers' && entry.key !== 'trigger_poll_interval'
    }
    if (entry.segment === 'script_structure') {
      return !(isRecord(entry.local) && entry.local.type === 'object')
    }
    return true
  })
  equal('本地补充只含 parse-only meta 与结构容器', unexpected.length, 0)
  equal('对账本地 hash 等于本地目录指纹', diff.catalogHashLocal, local.catalogHash)
  equal('对账远端 hash 等于导入目录指纹', diff.catalogHashRemote, result.catalog.catalogHash)

  const overlay = overlayCatalog(local, result.catalog)
  equal(
    '叠加保留的本地条目数 = 对账 missing 数',
    overlay.retained,
    diff.entries.filter((entry) => entry.kind === 'missing').length,
  )
  equal('叠加没有远端独有条目', overlay.added, 0)
  check('叠加确实替换了本地条目', overlay.replaced > 0, overlay)

  const hash = await computeCatalogHash(overlay.catalog)
  const merged = sealCatalog(overlay.catalog, hash)
  const issues = validateCatalog(merged)
  check('叠加目录自检 issues=0', issues.length === 0, issues)
  check('叠加目录 hash 是 64 位小写 hex', /^[0-9a-f]{64}$/.test(merged.catalogHash))

  try {
    const index = indexCatalog(merged)
    check('叠加目录 ADJUST 仍可查询', index.track('ADJUST') !== undefined)
    check('叠加目录 EVENT.command 仍可查询', index.objectDef('EVENT', 'command') !== undefined)
  } catch (error) {
    check('叠加目录可建索引', false, error)
  }
}

/** 快照层：原始导出没有版本 / 提交，仍应能带 `未知` 往返。 */
async function verifySnapshot(result: SchemaImportResult): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'ic-real-export-'))
  try {
    const dir = join(root, 'snapshots')
    const path = await saveSnapshot(dir, { source: result.source, catalog: result.catalog })
    check('快照写在系统临时目录内', path.startsWith(root), path)

    const loaded = await loadSnapshot(path)
    equal('快照来源往返', loaded.source, result.source)
    equal('快照目录 hash 往返', loaded.catalog.catalogHash, result.catalog.catalogHash)
    equal('快照文件名按来源生成', basename(path), snapshotFileName(result.source))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const text = await readFile(FIXTURE_URL, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    check('真实导出夹具是合法 JSON', false, error)
    return
  }
  verifyFixture(text, parsed)

  let local: FieldCatalog
  let localHash: string
  try {
    local = buildCatalog(SOURCE_COMMIT)
    localHash = await computeCatalogHash(local)
    local = sealCatalog(local, localHash)
    check('buildCatalog 使用真实导出的生成目录', true)
  } catch (error) {
    check('buildCatalog 使用真实导出的生成目录', false, error)
    return
  }

  let result: SchemaImportResult
  try {
    result = await importSchemaText(text, local)
    check('真实导出可导入', true)
  } catch (error) {
    check('真实导出可导入', false, error)
    return
  }
  verifyImport(result)
  await verifyReconcile(local, result)

  const again = await importSchemaText(text, local)
  equal('同一文件重复导入 hash 稳定', again.catalog.catalogHash, result.catalog.catalogHash)

  await verifySnapshot(result)
}

main()
  .catch((error: unknown) => {
    check('verify-real-export 执行未抛出未捕获异常', false, error)
  })
  .finally(() => {
    console.log(`summary ok=${ok} fail=${fail}`)
    if (fail > 0) {
      process.exitCode = 1
    }
  })
