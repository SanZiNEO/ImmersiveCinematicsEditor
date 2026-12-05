<script lang="ts">
let nextRegistryListId = 0

function allocateRegistryListId(): string {
  nextRegistryListId += 1
  return `registry-id-options-${nextRegistryListId}`
}

/** 触发器 / 规则条件字段 → 快照类别。`target` 按触发器事实选择方块或实体。 */
export function registryKindForTriggerField(
  triggerType: string,
  fieldKey: string,
  targetType?: unknown,
): string | null {
  switch (fieldKey) {
    case 'item':
    case 'items':
      return 'item'
    case 'entity':
      return 'entity_type'
    case 'target':
      return targetRegistryKind(triggerType, targetType)
    case 'block':
      return 'block'
    case 'structure':
      return 'structure'
    case 'biome':
      return 'biome'
    case 'dimension':
    case 'from_dimension':
      return 'dimension'
    case 'advancement':
      return 'advancement'
    case 'sound':
      return 'sound'
    default:
      return null
  }
}

function targetRegistryKind(triggerType: string, targetType: unknown): string {
  const explicit = typeof targetType === 'string' ? targetType.trim().toLowerCase() : ''
  if (explicit === 'block') return 'block'
  if (explicit === 'entity') return 'entity_type'
  if (triggerType === 'entity_interact') return 'entity_type'
  if (triggerType === 'block_interact') return 'block'
  return 'target'
}

/** CAMERA 行 → 快照类别；点源引用按当前形态区分方块 / 结构。 */
export function registryKindForCameraPath(path: string, value?: unknown): string | null {
  if (path === 'look_at_target_block') return 'block'
  if (path === 'look_at_target_structure') return 'structure'
  if (!CAMERA_POINT_SOURCE_PATHS.has(path)) return null
  if (typeof value !== 'string') return null

  const text = value.trim()
  if (text.startsWith('block:')) return 'block'
  if (text === '' || text === 'player' || text === 'coordinate'
      || text.startsWith('@') || text.startsWith('uuid:')) {
    return null
  }
  return 'structure'
}

const CAMERA_POINT_SOURCE_PATHS = new Set([
  'position_origin',
  'facing_target',
  'yaw_base_from',
  'yaw_base_to',
])

export function registryKindForScriptField(fieldKey: string): string | null {
  return fieldKey === 'dimension' ? 'dimension' : null
}
</script>

<script setup lang="ts">
/**
 * 现有文本控件外挂注册表快照候选。
 *
 * 只给子控件里的文本输入补 `list` 属性，不接管输入、校验或提交；快照不可用时
 * 完全不干预原控件。候选来自当前 WebSocket 连接，断线后随快照一起清空。
 */
import { inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RESOURCE_SERVICE } from '../api/tokens.ts'
import type { MediaResourceServicePort } from '../api/resources.ts'
import { WORKBENCH_SERVICES_KEY } from '../host/panelContext.ts'

type RegistrySnapshotService = MediaResourceServicePort & {
  registrySnapshotMatches: (kind: string, query: string, limit?: number) => string[] | null
  subscribeRegistrySnapshot: (listener: () => void) => () => void
  registrySnapshotRevision: () => number
}

const props = withDefaults(defineProps<{
  kind?: string | null
  limit?: number
}>(), {
  kind: null,
  limit: 80,
})

const services = inject(WORKBENCH_SERVICES_KEY, null)
const service = services?.get(RESOURCE_SERVICE) as RegistrySnapshotService | undefined
const host = ref<HTMLElement | null>(null)
const query = ref('')
const options = ref<readonly string[]>([])
const revision = ref(0)
const listId = allocateRegistryListId()
const attachedInputs = new Set<HTMLInputElement>()

let unsubscribe: (() => void) | undefined

function textInputs(): HTMLInputElement[] {
  const root = host.value
  if (root === null) return []
  return [...root.querySelectorAll<HTMLInputElement>('input')].filter((input) => {
    const type = (input.getAttribute('type') ?? 'text').toLowerCase()
    return type === 'text' || type === 'search'
  })
}

function textInputFromEvent(event: Event): HTMLInputElement | null {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return null
  const type = (target.getAttribute('type') ?? 'text').toLowerCase()
  return type === 'text' || type === 'search' ? target : null
}

function applyListAttribute(enabled: boolean): void {
  const current = new Set(textInputs())
  for (const input of attachedInputs) {
    if (!current.has(input)) input.removeAttribute('list')
  }
  attachedInputs.clear()

  if (!enabled) {
    for (const input of current) {
      if (input.getAttribute('list') === listId) input.removeAttribute('list')
    }
    return
  }

  for (const input of current) {
    input.setAttribute('list', listId)
    attachedInputs.add(input)
  }
}

function refresh(): void {
  const kind = props.kind?.trim() ?? ''
  if (kind.length === 0 || service === undefined
      || typeof service.registrySnapshotMatches !== 'function') {
    options.value = []
    void nextTick(() => applyListAttribute(false))
    return
  }

  const matches = service.registrySnapshotMatches(kind, query.value, props.limit)
  if (matches === null) {
    options.value = []
    void nextTick(() => applyListAttribute(false))
    return
  }

  options.value = matches
  void nextTick(() => applyListAttribute(matches.length > 0))
}

function syncQueryFromInput(input: HTMLInputElement | null): void {
  if (input !== null) query.value = input.value
}

function onInput(event: Event): void {
  syncQueryFromInput(textInputFromEvent(event))
  refresh()
}

function onFocusin(event: Event): void {
  syncQueryFromInput(textInputFromEvent(event))
  refresh()
}

onMounted(() => {
  unsubscribe = service?.subscribeRegistrySnapshot?.(() => {
    revision.value += 1
  })
  syncQueryFromInput(textInputs()[0] ?? null)
  refresh()
})

watch([() => props.kind, () => props.limit, revision], () => {
  syncQueryFromInput(textInputs()[0] ?? null)
  refresh()
})

onBeforeUnmount(() => {
  unsubscribe?.()
  applyListAttribute(false)
})
</script>

<template>
  <div
    ref="host"
    class="registry-id-input"
    @input.capture="onInput"
    @focusin.capture="onFocusin"
  >
    <slot />
    <datalist :id="listId">
      <option v-for="id in options" :key="id" :value="id" />
    </datalist>
  </div>
</template>

<style scoped>
.registry-id-input {
  display: contents;
}
</style>
