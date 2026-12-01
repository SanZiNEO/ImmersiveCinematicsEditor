<script setup lang="ts">
/**
 * Schema 导入与对账页（Issue #1）。
 *
 * 只做四件事：显式选择 / 刷新原始六段 JSON、交给活动目录会话导入并发布、
 * 以工作台注入的内置字段目录为不变基准展示差异、保留上一次成功结果。
 * 不直接改文档、不联网，也不在浏览器宿主里伪造文件访问。
 */
import { computed, onMounted, ref, shallowRef } from 'vue'
import type { DriftEntry, DriftKind, FieldCatalog, Segment } from '../../core/schema/types.ts'
import { computeCatalogHash, sealCatalog } from '../../core/schema/index.ts'
import type { SchemaImportResult } from '../../core/schema/import.ts'
import type { SchemaApplyResult, SchemaFileResult } from '../api/schemaSession.ts'
import { FIELD_CATALOG, SCHEMA_SESSION_SERVICE } from '../api/tokens.ts'
import { useHost, useI18n, useServices, useStatus } from './useWorkbench.ts'

/** preload 暴露的文件端口；只在 Electron 构建存在。 */
type EditorFilesPort = NonNullable<Window['editorFiles']>
type FileImportResult = Awaited<ReturnType<EditorFilesPort['importSchema']>>
type ImportedSchema = SchemaImportResult
type ActivatedSchemaApply = Extract<SchemaApplyResult, { status: 'activated' }>

interface ImportSuccess {
  path: string
  imported: ImportedSchema
}

interface SourceRow {
  key: string
  label: string
  value: string
  mono: boolean
}

const SEGMENT_ORDER: readonly Segment[] = [
  'meta',
  'tracks',
  'triggers',
  'models',
  'curveTypes',
  'script_structure',
]

const DRIFT_KINDS: readonly DriftKind[] = [
  'missing',
  'added',
  'typeChanged',
  'enumChanged',
  'defaultChanged',
  'rangeChanged',
  'dependencyChanged',
  'segmentMissing',
]

/** 主进程 `schema:import-file` 的集中错误代码 → 文案。 */
const IMPORT_ERROR_KEYS: Record<string, string> = {
  'invalid-request': 'schema.error.invalid-request',
  'no-authorized-file': 'schema.error.no-authorized-file',
  'invalid-extension': 'schema.error.invalid-extension',
  'not-found': 'schema.error.not-found',
  'not-a-file': 'schema.error.not-a-file',
  'too-large': 'schema.error.too-large',
  'read-failed': 'schema.error.read-failed',
  unavailable: 'schema.error.unavailable',
}

/** 核心 `SchemaImportError` 的集中错误代码 → 文案。 */
const CORE_ERROR_KEYS: Record<string, string> = {
  'empty-input': 'schema.error.empty-input',
  'invalid-json': 'schema.error.invalid-json',
  'invalid-root': 'schema.error.invalid-root',
  'missing-segment': 'schema.error.missing-segment',
  'invalid-segment': 'schema.error.invalid-segment',
}

interface LocalBaseline {
  catalog: FieldCatalog
  hash: string
}

/** 同一份本地目录只算一次 hash：页面反复进出不重复序列化整棵目录。 */
const baselineCache = new WeakMap<FieldCatalog, Promise<LocalBaseline>>()

function loadLocalBaseline(catalog: FieldCatalog): Promise<LocalBaseline> {
  const cached = baselineCache.get(catalog)
  if (cached !== undefined) {
    return cached
  }
  const pending = computeCatalogHash(catalog)
    .then((hash): LocalBaseline => ({ catalog: sealCatalog(catalog, hash), hash }))
    .catch((): LocalBaseline => ({ catalog, hash: '' }))
  baselineCache.set(catalog, pending)
  return pending
}

const services = useServices()
const host = useHost()
const i18n = useI18n()
const status = useStatus()
const localCatalog = services.get(FIELD_CATALOG) ?? null
const schemaSession = services.get(SCHEMA_SESSION_SERVICE) ?? null
const editorFiles: EditorFilesPort | null = typeof window === 'undefined'
  ? null
  : window.editorFiles ?? null

