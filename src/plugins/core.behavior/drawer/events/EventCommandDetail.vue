<script setup lang="ts">
/**
 * EVENT 命令记录详情（#3 契约）：唯一可写面是 `objects.command` 的字符串记录。
 *
 * - 静态记录（`objects.command.value`，无关键帧）只改静态值，绝不因为编辑而创建关键帧；
 * - 定时记录（`objects.command.keyframes[]`）只改该帧字符串 / 时间 / 增删复制；
 * - 位置、朝向、观察目标是对象级普通属性，本组件只读展示并指回现有属性 / 关键帧入口，
 *   不提供第二套写入路径。
 *
 * 所有写入走 `ctx.commands.commit`；连续编辑同一字段用串身份合并成一个撤销项，
 * 失焦 / 回车 / 切换记录时 `endCoalescing()` 结束这一串。
 */
import { computed, ref, watch } from 'vue'
import type { JsonObject } from '../../../../core/doc/types.ts'
import { isFiniteNumber, isJsonObject } from '../../../../core/doc/json.ts'
import type { EventRecordNode } from '../../../../features/behavior/events.ts'
import type { ClipEventContext } from '../../../../features/behavior/events.ts'
import { usePanelContext } from '../../../../workbench/host/panelContext.ts'
import {
  COMMAND_COPY_OFFSET,
  buildDuplicateCommandRecordCommand,
  buildMoveCommandFrameCommand,
  buildRemoveCommandFrameCommand,
  buildRemoveCommandObjectCommand,
  buildSetCommandFrameValueCommand,
  buildSetStaticCommandValueCommand,
  type CommandEdit,
} from './eventList.ts'

const props = defineProps<{
  /** 行为读取模型里的命令记录；`objectPath === 'command'`。 */
  node: EventRecordNode
  /** 注册表片段键（命令面使用）。 */
  clipKey: string
  /** 片段 `objects` 只读克隆。 */
  objects: JsonObject | null
  clipCtx: ClipEventContext
  /** 同一命令对象的记录数（唯一记录不能单独删）。 */
  siblingCount: number
}>()

const emits = defineEmits<{
  /** 复制 / 新增后请求选中新时间对应的记录。 */
  'select-time': [time: number]
}>()

const ctx = usePanelContext()

const error = ref('')
const notice = ref('')
const commandDraft = ref('')
const timeDraft = ref('')

/** 当前对象是静态命令还是定时命令（由读取模型 `node.static` 判定）。 */
const isStatic = computed(() => props.node.static)
const isLast = computed(() => props.siblingCount <= 1)

const bodySignature = computed(() => `${props.node.time}|${props.node.command ?? ''}|${props.node.static}`)

watch(
  bodySignature,
  () => {
    commandDraft.value = props.node.command ?? ''
    timeDraft.value = Number.isFinite(props.node.time) ? String(props.node.time) : ''
  },
  { immediate: true },
)

const globalTime = computed(() =>
  Number.isFinite(props.node.time) ? props.clipCtx.clipStartTime + props.node.time : Number.NaN,
)

const coalesceKey = (field: string): string =>
  `behaviorCommand:${props.clipKey}:${props.node.time}:${field}`

function submit(command: CommandEdit): boolean {
  if (!command.ok) {
    error.value = command.message
    return false
  }
  const outcome = ctx.commands.commit(command.command, coalesceKey('command'))
  if (!outcome.ok) {
    error.value = outcome.error ?? '写入被拒绝'
    return false
  }
  error.value = ''
  notice.value = outcome.warnings.length > 0 ? outcome.warnings.join('；') : ''
  return true
}

function commitCommand(): void {
  const draft = commandDraft.value
  const current = props.node.command ?? ''
  if (draft === current) {
    ctx.commands.endCoalescing()
    return
  }
  const edit = isStatic.value
    ? buildSetStaticCommandValueCommand({ clipKey: props.clipKey, value: draft })
    : buildSetCommandFrameValueCommand({ clipKey: props.clipKey, time: props.node.time, value: draft })
  submit(edit)
}

function commitTime(): void {
  if (isStatic.value) {
    error.value = '静态命令固定在 t=0；要定时请新增命令记录'
    return
  }
  const target = Number(timeDraft.value.trim())
  if (!isFiniteNumber(target)) {
    error.value = '记录时间必须是有限数字'
    return
  }
  if (Math.abs(target - props.node.time) <= 1e-6) {
    error.value = ''
    return
  }
  const edit = buildMoveCommandFrameCommand({
    clipKey: props.clipKey,
    objects: props.objects,
    from: props.node.time,
    to: target,
  })
  if (!submit(edit)) {
    timeDraft.value = String(props.node.time)
    return
  }
  emits('select-time', target)
}

function deleteRecord(): void {
  if (isStatic.value || isLast.value) {
    removeCommandObject()
    return
  }
  const edit = buildRemoveCommandFrameCommand({
    clipKey: props.clipKey,
    time: props.node.time,
    remaining: props.siblingCount,
  })
  submit(edit)
}

