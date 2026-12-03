<script setup lang="ts">
/**
 * 预览底栏传输控件：播放头时间输入 + 播放 / 暂停 / 停止。
 *
 * 与主轴面板共用唯一 TimelineController；组件无 props，宿主只负责位置与可见性。
 * 时间格式、合法范围、提交/快捷键、禁用条件与原工具栏保持一致。
 */
import { computed, ref, watch } from 'vue'
import { usePanelContext } from '../../workbench/host/panelContext.ts'
import { formatSeconds } from './model.ts'
import { useTimelineController } from './state.ts'

const controller = useTimelineController(usePanelContext())
const session = controller.session
const playhead = computed(() => session.value.playhead)
const canTransport = controller.canPlay
const transportReason = controller.transportReason
const playing = controller.playing

const timeText = ref(formatSeconds(playhead.value))
const editingTime = ref(false)
const transportTitle = computed(() => transportReason.value ?? (playing.value ? '暂停' : '播放'))

watch(playhead, (value) => {
  if (!editingTime.value) {
    timeText.value = formatSeconds(value)
  }
})

function commitTime(): void {
  const value = Number(timeText.value)
  if (!Number.isFinite(value)) {
    timeText.value = formatSeconds(playhead.value)
    return
  }
  controller.seek(Math.max(0, value))
}

function onTimeFocus(): void {
  editingTime.value = true
}

function onTimeBlur(): void {
  editingTime.value = false
  commitTime()
}

function onTimeKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    commitTime()
    editingTime.value = false
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    timeText.value = formatSeconds(playhead.value)
    editingTime.value = false
    ;(event.currentTarget as HTMLInputElement).blur()
  }
}

function onTimeInput(event: Event): void {
  const target = event.target
  if (target instanceof HTMLInputElement) {
    timeText.value = target.value
  }
}
</script>

<template>
  <div class="timeline-transport" role="group" aria-label="时间轴传输">
    <div class="timeline-transport__playhead" role="group" aria-label="播放头">
      <input
        class="timeline-transport__time"
        type="number"
        step="0.1"
        min="0"
        :value="timeText"
        aria-label="播放头时间（秒）"
        title="播放头时间（秒）；Enter 跳转"
        @input="onTimeInput"
        @focus="onTimeFocus"
        @blur="onTimeBlur"
        @keydown="onTimeKeydown"
      />
      <span class="timeline-transport__unit" aria-hidden="true">s</span>
    </div>

    <div class="timeline-transport__controls" role="group" aria-label="播放控制">
      <button
        type="button"
        class="timeline-transport__button"
        :disabled="!canTransport || playing"
        aria-label="播放"
        :title="transportTitle"
        @click="controller.play()"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 2.5l9 5.5-9 5.5Z" fill="currentColor" /></svg>
      </button>
      <button
        type="button"
        class="timeline-transport__button"
        :disabled="!canTransport || !playing"
        aria-label="暂停"
        title="暂停"
        @click="controller.pause()"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M4.5 3h2.5v10H4.5ZM9 3h2.5v10H9Z" fill="currentColor" />
        </svg>
      </button>
      <button
        type="button"
        class="timeline-transport__button"
        :disabled="!canTransport"
        aria-label="停止"
        title="停止"
        @click="controller.stop()"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="4" y="4" width="8" height="8" fill="currentColor" /></svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
.timeline-transport {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  box-sizing: border-box;
  width: 100%;
  /* 以实际工具栏宽（而非 viewport）驱动下方容器查询。 */
  container: transport / inline-size;
  min-height: 32px;
  padding: 2px 8px;
}

.timeline-transport__playhead {
  display: flex;
  gap: 0;
  align-items: center;
  min-width: 0;
}

.timeline-transport__time {
  width: 58px;
  max-width: 100%;
  height: 22px;
  padding: 0 3px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-app);
  color: var(--text);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.timeline-transport__time:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 0;
}

.timeline-transport__unit {
  padding: 0 4px 0 2px;
  color: var(--text-muted);
  font-size: 10px;
}

.timeline-transport__controls {
  display: flex;
  grid-column: 2;
  gap: 1px;
  align-items: center;
  justify-self: center;
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-raised);
}

.timeline-transport__button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 22px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: 3px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.timeline-transport__button:hover:not(:disabled) {
  border-color: var(--border);
  color: var(--text);
}

.timeline-transport__button:disabled {
  color: var(--text-muted);
  cursor: default;
  opacity: 0.6;
}

.timeline-transport__button:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 1px;
}

/*
 * 内容最小宽度 ≈ 250px：输入 58 + 单位 ≈ 12 + 左右内边距 16 + 两处 gap 16 + 控件 ≈ 78，
 * 且三列布局要保持控件整栏居中，左右两条 1fr 轨道各需容纳播放头 ≈ 70px。
 * 取 280px 作保守阈值，留出字体度量余量；低于此宽改为两行，避免播放头与控件重叠。
 */
@container transport (max-width: 280px) {
  .timeline-transport__playhead {
    grid-column: 1 / -1;
    grid-row: 1;
  }

  .timeline-transport__controls {
    grid-column: 1 / -1;
    grid-row: 2;
    justify-self: center;
  }
}
</style>
