<script setup lang="ts">
/**
 * 行为抽屉 · 事件页签（#3 EVENT 契约 / 11-13 MOD_EVENT）。
 *
 * 左列按「EVENT 命令 / EVENT 旧格式（只读）/ MOD_EVENT」与片段分组；右栏是唯一详情编辑器：
 * - EVENT 命令：`EventCommandDetail.vue`，只写 `objects.command` 字符串记录；
 * - EVENT 旧格式：`LegacyEventDetail.vue`，只读原始数据 + 保存门槛 + 手动迁移步骤；
 * - MOD_EVENT：`EventRecordDetail.vue`，字段白名单 / 缺省保持既有行为。
 *
 * 选择身份只用 `RecordRef`（片段 + 轨道 + 记录键），不用数组下标；本组件不写主选择，
 * 选中与「定位到片段」通过 emits 交给外壳。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { JsonObject } from '../../../../core/doc/types.ts'
import { usePanelContext } from '../../../../workbench/host/panelContext.ts'
import { DOCUMENT_SERVICE } from '../../../../workbench/api/tokens.ts'
import { usePanelRevision } from '../../usePanelRevision.ts'
import {
  describeEventRecord,
  type ClipEventContext,
  type EventRecordNode,
} from '../../../../features/behavior/events.ts'
import {
  recordRefKey,
  sameRecordRef,
  type RecordRef,
} from '../../../../features/behavior/shared.ts'
import { onFocus, takeFocus } from '../../../../features/behavior/focus.ts'
import { enumerateRawClips } from '../../../core.timeline/eventMarkers.ts'
import {
  buildAddCommandRecordCommand,
  collectEventList,
  describeCommandNode,
  describeLegacyNode,
  nextCommandRecordTime,
  readLegacyResidue,
  type LegacyResidue,
} from './eventList.ts'
import EventRecordDetail from './EventRecordDetail.vue'
import EventCommandDetail from './EventCommandDetail.vue'
import LegacyEventDetail from './LegacyEventDetail.vue'

const props = defineProps<{
  docRevision: number
  selected: RecordRef | null
}>()

const emits = defineEmits<{
  select: [ref: RecordRef]
  'open-clip': [clipKey: string]
}>()

const ctx = usePanelContext()
const revision = usePanelRevision(ctx)
const documentService = ctx.services.get(DOCUMENT_SERVICE)

const DEFAULT_CLIP_CTX: ClipEventContext = { clipStartTime: 0, duration: 0, infinite: false }

/** 消费发往行为抽屉的一次性定位请求（效果面板 / 片段属性「在行为页打开」）。 */
const focused = ref<RecordRef | null>(null)
let unsubscribeFocus: (() => void) | null = null

onMounted(() => {
  const pending = takeFocus('behavior-drawer')
  if (pending !== null) {
    focused.value = pending.target
  }
  unsubscribeFocus = onFocus((request) => {
    if (request.surface === 'behavior-drawer') {
      focused.value = request.target
    }
  })
})

onUnmounted(() => {
  unsubscribeFocus?.()
  unsubscribeFocus = null
})

const root = computed<JsonObject | null>(() => {
  void revision.value
  void props.docRevision
  return documentService?.root() ?? null
})

/**
 * 行为记录身份保留 JSON 路径；文档读取与命令改用注册表片段键。
 *
 * `enumerateRawClips()` 与文档读取按同一文档顺序枚举内联 / 独立片段，
 * `DocumentService.clips()` 也按同一存活片段顺序返回注册表键。这里按顺序一一配对，
 * 不按可能重复的运行时 id 猜测，也不会被非对象槽位改变原始路径下标。
 */
const registryKeys = computed<ReadonlyMap<string, string>>(() => {
  const currentRoot = root.value
  if (currentRoot === null || documentService === undefined) {
    return new Map()
  }
  const raw = enumerateRawClips(currentRoot)
  const clips = documentService.clips()
  if (raw.length !== clips.length) {
    return new Map()
  }
  return new Map(raw.map((clip, index) => [clip.path, clips[index].clipKey]))
})

function registryKeyOf(path: string): string {
  return registryKeys.value.get(path) ?? path
}

/** 片段显示名与播放上下文（起始 / 时长 / 无限），用于摘要全局时间换算。 */
interface ClipInfo {
  label: string
  ctx: ClipEventContext
}

