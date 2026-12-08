<script setup lang="ts">
/**
 * 应用内确认卡片（子任务 A）。
 *
 * 唯一宿主：向 `confirmBus` 注册，接收 FIFO 队列里的一请求并渲染
 * `WorkbenchDialog`；结算后立刻让位给下一条。遮罩 / Esc / ✕ → `-1`。
 *
 * 交接隔离：结算会在同一次事件里把总线推进下一条请求，但旧框此时还没卸载。
 * 下一条先暂存，等旧框随 DOM 卸载且触发本次关闭的事件结束后才挂载，避免复用
 * 同一个 `WorkbenchDialog` 实例让旧框的 Esc / close 落到新请求上。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'

import type { InAppConfirmRequest } from './confirmBus.ts'
import { registerInAppConfirmHost } from './confirmBus.ts'
import WorkbenchDialog from './WorkbenchDialog.vue'

const emit = defineEmits<{ (event: 'open-change', open: boolean): void }>()

const request = ref<InAppConfirmRequest | null>(null)
let unregister: (() => void) | null = null
/** 已结算但旧框尚未卸载期间收到的下一条请求。 */
let staged: InAppConfirmRequest | null = null
/** 让交接发生在当前按键/点击事件结束之后的定时器。 */
let handover: ReturnType<typeof setTimeout> | null = null
/** 已清空展示、等待旧框卸载。 */
let closing = false
let disposed = false

function show(incoming: InAppConfirmRequest): void {
  request.value = incoming
  emit('open-change', true)
}

/** 旧框已卸载、当前事件已结束时，才把暂存请求挂载成新框。 */
function promoteLater(): void {
  if (disposed || staged === null || closing || request.value !== null || handover !== null) {
    return
  }
  handover = setTimeout(() => {
    handover = null
    if (disposed || staged === null || closing || request.value !== null) {
      return
    }
    const next = staged
    staged = null
    show(next)
  }, 0)
}

function receive(incoming: InAppConfirmRequest): void {
  if (disposed) {
    return
  }
  if (request.value === null && !closing) {
    show(incoming)
    return
  }
  staged = incoming
  promoteLater()
}

function choose(index: number): void {
  const active = request.value
  if (active === null) {
    return
  }
  // 先清空再结算：下一条请求可能在同一 tick 里被总线推进来，只能先暂存。
  request.value = null
  closing = true
  emit('open-change', false)
  active.resolve(index)
}

function cancel(): void {
  choose(-1)
}

/** `WorkbenchDialog` 实例已随 DOM 卸载：解除关闭中状态并尝试交接。 */
function onDialogUnmounted(): void {
  closing = false
  promoteLater()
}

onMounted(() => {
  unregister = registerInAppConfirmHost(receive)
})

onBeforeUnmount(() => {
  disposed = true
  if (handover !== null) {
    clearTimeout(handover)
    handover = null
  }
  const leftover = staged
  staged = null
  unregister?.()
  unregister = null
  request.value = null
  emit('open-change', false)
  // 注销时总线已按 -1 结清挂起项；这里兜底释放本地暂存，绝不留下未决 Promise。
  leftover?.resolve(-1)
})
</script>

<template>
  <WorkbenchDialog
    v-if="request !== null"
    :title="request.message"
    dialog-id="workbench-confirm"
    width="460px"
    :dismissible="true"
    @close="cancel"
    @vue:unmounted="onDialogUnmounted"
  >
    <p v-if="request.detail !== undefined && request.detail !== ''" class="confirm-detail">{{ request.detail }}</p>
    <template #footer>
      <button
        v-for="(label, index) in request.buttons"
        :key="index"
        type="button"
        class="confirm-btn"
        :class="index === 0 ? 'confirm-btn--primary' : 'confirm-btn--secondary'"
        :autofocus="index === 0"
        @click="choose(index)"
      >{{ label }}</button>
    </template>
  </WorkbenchDialog>
</template>

<style scoped>
.confirm-detail {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary, #bbb);
  white-space: pre-wrap;
}
.confirm-btn {
  border-radius: 4px;
  font-size: 12px;
  padding: 6px 12px;
  cursor: pointer;
}
.confirm-btn--primary {
  background: var(--accent);
  color: var(--bg-app);
  border: 1px solid var(--accent);
  font-weight: 600;
}
.confirm-btn--secondary {
  background: transparent;
  color: var(--text-secondary);
  border: 1px solid var(--border);
}
.confirm-btn:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 1px;
}
</style>
