<script setup lang="ts">
/**
 * 片段附件编辑器（Issue #4）：片段类型选择 + 第三方对象扩展。
 *
 * 只通过 `ctx.commands` 写文档：`clip.setClipType` / `extension.*`，一次提交一条撤销。
 * 未知 id / 作用域不符的条目原样展示（只读 + 显式移除按钮），打开 / 保存不删除任何键。
 * 值控件按目录 `FieldEntry.type` 选择；struct / event_record 退化为 JSON 文本（仍可撤销）。
 */
import { computed, ref } from 'vue'
import type { ClipRegistrationCatalog } from '../../../core/schema/types.ts'
import type { JsonObject, JsonValue, ObjectKeyframe } from '../../../core/doc/types.ts'
import { isJsonObject } from '../../../core/doc/json.ts'
import { CATALOG_SERVICE, DOCUMENT_SERVICE } from '../../../workbench/api/tokens.ts'
import { usePanelContext } from '../../../workbench/host/panelContext.ts'
import { usePanelRevision } from '../usePanelRevision.ts'
import { enumerateRawClips, parseClipPath } from '../../core.timeline/eventMarkers.ts'
import {
  attachmentViewOf,
  type ClipAttachmentView,
  type ClipExtensionEntry,
  type ClipExtensionRow,
} from '../../../features/effects/clipExtensions.ts'

const props = defineProps<{
  clipKey: string
  trackType: string
  /** 片段内局部播放头（秒）。 */
  playhead: number
}>()

const ctx = usePanelContext()
const documentService = ctx.services.get(DOCUMENT_SERVICE)
const catalog = ctx.services.get(CATALOG_SERVICE)
const revision = usePanelRevision(ctx)

const error = ref('')

/**
 * 按会话内稳定 `clipKey` 取原始片段。
 *
 * `clipKey` 是 `ClipRegistry` 键（`c<N>`），不是结构位置。已有惯例（见行为记录页）：
 * `enumerateRawClips()` 与 `DocumentService.clips()` 按同一文档顺序枚举存活片段，
 * 按顺序一一配对取原始路径——不按可能重复的运行时 `clip.id` 猜，也不从 key 解析位置。
 * 移动 / 撤销后两边顺序一起变，配对的仍是同一片段。
 */
const rawClip = computed<JsonObject | null>(() => {
  void revision.value
  if (documentService === undefined) {
    return null
  }
  const root = documentService.root()
  if (root === null) {
    return null
  }
  const raw = enumerateRawClips(root)
  const clips = documentService.clips()
  const index = clips.findIndex((item) => item.clipKey === props.clipKey)
  if (index < 0 || raw.length !== clips.length) {
    return null
  }
  const location = parseClipPath(raw[index].path)
  if (location === null) {
    return null
  }
  if (location.inline) {
    const timeline = root.timeline
    const track = isJsonObject(timeline) && Array.isArray(timeline.tracks)
      ? timeline.tracks[location.trackIndex]
      : undefined
    const clip = isJsonObject(track) && Array.isArray(track.clips)
      ? track.clips[location.clipIndex]
      : undefined
    return isJsonObject(clip) ? clip : null
  }
  const clip = Array.isArray(root.clips) ? root.clips[location.clipIndex] : undefined
  return isJsonObject(clip) ? clip : null
})

const EMPTY_VIEW: ClipAttachmentView = { clipTypeOptions: [], addable: [], entries: [] }

const view = computed<ClipAttachmentView>(() => {
  void revision.value
  const found = rawClip.value
  if (found === null || catalog === undefined) {
    return EMPTY_VIEW
  }
  return attachmentViewOf(found, props.trackType, catalog)
})

const issues = computed(() => {
  void revision.value
  if (documentService === undefined) {
    return []
  }
  return documentService.localIssues().filter((issue) => issue.clipKey === props.clipKey
    && (issue.jsonPath.includes('clip_type') || issue.jsonPath.includes('.extensions')))
})

function feedback(outcome: { ok: boolean; error?: string }): void {
  error.value = outcome.ok ? '' : (outcome.error ?? '命令被拒绝。')
}

function setClipType(value: string): void {
  feedback(ctx.commands.commit({
    kind: 'clip.setClipType',
    clipKey: props.clipKey,
    clipType: value.length === 0 ? null : value,
  }))
}

function addExtension(event: Event): void {
  const select = event.target as HTMLSelectElement
  const id = select.value
  select.value = ''
  if (id.length === 0) {
    return
  }
  feedback(ctx.commands.commit({ kind: 'extension.add', clipKey: props.clipKey, extensionId: id }))
}