const clipInfo = computed<ReadonlyMap<string, ClipInfo>>(() => {
  const map = new Map<string, ClipInfo>()
  const view = documentService?.view()
  if (view === undefined || view === null) {
    return map
  }
  for (const track of view.tracks) {
    for (const clip of track.clips) {
      map.set(clip.clipKey, {
        label: clip.label,
        ctx: {
          clipStartTime: clip.start,
          duration: clip.duration,
          infinite: clip.infinite,
        },
      })
    }
  }
  return map
})

function clipCtxOf(registryKey: string | null): ClipEventContext {
  if (registryKey === null) return DEFAULT_CLIP_CTX
  return clipInfo.value.get(registryKey)?.ctx ?? DEFAULT_CLIP_CTX
}

function objectsOf(registryKey: string): JsonObject | null {
  return documentService?.clipObjects(registryKey) ?? null
}

const rawClips = computed(() => enumerateRawClips(root.value))

const eventList = computed(() => collectEventList(root.value))

const tabError = ref('')
const tabNotice = ref('')

/** 一条列表条目：新命令 / 旧格式 / MOD_EVENT。 */
interface ListEntry {
  kind: 'command' | 'legacy' | 'mod'
  node: EventRecordNode
  staticCommand: boolean
}

interface ClipGroup {
  rawClipKey: string
  registryKey: string
  label: string
  ctx: ClipEventContext
  entries: ListEntry[]
  residue: LegacyResidue
  canAdd: boolean
}

interface TrackGroup {
  key: string
  title: string
  clips: ClipGroup[]
}

function entriesFor(rawClipKey: string): ListEntry[] {
  const commands = eventList.value.commands
    .filter((node) => node.clipKey === rawClipKey)
    .map<ListEntry>((node) => ({
      kind: 'command',
      node,
      staticCommand: node.static,
    }))
  const legacy = eventList.value.legacy
    .filter((node) => node.clipKey === rawClipKey)
    .map<ListEntry>((node) => ({ kind: 'legacy', node, staticCommand: false }))
  const mod = eventList.value.modEvents
    .filter((node) => node.clipKey === rawClipKey)
    .map<ListEntry>((node) => ({ kind: 'mod', node, staticCommand: false }))
  return [...commands, ...legacy, ...mod]
}

const trackGroups = computed<TrackGroup[]>(() => {
  const groups: TrackGroup[] = []
  const eventClips = rawClips.value.filter((clip) => clip.trackType === 'EVENT')

  if (eventClips.length > 0) {
    groups.push({
      key: 'EVENT:command',
      title: 'EVENT 命令事件（objects.command）',
      clips: eventClips.map((clip) => {
        const registryKey = registryKeyOf(clip.path)
        const info = clipInfo.value.get(registryKey)
        const residue = readLegacyResidue(objectsOf(registryKey))
        return {
          rawClipKey: clip.path,
          registryKey,
          label: info?.label ?? clip.path,
          ctx: info?.ctx ?? DEFAULT_CLIP_CTX,
          entries: entriesFor(clip.path).filter((entry) => entry.kind === 'command'),
          residue,
          canAdd: !hasLegacyResidue(residue),
        }
      }),
    })

    const legacyClips = eventClips
      .map((clip) => {
        const registryKey = registryKeyOf(clip.path)
        const info = clipInfo.value.get(registryKey)
        const residue = readLegacyResidue(objectsOf(registryKey))
        return {
          rawClipKey: clip.path,
          registryKey,
          label: info?.label ?? clip.path,
          ctx: info?.ctx ?? DEFAULT_CLIP_CTX,
          entries: entriesFor(clip.path).filter((entry) => entry.kind === 'legacy'),
          residue,
          canAdd: false,
        }
      })
      .filter((clip) => clip.entries.length > 0 || clip.residue.hasEvent || clip.residue.hasEventType)

    if (legacyClips.length > 0) {
      groups.push({
        key: 'EVENT:legacy',
        title: 'EVENT 旧格式（objects.event · 只读，阻止保存）',
        clips: legacyClips,
      })
    }
  }

  const modClips = rawClips.value
    .filter((clip) => clip.trackType === 'MOD_EVENT')
    .map((clip) => {
      const registryKey = registryKeyOf(clip.path)
      const info = clipInfo.value.get(registryKey)
      return {
        rawClipKey: clip.path,
        registryKey,
        label: info?.label ?? clip.path,
        ctx: info?.ctx ?? DEFAULT_CLIP_CTX,
        entries: entriesFor(clip.path).filter((entry) => entry.kind === 'mod'),
        residue: { hasEvent: false, hasEventType: false },
        canAdd: false,
      }
    })
    .filter((clip) => clip.entries.length > 0)

  if (modClips.length > 0) {
    groups.push({
      key: 'MOD_EVENT',
      title: 'MOD_EVENT 模组事件',
      clips: modClips,
    })
  }

  return groups
})