const baseline = shallowRef<FieldCatalog | null>(null)
const baselineLoading = ref(true)
const baselineError = ref<string | null>(null)
const localHash = ref('')
const workspaceRoot = ref<string | null>(null)

const busy = ref(false)
const failure = ref<string | null>(null)
const notice = ref<string | null>(null)
const lastSuccess = shallowRef<ImportSuccess | null>(null)
/** 主进程记住的文件：只在文件成功读取后切换；内容解析失败不影响它。 */
const authorizedPath = ref<string | null>(null)

const t = (key: string, params?: Record<string, string | number>): string => i18n.t(key, params)

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message !== '' ? error.message : error.name
  }
  return String(error)
}

/** 核心用 `未知` 表示缺失版本 / 提交；空串同样显示为本地化「未知」。 */
function unknownText(value: string | undefined | null): string {
  const trimmed = (value ?? '').trim()
  if (trimmed === '' || trimmed === '未知' || trimmed.toLowerCase() === 'unknown') {
    return i18n.t('schema.unknown')
  }
  return trimmed
}

/** 与主进程 `schemaImportDefaultPath` 同口径：工作区根可能是游戏目录或其下的 immersive_cinematics。 */
function schemaHintPath(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, '')
  const base = /(^|[\\/])immersive_cinematics$/i.test(trimmed)
    ? trimmed
    : `${trimmed}/immersive_cinematics`
  return `${base}/exports/schema.json`
}

const workspaceHint = computed(() => (
  workspaceRoot.value === null ? null : schemaHintPath(workspaceRoot.value)
))

const canImport = computed(() => (
  editorFiles !== null && baseline.value !== null && schemaSession !== null && !busy.value
))

const canRefresh = computed(() => canImport.value && authorizedPath.value !== null)

const refreshTitle = computed(() => (
  authorizedPath.value === null
    ? i18n.t('schema.refresh.disabled')
    : i18n.t('schema.refresh.target', { path: authorizedPath.value })
))

const stateLabel = computed(() => {
  if (busy.value) {
    return i18n.t('schema.state.loading')
  }
  if (failure.value !== null) {
    return lastSuccess.value === null
      ? i18n.t('schema.state.failure')
      : i18n.t('schema.state.failureRetained')
  }
  if (lastSuccess.value !== null) {
    return i18n.t('schema.state.success')
  }
  return i18n.t('schema.state.idle')
})

const stateClass = computed(() => {
  if (busy.value) return 'state--busy'
  if (failure.value !== null) return 'state--error'
  if (lastSuccess.value !== null) return 'state--ok'
  return 'state--idle'
})

const entries = computed<readonly DriftEntry[]>(() => (
  lastSuccess.value?.imported.diff.entries ?? []
))

const groups = computed(() => SEGMENT_ORDER.map((segment) => ({
  segment,
  label: i18n.t(`schema.segment.${segment}`),
  entries: entries.value.filter((entry) => entry.segment === segment),
})).filter((group) => group.entries.length > 0))

const kindCounts = computed(() => DRIFT_KINDS.map((kind) => ({
  kind,
  label: i18n.t(`schema.kind.${kind}`),
  count: entries.value.filter((entry) => entry.kind === kind).length,
})))

const localCommit = computed(() => unknownText(
  baseline.value?.sourceCommit ?? localCatalog?.sourceCommit ?? '',
))

const localHashText = computed(() => unknownText(localHash.value))

const sourceRows = computed<SourceRow[]>(() => {
  const success = lastSuccess.value
  if (success === null) {
    return []
  }
  const source = success.imported.source
  return [
    { key: 'path', label: i18n.t('schema.source.path'), value: success.path, mono: true },
    { key: 'gameVersion', label: i18n.t('schema.source.gameVersion'), value: unknownText(source.gameVersion), mono: false },
    { key: 'modVersion', label: i18n.t('schema.source.modVersion'), value: unknownText(source.modVersion), mono: false },
    { key: 'capturedAt', label: i18n.t('schema.source.capturedAt'), value: unknownText(source.capturedAt), mono: false },
    { key: 'commit', label: i18n.t('schema.source.commit'), value: unknownText(source.sourceCommit), mono: true },
    { key: 'hash', label: i18n.t('schema.source.catalogHash'), value: unknownText(source.catalogHash), mono: true },
  ]
})