function removeExtension(entry: ClipExtensionEntry): void {
  feedback(ctx.commands.commit({
    kind: 'extension.removeExtension',
    clipKey: props.clipKey,
    extensionId: entry.id,
  }))
}

function displayValue(row: ClipExtensionRow): JsonValue | undefined {
  if (row.hasValue) {
    return row.value
  }
  return row.hasDefault ? row.defaultValue : undefined
}

function textValue(row: ClipExtensionRow): string {
  const value = displayValue(row)
  if (value === undefined) {
    return ''
  }
  if (typeof value === 'object' && value !== null) {
    return JSON.stringify(value)
  }
  return String(value)
}

function seedValue(row: ClipExtensionRow): JsonValue {
  const value = displayValue(row)
  if (value !== undefined) {
    return value
  }
  switch (row.type) {
    case 'bool':
      return false
    case 'float':
    case 'int':
    case 'nullable_float':
      return 0
    case 'enum':
      return row.enumValues?.[0] ?? ''
    case 'struct':
      return {}
    case 'event_record':
      return []
    default:
      return ''
  }
}

/** 文本控件 → JSON 值；非法输入返回错误文本，不写文档。 */
function parseValue(row: ClipExtensionRow, text: string, kind: 'text' | 'number' | 'json'): { ok: true; value: JsonValue } | { ok: false; error: string } {
  if (row.type === 'nullable_float' && text.trim().length === 0) {
    return { ok: true, value: null }
  }
  if (kind === 'json' || row.type === 'struct' || row.type === 'event_record') {
    try {
      return { ok: true, value: JSON.parse(text) as JsonValue }
    } catch {
      return { ok: false, error: 'JSON 不合法' }
    }
  }
  if (row.type === 'float' || row.type === 'int' || row.type === 'nullable_float') {
    const parsed = Number(text)
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: '需要数字' }
    }
    return { ok: true, value: parsed }
  }
  if (row.type === 'bool') {
    return { ok: true, value: text === 'true' }
  }
  return { ok: true, value: text }
}

function commitValue(entry: ClipExtensionEntry, row: ClipExtensionRow, rawText: string): void {
  const parsed = parseValue(row, rawText, 'text')
  if (!parsed.ok) {
    error.value = `${row.label}: ${parsed.error}`
    return
  }
  feedback(ctx.commands.commit({
    kind: 'extension.setValue',
    clipKey: props.clipKey,
    extensionId: entry.id,
    path: row.path,
    value: parsed.value,
  }))
}