const activeRef = computed<RecordRef | null>(() => props.selected ?? focused.value)

const selectedEntry = computed<ListEntry | undefined>(() => {
  if (activeRef.value === null) return undefined
  for (const group of trackGroups.value) {
    for (const clip of group.clips) {
      for (const entry of clip.entries) {
        if (sameRecordRef(entry.node.ref, activeRef.value)) return entry
      }
    }
  }
  return undefined
})

const selectedRegistryKey = computed<string | null>(() => {
  if (selectedEntry.value === undefined) return null
  return registryKeyOf(selectedEntry.value.node.clipKey)
})

const selectedEntryKey = computed(() => (selectedEntry.value === undefined ? '' : entryKey(selectedEntry.value)))

const selectedCommandNode = computed<EventRecordNode | null>(() =>
  selectedEntry.value?.kind === 'command' ? selectedEntry.value.node : null)

const selectedLegacyNode = computed<EventRecordNode | null>(() =>
  selectedEntry.value?.kind === 'legacy' ? selectedEntry.value.node : null)

const selectedCommandSiblingCount = computed(() =>
  selectedCommandNode.value === null ? 1 : commandCountFor(selectedCommandNode.value.clipKey))

const selectedObjects = computed<JsonObject | null>(() => {
  if (selectedRegistryKey.value === null) return null
  return objectsOf(selectedRegistryKey.value)
})

/** 选中命令记录所属片段仍带旧 EVENT 键：整个片段只读，不暴露命令编辑。 */
const selectedCommandResidue = computed<LegacyResidue | null>(() => {
  const entry = selectedEntry.value
  if (entry === undefined || entry.kind !== 'command') return null
  // 直接读活文档：撤销 / 迁移后旧键消失时，编辑入口要立即恢复。
  void root.value
  const registryKey = selectedRegistryKey.value
  const residue = readLegacyResidue(registryKey === null ? null : objectsOf(registryKey))
  return hasLegacyResidue(residue) ? residue : null
})

/** MOD_EVENT 详情只换命令 / 文档读取键；`ref` 仍是行为模型的原始路径身份。 */
const selectedDetailNode = computed<EventRecordNode | undefined>(() => {
  const entry = selectedEntry.value
  if (entry === undefined || entry.kind !== 'mod' || selectedRegistryKey.value === null) {
    return undefined
  }
  return { ...entry.node, clipKey: selectedRegistryKey.value }
})

/** MOD_EVENT 同对象记录数（唯一记录不能删）。 */
const selectedModSiblingCount = computed(() => {
  const entry = selectedEntry.value
  if (entry === undefined) return 1
  return eventList.value.modEvents.filter((node) => node.clipKey === entry.node.clipKey).length
})

/** 命令详情复制 / 改时间后切到新记录。 */
function onSelectCommandTime(time: number): void {
  const entry = selectedEntry.value
  if (entry === undefined) return
  selectCommandTime(entry.node.clipKey, time)
}

function commandCountFor(rawClipKey: string): number {
  return eventList.value.commands.filter((node) => node.clipKey === rawClipKey).length
}

function hasLegacyResidue(residue: LegacyResidue): boolean {
  return residue.hasEvent || residue.hasEventType
}

function legacyKeyLabels(residue: LegacyResidue): string {
  const keys: string[] = []
  if (residue.hasEvent) keys.push('objects.event')
  if (residue.hasEventType) keys.push('objects.event_type')
  return keys.join('、')
}

function entrySummary(entry: ListEntry): string {
  if (entry.kind === 'command') return describeCommandNode(entry.node, entry.staticCommand)
  if (entry.kind === 'legacy') return describeLegacyNode(entry.node)
  const info = clipInfo.value.get(registryKeyOf(entry.node.clipKey))
  return describeEventRecord(entry.node, info?.ctx)
}

function entryKey(entry: ListEntry): string {
  return recordRefKey(entry.node.ref)
}

function entryProblemCount(entry: ListEntry): number {
  return entry.node.problems.length
}

function isActive(entry: ListEntry): boolean {
  return activeRef.value !== null && sameRecordRef(entry.node.ref, activeRef.value)
}

function selectEntry(entry: ListEntry): void {
  focused.value = entry.node.ref
  emits('select', entry.node.ref)
}

function openClip(clipKey: string): void {
  emits('open-clip', clipKey)
}