/** 六段条目计数：只统计导入 JSON 的结构化结果。 */
function countSegments(catalog: FieldCatalog): Record<Segment, number> {
  let tracks = 0
  for (const track of Object.values(catalog.tracks)) {
    tracks += track.playControl.length + track.objects.length
  }
  let triggers = catalog.triggers.triggerFields.length
  for (const fields of Object.values(catalog.triggers.conditions)) {
    triggers += fields.length
  }
  let models = 0
  for (const model of Object.values(catalog.models)) {
    models += model.params.length
  }
  let curveTypes = 0
  for (const curve of Object.values(catalog.curveTypes)) {
    curveTypes += curve.params.length
  }
  let scriptStructure = 0
  for (const fields of Object.values(catalog.scriptStructure.sections)) {
    scriptStructure += fields.length
  }
  return {
    meta: catalog.meta.length,
    tracks,
    triggers,
    models,
    curveTypes,
    script_structure: scriptStructure,
  }
}

const segmentSummary = computed(() => {
  const catalog = lastSuccess.value?.imported.catalog
  if (catalog === undefined) {
    return []
  }
  const counts = countSegments(catalog)
  return SEGMENT_ORDER.map((segment) => ({
    segment,
    label: i18n.t(`schema.segment.${segment}`),
    count: counts[segment],
  }))
})

function kindLabel(kind: DriftKind): string {
  return i18n.t(`schema.kind.${kind}`)
}

function scopeText(entry: DriftEntry): string {
  return entry.scope.length === 0 ? i18n.t('schema.entry.empty') : entry.scope.join('.')
}

function entryKey(entry: DriftEntry): string {
  return `${entry.segment}|${entry.scope.join('.')}|${entry.key}|${entry.kind}`
}

function formatValue(value: unknown): string {
  if (value === undefined) {
    return i18n.t('schema.entry.empty')
  }
  if (typeof value === 'string') {
    return value === '' ? '""' : value
  }
  try {
    const text = JSON.stringify(value)
    if (text === undefined) {
      return String(value)
    }
    return text.length > 400 ? `${text.slice(0, 400)}…` : text
  } catch {
    return String(value)
  }
}

function importErrorText(code: string): string {
  const key = IMPORT_ERROR_KEYS[code]
  return key === undefined ? i18n.t('schema.error.code', { code }) : i18n.t(key)
}

function coreErrorText(error: unknown): string {
  const code = error !== null && typeof error === 'object' && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : ''
  if (code !== '') {
    const key = CORE_ERROR_KEYS[code]
    const label = key === undefined ? code : i18n.t(key)
    return i18n.t('schema.error.coreCode', { code: label, message: messageOf(error) })
  }
  return i18n.t('schema.error.core', { message: messageOf(error) })
}

/** 转换 / 合成 / 建索引失败：保留已有成功报告，错误码与信息都如实显示。 */
function activationErrorText(code: string, message: string): string {
  const key = CORE_ERROR_KEYS[code]
  const label = key === undefined ? code : i18n.t(key)
  return i18n.t('schema.error.coreCode', { code: label, message })
}

function fail(message: string): void {
  failure.value = message
  status.notify(i18n.t('schema.notify.failure', { message }), 'error')
}

async function prepareBaseline(): Promise<void> {
  if (localCatalog === null) {
    baselineError.value = i18n.t('schema.baseline.missing')
    baselineLoading.value = false
    return
  }
  try {
    const prepared = await loadLocalBaseline(localCatalog)
    localHash.value = prepared.hash
    baseline.value = prepared.catalog
  } finally {
    baselineLoading.value = false
  }
}

async function loadWorkspace(): Promise<void> {
  try {
    const root = await host.workspace.root()
    workspaceRoot.value = typeof root === 'string' && root.trim() !== '' ? root.trim() : null
  } catch {
    workspaceRoot.value = null
  }
}

