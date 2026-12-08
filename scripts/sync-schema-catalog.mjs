#!/usr/bin/env node
/**
 * 从模组导出的 `schema.json` 生成编辑器运行期字段目录。
 *
 * 用法：
 *   npm run schema:sync -- <path/to/schema.json>
 *   npm run schema:sync -- --export <path> --source-commit <sha>
 *   npm run schema:check -- <path/to/schema.json>
 *   npm run schema:check
 *
 * 导出物是字段结构的唯一来源；`catalog/*.ts` 只作为 `sourceRef` / `doc` /
 * 非导出常量的一次性补丁。重新生成会保留上一次生成物里已有的元数据，
 * 新增字段直接进入目录，不需要手抄。
 *
 * 裸 `--check`（既无导出路径也无 `IC_SCHEMA_EXPORT`）默认核对仓库内的真实
 * 导出夹具，并使用该夹具已核实的来源提交；显式导出路径或
 * `--source-commit` / `IC_SCHEMA_SOURCE_COMMIT` 仍优先。`schema:sync`
 * 不会采用默认导出物，仍需显式路径或 `IC_SCHEMA_EXPORT`。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_OUT = join(repoRoot, 'packages', 'webui', 'src', 'core', 'schema', 'generated', 'catalog.json')
const DEFAULT_CHECK_EXPORT = join(
  repoRoot,
  'packages',
  'webui',
  'src',
  'core',
  'schema',
  'fixtures',
  'import',
  'real-export.json',
)
const DEFAULT_CHECK_SOURCE_COMMIT = 'e19ae6a963ed9bea6476fb11ac4f59a97fc1025f'

function usage(exitCode = 2) {
  console.error(`用法: node --experimental-strip-types scripts/sync-schema-catalog.mjs <schema.json> [--check]
       [--export <path>] [--source-commit <sha>] [--out <path>]

默认输出: ${DEFAULT_OUT}
来源提交缺省读取导出文件所在仓库的 git HEAD，读不到时写 unknown。
裸 --check 且未指定导出物时，默认核对 ${DEFAULT_CHECK_EXPORT}，
来源提交缺省为 ${DEFAULT_CHECK_SOURCE_COMMIT}（该夹具已核实的来源）。`)
  process.exit(exitCode)
}

function parseArgs(argv) {
  let exportPath = ''
  let out = DEFAULT_OUT
  let sourceCommit = ''
  let check = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
    } else if (arg === '--export') {
      exportPath = argv[++i] ?? ''
    } else if (arg === '--source-commit') {
      sourceCommit = argv[++i] ?? ''
    } else if (arg === '--out') {
      out = argv[++i] ?? ''
    } else if (arg === '--help' || arg === '-h') {
      usage(0)
    } else if (arg.startsWith('-')) {
      console.error(`未知参数: ${arg}`)
      usage()
    } else if (exportPath === '') {
      exportPath = arg
    } else {
      console.error(`多余的参数: ${arg}`)
      usage()
    }
  }
  if (exportPath === '') {
    exportPath = process.env.IC_SCHEMA_EXPORT ?? ''
  }
  const usedDefaultCheckExport = check && exportPath === ''
  if (usedDefaultCheckExport) {
    exportPath = DEFAULT_CHECK_EXPORT
  }
  return {
    exportPath: exportPath === '' ? '' : resolve(exportPath),
    out: out === '' ? DEFAULT_OUT : resolve(out),
    sourceCommit,
    check,
    usedDefaultCheckExport,
  }
}

function detectSourceCommit(exportPath) {
  try {
    const commit = execFileSync('git', ['-C', dirname(exportPath), 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return commit === '' ? 'unknown' : commit
  } catch {
    return 'unknown'
  }
}

function assertExportShape(schema, exportPath) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`导出物不是 JSON 对象: ${exportPath}`)
  }
  const sections = ['meta', 'tracks', 'triggers', 'models', 'curveTypes', 'script_structure']
  const present = sections.filter((key) => Object.hasOwn(schema, key))
  if (present.length === 0) {
    throw new Error(`导出物缺少六段字段: ${exportPath}`)
  }
}

function counts(catalog) {
  return {
    meta: catalog.meta.length,
    tracks: Object.keys(catalog.tracks).length,
    trackObjects: Object.values(catalog.tracks).reduce((sum, track) => sum + track.objects.length, 0),
    triggers: catalog.triggers.types.length,
    triggerConditions: Object.values(catalog.triggers.conditions)
      .reduce((sum, fields) => sum + fields.length, 0),
    models: Object.keys(catalog.models).length,
    modelParams: Object.values(catalog.models).reduce((sum, model) => sum + model.params.length, 0),
    curves: Object.keys(catalog.curveTypes).length,
    curveParams: Object.values(catalog.curveTypes).reduce((sum, curve) => sum + curve.params.length, 0),
    scriptSections: Object.keys(catalog.scriptStructure.sections).length,
    scriptFields: Object.values(catalog.scriptStructure.sections)
      .reduce((sum, fields) => sum + fields.length, 0),
  }
}

const options = parseArgs(process.argv.slice(2))
if (options.exportPath === '') {
  console.error('缺少导出物路径。')
  usage()
}
if (!existsSync(options.exportPath)) {
  console.error(`导出物不存在: ${options.exportPath}`)
  process.exit(2)
}

const { catalogFromSchemaGet } = await import(
  new URL('../packages/webui/src/core/schema/reconcile.ts', import.meta.url).href
)
const { buildLegacyCatalog } = await import(
  new URL('../packages/webui/src/core/schema/legacyCatalog.ts', import.meta.url).href
)
const { mergeGeneratedCatalog } = await import(
  new URL('../packages/webui/src/core/schema/generatedCatalog.ts', import.meta.url).href
)
const { indexCatalog } = await import(
  new URL('../packages/webui/src/core/schema/index.ts', import.meta.url).href
)
const { validateCatalog } = await import(
  new URL('../packages/webui/src/core/schema/validate.ts', import.meta.url).href
)

let schema
try {
  schema = JSON.parse(await readFile(options.exportPath, 'utf8'))
} catch (error) {
  console.error(`读取导出物失败: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

try {
  assertExportShape(schema, options.exportPath)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
}

const sourceCommit = options.sourceCommit
  || process.env.IC_SCHEMA_SOURCE_COMMIT
  || (options.usedDefaultCheckExport
    ? DEFAULT_CHECK_SOURCE_COMMIT
    : detectSourceCommit(options.exportPath))

let previous
if (existsSync(options.out)) {
  try {
    previous = JSON.parse(await readFile(options.out, 'utf8'))
  } catch (error) {
    console.error(`读取上一次生成物失败: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
}

const base = catalogFromSchemaGet(schema, sourceCommit, { keepObjectContainers: true })
const supplement = buildLegacyCatalog(sourceCommit)
const merged = mergeGeneratedCatalog(base, supplement, previous)
merged.sourceCommit = sourceCommit

try {
  indexCatalog(merged)
} catch (error) {
  console.error(`生成的目录无法建索引: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
const issues = validateCatalog(merged, { requireSourceRef: true })
if (issues.length > 0) {
  console.error(`生成的目录未通过自检（${issues.length} 条）:`)
  for (const issue of issues.slice(0, 20)) {
    console.error(`  ${issue}`)
  }
  process.exit(1)
}

const text = `${JSON.stringify(merged, null, 2)}\n`
const summary = counts(merged)

if (options.check) {
  if (!existsSync(options.out)) {
    console.error(`没有可对比的生成物: ${options.out}`)
    process.exit(1)
  }
  const current = await readFile(options.out, 'utf8')
  // Windows Git 工作树按 autocrlf 检出为 CRLF；只接受标准 CRLF，混合行尾仍视为不一致。
  const isCurrent = current === text
    || (current.includes('\r\n') && current === text.replaceAll('\n', '\r\n'))
  if (isCurrent) {
    console.log(`schema:check OK sourceCommit=${sourceCommit} out=${options.out}`)
    console.log(`  ${JSON.stringify(summary)}`)
    process.exit(0)
  }
  console.error(`schema:check FAIL：生成物与导出物不一致`)
  console.error(`  重新运行: npm run schema:sync -- "${options.exportPath}"`)
  const currentLines = current.split(/\r?\n/)
  const nextLines = text.split(/\r?\n/)
  const limit = Math.max(currentLines.length, nextLines.length)
  for (let i = 0; i < limit; i += 1) {
    if (currentLines[i] !== nextLines[i]) {
      console.error(`  第一处差异在第 ${i + 1} 行:`)
      console.error(`    当前: ${currentLines[i] ?? '<无>'}`)
      console.error(`    生成: ${nextLines[i] ?? '<无>'}`)
      break
    }
  }
  process.exit(1)
}

await mkdir(dirname(options.out), { recursive: true })
await writeFile(options.out, text, 'utf8')
console.log(`schema:sync OK sourceCommit=${sourceCommit}`)
console.log(`  export=${options.exportPath}`)
console.log(`  out=${options.out} (${Buffer.byteLength(text)} bytes)`)
console.log(`  ${JSON.stringify(summary)}`)