/** 新增一条空串占位命令；静态对象会先把原静态值落成 t=0 帧，避免丢原值。 */
function addCommandRecord(clip: ClipGroup): void {
  const objects = objectsOf(clip.registryKey)
  if (objects === null) {
    tabError.value = '片段已不存在（可能已被删除或撤销）'
    return
  }
  const time = nextCommandRecordTime(objects, clip.ctx.duration, clip.ctx.infinite)
  const edit = buildAddCommandRecordCommand({
    clipKey: clip.registryKey,
    objects,
    time,
    command: '',
  })
  if (!edit.ok) {
    tabError.value = edit.message
    return
  }
  const outcome = ctx.commands.commit(edit.command)
  if (!outcome.ok) {
    tabError.value = outcome.error ?? '写入被拒绝'
    return
  }
  tabError.value = ''
  tabNotice.value = `已在 t=${time} 新增空串占位命令记录；请在右侧填写命令。`
  const next = collectEventList(documentService?.root() ?? null)
  const node = next.commands.find((item) =>
    item.clipKey === clip.rawClipKey && Math.abs(item.time - time) <= 1e-6)
  if (node !== undefined) emits('select', node.ref)
}

/** 复制 / 改时间后按时间找回新记录身份。 */
function selectCommandTime(rawClipKey: string, time: number): void {
  const next = collectEventList(documentService?.root() ?? null)
  const node = next.commands.find((item) =>
    item.clipKey === rawClipKey && Math.abs(item.time - time) <= 1e-6)
  if (node !== undefined) emits('select', node.ref)
}
</script>

<template>
  <section class="events-tab" aria-label="事件记录">
    <p v-if="root === null" class="events-tab__empty">未加载文档。</p>
    <p v-else-if="trackGroups.length === 0" class="events-tab__empty">
      当前脚本没有 EVENT / MOD_EVENT 片段。事件记录挂在片段对象上；本页只编辑已有片段。
    </p>

    <template v-else>
      <p v-if="tabError !== ''" class="events-tab__error" role="alert">{{ tabError }}</p>
      <p v-else-if="tabNotice !== ''" class="events-tab__notice" role="status">{{ tabNotice }}</p>

      <div class="events-tab__layout">
        <aside class="events-tab__list" role="listbox" aria-label="事件记录列表">
          <section v-for="group in trackGroups" :key="group.key" class="events-tab__track">
            <header class="events-tab__track-title">
              {{ group.title }}
              <span class="events-tab__track-count">
                {{ group.clips.reduce((sum, clip) => sum + clip.entries.length, 0) }} 条
              </span>
            </header>
            <div v-for="clip in group.clips" :key="`${group.key}:${clip.rawClipKey}`" class="events-tab__clip">
              <header class="events-tab__clip-head">
                <span class="events-tab__clip-label">{{ clip.label }}</span>
                <button
                  type="button"
                  class="events-tab__locate"
                  :title="`定位到片段 ${clip.label}`"
                  @click="openClip(clip.registryKey)"
                >
                  定位到片段
                </button>
                <button
                  v-if="clip.canAdd"
                  type="button"
                  class="events-tab__add"
                  title="在 objects.command 新增一条空串占位记录"
                  @click="addCommandRecord(clip)"
                >
                  新增命令记录
                </button>
              </header>

              <p
                v-if="clip.residue.hasEvent || clip.residue.hasEventType"
                class="events-tab__residue"
                role="alert"
              >
                检测到旧 EVENT 键：{{ legacyKeyLabels(clip.residue) }}。新模组拒绝这些路径；
                保存 / 导出会被 L34 拦截，需在原始 JSON 清理后重新打开。合法 MOD_EVENT 保留。
              </p>

              <p v-if="clip.entries.length === 0" class="events-tab__clip-empty">
                {{ clip.canAdd ? '（无命令记录；可新增）' : '（无记录）' }}
              </p>

              <button
                v-for="entry in clip.entries"
                :key="entryKey(entry)"
                type="button"
                role="option"
                class="events-tab__item"
                :class="{
                  'events-tab__item--active': isActive(entry),
                  'events-tab__item--legacy': entry.kind === 'legacy',
                }"
                :aria-selected="isActive(entry)"
                @click="selectEntry(entry)"
              >
                <span class="events-tab__item-time">
                  t={{ Number.isFinite(entry.node.time) ? entry.node.time.toFixed(3) : '—' }}
                </span>
                <span class="events-tab__item-summary">{{ entrySummary(entry) }}</span>
                <span v-if="entryProblemCount(entry) > 0" class="events-tab__item-badge">
                  {{ entryProblemCount(entry) }} 个问题
                </span>
              </button>
            </div>
          </section>
        </aside>

        <div class="events-tab__detail">
          <EventCommandDetail
            v-if="selectedCommandNode !== null && selectedRegistryKey !== null && selectedCommandResidue === null"
            :key="selectedEntryKey"
            :node="selectedCommandNode"
            :clip-key="selectedRegistryKey"
            :objects="selectedObjects"
            :clip-ctx="clipCtxOf(selectedRegistryKey)"
            :sibling-count="selectedCommandSiblingCount"
            @select-time="onSelectCommandTime"
          />
          <section
            v-else-if="selectedCommandNode !== null && selectedCommandResidue !== null"
            class="events-tab__legacy-command"
            aria-label="旧 EVENT 片段命令记录（只读）"
          >
            <p class="events-tab__residue" role="alert">
              该片段仍含旧 EVENT 键：{{ legacyKeyLabels(selectedCommandResidue) }}。旧片段只读，
              L34 会拦截保存 / 导出；请在原始 JSON 按迁移步骤清理后重新打开，不在此页编辑。
            </p>
            <p class="events-tab__clip-empty">
              所选命令记录（只读）t={{ Number.isFinite(selectedCommandNode.time) ? selectedCommandNode.time.toFixed(3) : '—' }}：
              <code>{{ selectedCommandNode.command === null ? '—' : selectedCommandNode.command.length === 0 ? '空串占位' : selectedCommandNode.command }}</code>
            </p>
          </section>
          <LegacyEventDetail
            v-else-if="selectedLegacyNode !== null"
            :key="selectedEntryKey"
            :node="selectedLegacyNode"
            :clip-ctx="clipCtxOf(selectedRegistryKey)"
          />
          <EventRecordDetail
            v-else-if="selectedDetailNode !== undefined"
            :key="selectedEntryKey"
            :node="selectedDetailNode"
            :objects="selectedObjects"
            :clip-ctx="clipCtxOf(selectedRegistryKey)"
            :sibling-count="selectedModSiblingCount"
          />
          <p v-else class="events-tab__empty">请选择左侧一条事件记录。</p>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.events-tab {
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: 100%;
  padding: 8px 10px 12px;
  background: var(--bg-app);
  color: var(--text);
  font-size: 12px;
}

