<script setup lang="ts">
/**
 * 旧 EVENT 记录（`objects.event`）只读兼容面板（#3 契约）。
 *
 * 新模组不再读取该路径，本地 L34 结构校验也会把它当未知路径拦截：
 * 在旧键全部移除前，保存 / 导出会被拒绝。本组件只展示原始数据与手动迁移步骤，
 * 不提供旧对象编辑、删除或自动转换；合法 MOD_EVENT 不受影响。
 */
import { computed } from 'vue'
import type { JsonValue } from '../../../../core/doc/types.ts'
import type { ClipEventContext, EventRecordNode } from '../../../../features/behavior/events.ts'

const props = defineProps<{
  node: EventRecordNode
  clipCtx: ClipEventContext
}>()

const body = computed(() => props.node.body)

const command = computed<string | null>(() => {
  const value = body.value?.command
  return typeof value === 'string' ? value : null
})

const position = computed<string>(() => {
  const value = body.value?.position
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return '未写'
  const record = value as Record<string, JsonValue>
  if (typeof record.dx === 'number' && typeof record.dz === 'number') {
    return `相对脚本激活位置 (${record.dx}, ${record.dz})`
  }
  if (typeof record.x === 'number' && typeof record.z === 'number') {
    return `世界坐标 (${record.x}, ${record.z})`
  }
  return JSON.stringify(value)
})

const eventType = computed<string>(() => {
  const value = body.value?.event_type
  return typeof value === 'string' ? value : '未写'
})

const recordId = computed<string>(() => {
  const value = body.value?.id
  return typeof value === 'string' ? value : '未写'
})

const rawBody = computed(() => {
  try {
    return JSON.stringify(body.value, null, 2)
  } catch {
    return String(body.value)
  }
})

const globalTime = computed(() =>
  Number.isFinite(props.node.time) ? props.clipCtx.clipStartTime + props.node.time : Number.NaN,
)
</script>

<template>
  <section class="legacy-detail" aria-label="旧 EVENT 记录（只读兼容）">
    <header class="legacy-detail__header">
      <div class="legacy-detail__title">
        <span class="legacy-detail__path">objects.event</span>
        <span class="legacy-detail__kind">EVENT 旧格式</span>
        <span class="legacy-detail__badge">只读</span>
      </div>
    </header>

    <p class="legacy-detail__banner" role="alert">
      新模组拒绝旧路径 <code>objects.event</code>（以及对象级 <code>objects.event_type</code>）。
      本地 L34 结构校验会阻止保存 / 导出，直到这些旧键全部移除；仅在本页新增
      <code>objects.command</code> 不会解除该门槛。
    </p>

    <div class="legacy-detail__row">
      <span class="legacy-detail__label">时间（片段局部秒）</span>
      <code>{{ Number.isFinite(node.time) ? node.time.toFixed(3) : '—' }}</code>
      <span class="legacy-detail__hint">
        全局 {{ Number.isFinite(globalTime) ? `${globalTime.toFixed(3)}s` : '未知' }}
      </span>
    </div>

    <div class="legacy-detail__field">
      <span class="legacy-detail__label">command</span>
      <pre class="legacy-detail__value">{{ command ?? '未写' }}</pre>
    </div>
    <div class="legacy-detail__row">
      <span class="legacy-detail__label">position</span>
      <code>{{ position }}</code>
    </div>
    <div class="legacy-detail__row">
      <span class="legacy-detail__label">event_type</span>
      <code>{{ eventType }}</code>
    </div>
    <div class="legacy-detail__row">
      <span class="legacy-detail__label">id</span>
      <code>{{ recordId }}</code>
    </div>

    <details class="legacy-detail__raw" open>
      <summary>旧原始记录（只读，原样保留）</summary>
      <pre class="legacy-detail__raw-body">{{ rawBody }}</pre>
    </details>

    <section class="legacy-detail__migration" aria-label="手动迁移步骤">
      <header class="legacy-detail__migration-title">手动迁移步骤（原始 JSON）</header>
      <ol class="legacy-detail__steps">
        <li>
          把每条旧记录的 <code>command</code> 字符串搬到 <code>objects.command</code>：
          只有一条且无时序时写静态 <code>value</code>；多条写
          <code>keyframes: [{ time, value }]</code>，时间与原记录一致，每个 <code>value</code> 都是字符串。
        </li>
        <li>
          把旧 <code>position</code> 的 <code>x/z</code> 或 <code>dx/dz</code> 分别写
          <code>position.x</code> / <code>position.y</code> / <code>position.z</code>，并设置
          <code>position_mode</code>（relative / absolute）。
        </li>
        <li>
          朝向与观察目标写对象级 <code>yaw</code> / <code>pitch</code> / <code>rotation_mode</code> /
          <code>look_at</code> / <code>look_at_target_x/y/z</code>；这些值可由现有属性 / 关键帧入口继续编辑。
        </li>
        <li>
          删除整个 <code>objects.event</code> 容器，并删除对象级 <code>objects.event_type</code>（若存在）；
          然后重新打开脚本。删除旧键之前，保存 / 导出会被 L34 拒绝。
        </li>
      </ol>
      <p class="legacy-detail__hint">
        本页不提供旧对象编辑、删除或自动转换；合法 MOD_EVENT 记录保持原样。
      </p>
    </section>
  </section>
</template>

<style scoped>
.legacy-detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px 12px;
  background: var(--bg-raised);
  color: var(--text);
  font-size: 12px;
}

.legacy-detail__header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.legacy-detail__title {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.legacy-detail__path {
  font-family: var(--font-mono, monospace);
}

.legacy-detail__kind,
.legacy-detail__badge {
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: 3px;
  color: var(--text-muted);
  font-size: 11px;
}

.legacy-detail__badge {
  border-color: var(--warning);
  color: var(--warning);
}

.legacy-detail__banner {
  margin: 0;
  padding: 6px 8px;
  border: 1px solid var(--error);
  border-radius: 4px;
  background: var(--error-bg);
  color: var(--error);
}

.legacy-detail__row {
  display: grid;
  grid-template-columns: 140px minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
}

.legacy-detail__field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.legacy-detail__label {
  color: var(--text-secondary);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
}

.legacy-detail__value {
  margin: 0;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-panel);
  color: var(--text-secondary);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  white-space: pre-wrap;
}

.legacy-detail__hint {
  margin: 0;
  color: var(--text-muted);
  font-size: 11px;
}

.legacy-detail__raw {
  border-top: 1px solid var(--border);
  padding-top: 6px;
}

.legacy-detail__raw summary {
  color: var(--text-secondary);
  cursor: pointer;
}

.legacy-detail__raw-body {
  margin: 4px 0 0;
  padding: 6px;
  max-height: 200px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-panel);
  color: var(--text-secondary);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  white-space: pre-wrap;
}

.legacy-detail__migration {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border: 1px dashed var(--border-strong);
  border-radius: 4px;
}

.legacy-detail__migration-title {
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.legacy-detail__steps {
  margin: 0;
  padding-left: 18px;
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.5;
}
</style>