function removeCommandObject(): void {
  submit(buildRemoveCommandObjectCommand({ clipKey: props.clipKey }))
}

function duplicateRecord(): void {
  const edit = buildDuplicateCommandRecordCommand({
    clipKey: props.clipKey,
    objects: props.objects,
    from: props.node.time,
  })
  if (!edit.ok) {
    error.value = edit.message
    return
  }
  if (submit(edit)) {
    notice.value = `已复制到 t=${edit.time ?? '—'}（相对偏移 ${COMMAND_COPY_OFFSET}s）`
    if (edit.time !== undefined) emits('select-time', edit.time)
  }
}

function onFieldBlur(): void {
  ctx.commands.endCoalescing()
}

// ── 对象级位置 / 朝向 / 观察目标（只读展示，编辑走既有属性 / 关键帧入口）──────

interface PropertySummary {
  path: string
  label: string
  value: string
}

function readProperty(path: string): { value?: unknown; frames: number } {
  const property = props.objects?.[path]
  if (!isJsonObject(property)) return { frames: 0 }
  const frames = Array.isArray(property.keyframes) ? property.keyframes.length : 0
  return { value: property.value, frames }
}

function summarize(path: string, label: string): PropertySummary {
  const current = readProperty(path)
  if (current.frames > 0) {
    return { path, label, value: `动画 ${current.frames} 帧` }
  }
  if (current.value === undefined) return { path, label, value: '未设置（走目录默认）' }
  return { path, label, value: String(current.value) }
}

const positionMode = computed(() => {
  const property = props.objects?.position_mode
  return isJsonObject(property) && (property.value === 'absolute' || property.value === 'relative')
    ? property.value
    : 'relative'
})

const rotationMode = computed(() => {
  const property = props.objects?.rotation_mode
  return isJsonObject(property) && (property.value === 'smooth' || property.value === 'direct')
    ? property.value
    : 'direct'
})

const lookAt = computed(() => {
  const property = props.objects?.look_at
  return isJsonObject(property) && typeof property.value === 'boolean' ? property.value : false
})

const objectProperties = computed<PropertySummary[]>(() => [
  summarize('position.x', 'position.x'),
  summarize('position.y', 'position.y'),
  summarize('position.z', 'position.z'),
  { path: 'position_mode', label: 'position_mode', value: positionMode.value },
  summarize('yaw', 'yaw（degree）'),
  summarize('pitch', 'pitch（degree）'),
  { path: 'rotation_mode', label: 'rotation_mode', value: rotationMode.value },
  { path: 'look_at', label: 'look_at', value: lookAt.value ? 'true' : 'false' },
  summarize('look_at_target_x', 'look_at_target_x（世界坐标）'),
  summarize('look_at_target_y', 'look_at_target_y（世界坐标）'),
  summarize('look_at_target_z', 'look_at_target_z（世界坐标）'),
])
</script>

