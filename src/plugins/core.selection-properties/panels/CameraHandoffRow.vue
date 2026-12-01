<script setup lang="ts">
/**
 * `meta.camera_handoff` 专用控件（脚本参数「行为」组）。
 *
 * 只服务显示与一次用户动作：写入仍走父面板的 `meta.set`。缺省值（enabled=true /
 * duration=5）只出现在提示里，绝不写进文档；关闭交接写 `null`（模组 parser 的
 * 「不交接」），不假装删除字段。既有非法值原样保留，用户可用「按合法结构重写」修复。
 */
import { computed, ref, watch } from 'vue'
import type { JsonValue } from '../../../core/doc/types.ts'
import type { FieldEntry } from '../../../core/schema/types.ts'
import { scriptFieldLabel } from '../scriptFields.ts'
import {
  CAMERA_HANDOFF_DEFAULT_DURATION,
  CAMERA_HANDOFF_KEY,
  CAMERA_HANDOFF_STAGE_KEYS,
  CAMERA_HANDOFF_STAGE_LABELS,
  buildCameraHandoffValue,
  cameraHandoffStageDuration,
  cameraHandoffStageEnabled,
  checkCameraHandoffTrack,
  cloneCameraHandoffDraft,
  emptyCameraHandoffDraft,
  parseCameraHandoff,
  parseCameraHandoffDuration,
} from '../cameraHandoff.ts'
import type {
  CameraHandoffTrack,
  CameraHandoffDraft,
  CameraHandoffStageKey,
} from '../cameraHandoff.ts'

const props = defineProps<{
  field: FieldEntry
  value: JsonValue | undefined
  /** 文档 CAMERA 轨道对象；原始 track.id 缺失或重复时由本控件拒绝显式引用。 */
  cameraTracks: readonly CameraHandoffTrack[]
  /** 返回 `null` = 写入成功；返回字符串 = 本行错误。 */
  commitValue: (key: string, value: JsonValue) => string | null
}>()

const IMPLICIT_VALUE = '\u0000implicit'
const NONE_VALUE = '\u0000none'
const ID_PREFIX = '\u0000id:'

const error = ref('')
const pendingTrack = ref<string | null>(null)
const durationDrafts = ref<Record<CameraHandoffStageKey, string>>({ enter: '', exit: '' })

const parsed = computed(() => parseCameraHandoff(props.value))
const label = computed(() => scriptFieldLabel(props.field))
const hasStructuralIssues = computed(() => parsed.value.issues.length > 0)
const trackCheck = computed(() => checkCameraHandoffTrack(parsed.value.draft.track, props.cameraTracks))
const canEditStages = computed(() => (
  parsed.value.kind === 'object' && !hasStructuralIssues.value && trackCheck.value.ok
))

const hasCameras = computed(() => props.cameraTracks.length > 0)
const singleCamera = computed(() => props.cameraTracks.length === 1)
const multipleCameras = computed(() => props.cameraTracks.length > 1)
const idCameras = computed(() => props.cameraTracks.filter((camera) => camera.id !== undefined))
const missingIdCount = computed(() => props.cameraTracks.filter((camera) => camera.id === undefined).length)

const duplicateIds = computed<ReadonlySet<string>>(() => {
  const counts = new Map<string, number>()
  for (const camera of props.cameraTracks) {
    if (camera.id === undefined) {
      continue
    }
    counts.set(camera.id, (counts.get(camera.id) ?? 0) + 1)
  }
  return new Set(
    [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id),
  )
})

const duplicateIdText = computed(() => [...duplicateIds.value].join(' / ') || '空 id')

const uniqueIdCameras = computed(() => (
  idCameras.value.filter((camera) => !isDuplicateCameraId(camera))
))

function isDuplicateCameraId(camera: CameraHandoffTrack): boolean {
  return camera.id !== undefined && duplicateIds.value.has(camera.id)
}

const canEnableFromEmpty = computed(() => {
  if (!hasCameras.value) {
    return false
  }
  if (singleCamera.value) {
    return true
  }
  if (pendingTrack.value === null) {
    return false
  }
  return checkCameraHandoffTrack(pendingTrack.value, props.cameraTracks).ok
})