async function consumeResult(result: FileImportResult): Promise<void> {
  const session = schemaSession
  if (session === null) {
    fail(i18n.t('schema.session.missing'))
    return
  }

  const apply = async (source: SchemaFileResult): Promise<ActivatedSchemaApply | null> => {
    const outcome = await session.applyFile(source)
    if (outcome.status === 'cancelled') {
      notice.value = i18n.t('schema.notice.cancelled')
      return null
    }
    if (outcome.status === 'busy') {
      notice.value = i18n.t('schema.notice.busy')
      return null
    }
    if (outcome.status === 'failed') {
      if (!result.ok) {
        fail(importErrorText(outcome.code))
      } else if (outcome.error !== undefined) {
        fail(coreErrorText(outcome.error))
      } else {
        fail(activationErrorText(outcome.code, outcome.message))
      }
      return null
    }
    return outcome
  }

  // 取消 / 读取失败也走同一会话入口：它只返回结果，不触碰当前目录与文档。
  if (!result.ok) {
    await apply(result.error === 'cancelled'
      ? { status: 'cancelled' }
      : { status: 'failed', code: result.error, message: '' })
    return
  }

  // 主进程只在文件成功读取时切换刷新目标；解析失败也保留它，便于修好文件后刷新。
  authorizedPath.value = result.path
  const outcome = await apply({ status: 'text', path: result.path, text: result.text })
  if (outcome === null) {
    return
  }

  lastSuccess.value = {
    path: outcome.path ?? result.path,
    imported: outcome.imported,
  }
  failure.value = null
  notice.value = null

  const count = outcome.imported.diff.entries.length
  status.notify(
    count === 0 ? i18n.t('schema.notify.zero') : i18n.t('schema.notify.success', { count }),
    'info',
  )
}

async function runImport(mode: 'pick' | 'refresh'): Promise<void> {
  const bridge = editorFiles
  const base = baseline.value
  if (bridge === null || base === null || schemaSession === null || busy.value) {
    return
  }
  if (mode === 'refresh' && authorizedPath.value === null) {
    return
  }

  busy.value = true
  failure.value = null
  notice.value = null
  try {
    const result = mode === 'refresh'
      ? await bridge.importSchema('refresh')
      : await bridge.importSchema()
    await consumeResult(result)
  } catch (error) {
    fail(i18n.t('schema.error.ipc', { message: messageOf(error) }))
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void loadWorkspace()
  void prepareBaseline()
})
</script>

