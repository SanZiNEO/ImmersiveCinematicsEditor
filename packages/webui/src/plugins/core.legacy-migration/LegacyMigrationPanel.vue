<script setup lang="ts">
/**
 * 旧版（脚本 version 3 / 0.3.5）脚本转换面板。
 *
 * 只做展示与选择：解析/转换走 `features/migration/legacyV3`，扫描/备份/写回走
 * Electron 的 `legacy:scan` / `legacy:convert`。备份目录由主进程返回，面板不拼路径。
 */
import { computed, onMounted, ref } from 'vue'
import { convertLegacyV3, isLegacyV3Candidate } from '../../features/migration/legacyV3.ts'
import type { JsonObject } from '../../core/doc/types.ts'
import { GRAPH_SERVICE, HOST_SERVICE } from '../../workbench/api/tokens.ts'
import { useI18n, useServices } from '../../workbench/shell/useWorkbench.ts'

const emit = defineEmits<{ close: [] }>()
const services = useServices()
const i18n = useI18n()
const host = services.require(HOST_SERVICE)
const graph = services.require(GRAPH_SERVICE)

type RowStatus = 'convertible' | 'rejected' | 'converted' | 'failed'

interface Row {
  path: string
  status: RowStatus
  changes: string[]
  errors: string[]
  text?: string
}

const loading = ref(false)
const scanError = ref<string | null>(null)
const backupRoot = ref<string | null>(null)
const rows = ref<Row[]>([])
const selected = ref<Set<string>>(new Set())
const converting = ref(false)
const convertErrors = ref<Array<{ path: string; error: string }>>([])
const converted = ref<string[]>([])

const convertible = computed(() => rows.value.filter((row) => row.status === 'convertible'))
const selectedCount = computed(() => convertible.value.filter((row) => selected.value.has(row.path)).length)
const canConvert = computed(() => !loading.value && !converting.value && selectedCount.value > 0)