function onInput(entry: ClipExtensionEntry, row: ClipExtensionRow, event: Event): void {
  commitValue(entry, row, (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value)
}

function removeField(entry: ClipExtensionEntry, row: ClipExtensionRow): void {
  feedback(ctx.commands.commit({
    kind: 'extension.remove',
    clipKey: props.clipKey,
    extensionId: entry.id,
    path: row.path,
  }))
}

function addKeyframe(entry: ClipExtensionEntry, row: ClipExtensionRow): void {
  const time = Number(props.playhead.toFixed(6))
  if (!Number.isFinite(time) || time < 0) {
    error.value = '播放头不在片段内（需要非负局部秒）'
    return
  }
  feedback(ctx.commands.commit({
    kind: 'extension.addKeyframe',
    clipKey: props.clipKey,
    extensionId: entry.id,
    path: row.path,
    time,
    value: seedValue(row),
  }))
}

function setKeyframeValue(
  entry: ClipExtensionEntry,
  row: ClipExtensionRow,
  index: number,
  event: Event,
): void {
  const target = row.keyframes[index]
  if (target === undefined) {
    return
  }
  const parsed = parseValue(row, (event.target as HTMLInputElement).value, 'text')
  if (!parsed.ok) {
    error.value = `${row.label}: ${parsed.error}`
    return
  }
  const keyframes: ObjectKeyframe[] = row.keyframes.map((frame, current) => (
    current === index ? { time: frame.time, value: parsed.value } : frame
  ))
  feedback(ctx.commands.commit({
    kind: 'extension.setKeyframes',
    clipKey: props.clipKey,
    extensionId: entry.id,
    path: row.path,
    keyframes,
  }))
}

function removeKeyframe(entry: ClipExtensionEntry, row: ClipExtensionRow, index: number): void {
  const target = row.keyframes[index]
  if (target === undefined) {
    return
  }
  feedback(ctx.commands.commit({
    kind: 'extension.removeKeyframe',
    clipKey: props.clipKey,
    extensionId: entry.id,
    path: row.path,
    time: target.time,
  }))
}

function scopeNote(registration: ClipRegistrationCatalog): string {
  return registration.clipType === null || registration.clipType === undefined
    ? '普通片段'
    : `片段类型 ${registration.clipType}`
}
</script>

<template>
  <section v-if="view.clipTypeOptions.length > 0 || view.entries.length > 0" class="clip-ext" aria-label="片段扩展">
    <header class="clip-ext__header">
      <span class="clip-ext__title">片段类型 / 扩展</span>
      <select
        class="clip-ext__select"
        :value="view.clipType ?? ''"
        title="选择已注册片段类型；选择后 extensions.<clip_type> 是该类型自己的对象载荷"
        @change="setClipType(($event.target as HTMLSelectElement).value)"
      >
        <option value="">普通片段（无 clip_type）</option>
        <option
          v-for="type in view.clipTypeOptions"
          :key="type.id"
          :value="type.id"
        >{{ type.id }}</option>
        <option v-if="view.clipType !== undefined && !view.clipTypeOptions.some(type => type.id === view.clipType)" :value="view.clipType" disabled>
          未注册: {{ view.clipType }}
        </option>
      </select>
    </header>

    <p v-if="error" class="clip-ext__error" role="alert">{{ error }}</p>

    <ul v-if="issues.length > 0" class="clip-ext__issues">
      <li v-for="(issue, index) in issues" :key="`${issue.code}-${index}`">{{ issue.message }}</li>
    </ul>

    <div class="clip-ext__add">
      <select class="clip-ext__select" value="" @change="addExtension">
        <option value="">添加扩展…</option>
        <option v-for="registration in view.addable" :key="registration.id" :value="registration.id">
          {{ registration.id }} · {{ scopeNote(registration) }}
        </option>
      </select>
    </div>

    <section
      v-for="entry in view.entries"
      :key="entry.id"
      class="clip-ext__entry"
      :class="`clip-ext__entry--${entry.status}`"
    >
      <header class="clip-ext__entry-header">
        <span class="clip-ext__entry-id">{{ entry.id }}</span>
        <span class="clip-ext__scope">{{ entry.scopeText }}</span>
        <button
          v-if="entry.present"
          type="button"
          class="clip-ext__button"
          title="移除该扩展键（只删这一个键）"
          @click="removeExtension(entry)"
        >
          移除
        </button>
      </header>

      <p v-if="entry.status === 'unknown' || entry.status === 'scope_mismatch' || entry.status === 'type_not_extension'" class="clip-ext__warn">
        诊断：{{ entry.scopeText }}。值只读显示，不因打开 / 保存消失。
      </p>

      <div
        v-for="row in entry.rows"
        :key="row.path"
        class="clip-ext__row"
        :class="{ 'clip-ext__row--unknown': row.unknown, 'clip-ext__row--required': row.required && !row.hasValue && !row.hasDefault }"
      >
        <label class="clip-ext__label" :title="row.path">
          {{ row.label }}
          <span class="clip-ext__meta">{{ row.type }}{{ row.unit ? ` · ${row.unit}` : '' }}{{ row.section ? ` · ${row.section}` : '' }}</span>
        </label>

        <div class="clip-ext__control">
          <select
            v-if="row.type === 'bool' && !row.unknown"
            class="clip-ext__input"
            :value="String(displayValue(row) ?? false)"
            :disabled="entry.status !== 'extension' && entry.status !== 'clip_type'"
            @change="onInput(entry, row, $event)"
          >
            <option value="false">false</option>
            <option value="true">true</option>
          </select>
          <select
            v-else-if="row.type === 'enum' && !row.unknown"
            class="clip-ext__input"
            :value="String(displayValue(row) ?? '')"
            :disabled="entry.status !== 'extension' && entry.status !== 'clip_type'"
            @change="onInput(entry, row, $event)"
          >
            <option v-if="!row.hasValue" value="" disabled>（未设置）</option>
            <option v-for="value in row.enumValues ?? []" :key="value" :value="value">{{ value }}</option>
          </select>
          <textarea
            v-else-if="(row.type === 'struct' || row.type === 'event_record') && !row.unknown"
            class="clip-ext__input clip-ext__input--json"
            rows="2"
            :value="textValue(row)"
            :disabled="entry.status !== 'extension' && entry.status !== 'clip_type'"
            @change="onInput(entry, row, $event)"
          ></textarea>
          <input
            v-else
            class="clip-ext__input"
            :value="textValue(row)"
            :readonly="row.unknown || (entry.status !== 'extension' && entry.status !== 'clip_type')"
            :placeholder="row.hasDefault ? String(row.defaultValue ?? '') : '（未设置）'"
            @change="onInput(entry, row, $event)"
          >
        </div>

        <div class="clip-ext__frames">
          <span class="clip-ext__frame-count">{{ row.keyframes.length }} 帧</span>
          <button
            type="button"
            class="clip-ext__button"
            :disabled="entry.status !== 'extension' && entry.status !== 'clip_type'"
            :title="`在片内 t=${playhead.toFixed(3)}s 建帧`"
            @click="addKeyframe(entry, row)"
          >建帧</button>
          <button
            type="button"
            class="clip-ext__button"
            :disabled="entry.status !== 'extension' && entry.status !== 'clip_type'"
            title="删除该属性（不删扩展键）"
            @click="removeField(entry, row)"
          >清除</button>
        </div>

        <ul v-if="row.keyframes.length > 0" class="clip-ext__keyframes">
          <li v-for="(frame, index) in row.keyframes" :key="`${row.path}-${frame.time}`">
            <span class="clip-ext__frame-time">t={{ frame.time }}</span>
            <input
              class="clip-ext__input"
              :value="typeof frame.value === 'object' && frame.value !== null ? JSON.stringify(frame.value) : String(frame.value ?? '')"
              :disabled="entry.status !== 'extension' && entry.status !== 'clip_type'"
              @change="setKeyframeValue(entry, row, index, $event)"
            >
            <button
              type="button"
              class="clip-ext__button"
              :disabled="entry.status !== 'extension' && entry.status !== 'clip_type'"
              @click="removeKeyframe(entry, row, index)"
            >删帧</button>
          </li>
        </ul>
      </div>

      <p v-if="entry.rows.length === 0" class="clip-ext__empty">
        该扩展没有声明对象；键存在即启用（{{ (entry.registration?.objects ?? []).length }} 个声明）。
      </p>
    </section>
  </section>
</template>

<style scoped>
.clip-ext { display: flex; flex-direction: column; gap: 8px; padding: 8px 12px 12px; border-bottom: 1px solid var(--color-border, #2b2b2b); }
.clip-ext__header { display: flex; align-items: center; gap: 8px; }
.clip-ext__title { font-weight: 600; }
.clip-ext__select { flex: 1; min-width: 0; }
.clip-ext__error { color: var(--color-danger, #e06c75); margin: 0; }
.clip-ext__issues { margin: 0; padding-left: 18px; color: var(--color-warning, #d19a66); font-size: 12px; }
.clip-ext__entry { display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--color-border, #2b2b2b); border-radius: 4px; padding: 6px 8px; }
.clip-ext__entry--unknown, .clip-ext__entry--scope_mismatch, .clip-ext__entry--type_not_extension { border-color: var(--color-warning, #d19a66); }
.clip-ext__entry-header { display: flex; align-items: center; gap: 8px; }
.clip-ext__entry-id { font-family: monospace; font-weight: 600; }
.clip-ext__scope { color: var(--color-muted, #888); font-size: 12px; flex: 1; }
.clip-ext__warn { margin: 0; color: var(--color-warning, #d19a66); font-size: 12px; }
.clip-ext__row { display: grid; grid-template-columns: minmax(90px, 1fr) minmax(110px, 1.4fr) auto; gap: 6px; align-items: center; }
.clip-ext__row--unknown { opacity: 0.85; }
.clip-ext__row--required .clip-ext__label { color: var(--color-warning, #d19a66); }
.clip-ext__label { display: flex; flex-direction: column; font-size: 12px; }
.clip-ext__meta { color: var(--color-muted, #888); font-size: 11px; }
.clip-ext__input { min-width: 0; width: 100%; }
.clip-ext__input--json { font-family: monospace; font-size: 11px; }
.clip-ext__frames { display: flex; align-items: center; gap: 4px; }
.clip-ext__frame-count { font-size: 11px; color: var(--color-muted, #888); white-space: nowrap; }
.clip-ext__keyframes { grid-column: 1 / -1; margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
.clip-ext__keyframes li { display: flex; gap: 4px; align-items: center; }
.clip-ext__frame-time { font-size: 11px; font-family: monospace; white-space: nowrap; }
.clip-ext__button { font-size: 11px; }
.clip-ext__empty { margin: 0; font-size: 12px; color: var(--color-muted, #888); }
</style>