.events-tab__empty {
  margin: 0;
  color: var(--text-muted);
}

.events-tab__error {
  margin: 0;
  padding: 4px 6px;
  border: 1px solid var(--error);
  border-radius: 3px;
  background: var(--error-bg);
  color: var(--error);
}

.events-tab__notice {
  margin: 0;
  color: var(--text-secondary);
}

.events-tab__legacy-command {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
}

.events-tab__layout {
  display: grid;
  grid-template-columns: minmax(220px, 42%) minmax(260px, 1fr);
  gap: 10px;
  min-height: 0;
  flex: 1;
}

.events-tab__list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: auto;
  min-height: 0;
}

.events-tab__track {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.events-tab__track-title {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  color: var(--text-secondary);
  font-weight: 600;
}

.events-tab__track-count {
  color: var(--text-muted);
  font-weight: 400;
}

.events-tab__clip {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-left: 8px;
}

.events-tab__clip-head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.events-tab__clip-label {
  color: var(--text-secondary);
  font-size: 11px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.events-tab__locate,
.events-tab__add {
  padding: 1px 6px;
  border: 1px solid var(--border-strong);
  border-radius: 3px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 10px;
  cursor: pointer;
}

.events-tab__locate:hover,
.events-tab__add:hover {
  background: var(--bg-hover);
}

.events-tab__add {
  margin-left: auto;
}

.events-tab__residue {
  margin: 0;
  padding: 4px 6px;
  border: 1px solid var(--error);
  border-radius: 3px;
  background: var(--error-bg);
  color: var(--error);
  font-size: 10px;
  line-height: 1.4;
}

.events-tab__clip-empty {
  margin: 0;
  color: var(--text-muted);
  font-size: 11px;
}

.events-tab__item {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
  width: 100%;
  padding: 4px 6px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.events-tab__item:hover {
  background: var(--bg-hover);
}

.events-tab__item--active {
  border-color: var(--focus);
  background: var(--bg-selected);
}

.events-tab__item--legacy {
  color: var(--text-secondary);
}

.events-tab__item-time {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-secondary);
}

.events-tab__item-summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.events-tab__item-badge {
  padding: 0 4px;
  border-radius: 3px;
  background: var(--error-bg);
  color: var(--error);
  font-size: 10px;
}

.events-tab__detail {
  min-width: 0;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-panel);
}
</style>