const showEnable = computed(() => parsed.value.kind === 'absent' || parsed.value.kind === 'null')
const showClose = computed(() => parsed.value.kind === 'object' || parsed.value.kind === 'invalid')
const showRepair = computed(() => (
  (parsed.value.kind === 'invalid' || hasStructuralIssues.value) && trackCheck.value.ok
))
const showPresentTrack = computed(() => (
  (parsed.value.kind === 'object' || parsed.value.kind === 'invalid')
  && hasCameras.value
  && (multipleCameras.value || singleCamera.value)
))
const showPendingTrack = computed(() => (
  (parsed.value.kind === 'absent' || parsed.value.kind === 'null') && multipleCameras.value
))
const showTrackError = computed(() => (
  (parsed.value.kind === 'object' || parsed.value.kind === 'invalid') && !trackCheck.value.ok
))

const presentTrackValue = computed(() => encodeTrack(parsed.value.draft.track, singleCamera.value))
const pendingTrackValue = computed(() => (
  pendingTrack.value === null ? NONE_VALUE : encodeTrack(pendingTrack.value, false)
))

const invalidPresentTrack = computed(() => {
  const track = parsed.value.draft.track
  return track !== null && !props.cameraTracks.some((camera) => camera.id === track)
})

const invalidPendingTrack = computed(() => (
  pendingTrack.value !== null && !uniqueIdCameras.value.some((camera) => camera.id === pendingTrack.value)
))

const statusText = computed(() => {
  switch (parsed.value.kind) {
    case 'absent':
      return '未启用'
    case 'null':
      return '已加载 null（不交接，保持原样）'
    case 'invalid':
      return '原值结构无效，已保留'
    default:
      if (hasStructuralIssues.value) {
        return '原值含无效内容，已保留'
      }
      if (!trackCheck.value.ok) {
        return trackCheck.value.message ?? 'track 无效'
      }
      return '已启用'
  }
})

const hint = computed(() => {
  if (parsed.value.kind === 'absent') {
    return '未启用。启用只写入最小结构（单条 CAMERA 轨道省略 track），不写 enabled / duration 缺省。'
  }
  if (parsed.value.kind === 'null') {
    return '已加载 null：模组按不交接处理。面板不会自动改写；启用后才写入对象。'
  }
  if (parsed.value.kind === 'invalid' || hasStructuralIssues.value) {
    return '原值不符合交接结构；重写会丢弃未知 / 非法子字段，并按合法结构保存。'
  }
  return `缺省不写入：enabled 缺省开，duration 缺省 ${CAMERA_HANDOFF_DEFAULT_DURATION} 秒（0 = 关闭）。关闭交接写 null，不删除字段。`
})

function encodeTrack(track: string | null, allowImplicit: boolean): string {
  if (track !== null) {
    return ID_PREFIX + track
  }
  return allowImplicit ? IMPLICIT_VALUE : NONE_VALUE
}

function decodeTrack(raw: string): { value: string | null } | null {
  if (raw === IMPLICIT_VALUE) {
    return { value: null }
  }
  if (raw === NONE_VALUE) {
    return null
  }
  if (raw.startsWith(ID_PREFIX)) {
    return { value: raw.slice(ID_PREFIX.length) }
  }
  return null
}

function durationText(duration: number | null): string {
  return duration === null ? '' : String(duration)
}

/** 值的稳定签名：父面板每次 revision 都重建对象，不能按引用判断“外部值真的变了”。 */
function handoffValueSignature(value: JsonValue | undefined): string {
  if (value === undefined) {
    return 'absent'
  }
  if (value === null) {
    return 'null'
  }
  return JSON.stringify(value) ?? 'invalid'
}

function syncFromValue(): void {
  const state = parseCameraHandoff(props.value)
  pendingTrack.value = null
  durationDrafts.value = {
    enter: durationText(state.draft.stages.enter.duration),
    exit: durationText(state.draft.stages.exit.duration),
  }
  error.value = ''
}

