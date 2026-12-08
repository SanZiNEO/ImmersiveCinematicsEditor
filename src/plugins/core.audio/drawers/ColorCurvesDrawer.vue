<script setup lang="ts">
/**
 * 调色曲线抽屉（10-06）：10 条曲线共用一套图形编辑器。
 *
 * 点集 `[[x,y],…]` 要求 0..1、x 严格递增、至少 2 点；运行时用 PCHIP 采样。
 * 编辑只写曲线定义（静态）；逐帧变化写各自强度路径。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { JsonObject, JsonValue } from '../../../core/doc/types.ts'
import { usePanelContext } from '../../../workbench/host/panelContext.ts'
import { DOCUMENT_SERVICE, FILE_DIALOG_PORT } from '../../../workbench/api/tokens.ts'
import { COLOR_CURVES, CURVE_STRENGTHS, curveStrengthPath } from '../shared/colorSpec.ts'
import {
  DEFAULT_CURVE_POINTS,
  clampPointX,
  curvePolyline,
  parseCurvePoints,
  type CurvePoint,
} from '../shared/curveMath.ts'
import { getCurveTarget, subscribeCurveTarget } from '../shared/curveTarget.ts'

const ctx = usePanelContext()
const documentService = ctx.services.get(DOCUMENT_SERVICE)
const files = ctx.services.get(FILE_DIALOG_PORT)

const curveKey = ref(getCurveTarget().key ?? 'rgb_curve')
const clipKey = ref<string | null>(getCurveTarget().clipKey ?? ctx.selection.clipKey ?? null)
const error = ref('')
const status = ref('')

const unsubscribe = subscribeCurveTarget((key, targetClip) => {
  if (key !== null) curveKey.value = key
  if (targetClip !== null) clipKey.value = targetClip
})

onBeforeUnmount(unsubscribe)

watch(() => ctx.selection.clipKey, (next) => {
  if (next !== undefined && clipKey.value === null) clipKey.value = next
})

const objects = computed<JsonObject>(() => {
  if (clipKey.value === null) return {}
  return documentService?.clipObjects(clipKey.value) ?? {}
})

function curveRaw(key: string): unknown {
  const property = objects.value[key]
  if (typeof property !== 'object' || property === null) return undefined
  return (property as Record<string, JsonValue>).value
}

const sourcePoints = computed<CurvePoint[]>(() => parseCurvePoints(curveRaw(curveKey.value)).points)
const hasCurve = computed(() => sourcePoints.value.length >= 2)
const draft = ref<CurvePoint[]>([])
const selected = ref<number | null>(null)
const dragging = ref(false)

watch([sourcePoints, curveKey, clipKey], ([points]) => {
  draft.value = points.map((point) => [point[0], point[1]] as CurvePoint)
  // 源点同步即重置选点：外部撤销/改点后不沿用旧索引，片段与通道变更亦然。
  selected.value = null
}, { immediate: true })

const issues = computed(() => parseCurvePoints(draft.value).issues)
const polyline = computed(() => curvePolyline(draft.value.length >= 2 ? draft.value : [], 100, 100, 80))
const selectedPoint = computed<CurvePoint | null>(() => {
  const index = selected.value
  if (index === null) return null
  return draft.value[index] ?? null
})

const strengthPath = computed(() => curveStrengthPath(curveKey.value))
const strengthValue = computed(() => {
  const raw = objects.value[strengthPath.value]
  if (typeof raw !== 'object' || raw === null) return 1
  const value = (raw as Record<string, JsonValue>).value
  return typeof value === 'number' && Number.isFinite(value) ? value : 1
})
const strengthFrames = computed(() => {
  const raw = objects.value[strengthPath.value]
  if (typeof raw !== 'object' || raw === null) return 0
  const frames = (raw as Record<string, JsonValue>).keyframes
  return Array.isArray(frames) ? frames.length : 0
})

const playhead = computed(() => documentService?.sessionView().playhead ?? 0)

function commitPoints(next: readonly CurvePoint[]): boolean {
  if (clipKey.value === null) {
    error.value = '没有选中的片段'
    return false
  }
  const outcome = ctx.commands.commit({
    kind: 'object.setValue',
    clipKey: clipKey.value,
    path: curveKey.value,
    value: next.map((point) => [point[0], point[1]] as JsonValue) as JsonValue,
  })
  if (!outcome.ok) {
    error.value = outcome.error ?? '曲线写入被拒绝'
    return false
  }
  error.value = ''
  return true
}

function commitDraft(): void {
  if (draft.value.length < 2) {
    error.value = '曲线至少需要 2 个点'
    return
  }
  if (issues.value.length > 0) {
    error.value = issues.value[0] ?? '点集无效'
    return
  }
  if (commitPoints(draft.value)) {
    status.value = '已写入曲线定义'
  }
}

const svgRef = ref<SVGSVGElement | null>(null)

function eventPoint(event: PointerEvent): { x: number; y: number } {
  // 内部坐标系固定为 100×100；近方形画布上按边界矩形归一化，点选/拖动与绘制共用同一坐标。
  const rect = svgRef.value?.getBoundingClientRect()
  if (rect === undefined || rect === null || rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0 }
  }
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, 1 - (event.clientY - rect.top) / rect.height)),
  }
}

function addPointAt(event: PointerEvent): void {
  if (clipKey.value === null) return
  const point = eventPoint(event)
  const existing = draft.value.findIndex((entry) => Math.abs(entry[0] - point.x) < 1e-4)
  if (existing >= 0) {
    selected.value = existing
    return
  }
  const next = [...draft.value, [point.x, point.y] as CurvePoint]
    .sort((left, right) => left[0] - right[0])
  draft.value = next
  selected.value = next.findIndex((entry) => entry[0] === point.x && entry[1] === point.y)
  commitDraft()
}

function startDrag(index: number, event: PointerEvent): void {
  event.stopPropagation()
  selected.value = index
  dragging.value = true
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', endDrag)
}

function onPointerMove(event: PointerEvent): void {
  const index = selected.value
  if (!dragging.value || index === null) return
  const point = eventPoint(event)
  const next = draft.value.map((entry) => [entry[0], entry[1]] as CurvePoint)
  const current = next[index]
  if (current === undefined) return
  const clampedX = clampPointX(next, index, point.x)
  current[0] = clampedX
  current[1] = Math.max(0, Math.min(1, point.y))
  draft.value = next
}

function endDrag(): void {
  dragging.value = false
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', endDrag)
  commitDraft()
}

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', endDrag)
})

function removeSelected(): void {
  const index = selected.value
  if (index === null) return
  if (draft.value.length <= 2) {
    error.value = '至少保留 2 个点；要清空请用“清空该曲线”'
    return
  }
  draft.value = draft.value.filter((_, at) => at !== index)
  selected.value = null
  commitDraft()
}

function resetCurve(): void {
  draft.value = DEFAULT_CURVE_POINTS.map((point) => [point[0], point[1]] as CurvePoint)
  selected.value = null
  commitDraft()
}

function useDefault(): void {
  resetCurve()
}

const currentCurve = computed(() => COLOR_CURVES.find((entry) => entry.key === curveKey.value))

async function clearCurve(): Promise<void> {
  const item = currentCurve.value
  if (item === undefined || clipKey.value === null) return
  if (files === undefined) return
  // 确认期间目标可能被订阅切走（甚至切到未选片段/被清空）：先把已确认的目标定住。
  const targetClip = clipKey.value
  const targetCurve = curveKey.value
  const initialTarget = getCurveTarget()
  const choice = await files.confirm(
    `清空「${item.label}」的曲线定义？`,
    '强度值会保留，摘要将显示“未定义”。',
    ['确认', '取消'],
  )
  if (choice !== 0) return
  const currentTarget = getCurveTarget()
  // 会话指针可被清空而本地 ref 仍停在旧片段，所以两者都要和确认时一致。
  if (clipKey.value !== targetClip || curveKey.value !== targetCurve) return
  if (currentTarget.clipKey !== initialTarget.clipKey || currentTarget.key !== initialTarget.key) return
  const outcome = ctx.commands.commit({
    kind: 'object.setValue',
    clipKey: targetClip,
    path: targetCurve,
    value: null,
  })
  if (!outcome.ok) {
    error.value = outcome.error ?? '清空被拒绝'
    return
  }
  draft.value = []
  selected.value = null
  error.value = ''
  status.value = '已清空该曲线；强度值保留。'
}

function commitStrength(event: Event): void {
  const next = Number((event.target as HTMLInputElement).value)
  if (!Number.isFinite(next) || next < 0 || next > 1) {
    error.value = '曲线强度需要 0..1'
    return
  }
  if (clipKey.value === null) return
  const property = objects.value[strengthPath.value]
  const frames = typeof property === 'object' && property !== null
    ? (property as Record<string, JsonValue>).keyframes
    : undefined
  if (Array.isArray(frames) && frames.length > 0) {
    const exact = frames.some((frame) => typeof frame === 'object' && frame !== null
      && typeof (frame as Record<string, JsonValue>).time === 'number'
      && Math.abs(((frame as Record<string, JsonValue>).time as number) - playhead.value) <= 1e-6)
    if (!exact) {
      error.value = '该强度已有帧：把播放头移到帧上再改，或到效果面板新增帧'
      return
    }
    const outcome = ctx.commands.commit({
      kind: 'object.setKeyframeValue', clipKey: clipKey.value, path: strengthPath.value,
      time: playhead.value, value: next as JsonValue,
    })
    if (!outcome.ok) error.value = outcome.error ?? '强度写入被拒绝'
    else { error.value = ''; status.value = '已写入强度帧' }
    return
  }
  const outcome = ctx.commands.commit({
    kind: 'object.setValue', clipKey: clipKey.value, path: strengthPath.value, value: next as JsonValue,
  })
  if (!outcome.ok) error.value = outcome.error ?? '强度写入被拒绝'
  else { error.value = ''; status.value = '已写入强度' }
}

const strengthConfig = computed(() => CURVE_STRENGTHS.find((entry) => entry.curve === curveKey.value))
</script>

<template>
  <div class="wf-curves-drawer">
    <header class="wf-curves-drawer__header">
      <div class="wf-curves-drawer__target">
        <span class="wf-curves-drawer__eyebrow">当前片段</span>
        <span class="wf-curves-drawer__clip" :title="clipKey ?? '未选片段'">{{ clipKey ?? '未选片段' }}</span>
      </div>
      <div class="wf-curves-drawer__target">
        <span class="wf-curves-drawer__eyebrow">当前通道</span>
        <span class="wf-curves-drawer__channel" :title="currentCurve?.label ?? curveKey">
          {{ currentCurve?.label ?? curveKey }}
        </span>
      </div>
    </header>

    <div class="wf-curves-drawer__scroll">
      <div class="wf-curves-drawer__content">
        <p v-if="clipKey === null" class="wf-curves-drawer__notice">先选一个 CAMERA 或 ADJUST 片段，再编辑曲线。</p>
        <p v-else-if="!hasCurve" class="wf-curves-drawer__notice">
          该曲线尚未设置：点“线性基准（默认 0→0 / 1→1）”写入，或直接在网格里点击加点。
        </p>

        <label class="wf-curves-drawer__channel-field">
          <span class="wf-curves-drawer__eyebrow">通道</span>
          <select v-model="curveKey">
            <option v-for="curve in COLOR_CURVES" :key="curve.key" :value="curve.key">{{ curve.label }}</option>
          </select>
        </label>

        <div class="wf-curves-drawer__plot">
          <svg
            ref="svgRef"
            class="wf-curves-drawer__svg"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            @pointerdown.self="addPointAt"
          >
            <line v-for="step in 9" :key="`gx-${step}`" :x1="step * 10" y1="0" :x2="step * 10" y2="100" class="wf-grid" />
            <line v-for="step in 9" :key="`gy-${step}`" x1="0" :y1="step * 10" x2="100" :y2="step * 10" class="wf-grid" />
            <line x1="0" y1="100" x2="100" y2="0" class="wf-diagonal" />
            <polyline v-if="polyline !== ''" :points="polyline" class="wf-curve" />
            <circle
              v-for="(point, index) in draft"
              :key="`pt-${index}`"
              :cx="point[0] * 100"
              :cy="(1 - point[1]) * 100"
              r="1.8"
              class="wf-point"
              :class="{ 'wf-point--active': selected === index }"
              @pointerdown="startDrag(index, $event)"
            />
          </svg>
        </div>
        <p class="wf-curves-drawer__hint">点击空白加点；拖点为 PCHIP 控制点；x 严格递增、y 与点均在 0..1。</p>

        <section class="wf-curves-drawer__section">
          <div class="wf-curves-drawer__section-head">
            <span class="wf-curves-drawer__section-title">选中点</span>
            <span class="wf-curves-drawer__meta">
              {{ selected === null ? `共 ${draft.length} 点` : `第 ${selected + 1} / ${draft.length} 点` }}
            </span>
          </div>
          <div v-if="selectedPoint !== null" class="wf-curves-drawer__point-list">
            <div class="wf-curves-drawer__point-row">
              <span>输入 x</span>
              <span class="wf-curves-drawer__point-value">{{ (selectedPoint?.[0] ?? 0).toFixed(3) }}</span>
            </div>
            <div class="wf-curves-drawer__point-row">
              <span>输出 y</span>
              <span class="wf-curves-drawer__point-value">{{ (selectedPoint?.[1] ?? 0).toFixed(3) }}</span>
            </div>
          </div>
          <p v-else class="wf-curves-drawer__hint">未选点：点击曲线上的点查看坐标并拖动，或点击网格空白处加点。</p>
        </section>

        <div class="wf-curves-drawer__actions">
          <button
            type="button"
            class="wf-curves-drawer__button wf-curves-drawer__button--primary"
            :disabled="clipKey === null || draft.length < 2"
            @click="commitDraft"
          >
            写入定义
          </button>
          <button
            type="button"
            class="wf-curves-drawer__button"
            :disabled="selected === null"
            @click="removeSelected"
          >
            删除点
          </button>
          <button
            type="button"
            class="wf-curves-drawer__button"
            :disabled="clipKey === null"
            @click="clearCurve"
          >
            清空该曲线
          </button>
          <button
            type="button"
            class="wf-curves-drawer__button wf-curves-drawer__button--wide"
            :disabled="clipKey === null"
            @click="useDefault"
          >
            线性基准（默认 0→0 / 1→1）
          </button>
        </div>

        <section class="wf-curves-drawer__section wf-curves-drawer__strength">
          <div class="wf-curves-drawer__section-head">
            <span class="wf-curves-drawer__section-title">强度</span>
            <span class="wf-curves-drawer__value">当前 {{ strengthValue.toFixed(3) }}</span>
          </div>
          <input
            class="wf-curves-drawer__range"
            type="range" min="0" max="1" step="0.001"
            :value="strengthValue"
            :aria-label="`${currentCurve?.label ?? curveKey}强度`"
            @change="commitStrength"
          >
          <span class="wf-curves-drawer__path" :title="strengthPath">强度路径 · {{ strengthPath }}</span>
          <p v-if="strengthFrames > 0" class="wf-curves-drawer__warn">
            强度已有 {{ strengthFrames }} 帧：逐帧变化只改强度；改帧值需播放头在帧上。
          </p>
          <p class="wf-curves-drawer__hint">
            {{ strengthConfig?.path === 'curve_strength' ? 'RGB 复合曲线' : '逐通道曲线' }}；强度 0 = 该曲线整步跳过。
          </p>
          <p class="wf-curves-drawer__hint">曲线定义是静态点集，不随时间变化。</p>
        </section>
      </div>
    </div>

    <footer class="wf-curves-drawer__foot">
      <span v-if="status !== ''" class="wf-curves-drawer__ok">{{ status }}</span>
      <span v-if="error !== ''" class="wf-curves-drawer__error" role="alert">{{ error }}</span>
      <span class="wf-curves-drawer__hint">点集：{{ draft.length }} 点</span>
    </footer>
  </div>
</template>

<style scoped>
.wf-curves-drawer {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--bg-panel);
}

.wf-curves-drawer__header {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
}

.wf-curves-drawer__target {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.wf-curves-drawer__eyebrow {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-size: 10px;
  letter-spacing: 0.02em;
}

.wf-curves-drawer__clip {
  min-width: 0;
  overflow: hidden;
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wf-curves-drawer__channel {
  min-width: 0;
  color: var(--text);
  font-size: 11px;
  overflow-wrap: anywhere;
}

.wf-curves-drawer__scroll {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

.wf-curves-drawer__content {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 8px 10px;
}

.wf-curves-drawer__notice {
  margin: 0;
  color: var(--warning);
  font-size: 11px;
  overflow-wrap: anywhere;
}

.wf-curves-drawer__channel-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.wf-curves-drawer__channel-field select {
  width: 100%;
  min-width: 0;
  padding: 3px 6px;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: var(--bg-raised);
  color: var(--text);
  font-family: inherit;
  font-size: 11px;
}

.wf-curves-drawer__plot {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  aspect-ratio: 1 / 1;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: var(--bg-raised);
  overflow: hidden;
}

.wf-curves-drawer__svg {
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: crosshair;
}

/* 网格与折线不拦截指针：点空白处始终落到 svg 本身，按边界矩形反算同一套坐标。 */
.wf-grid {
  stroke: var(--border);
  stroke-width: 0.3;
  pointer-events: none;
}