<template>
  <section class="command-detail" aria-label="EVENT 命令记录编辑器">
    <header class="command-detail__header">
      <div class="command-detail__title">
        <span class="command-detail__path">objects.command</span>
        <span class="command-detail__kind">EVENT</span>
        <span v-if="isStatic" class="command-detail__badge">静态 t=0</span>
        <span v-else class="command-detail__badge">定时记录</span>
      </div>
      <span class="command-detail__count">{{ siblingCount }} 条命令记录</span>
    </header>

    <p class="command-detail__hint">
      EVENT 记录只有命令字符串：每条关键帧写一个字符串 <code>value</code>；没有记录体对象。
    </p>

    <div class="command-detail__row">
      <label class="command-detail__label" for="command-record-time">时间（片段局部秒）</label>
      <input
        id="command-record-time"
        v-model="timeDraft"
        class="command-detail__input command-detail__input--number"
        type="number"
        step="0.001"
        min="0"
        :disabled="isStatic"
        @blur="commitTime(); onFieldBlur()"
        @keydown.enter.prevent="commitTime(); onFieldBlur()"
      />
      <span class="command-detail__hint">
        <template v-if="isStatic">静态命令固定 t=0；新增记录才会变成定时。</template>
        <template v-else>
          全局 {{ Number.isFinite(globalTime) ? `${globalTime.toFixed(3)}s` : '未知' }}；时间非负有限、同对象内严格递增。
        </template>
      </span>
    </div>

    <div class="command-detail__field">
      <label class="command-detail__label" for="command-record-value">command（字符串）</label>
      <textarea
        id="command-record-value"
        v-model="commandDraft"
        class="command-detail__textarea"
        rows="3"
        spellcheck="false"
        placeholder="空串 = 占位：已触发但不执行"
        @blur="commitCommand(); onFieldBlur()"
        @keydown.enter.exact.prevent="commitCommand(); onFieldBlur()"
      ></textarea>
      <p class="command-detail__hint">
        多条命令用 <code>&amp;&amp;</code> 分隔，原样保留不拆段；前导斜杠仅警告并保留原文。
        <template v-if="isStatic">当前编辑只改 <code>objects.command.value</code>，不会创建关键帧。</template>
      </p>
    </div>

    <section class="command-detail__properties" aria-label="对象级位置与朝向">
      <header class="command-detail__properties-title">对象级位置 / 朝向 / 观察目标（只读摘要）</header>
      <ul class="command-detail__property-list">
        <li v-for="item in objectProperties" :key="item.path" class="command-detail__property">
          <code>{{ item.path }}</code>
          <span>{{ item.value }}</span>
        </li>
      </ul>
      <p class="command-detail__hint">
        这些是对象级属性，不是记录体字段：请在片段的属性 / 关键帧入口编辑
        <code>position.*</code>、<code>yaw</code>、<code>pitch</code>、<code>look_at*</code>；
        本页不提供第二套写入路径。<code>position_mode</code> 默认 relative，<code>rotation_mode</code> 默认 direct，
        <code>look_at_target_*</code> 始终是世界坐标，不受 <code>position_mode</code> 影响。
      </p>
    </section>

    <ul v-if="node.problems.length > 0" class="command-detail__problems">
      <li v-for="item in node.problems" :key="`${item.code}:${item.jsonPath}`" class="command-detail__problem">
        <span class="command-detail__problem-sev">{{ item.severity }}</span>
        <span class="command-detail__problem-code">{{ item.code }}</span>
        <span>{{ item.message }}</span>
      </li>
    </ul>

    <p v-if="error !== ''" class="command-detail__error" role="alert">{{ error }}</p>
    <p v-else-if="notice !== ''" class="command-detail__notice" role="status">{{ notice }}</p>

    <div class="command-detail__actions">
      <button type="button" class="command-detail__button" @click="duplicateRecord">
        复制记录（+{{ COMMAND_COPY_OFFSET }}s）
      </button>
      <button
        type="button"
        class="command-detail__button command-detail__button--danger"
        :disabled="isLast && !isStatic"
        :title="isLast && !isStatic ? '最后一条定时记录不能单独删除；请移除整个命令对象' : ''"
        @click="deleteRecord"
      >
        {{ isStatic ? '删除静态命令' : '删除记录' }}
      </button>
      <button
        type="button"
        class="command-detail__button command-detail__button--danger"
        @click="removeCommandObject"
      >
        移除整个命令对象
      </button>
      <span v-if="isLast && !isStatic" class="command-detail__hint command-detail__hint--warn">
        最后一条记录不能单独删；要清空该通道请移除整个 <code>objects.command</code>。
      </span>
    </div>
  </section>
</template>

<style scoped>
.command-detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px 12px;
  background: var(--bg-raised);
  color: var(--text);
  font-size: 12px;
}

.command-detail__header {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.command-detail__title {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.command-detail__path {
  font-family: var(--font-mono, monospace);
}

.command-detail__kind,
.command-detail__badge {
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: 3px;
  color: var(--text-muted);
  font-size: 11px;
}

.command-detail__count {
  margin-left: auto;
  color: var(--text-secondary);
  white-space: nowrap;
}

.command-detail__row {
  display: grid;
  grid-template-columns: 140px minmax(80px, 150px) 1fr;
  gap: 6px;
  align-items: center;
}

.command-detail__field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.command-detail__label {
  color: var(--text-secondary);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
}

.command-detail__input,
.command-detail__textarea {
  padding: 3px 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-panel);
  color: var(--text);
  font-family: var(--font-mono, monospace);
  font-size: 12px;
}

.command-detail__textarea {
  resize: vertical;
  min-height: 56px;
}

.command-detail__hint {
  margin: 0;
  color: var(--text-muted);
  font-size: 11px;
}

.command-detail__hint--warn {
  color: var(--warning);
}

.command-detail__properties {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border: 1px dashed var(--border-strong);
  border-radius: 4px;
}

.command-detail__properties-title {
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.command-detail__property-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.command-detail__property {
  display: flex;
  gap: 8px;
  font-family: var(--font-mono, monospace);
  font-size: 11px;
}

.command-detail__property span {
  color: var(--text-secondary);
}

.command-detail__problems {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.command-detail__problem {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 6px;
  border-left: 2px solid var(--warning);
  border-radius: 3px;
  background: var(--bg-panel);
}

.command-detail__problem-sev,
.command-detail__problem-code {
  color: var(--text-muted);
  font-family: var(--font-mono, monospace);
  font-size: 10px;
}

.command-detail__error {
  margin: 0;
  padding: 4px 6px;
  border: 1px solid var(--error);
  border-radius: 3px;
  background: var(--error-bg);
  color: var(--error);
}

.command-detail__notice {
  margin: 0;
  color: var(--text-secondary);
}

.command-detail__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.command-detail__button {
  padding: 2px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 3px;
  background: transparent;
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
}

.command-detail__button:hover:not(:disabled) {
  background: var(--bg-hover);
}

.command-detail__button:disabled {
  color: var(--text-muted);
  cursor: not-allowed;
}

.command-detail__button--danger {
  border-color: var(--error);
  color: var(--error);
}
</style>