const valueSignature = computed(() => handoffValueSignature(props.value))
watch(valueSignature, syncFromValue, { immediate: true })

/**
 * 轨道列表的稳定签名：父面板每次 revision 都会重建数组，不能直接 watch 数组本身；
 * 只有 CAMERA 轨的 key / id / 名称真正变化时才清掉过期错误与已失效的待选 track。
 */
const cameraTrackSignature = computed(() => props.cameraTracks
  .map((track) => `${track.key}\u0000${track.id ?? '\u0001'}\u0000${track.label}`)
  .join('\u0002'))

watch(cameraTrackSignature, () => {
  error.value = ''
  if (pendingTrack.value !== null
    && !props.cameraTracks.some((track) => track.id === pendingTrack.value)) {
    pendingTrack.value = null
  }
})

function currentDraft(): CameraHandoffDraft {
  return cloneCameraHandoffDraft(parsed.value.draft)
}

function commitDraft(next: CameraHandoffDraft): void {
  const check = checkCameraHandoffTrack(next.track, props.cameraTracks)
  if (!check.ok) {
    error.value = check.message ?? '镜头交接引用无效'
    return
  }
  error.value = props.commitValue(CAMERA_HANDOFF_KEY, buildCameraHandoffValue(next)) ?? ''
}

function enableHandoff(): void {
  if (!hasCameras.value) {
    error.value = '文档没有 CAMERA 轨道，不能启用镜头交接'
    return
  }
  if (!canEnableFromEmpty.value) {
    error.value = '先选择有效且唯一的 CAMERA 轨道 id'
    return
  }
  const next = emptyCameraHandoffDraft()
  if (multipleCameras.value) {
    next.track = pendingTrack.value
  }
  commitDraft(next)
}

function closeHandoff(): void {
  error.value = props.commitValue(CAMERA_HANDOFF_KEY, null) ?? ''
}

function repairHandoff(): void {
  commitDraft(currentDraft())
}

function onPresentTrack(event: Event): void {
  const decoded = decodeTrack((event.target as HTMLSelectElement).value)
  if (decoded === null) {
    return
  }
  const next = currentDraft()
  next.track = decoded.value
  commitDraft(next)
}

function onPendingTrack(event: Event): void {
  const decoded = decodeTrack((event.target as HTMLSelectElement).value)
  if (decoded === null) {
    return
  }
  pendingTrack.value = decoded.value
  error.value = ''
}

function stageEnabledExplicit(stage: CameraHandoffStageKey): boolean {
  return parsed.value.draft.stages[stage].enabled !== null
}

function stageDurationExplicit(stage: CameraHandoffStageKey): boolean {
  return parsed.value.draft.stages[stage].duration !== null
}

function stageEnabled(stage: CameraHandoffStageKey): boolean {
  return cameraHandoffStageEnabled(parsed.value.draft.stages[stage])
}

function stageDuration(stage: CameraHandoffStageKey): number {
  return cameraHandoffStageDuration(parsed.value.draft.stages[stage])
}

function onStageEnabled(stage: CameraHandoffStageKey, event: Event): void {
  const next = currentDraft()
  next.stages[stage].present = true
  next.stages[stage].enabled = (event.target as HTMLInputElement).checked
  commitDraft(next)
}

function resetStageEnabled(stage: CameraHandoffStageKey): void {
  const next = currentDraft()
  next.stages[stage].enabled = null
  commitDraft(next)
}

function onDurationInput(stage: CameraHandoffStageKey, event: Event): void {
  durationDrafts.value = {
    ...durationDrafts.value,
    [stage]: (event.target as HTMLInputElement).value,
  }
}

function onDurationChange(stage: CameraHandoffStageKey, event: Event): void {
  const raw = (event.target as HTMLInputElement).value
  durationDrafts.value = { ...durationDrafts.value, [stage]: raw }
  const check = parseCameraHandoffDuration(raw)
  if (!check.ok || check.value === undefined) {
    error.value = check.message ?? '需要一个非负有限数字'
    return
  }
  const next = currentDraft()
  next.stages[stage].present = true
  next.stages[stage].duration = check.value
  commitDraft(next)
}