<template>
  <section class="schema-page">
    <header class="schema-header">
      <div class="schema-heading">
        <h1>{{ t('schema.title') }}</h1>
        <p class="description">{{ t('schema.description') }}</p>
      </div>
      <span class="state" :class="stateClass">{{ stateLabel }}</span>
    </header>

    <p v-if="editorFiles === null" class="banner banner--info" role="status">
      {{ t('schema.bridge.unavailable') }}
    </p>
    <p v-if="schemaSession === null" class="banner banner--error" role="alert">
      {{ t('schema.session.missing') }}
    </p>

    <section class="toolbar" aria-label="Schema import actions">
      <div class="actions">
        <button type="button" class="primary" :disabled="!canImport" @click="runImport('pick')">
          {{ t('schema.actions.import') }}
        </button>
        <button
          type="button"
          class="ghost"
          :disabled="!canRefresh"
          :title="refreshTitle"
          @click="runImport('refresh')"
        >
          {{ t('schema.actions.refresh') }}
        </button>
      </div>
      <p class="hint">{{ t('schema.import.hint') }}</p>
      <p class="hint">{{ t('schema.refresh.hint') }}</p>
      <p v-if="authorizedPath !== null" class="hint selectable">
        {{ t('schema.refresh.target', { path: authorizedPath ?? '' }) }}
      </p>
      <p v-if="workspaceRoot !== null" class="hint">
        {{ t('schema.workspace.root', { root: workspaceRoot }) }}
        <span v-if="workspaceHint !== null"> · {{ t('schema.workspace.hint', { path: workspaceHint ?? '' }) }}</span>
      </p>
      <p v-else class="hint">{{ t('schema.workspace.none') }}</p>
    </section>

    <p v-if="busy" class="banner banner--busy" role="status">{{ t('schema.state.loading') }}</p>
    <p v-if="failure !== null" class="banner banner--error" role="alert">
      {{ failure }}
      <span v-if="lastSuccess !== null" class="retained">{{ t('schema.notice.retained') }}</span>
    </p>
    <p v-else-if="notice !== null" class="banner banner--info" role="status">{{ notice }}</p>

    <section v-if="baselineLoading" class="banner banner--busy" role="status">
      {{ t('schema.baseline.loading') }}
    </section>
    <p v-else-if="baselineError !== null" class="banner banner--error" role="alert">
      {{ baselineError }}
    </p>
    <section v-else class="card">
      <h2>{{ t('schema.local.title') }}</h2>
      <dl class="facts">
        <div>
          <dt>{{ t('schema.local.commit') }}</dt>
          <dd class="mono selectable">{{ localCommit }}</dd>
        </div>
        <div>
          <dt>{{ t('schema.local.hash') }}</dt>
          <dd class="mono selectable">{{ localHashText }}</dd>
        </div>
      </dl>
      <p class="hint">{{ t('schema.local.note') }}</p>
    </section>

    <section v-if="lastSuccess !== null" class="card result">
      <h2>{{ t('schema.source.title') }}</h2>
      <dl class="facts">
        <div v-for="row in sourceRows" :key="row.key">
          <dt>{{ row.label }}</dt>
          <dd :class="{ mono: row.mono, selectable: true }">{{ row.value }}</dd>
        </div>
      </dl>
      <p class="hint">{{ t('schema.source.unknownNote') }}</p>

      <h2>{{ t('schema.summary.title') }}</h2>
      <p class="hint">{{ t('schema.summary.note') }}</p>
      <ul class="segment-summary">
        <li v-for="row in segmentSummary" :key="row.segment">
          <span>{{ row.label }}</span>
          <strong>{{ row.count }}</strong>
        </li>
      </ul>

      <h2>{{ t('schema.diff.title') }}</h2>
      <div class="kind-chips" :aria-label="t('schema.diff.kinds')">
        <span
          v-for="kind in kindCounts"
          :key="kind.kind"
          class="kind-chip"
          :class="{ 'kind-chip--active': kind.count > 0 }"
        >
          {{ kind.label }} <strong>{{ kind.count }}</strong>
        </span>
      </div>

      <p v-if="entries.length === 0" class="zero">{{ t('schema.diff.zero') }}</p>
      <template v-else>
        <p class="hint">{{ t('schema.diff.count', { count: entries.length }) }}</p>
        <section v-for="group in groups" :key="group.segment" class="diff-group">
          <h3>
            {{ group.label }}
            <span class="group-count">{{ group.entries.length }}</span>
          </h3>
          <ul class="diff-list">
            <li v-for="entry in group.entries" :key="entryKey(entry)" class="diff-entry">
              <span class="kind" :class="`kind--${entry.kind}`">{{ kindLabel(entry.kind) }}</span>
              <div class="entry-main">
                <p class="entry-path">
                  <span class="entry-key selectable">{{ entry.key || t('schema.entry.empty') }}</span>
                  <span v-if="entry.scope.length > 0" class="entry-scope selectable">
                    @ {{ scopeText(entry) }}
                  </span>
                </p>
                <p v-if="entry.sourceRef" class="entry-source selectable">
                  {{ t('schema.entry.source') }}: {{ entry.sourceRef }}
                </p>
                <dl class="entry-values">
                  <div>
                    <dt>{{ t('schema.entry.local') }}</dt>
                    <dd class="selectable"><code>{{ formatValue(entry.local) }}</code></dd>
                  </div>
                  <div>
                    <dt>{{ t('schema.entry.remote') }}</dt>
                    <dd class="selectable"><code>{{ formatValue(entry.remote) }}</code></dd>
                  </div>
                </dl>
              </div>
            </li>
          </ul>
        </section>
      </template>
    </section>

    <p v-else-if="!busy" class="empty">{{ t('schema.state.idle') }}</p>
  </section>