function toggle(path: string): void {
  const next = new Set(selected.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  selected.value = next
}

function toggleAll(): void {
  selected.value = selectedCount.value === convertible.value.length
    ? new Set()
    : new Set(convertible.value.map((row) => row.path))
}

async function scan(): Promise<void> {
  const port = host.legacy
  if (port === undefined) {
    scanError.value = i18n.t('legacy.unavailable')
    return
  }
  loading.value = true
  scanError.value = null
  convertErrors.value = []
  converted.value = []
  try {
    const result = await port.scan()
    backupRoot.value = result.backupRoot
    const next: Row[] = []
    for (const file of result.files) {
      let parsed: unknown
      try {
        parsed = JSON.parse(file.text) as unknown
      } catch (error) {
        next.push({
          path: file.path,
          status: 'rejected',
          changes: [],
          errors: [`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`],
        })
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const doc = parsed as JsonObject
      if (!isLegacyV3Candidate(doc)) continue
      const conversion = convertLegacyV3(doc)
      next.push({
        path: file.path,
        status: conversion.ok ? 'convertible' : 'rejected',
        changes: conversion.changes,
        errors: conversion.errors,
        ...(conversion.ok && conversion.doc !== null
          ? { text: `${JSON.stringify(conversion.doc, null, 2)}\n` }
          : {}),
      })
    }
    rows.value = next
    selected.value = new Set(next.filter((row) => row.status === 'convertible').map((row) => row.path))
  } catch (error) {
    scanError.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
}

async function convert(): Promise<void> {
  const port = host.legacy
  if (port === undefined) return
  const items = rows.value
    .filter((row) => row.status === 'convertible' && selected.value.has(row.path) && row.text !== undefined)
    .map((row) => ({ path: row.path, text: row.text as string }))
  if (items.length === 0) return
  converting.value = true
  convertErrors.value = []
  converted.value = []
  try {
    const result = await port.convert(items)
    backupRoot.value = result.backupRoot
    convertErrors.value = result.errors
    converted.value = result.converted
    const done = new Set(result.converted)
    rows.value = rows.value.map((row) => {
      if (done.has(row.path)) return { ...row, status: 'converted' }
      if (result.errors.some((error) => error.path === row.path)) return { ...row, status: 'failed' }
      return row
    })
    if (result.converted.length > 0) {
      graph.invalidate('workspace')
      await graph.refresh().catch(() => undefined)
    }
    selected.value = new Set()
  } catch (error) {
    convertErrors.value = [{ path: '', error: error instanceof Error ? error.message : String(error) }]
  } finally {
    converting.value = false
  }
}

onMounted(() => {
  void scan()
})
</script>

<template>
  <div class="legacy-backdrop" @pointerdown.self="emit('close')">
    <section class="legacy-panel" role="dialog" aria-modal="true" aria-label="旧版脚本转换">
      <header class="legacy-head">
        <div>
          <h2>旧版脚本转换</h2>
          <p class="legacy-sub">
            扫描当前工作区中 version 3 / 0.3.5 结构；转换前把原文件原样备份到
            <code>legacy-v3-backup</code>，不生成 .bak。
          </p>
        </div>
        <button type="button" class="legacy-close" aria-label="关闭" @click="emit('close')">×</button>
      </header>

      <div class="legacy-actions">
        <button type="button" class="legacy-button" :disabled="loading || converting" @click="scan">
          重新扫描
        </button>
        <button type="button" class="legacy-button" :disabled="convertible.length === 0" @click="toggleAll">
          {{ selectedCount === convertible.length ? '取消全选' : '全选可转换' }}
        </button>
        <button type="button" class="legacy-button legacy-button--primary" :disabled="!canConvert" @click="convert">
          {{ converting ? '转换中…' : `转换所选（${selectedCount}）` }}
        </button>
        <span v-if="backupRoot !== null" class="legacy-backup">备份：<code>{{ backupRoot }}</code></span>
      </div>

      <p v-if="scanError !== null" class="legacy-error" role="alert">{{ scanError }}</p>
      <p v-else-if="loading" class="legacy-muted">正在扫描脚本…</p>
      <p v-else-if="rows.length === 0" class="legacy-muted">当前工作区没有可识别的旧版脚本。</p>

      <div v-else class="legacy-list">
        <article
          v-for="row in rows"
          :key="row.path"
          class="legacy-row"
          :class="`is-${row.status}`"
        >
          <label class="legacy-row-head">
            <input
              v-if="row.status === 'convertible'"
              type="checkbox"
              :checked="selected.has(row.path)"
              @change="toggle(row.path)"
            >
            <code class="legacy-path">{{ row.path }}</code>
            <span class="legacy-status">{{
              row.status === 'convertible' ? '可转换'
                : row.status === 'converted' ? '已转换'
                  : row.status === 'failed' ? '写入失败' : '需人工处理'
            }}</span>
          </label>
          <ul v-if="row.changes.length > 0" class="legacy-changes">
            <li v-for="change in row.changes" :key="change">{{ change }}</li>
          </ul>
          <ul v-if="row.errors.length > 0" class="legacy-errors">
            <li v-for="error in row.errors" :key="error">{{ error }}</li>
          </ul>
        </article>
      </div>

      <ul v-if="convertErrors.length > 0" class="legacy-errors legacy-errors--global">
        <li v-for="error in convertErrors" :key="`${error.path}:${error.error}`">
          <code>{{ error.path }}</code>：{{ error.error }}
        </li>
      </ul>
      <p v-if="converted.length > 0" class="legacy-success">
        已转换 {{ converted.length }} 个脚本；原文件已备份，脚本图已刷新。
      </p>
    </section>
  </div>
</template>

<style scoped>
.legacy-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgb(0 0 0 / 0.55);
  padding: 32px;
}
.legacy-panel {
  width: min(920px, 100%);
  max-height: min(760px, 100%);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px;
  background: var(--bg-panel);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  box-shadow: 0 24px 64px rgb(0 0 0 / 0.45);
  overflow: hidden;
}
.legacy-head { display: flex; justify-content: space-between; gap: 16px; }
.legacy-head h2 { margin: 0 0 4px; font-size: 16px; }
.legacy-sub { margin: 0; color: var(--text-muted); font-size: 12px; line-height: 1.5; }
.legacy-close { border: 0; background: transparent; color: var(--text); font-size: 20px; cursor: pointer; }
.legacy-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.legacy-button {
  padding: 6px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: var(--bg-raised);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.legacy-button:disabled { opacity: 0.5; cursor: default; }
.legacy-button--primary { background: var(--accent); border-color: var(--accent); color: var(--bg-app); }
.legacy-backup { color: var(--text-muted); font-size: 11px; word-break: break-all; }
.legacy-list { display: flex; flex-direction: column; gap: 8px; overflow: auto; padding-right: 4px; }
.legacy-row { border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; background: var(--bg-app); }
.legacy-row.is-converted { border-color: var(--success); }
.legacy-row.is-rejected, .legacy-row.is-failed { border-color: var(--danger, #d45); }
.legacy-row-head { display: flex; align-items: center; gap: 8px; }
.legacy-path { flex: 1; font-size: 12px; word-break: break-all; }
.legacy-status { font-size: 11px; color: var(--text-muted); white-space: nowrap; }
.legacy-changes, .legacy-errors { margin: 6px 0 0; padding-left: 18px; font-size: 11px; line-height: 1.5; }
.legacy-changes { color: var(--text-muted); }
.legacy-errors { color: var(--danger, #d45); }
.legacy-errors--global { max-height: 120px; overflow: auto; }
.legacy-muted { color: var(--text-muted); font-size: 12px; }
.legacy-error { color: var(--danger, #d45); font-size: 12px; }
.legacy-success { margin: 0; color: var(--success); font-size: 12px; }
</style>
