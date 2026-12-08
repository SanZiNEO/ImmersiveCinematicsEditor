/**
 * 显式导入原始 `SchemaExporter.exportAll()` 六段 JSON 的独立验收入口。
 *
 * 覆盖：
 * - 代表性原始导出：`fixtures/import/remote-export.json`，六段齐全，含嵌套 `fields` 与枚举；
 * - 对账：代表性导出产生 `missing` / `added` / `typeChanged` / `enumChanged` /
 *   `defaultChanged` / `rangeChanged` / `dependencyChanged`；
 * - 空段：六段都存在但为空对象是合法数据，逐段产生 `segmentMissing`；
 * - 畸形 / 缺段：空文本、非法 JSON、根不是对象、缺段、错容器、字段定义缺 `type`、
 *   曲线参数缺 `kind` 都必须抛 `SchemaImportError`，不能假成功；
 * - 本地目录：导入后索引与查询仍可用，`catalogHash` / 条目未被改写；
 * - 快照来源：用 `saveSnapshot` / `loadSnapshot` 在系统临时目录往返，结束后清理，
 *   不把运行产物写进仓库 `fixtures/__snapshots__/`。
 *
 * 本入口只复用既有目录、对账与快照 API；不引入新的哈希算法或外部校验命令。
 * 不修改 `verify.ts`，可直接运行：
 * `node --experimental-strip-types src/core/schema/verify-import.ts`
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import type { DriftEntry, DriftKind, DriftReport, FieldCatalog, Segment } from './types.ts'
import { buildCatalog, computeCatalogHash, indexCatalog, sealCatalog } from './index.ts'
import { SchemaImportError, UNKNOWN_SOURCE, importSchemaText } from './import.ts'
import type { SchemaImportResult } from './import.ts'
import { loadSnapshot, listSnapshots, saveSnapshot } from './snapshots.ts'

const SOURCE_COMMIT = 'd4840b172511de3ddddb270f26c2cd0029ab0c30'
const FIXTURE_URL = new URL('./fixtures/import/remote-export.json', import.meta.url)

const DRIFT_KINDS: readonly DriftKind[] = [
  'missing',
  'added',
  'typeChanged',
  'enumChanged',
  'defaultChanged',
  'rangeChanged',
  'dependencyChanged',
]

const EMPTY_EXPORT = JSON.stringify({
  meta: {},
  tracks: {},
  triggers: {},
  models: {},
  curveTypes: {},
  script_structure: {},
})

let ok = 0
let fail = 0

/** 把断言实际值压成一行；长数组/长字符串截断到 300 字符。 */
function format(value: unknown): string {
  if (value === undefined) {
    return 'undefined'
  }
  if (typeof value === 'string') {
    return value
  }
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`
  }
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** 记一条断言；条件为真记 ok，否则记 FAIL 并附实际值。 */
function check(label: string, condition: boolean, actual?: unknown): void {
  if (condition) {
    ok += 1
    console.log(`ok   ${label}`)
    return
  }
  fail += 1
  console.log(`FAIL ${label}：${format(actual)}`)
}

/** 深比较：数组按顺序、对象按键集合与值。 */
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => sameValue(item, right[i]))
  }
  if (left !== null && right !== null && typeof left === 'object' && typeof right === 'object') {
    const a = left as Record<string, unknown>
    const b = right as Record<string, unknown>
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length
      && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameValue(a[key], b[key]))
  }
  return false
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
  check(label, sameValue(actual, expected), actual)
}

function findDrift(
  report: DriftReport,
  segment: Segment,
  scope: string[],
  key: string,
  kind: DriftKind,
): DriftEntry | undefined {
  return report.entries.find((entry) =>
    entry.segment === segment
    && sameValue(entry.scope, scope)
    && entry.key === key
    && entry.kind === kind)
}

/** 调用一次导入；成功返回结果，失败原样返回异常，避免把实现错误伪装成可识别错误。 */
async function captureImport(text: string, local: FieldCatalog): Promise<unknown> {
  try {
    return await importSchemaText(text, local)
  } catch (error) {
    return error
  }
}

async function expectError(
  label: string,
  text: string,
  local: FieldCatalog,
  code: SchemaImportError['code'],
): Promise<void> {
  const result = await captureImport(text, local)
  check(
    `${label} → SchemaImportError(${code})`,
    result instanceof SchemaImportError && result.code === code,
    result,
  )
}

/** 代表性的六段原始导出：断言目录转换、七类差异和来源字段。 */
async function verifyRepresentative(
  local: FieldCatalog,
  localHash: string,
): Promise<SchemaImportResult> {
  const text = await readFile(FIXTURE_URL, 'utf8')
  const result = await importSchemaText(text, local)

  check('代表性导出导入成功', true)
  expectEqual('导入目录与本地目录不是同一对象', result.catalog === local, false)
  check('导入目录 catalogHash 非空', result.catalog.catalogHash !== '', result.catalog.catalogHash)
  expectEqual('source.catalogHash 与导入目录一致', result.source.catalogHash, result.catalog.catalogHash)
  expectEqual('diff.catalogHashRemote 与导入目录一致', result.diff.catalogHashRemote, result.catalog.catalogHash)
  expectEqual('diff.catalogHashLocal 与本地目录一致', result.diff.catalogHashLocal, localHash)
  expectEqual('diff 来源版本 / 提交为“未知”', [
    result.diff.gameVersion,
    result.diff.modVersion,
    result.source.gameVersion,
    result.source.modVersion,
    result.source.sourceCommit,
  ], [UNKNOWN_SOURCE, UNKNOWN_SOURCE, UNKNOWN_SOURCE, UNKNOWN_SOURCE, UNKNOWN_SOURCE])
  check(
    'source.capturedAt 是 ISO 时间',
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(result.source.capturedAt),
    result.source.capturedAt,
  )
  expectEqual('diff.capturedAt 与 source 一致', result.diff.capturedAt, result.source.capturedAt)

  const index = indexCatalog(result.catalog)
  expectEqual('导入目录可通过 indexCatalog 查询 meta.id', index.meta('id')?.type, 'string')
  expectEqual('导入目录可通过 indexCatalog 查询 CAMERA', index.track('CAMERA')?.objects.length, 3)
  expectEqual('导入目录可通过 indexCatalog 查询 model(spring)', index.model('spring')?.params.length, 3)
  expectEqual('导入目录可通过 indexCatalog 查询 curveType(nurbs)', index.curveType('nurbs')?.params.length, 4)
  check('导入目录可通过 indexCatalog 查询 scriptSection(clips)', (index.scriptSection('clips')?.length ?? 0) > 0)
  expectEqual('导入目录保留嵌套 scriptSection(clips.exit)', index.scriptSection('clips.exit')?.length, 3)

  // 七类差异；segmentMissing 由 EMPTY_EXPORT 单独覆盖。
  const kinds = new Set<DriftKind>(result.diff.entries.map((entry) => entry.kind))
  for (const kind of DRIFT_KINDS) {
    check(`代表性导出覆盖 ${kind}`, kinds.has(kind), [...kinds].sort())
  }

  const missing = findDrift(result.diff, 'meta', [], 'hold_at_end', 'missing')
  check('本地 hold_at_end 在远端缺失 → missing', missing !== undefined, missing)

  const added = findDrift(result.diff, 'meta', [], 'not_a_real_field', 'added')
  check('远端 not_a_real_field 在本地缺失 → added', added !== undefined, added)

  const typeChanged = findDrift(result.diff, 'meta', [], 'priority', 'typeChanged')
  check('priority int → float → typeChanged', typeChanged !== undefined, typeChanged)
  expectEqual('priority typeChanged 两侧类型', [typeChanged?.local, typeChanged?.remote], ['int', 'float'])

  const defaultChanged = findDrift(result.diff, 'meta', [], 'name', 'defaultChanged')
  check('name 默认值变化 → defaultChanged', defaultChanged !== undefined, defaultChanged)
  expectEqual(
    'name defaultChanged 两侧默认值',
    [
      (defaultChanged?.local as { default?: unknown } | undefined)?.default,
      (defaultChanged?.remote as { default?: unknown } | undefined)?.default,
    ],
    ['Untitled', 'Renamed'],
  )

  const enumChanged = findDrift(result.diff, 'meta', [], 'play_mode', 'enumChanged')
  check('play_mode 枚举变化 → enumChanged', enumChanged !== undefined, enumChanged)
  expectEqual('play_mode 远端枚举只有 parallel/exclusive', enumChanged?.remote, ['parallel', 'exclusive'])

  const rangeChanged = findDrift(result.diff, 'tracks', ['CAMERA'], 'mask_width', 'rangeChanged')
  check('CAMERA.mask_width min 变化 → rangeChanged', rangeChanged !== undefined, rangeChanged)
  expectEqual(
    'mask_width rangeChanged 两侧 min',
    [
      (rangeChanged?.local as { min?: unknown } | undefined)?.min,
      (rangeChanged?.remote as { min?: unknown } | undefined)?.min,
    ],
    [0, 0.5],
  )

  const dependencyChanged = findDrift(result.diff, 'tracks', ['CAMERA'], 'yaw_offset', 'dependencyChanged')
  check('CAMERA.yaw_offset requires 变化 → dependencyChanged', dependencyChanged !== undefined, dependencyChanged)
  expectEqual(
    'yaw_offset dependencyChanged 两侧 requires',
    [
      (dependencyChanged?.local as { requires?: unknown } | undefined)?.requires,
      (dependencyChanged?.remote as { requires?: unknown } | undefined)?.requires,
    ],
    ['orient=tangent', 'orient=manual'],
  )

  // 本地目录没有被导入改写。
  expectEqual('导入后本地 catalogHash 不变', local.catalogHash, localHash)
  const localIndex = indexCatalog(local)
  expectEqual('导入后本地 meta.id 仍可查询', localIndex.meta('id')?.type, 'string')
  check('导入后本地 CAMERA 仍有对象字段', (localIndex.track('CAMERA')?.objects.length ?? 0) > 0)
  check('导入后本地 scriptSection(paths) 仍可查询', (localIndex.scriptSection('paths')?.length ?? 0) > 0)

  return result
}

/** 六段都存在但为空对象的合法数据：不能抛错，逐段报告 segmentMissing。 */
async function verifyEmptySegments(local: FieldCatalog): Promise<void> {
  const result = await importSchemaText(EMPTY_EXPORT, local)
  check('六个空段是合法导入', true)
  expectEqual('空导出目录六段均为空', [
    result.catalog.meta.length,
    Object.keys(result.catalog.tracks).length,
    Object.keys(result.catalog.triggers.conditions).length,
    Object.keys(result.catalog.models).length,
    Object.keys(result.catalog.curveTypes).length,
    Object.keys(result.catalog.scriptStructure.sections).length,
  ], [0, 0, 0, 0, 0, 0])

  const missingSegments = [...new Set(
    result.diff.entries.filter((entry) => entry.kind === 'segmentMissing').map((entry) => entry.segment),
  )].sort()
  expectEqual(
    '空导出逐段报告 segmentMissing',
    missingSegments,
    ['curveTypes', 'meta', 'models', 'script_structure', 'tracks', 'triggers'],
  )
  for (const entry of result.diff.entries) {
    if (entry.kind !== 'segmentMissing') {
      continue
    }
    check(
      `segmentMissing ${entry.segment} 记录本地条目数`,
      typeof entry.local === 'number' && entry.local > 0 && entry.remote === 0,
      entry,
    )
  }
}

/** 畸形 / 缺段的输入必须失败，不能因为缺键就被当成空段成功。 */
async function verifyMalformed(local: FieldCatalog): Promise<void> {
  await expectError('空文本', '   \n', local, 'empty-input')
  await expectError('非法 JSON', '{not json', local, 'invalid-json')
  await expectError('根是数组', '[]', local, 'invalid-root')
  await expectError('根是 null', 'null', local, 'invalid-root')
  await expectError(
    '缺少 tracks 段',
    JSON.stringify({ meta: {}, triggers: {}, models: {}, curveTypes: {}, script_structure: {} }),
    local,
    'missing-segment',
  )
  await expectError(
    'tracks 是数组',
    JSON.stringify({ ...JSON.parse(EMPTY_EXPORT), tracks: [] }),
    local,
    'invalid-segment',
  )
  await expectError(
    'meta 条目不是对象',
    JSON.stringify({ ...JSON.parse(EMPTY_EXPORT), meta: { id: 'string' } }),
    local,
    'invalid-segment',
  )
  await expectError(
    'meta 字段定义缺 type',
    JSON.stringify({ ...JSON.parse(EMPTY_EXPORT), meta: { id: { default: 'x' } } }),
    local,
    'invalid-segment',
  )
  await expectError(
    'tracks.playControl 不是对象',
    JSON.stringify({
      ...JSON.parse(EMPTY_EXPORT),
      tracks: { CAMERA: { playControl: [] } },
    }),
    local,
    'invalid-segment',
  )
  await expectError(
    'triggers.conditions 分组不是对象',
    JSON.stringify({
      ...JSON.parse(EMPTY_EXPORT),
      triggers: { conditions: { login: [] } },
    }),
    local,
    'invalid-segment',
  )
  await expectError(
    'models 参数表不是对象',
    JSON.stringify({ ...JSON.parse(EMPTY_EXPORT), models: { spring: [] } }),
    local,
    'invalid-segment',
  )
  await expectError(
    'curveTypes.params 参数缺 kind',
    JSON.stringify({
      ...JSON.parse(EMPTY_EXPORT),
      curveTypes: { bezier: { params: { control_points: { required: true } } } },
    }),
    local,
    'invalid-segment',
  )
  await expectError(
    'script_structure.clips 字段不是对象',
    JSON.stringify({
      ...JSON.parse(EMPTY_EXPORT),
      script_structure: { clips: { id: 'string' } },
    }),
    local,
    'invalid-segment',
  )
  await expectError(
    '嵌套 fields 不是对象',
    JSON.stringify({
      ...JSON.parse(EMPTY_EXPORT),
      script_structure: {
        clips: { exit: { type: 'object', fields: [] } },
      },
    }),
    local,
    'invalid-segment',
  )

  // 失败后本地目录仍可用。
  const index = indexCatalog(local)
  expectEqual('畸形输入失败后本地 meta.id 仍可查询', index.meta('id')?.type, 'string')
  check('畸形输入失败后本地 CAMERA 仍有对象字段', (index.track('CAMERA')?.objects.length ?? 0) > 0)
}

/** 快照来源经既有 saveSnapshot / loadSnapshot API 往返；只写系统临时目录并清理。 */
async function verifySnapshotRoundTrip(result: SchemaImportResult): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'ic-schema-import-'))
  try {
    const dir = join(root, 'snapshots')
    const path = await saveSnapshot(dir, { source: result.source, catalog: result.catalog })
    check('临时快照路径在系统临时目录内', path.startsWith(root), path)
    check('临时快照不写仓库 fixtures/__snapshots__', !path.includes(`${join('fixtures', '__snapshots__')}`), path)

    const loaded = await loadSnapshot(path)
    expectEqual('快照来源经 saveSnapshot/loadSnapshot 往返', loaded.source, result.source)
    expectEqual('快照目录 catalogHash 往返', loaded.catalog.catalogHash, result.catalog.catalogHash)
    expectEqual('listSnapshots 能看到临时快照', await listSnapshots(dir), [basename(path)])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  let local: FieldCatalog
  let localHash: string
  try {
    local = buildCatalog(SOURCE_COMMIT)
    // 复用既有目录指纹 API（快照 / 对账同一约定），不引入新的哈希算法或校验命令。
    localHash = await computeCatalogHash(local)
    local = sealCatalog(local, localHash)
    check('buildCatalog + sealCatalog 成功', true)
  } catch (error) {
    check('本地目录构建成功', false, error)
    return
  }

  let result: SchemaImportResult
  try {
    result = await verifyRepresentative(local, localHash)
  } catch (error) {
    check('代表性导出导入', false, error)
    return
  }

  await verifyEmptySegments(local)
  await verifyMalformed(local)
  await verifySnapshotRoundTrip(result)
}

main()
  .catch((error: unknown) => {
    check('verify-import 执行未抛出未捕获异常', false, error)
  })
  .finally(() => {
    console.log(`summary ok=${ok} fail=${fail}`)
    if (fail > 0) {
      process.exitCode = 1
    }
  })