</template>

<style scoped>
.schema-page {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  min-height: 0;
  padding: 18px 22px 28px;
  overflow: auto;
  background: var(--bg-app);
  color: var(--text);
  font-size: 13px;
}

.schema-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.schema-heading h1 {
  margin: 0 0 4px;
  font-size: 17px;
  font-weight: 600;
}

.description {
  max-width: 92ch;
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.6;
}

.state {
  flex: none;
  padding: 2px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  color: var(--text-secondary);
  font-size: 11px;
  white-space: nowrap;
}

.state--ok { border-color: var(--success); color: var(--success); }
.state--error { border-color: var(--error); color: var(--error); }
.state--busy { border-color: var(--accent); color: var(--accent); }

.toolbar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 2px;
}

.primary,
.ghost {
  border-radius: 4px;
  padding: 6px 12px;
  font-size: 12px;
  cursor: pointer;
}

.primary {
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--bg-app);
}

.ghost {
  border: 1px solid var(--border-strong);
  background: var(--bg-raised);
  color: var(--text);
}

.primary:disabled,
.ghost:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.primary:focus-visible,
.ghost:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 1px;
}

.hint {
  margin: 0;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.55;
}

.banner {
  margin: 0;
  padding: 8px 10px;
  border-left: 3px solid var(--border-strong);
  border-radius: 4px;
  background: var(--bg-raised);
  color: var(--text-secondary);
  line-height: 1.55;
}

.banner--info { border-left-color: var(--accent); }
.banner--busy { border-left-color: var(--accent); color: var(--text); }
.banner--error { border-left-color: var(--error); color: var(--error); }

.retained {
  display: block;
  margin-top: 2px;
  color: var(--text-secondary);
}

.card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
}

.card h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.card h2:not(:first-child) {
  margin-top: 8px;
}

.card h3 {
  margin: 0 0 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 14px;
  margin: 0;
}

.facts > div {
  display: contents;
}

.facts dt {
  color: var(--text-muted);
}

.facts dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.mono,
code {
  font-family: ui-monospace, SFMono-Regular, Consolas, 'Liberation Mono', monospace;
  font-size: 11.5px;
}

.segment-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.segment-summary li {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-raised);
  color: var(--text-secondary);
  font-size: 11.5px;
}

.segment-summary strong {
  color: var(--text);
}

.kind-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.kind-chip {
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--text-muted);
  font-size: 11px;
}

.kind-chip--active {
  border-color: var(--border-strong);
  background: var(--bg-raised);
  color: var(--text);
}

.kind-chip strong {
  margin-left: 3px;
}

.zero {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--success);
  border-radius: 4px;
  background: var(--bg-raised);
  color: var(--success);
  line-height: 1.55;
}

.diff-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.group-count {
  margin-left: 6px;
  color: var(--text-muted);
  font-weight: 400;
}

.diff-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.diff-entry {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-raised);
}

.kind {
  align-self: start;
  padding: 1px 6px;
  border: 1px solid var(--border-strong);
  border-radius: 3px;
  color: var(--text-secondary);
  font-size: 10.5px;
  white-space: nowrap;
}

.kind--missing,
.kind--segmentMissing { border-color: var(--error); color: var(--error); }
.kind--added { border-color: var(--success); color: var(--success); }
.kind--typeChanged,
.kind--enumChanged,
.kind--defaultChanged,
.kind--rangeChanged,
.kind--dependencyChanged { border-color: var(--warning); color: var(--warning); }

.entry-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.entry-path {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  margin: 0;
}

.entry-key {
  color: var(--text);
  font-weight: 600;
}

.entry-scope,
.entry-source {
  margin: 0;
  color: var(--text-muted);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}

.entry-values {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 6px;
  margin: 0;
}

.entry-values dt {
  color: var(--text-muted);
  font-size: 11px;
}

.entry-values dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.empty {
  margin: 24px auto;
  color: var(--text-muted);
}

.selectable {
  user-select: text;
}
</style>
