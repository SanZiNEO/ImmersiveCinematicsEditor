/**
 * 开发期生成目录自检：验证 `generated/catalog.json` 确实由真实导出生成，
 * 且运行期 `buildCatalog` 与导出物没有结构漂移。
 *
 * 运行：`npm run verify:generated`（`node --experimental-strip-types packages/webui/src/core/schema/verify-generated.ts`）
 *
 * 允许的差异只有导出物天然不包含的编辑期补充：
 * - `meta.triggers` / `meta.trigger_poll_interval`：ScriptParser 的 parse-only 键；
 * - `meta.skip_vote_ratio` 的 min/max：`FieldDef` 不导出取值范围；
 * - `script_structure` 的对象容器（`clips.exit` 等）：wire 只导出展开后的叶子。
 */
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import type { DriftEntry, FieldCatalog } from './types.ts'
import { mergeGeneratedCatalog } from './generatedCatalog.ts'
import { buildCatalog, indexCatalog } from './index.ts'
import { buildLegacyCatalog } from './legacyCatalog.ts'
import { catalogFromSchemaGet, diffCatalog } from './reconcile.ts'
import { validateCatalog } from './validate.ts'

const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url))
const GENERATED_URL = new URL('./generated/catalog.json', import.meta.url)
const FIXTURE_URL = new URL('./fixtures/import/real-export.json', import.meta.url)
const SOURCE_COMMIT = 'e19ae6a963ed9bea6476fb11ac4f59a97fc1025f'

let ok = 0
let fail = 0

function format(value: unknown): string {
  if (value instanceof Error) {
    return value.message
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

function isAllowedDrift(entry: DriftEntry): boolean {
  if (entry.kind === 'missing') {
    if (entry.segment === 'meta') {
      return entry.key === 'triggers' || entry.key === 'trigger_poll_interval'
    }
    if (entry.segment === 'script_structure') {
      const local = entry.local
      return local !== null
        && typeof local === 'object'
        && !Array.isArray(local)
        && (local as Record<string, unknown>).type === 'object'
    }
    return false
  }
  if (entry.kind === 'rangeChanged' && entry.segment === 'meta' && entry.key === 'skip_vote_ratio') {
    return true
  }
  return false
}

function generatedCounts(catalog: FieldCatalog): string {
  return JSON.stringify({
    meta: catalog.meta.length,
    tracks: Object.keys(catalog.tracks).length,
    trackObjects: Object.values(catalog.tracks).reduce((sum, track) => sum + track.objects.length, 0),
    triggers: catalog.triggers.types.length,
    models: Object.keys(catalog.models).length,
    curves: Object.keys(catalog.curveTypes).length,
    scriptSections: Object.keys(catalog.scriptStructure.sections).length,
  })
}

async function main(): Promise<void> {
  const generatedText = await readFile(GENERATED_URL, 'utf8')
  let generated: FieldCatalog
  try {
    generated = JSON.parse(generatedText) as FieldCatalog
    check('generated/catalog.json 可解析', true)
  } catch (error) {
    check('generated/catalog.json 可解析', false, error)
    return
  }

  const fixtureText = await readFile(FIXTURE_URL, 'utf8')
  const fixture = JSON.parse(fixtureText) as Record<string, unknown>

  check('生成物来源提交是真实模组提交', generated.sourceCommit === SOURCE_COMMIT, generated.sourceCommit)
  check('生成物不是旧版 24 条手写 meta 的复制', generated.meta.length === 24, generated.meta.length)
  check('生成物包含 parse-only meta.triggers', generated.meta.some((entry) => entry.key === 'triggers'))
  check('生成物包含 parse-only meta.trigger_poll_interval', generated.meta.some((entry) => entry.key === 'trigger_poll_interval'))
  check('生成物补齐模型运行时常量', Object.values(generated.models).every((model) => model.domains.length > 0))
  check('生成物补齐屏幕层', generated.screenLayers.fixed.length === 15, generated.screenLayers.fixed.length)

  let local: FieldCatalog
  try {
    local = buildCatalog(SOURCE_COMMIT)
    const issues = validateCatalog(local, { requireSourceRef: true })
    check('buildCatalog 读取生成物且自检 issues=0', issues.length === 0, issues)
    indexCatalog(local)
    check('buildCatalog 可建索引（playControl 共享恢复）', true)
  } catch (error) {
    check('buildCatalog 读取生成物且自检 issues=0', false, error)
    return
  }

  const arcNormal = local.curveTypes.arc?.params.find((param) => param.key === 'normal')?.default
  check(
    'VECTOR 缺省值从 wire 文本归一为 {x,y,z}',
    JSON.stringify(arcNormal) === JSON.stringify({ x: 0, y: 1, z: 0 }),
    arcNormal,
  )

  const remote = catalogFromSchemaGet(fixture, SOURCE_COMMIT, { keepObjectContainers: true })
  const drifts = diffCatalog(local, remote, {
    gameVersion: 'unknown',
    modVersion: 'unknown',
    capturedAt: new Date(0).toISOString(),
  }).entries
  const unexpected = drifts.filter((entry) => !isAllowedDrift(entry))
  check('生成目录相对导出物没有结构漂移', unexpected.length === 0, unexpected.slice(0, 8))
  check(
    '只允许 parse-only meta / 结构容器 / 取值范围差异',
    drifts.length === unexpected.length + 3,
    drifts.map((entry) => `${entry.segment}:${entry.key}:${entry.kind}`),
  )

  const injected = structuredClone(fixture) as Record<string, unknown>
  const injectedMeta = injected.meta as Record<string, unknown>
  injectedMeta.future_field = {
    type: 'string',
    default: 'future',
    required: false,
    enumValues: [],
    section: 'info',
  }
  const merged = mergeGeneratedCatalog(
    catalogFromSchemaGet(injected, SOURCE_COMMIT, { keepObjectContainers: true }),
    buildLegacyCatalog(SOURCE_COMMIT),
  )
  const future = merged.meta.find((entry) => entry.key === 'future_field')
  check(
    '导出新增字段无需手抄即可进入目录',
    future?.type === 'string' && future.sourceRef === 'SchemaExporter#exportAll',
    future,
  )

  const fixtureMeta = fixture.meta !== null && typeof fixture.meta === 'object' && !Array.isArray(fixture.meta)
    ? Object.keys(fixture.meta).length
    : 0
  check('meta 数 = 导出 22 + 2 个 parse-only 键', local.meta.length === fixtureMeta + 2, local.meta.length)
  check(
    '七轨 / 28 触发器 / 11 模型 / 11 曲线',
    Object.keys(local.tracks).length === 7
      && local.triggers.types.length === 28
      && Object.keys(local.models).length === 11
      && Object.keys(local.curveTypes).length === 11,
    generatedCounts(local),
  )

  const sync = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      'scripts/sync-schema-catalog.mjs',
      fileURLToPath(FIXTURE_URL),
      '--check',
      '--source-commit',
      SOURCE_COMMIT,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  )
  check(
    'schema:sync --check 与首次生成逐字一致',
    sync.status === 0,
    { status: sync.status, stdout: sync.stdout, stderr: sync.stderr },
  )
}

main()
  .catch((error: unknown) => {
    check('verify-generated 执行未抛出未捕获异常', false, error)
  })
  .finally(() => {
    console.log(`summary ok=${ok} fail=${fail}`)
    if (fail > 0) {
      process.exitCode = 1
    }
  })