function resetStageDuration(stage: CameraHandoffStageKey): void {
  const next = currentDraft()
  next.stages[stage].duration = null
  commitDraft(next)
}
</script>

<template>
  <div class="script-row script-row--stacked" :data-field="field.key" :title="field.key">
    <span class="script-row__label">{{ label }}</span>

    <div class="script-row__control handoff">
      <div class="handoff__head">
        <span class="handoff__status">{{ statusText }}</span>

        <button
          v-if="showEnable"
          type="button"
          class="script-row__button"
          :disabled="!canEnableFromEmpty"
          @click="enableHandoff"
        >启用交接</button>

        <button
          v-if="showClose"
          type="button"
          class="script-row__button script-row__button--quiet"
          @click="closeHandoff"
        >关闭交接</button>

        <button
          v-if="showRepair"
          type="button"
          class="script-row__button"
          @click="repairHandoff"
        >按合法结构重写</button>
      </div>

      <div v-if="showPendingTrack" class="handoff__track">
        <span class="handoff__track-label">track</span>
        <select
          class="script-row__input"
          :value="pendingTrackValue"
          :disabled="uniqueIdCameras.length === 0"
          aria-label="镜头交接 track"
          @change="onPendingTrack"
        >
          <option :value="NONE_VALUE" disabled>选择 CAMERA 轨道</option>
          <option
            v-if="invalidPendingTrack && pendingTrack !== null"
            :value="encodeTrack(pendingTrack, false)"
            disabled
          >{{ pendingTrack }}（不可用）</option>
          <option
            v-for="camera in idCameras"
            :key="camera.key"
            :value="encodeTrack(camera.id ?? '', false)"
            :disabled="isDuplicateCameraId(camera)"
          >
            {{ camera.label }}（{{ camera.id === '' ? '空 id' : camera.id }}）
          </option>
        </select>
      </div>

      <div v-if="showPresentTrack" class="handoff__track">
        <span class="handoff__track-label">track</span>
        <select
          class="script-row__input"
          :value="presentTrackValue"
          :disabled="!hasCameras"
          aria-label="镜头交接 track"
          @change="onPresentTrack"
        >
          <option v-if="singleCamera" :value="IMPLICIT_VALUE">隐含（唯一 CAMERA 轨道）</option>
          <option v-if="multipleCameras" :value="NONE_VALUE" disabled>选择 CAMERA 轨道</option>
          <option
            v-if="invalidPresentTrack"
            :value="encodeTrack(parsed.draft.track, singleCamera)"
            disabled
          >{{ parsed.draft.track }}（未匹配 CAMERA 轨道）</option>
          <option
            v-for="camera in idCameras"
            :key="camera.key"
            :value="encodeTrack(camera.id ?? '', singleCamera)"
            :disabled="isDuplicateCameraId(camera)"
          >
            {{ camera.label }}（{{ camera.id === '' ? '空 id' : camera.id }}）
          </option>
        </select>
      </div>

      <p v-if="!hasCameras" class="handoff__note">
        文档没有 CAMERA 轨道，不能启用镜头交接。
      </p>
      <p v-if="missingIdCount > 0 && multipleCameras" class="handoff__note">
        {{ missingIdCount }} 条 CAMERA 轨道缺少 id，不能作为显式 track。
      </p>
      <p v-if="duplicateIds.size > 0" class="handoff__note">
        重复的 CAMERA 轨道 id 不可选：{{ duplicateIdText }}
      </p>

      <div v-if="canEditStages" class="handoff__stages">
        <div
          v-for="stage in CAMERA_HANDOFF_STAGE_KEYS"
          :key="stage"
          class="handoff__stage"
          :data-stage="stage"
        >
          <span class="handoff__stage-title">{{ CAMERA_HANDOFF_STAGE_LABELS[stage] }}</span>

          <label class="handoff__check">
            <input
              type="checkbox"
              :checked="stageEnabled(stage)"
              :aria-label="`${CAMERA_HANDOFF_STAGE_LABELS[stage]}启用`"
              @change="onStageEnabled(stage, $event)"
            >
            <span>启用</span>
            <span v-if="!stageEnabledExplicit(stage)" class="handoff__badge">缺省（开）</span>
          </label>
          <button
            v-if="stageEnabledExplicit(stage)"
            type="button"
            class="script-row__button script-row__button--quiet"
            @click="resetStageEnabled(stage)"
          >回缺省</button>

          <label class="handoff__duration">
            <span>时长</span>
            <input
              type="number"
              min="0"
              step="any"
              class="script-row__input script-row__input--number"
              :value="durationDrafts[stage]"
              placeholder="5"
              :aria-label="`${CAMERA_HANDOFF_STAGE_LABELS[stage]}时长（秒）`"
              @input="onDurationInput(stage, $event)"
              @change="onDurationChange(stage, $event)"
            >
            <span>秒</span>
            <span v-if="!stageDurationExplicit(stage)" class="handoff__badge">
              缺省 {{ CAMERA_HANDOFF_DEFAULT_DURATION }}
            </span>
            <button
              v-if="stageDurationExplicit(stage)"
              type="button"
              class="script-row__button script-row__button--quiet"
              @click="resetStageDuration(stage)"
            >回缺省</button>
          </label>

          <span v-if="stageEnabled(stage) && stageDuration(stage) === 0" class="handoff__note">
            0 = 关闭
          </span>
        </div>
      </div>

      <p v-if="error !== ''" class="script-row__error" role="alert">{{ error }}</p>
      <p v-if="showTrackError" class="script-row__error">{{ trackCheck.message }}</p>
      <p v-if="hasStructuralIssues" class="script-row__error">
        原值：{{ parsed.issues.join('；') }}
      </p>
      <p v-if="error === '' && !hasStructuralIssues && !showTrackError" class="script-row__hint">
        {{ hint }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.script-row {
  display: grid;
  grid-template-columns: minmax(92px, 116px) minmax(0, 1fr);
  align-items: center;
  gap: 3px 8px;
  min-height: 34px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  line-height: 1.4;
}

.script-row--stacked {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto auto;
  align-items: stretch;
}

.script-row__label {
  min-width: 0;
  color: var(--text-secondary);
  font-weight: 500;
}

.script-row--stacked .script-row__label {
  grid-column: 1;
  grid-row: 1;
}

.script-row__control {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.script-row--stacked .script-row__control {
  grid-column: 1;
  grid-row: 2;
}

.handoff__head,
.handoff__track,
.handoff__stage,
.handoff__duration,
.handoff__check {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.handoff__status {
  color: var(--text-secondary);
}

.handoff__track-label,
.handoff__stage-title {
  color: var(--text-muted);
  font-size: 11px;
}

.handoff__stage {
  padding-top: 4px;
  border-top: 1px dashed var(--border);
}

.handoff__check,
.handoff__duration {
  color: var(--text-secondary);
  font-size: 11px;
}

.handoff__check input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}

.handoff__stages {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.handoff__badge {
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: 3px;
  color: var(--text-muted);
  font-size: 10px;
}

.handoff__note {
  margin: 0;
  color: var(--text-muted);
  font-size: 10px;
}

.script-row__input {
  width: 100%;
  max-width: 260px;
  box-sizing: border-box;
  padding: 3px 6px;
  border: 1px solid var(--border-strong);
  border-radius: 3px;
  background: var(--bg-raised);
  color: var(--text);
  font: inherit;
}

.script-row__input:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 1px;
}

.script-row__input--number {
  max-width: 110px;
  text-align: right;
}

.script-row__button {
  padding: 2px 7px;
  border: 1px solid var(--border-strong);
  border-radius: 3px;
  background: var(--bg-raised);
  color: var(--text);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}

.script-row__button:hover {
  background: var(--bg-hover);
}

.script-row__button:disabled {
  opacity: 0.45;
  cursor: default;
}

.script-row__button--quiet {
  color: var(--text-secondary);
}

.script-row__error,
.script-row__hint {
  margin: 0;
  font-size: 10px;
  line-height: 1.4;
}

.script-row__error {
  color: var(--error);
}

.script-row__hint {
  color: var(--text-muted);
}
</style>
