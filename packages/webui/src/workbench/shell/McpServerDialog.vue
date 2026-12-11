<script setup lang="ts">
/**
 * 插件 · MCP 服务器配置卡片。
 *
 * 只展示宿主 `host.mcp` 报出的真实 listener / 进程状态与 renderer 握手，
 * 不自行推断端口或伪造「已启动」。服务启动、停止与客户端配置都经同一宿主端口；
 * 非 Electron 宿主没有该端口时如实说明不可用。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

import type { McpStatus } from '../api/host.ts'
import { useHost, useI18n, usePreferences } from './useWorkbench.ts'
import WorkbenchDialog from './WorkbenchDialog.vue'

const emit = defineEmits<{ close: [] }>()

const i18n = useI18n()
const host = useHost()
const mcp = host.mcp
const preferences = usePreferences()

const status = ref<McpStatus | null>(null)
const statusError = ref('')
const actionError = ref('')
const busy = ref<'start' | 'stop' | 'config' | null>(null)
const refreshing = ref(false)
const configText = ref('')
const copied = ref(false)
const autoStart = ref(preferences.get().settings.mcpAutoStart === true)

const unsubscribePreferences = preferences.subscribe((next) => {
  autoStart.value = next.settings.mcpAutoStart === true
})

let disposed = false
let sequence = 0
let timer: number | null = null

const state = computed(() => status.value?.state ?? null)
const stateText = computed(() => (state.value === null ? '—' : i18n.t(`mcp.state.${state.value}`)))
const stateTone = computed(() => {
  switch (state.value) {
    case 'running':
      return 'ready'
    case 'error':
      return 'error'
    case 'starting':
      return 'busy'
    default:
      return 'muted'
  }
})
const readyText = computed(() => {
  if (status.value === null) return '—'
  return i18n.t(status.value.ready ? 'mcp.ready.yes' : 'mcp.ready.no')
})
const busyText = computed(() => (busy.value === null ? '' : i18n.t(`mcp.busy.${busy.value}`)))
const canStart = computed(() =>
  mcp !== undefined
  && busy.value === null
  && (state.value === null || state.value === 'stopped' || state.value === 'error'),
)
const canStop = computed(() =>
  mcp !== undefined && busy.value === null && (state.value === 'running' || state.value === 'starting'),
)
const canCopy = computed(() => mcp !== undefined && busy.value === null && state.value === 'running')

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function apply(next: McpStatus): void {
  status.value = next
  statusError.value = ''
  if (next.state !== 'running') {
    configText.value = ''
    copied.value = false
  }
}

async function refresh(): Promise<void> {
  if (mcp === undefined || refreshing.value || busy.value !== null) return
  refreshing.value = true
  const token = ++sequence
  try {
    const next = await mcp.status()
    if (!disposed && token === sequence) apply(next)
  } catch (error) {
    if (!disposed && token === sequence) {
      statusError.value = i18n.t('mcp.statusFailed', { reason: messageOf(error) })
    }
  } finally {
    refreshing.value = false
  }
}

async function runAction(kind: 'start' | 'stop'): Promise<void> {
  if (mcp === undefined || busy.value !== null) return
  if (kind === 'start' ? !canStart.value : !canStop.value) return
  busy.value = kind
  actionError.value = ''
  copied.value = false
  const token = ++sequence
  try {
    const next = kind === 'start' ? await mcp.start() : await mcp.stop()
    if (!disposed && token === sequence) apply(next)
  } catch (error) {
    if (!disposed && token === sequence) {
      actionError.value = i18n.t(kind === 'start' ? 'mcp.startFailed' : 'mcp.stopFailed', {
        reason: messageOf(error),
      })
    }
  } finally {
    if (!disposed) busy.value = null
  }
  // 失败时也要回到真实状态，不把按钮留在乐观状态。
  if (!disposed) void refresh()
}

async function copyConfig(): Promise<void> {
  if (mcp === undefined || busy.value !== null || !canCopy.value) return
  busy.value = 'config'
  actionError.value = ''
  copied.value = false
  try {
    const text = await mcp.clientConfig()
    if (disposed) return
    configText.value = text
    await host.clipboard.writeText(text)
    if (!disposed) copied.value = true
  } catch (error) {
    if (!disposed) {
      actionError.value = i18n.t('mcp.configFailed', { reason: messageOf(error) })
    }
  } finally {
    if (!disposed) busy.value = null
  }
}

function setAutoStart(event: Event): void {
  const checked = event.target instanceof HTMLInputElement ? event.target.checked : false
  preferences.patch({
    settings: { ...preferences.get().settings, mcpAutoStart: checked },
  })
  autoStart.value = checked
  void preferences.flush()
}

onMounted(() => {
  void refresh()
  if (mcp !== undefined) {
    timer = window.setInterval(() => {
      void refresh()
    }, 2000)
  }
})

onBeforeUnmount(() => {
  disposed = true
  unsubscribePreferences()
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
  // 配置里含本机令牌，关闭卡片即丢弃；不写日志、不留在组件状态。
  configText.value = ''
  copied.value = false
})
</script>

<template>
  <WorkbenchDialog
    :title="i18n.t('mcp.title')"
    :subtitle="i18n.t('mcp.subtitle')"
    dialog-id="mcp-server-dialog"
    width="640px"
    @close="emit('close')"
  >
    <section v-if="mcp === undefined" class="mcp-card" data-mcp-unavailable>
      <p class="mcp-unavailable">{{ i18n.t('mcp.unavailable') }}</p>
      <p class="mcp-hint">{{ i18n.t('mcp.unavailableHint') }}</p>
    </section>

    <section v-else class="mcp-card" data-mcp-card>
      <div class="mcp-head">
        <span class="mcp-state" :data-tone="stateTone" data-mcp-state>{{ stateText }}</span>
        <span v-if="busy !== null" class="mcp-busy" role="status">{{ busyText }}</span>
        <button
          type="button"
          class="mcp-button mcp-refresh"
          :disabled="busy !== null || refreshing"
          @click="refresh"
        >
          {{ refreshing ? i18n.t('mcp.refreshing') : i18n.t('mcp.refresh') }}
        </button>
      </div>

      <dl class="mcp-facts">
        <dt>{{ i18n.t('mcp.host') }}</dt>
        <dd data-mcp-host>{{ status?.host ?? '—' }}</dd>
        <dt>{{ i18n.t('mcp.port') }}</dt>
        <dd data-mcp-port>{{ status?.port ?? '—' }}</dd>
        <dt>{{ i18n.t('mcp.pid') }}</dt>
        <dd data-mcp-pid>{{ status?.pid ?? '—' }}</dd>
        <dt>{{ i18n.t('mcp.ready') }}</dt>
        <dd :data-ready="status?.ready === true" data-mcp-ready>{{ readyText }}</dd>
      </dl>

      <p v-if="state === 'running' && status?.ready === false" class="mcp-hint">
        {{ i18n.t('mcp.readyWaiting') }}
      </p>

      <label class="mcp-auto-start">
        <input
          type="checkbox"
          :checked="autoStart"
          data-mcp-auto-start
          @change="setAutoStart"
        />
        <span>{{ i18n.t('mcp.autoStart') }}</span>
      </label>
      <p class="mcp-hint">{{ i18n.t('mcp.autoStartHint') }}</p>

      <p v-if="status?.error" class="mcp-error" role="alert" data-mcp-error>{{ status.error }}</p>
      <p v-if="statusError !== ''" class="mcp-error" role="alert">{{ statusError }}</p>
      <p v-if="actionError !== ''" class="mcp-error" role="alert">{{ actionError }}</p>

      <div class="mcp-actions">
        <button
          type="button"
          class="mcp-button mcp-primary"
          :disabled="!canStart"
          data-mcp-action="start"
          @click="runAction('start')"
        >
          {{ i18n.t('mcp.start') }}
        </button>
        <button
          type="button"
          class="mcp-button"
          :disabled="!canStop"
          data-mcp-action="stop"
          @click="runAction('stop')"
        >
          {{ i18n.t('mcp.stop') }}
        </button>
        <button
          type="button"
          class="mcp-button"
          :disabled="!canCopy"
          data-mcp-action="copy-config"
          @click="copyConfig"
        >
          {{ copied ? i18n.t('mcp.copied') : i18n.t('mcp.copyConfig') }}
        </button>
      </div>

      <p class="mcp-hint">{{ i18n.t('mcp.configHint') }}</p>
      <p v-if="state !== 'running'" class="mcp-hint">{{ i18n.t('mcp.configNotRunning') }}</p>
      <p v-if="copied" class="mcp-copied" role="status">{{ i18n.t('mcp.copied') }}</p>
      <pre v-if="configText !== ''" class="mcp-config" data-mcp-config>{{ configText }}</pre>
    </section>
  </WorkbenchDialog>
</template>

<style scoped>
.mcp-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  color: var(--text);
  font-size: 12px;
}
.mcp-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.mcp-state {
  font-weight: 600;
}
.mcp-state[data-tone='ready'] { color: var(--success, #57c47a); }
.mcp-state[data-tone='error'] { color: var(--error); }
.mcp-state[data-tone='busy'] { color: var(--text-secondary); }
.mcp-state[data-tone='muted'] { color: var(--text-muted); }
.mcp-busy {
  color: var(--text-secondary);
  font-size: 11px;
}
.mcp-refresh { margin-left: auto; }
.mcp-facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 6px 18px;
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
}
.mcp-facts dt { color: var(--text-muted); }
.mcp-facts dd {
  margin: 0;
  overflow: hidden;
  font-family: var(--font-mono, ui-monospace, monospace);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mcp-facts dd[data-ready='true'] { color: var(--success, #57c47a); }
.mcp-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.mcp-button {
  padding: 5px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: var(--bg-raised);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.mcp-button:hover:not(:disabled) { background: var(--bg-hover); }
.mcp-button:disabled { opacity: 0.5; cursor: default; }
.mcp-button:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
.mcp-primary { font-weight: 600; }
.mcp-auto-start {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text);
  cursor: pointer;
}
.mcp-auto-start input { accent-color: var(--accent); }
.mcp-hint {
  margin: 0;
  color: var(--text-muted);
  line-height: 1.5;
}
.mcp-unavailable {
  margin: 0;
  color: var(--text-secondary);
  font-weight: 600;
}
.mcp-error {
  margin: 0;
  color: var(--error);
  line-height: 1.5;
  white-space: pre-wrap;
}
.mcp-copied { margin: 0; color: var(--success, #57c47a); }
.mcp-config {
  max-height: 220px;
  margin: 0;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-app);
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