.wf-diagonal {
  stroke: var(--border-strong);
  stroke-width: 0.6;
  stroke-dasharray: 3 3;
  pointer-events: none;
}

.wf-curve {
  fill: none;
  stroke: var(--accent);
  stroke-width: 2;
  pointer-events: none;
}

.wf-point {
  fill: var(--accent);
  stroke: var(--bg-panel);
  stroke-width: 0.6;
  cursor: grab;
}

.wf-point--active {
  fill: var(--warning);
}

.wf-curves-drawer__section {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}

.wf-curves-drawer__section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.wf-curves-drawer__section-title {
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.wf-curves-drawer__meta {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.wf-curves-drawer__point-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.wf-curves-drawer__point-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  color: var(--text-secondary);
  font-size: 10px;
}

.wf-curves-drawer__point-value {
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.wf-curves-drawer__actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
  min-width: 0;
}

.wf-curves-drawer__button {
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 11px;
  line-height: 1.3;
  text-align: center;
  white-space: normal;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.wf-curves-drawer__button:hover:not(:disabled) {
  background: var(--bg-hover);
}

.wf-curves-drawer__button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.wf-curves-drawer__button--primary {
  grid-column: 1 / -1;
  border-color: var(--accent);
  background: var(--bg-selected, var(--bg-hover));
  color: var(--accent);
  font-weight: 600;
}

/* 长标签独占一行，窄栏下自然换行，不撑出横向滚动。 */
.wf-curves-drawer__button--wide {
  grid-column: 1 / -1;
}

.wf-curves-drawer__strength {
  padding-bottom: 2px;
}

.wf-curves-drawer__value {
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.wf-curves-drawer__range {
  width: 100%;
  min-width: 0;
  margin: 0;
  accent-color: var(--accent);
}

.wf-curves-drawer__path {
  color: var(--text-muted);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  overflow-wrap: anywhere;
}

.wf-curves-drawer__hint {
  margin: 0;
  color: var(--text-muted);
  font-size: 10px;
  overflow-wrap: anywhere;
}

.wf-curves-drawer__warn {
  margin: 0;
  color: var(--warning);
  font-size: 10px;
  overflow-wrap: anywhere;
}

.wf-curves-drawer__foot {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  min-width: 0;
  padding: 5px 10px;
  border-top: 1px solid var(--border);
}

.wf-curves-drawer__ok {
  color: var(--success, var(--text-secondary));
  font-size: 10px;
  overflow-wrap: anywhere;
}

.wf-curves-drawer__error {
  min-width: 0;
  color: var(--error);
  font-size: 10px;
  overflow-wrap: anywhere;
}

.wf-curves-drawer__channel-field select:focus-visible,
.wf-curves-drawer__range:focus-visible,
.wf-curves-drawer__button:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: -1px;
}
</style>
