<script setup lang="ts">
/**
 * 行为抽屉外壳（11-01）。
 *
 * 职责：
 * - 工具条（新增规则 / 绑定 / 触发器跳转 / 事件跳转、依赖总览、筛选 dim）；
 * - 四个入口：触发器 / 规则 / 事件（冻结契约 EventRecordsTab）/ 事实（FactInspectorTab）；
 * - 触发器与规则是独立单列视图：列表在上、详情在下，各自在有限高度内滚动；默认触发器；
 * - 依赖是同一单列的全宽临时替换视图：工具条全量入口在各入口均可用，详情内另有
 *   按选中规则 / 绑定的只读依赖入口；显式关闭后回到原视图、原选择与草稿；
 * - 选择模型：按记录身份解析，文档变化致目标消失回落总览；面板选择不写 `state.selection`；
 * - 记录级草稿：同一时间一份，切换记录询问应用 / 放弃 / 取消；应用一次命令、一次撤销；
 * - 跨面板定位：挂载与每次 `onFocus` 各 `takeFocus('behavior-drawer')`，命中先切入口再选中。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { usePanelContext } from '../../../workbench/host/panelContext.ts'
import { DOCUMENT_SERVICE, CATALOG_SERVICE } from '../../../workbench/api/tokens.ts'
import type { DocumentService, CommitOutcome } from '../../../workbench/api/documents.ts'
import type { CatalogIndex } from '../../../core/schema/index.ts'
import type { JsonObject } from '../../../core/doc/types.ts'
import { isJsonObject } from '../../../core/doc/json.ts'
import type { DocCommand } from '../../../core/doc/commands.ts'
import { onFocus, takeFocus, clearFocus } from '../../../features/behavior/focus.ts'
import type { RecordRef } from '../../../features/behavior/shared.ts'
import { sameRecordRef } from '../../../features/behavior/shared.ts'
import { usePanelRevision } from '../usePanelRevision.ts'
import {
  buildBehaviorModel,
  resolveRecord,
  suggestRecordId,
  type BehaviorModel,
  type RuleRow,
  type BindingRow,
  type TriggerRow,
  type ResolvedRow,
} from './drawerModel.ts'
import { cloneBody, type RecordDraft } from './draftStore.ts'
import { createDefaultRule, duplicateRule as duplicateRuleDefinition } from '../../../features/behavior/rules.ts'
import { referencesToBinding } from '../../../features/behavior/bindings.ts'
import { factIndex, type FactReference } from '../../../features/behavior/facts.ts'
import {
  ruleAddIntent,
  ruleRemoveIntent,
  ruleSetIdIntent,
  ruleSetFieldsIntent,
  bindingAddIntent,
  bindingSetIdIntent,
  bindingSetFieldsIntent,
} from '../../../features/behavior/commands.ts'
import BehaviorTree from './BehaviorTree.vue'
import RuleDetail from './RuleDetail.vue'
import BindingDetail from './BindingDetail.vue'
import DepsPane from './DepsPane.vue'
import EventRecordsTab from './events/EventRecordsTab.vue'
import FactInspectorTab from './facts/FactInspectorTab.vue'
import TriggerDialog from './TriggerDialog.vue'
import { GRAPH_SERVICE } from '../../../workbench/api/tokens.ts'
import type { GraphServicePort } from '../../../workbench/api/graph.ts'
import { buildPanelTriggers, type PanelScriptContext } from '../panels/triggerPanelModel.ts'

const ctx = usePanelContext()
const revision = usePanelRevision(ctx)
const documentService: DocumentService | null = ctx.services.get(DOCUMENT_SERVICE) ?? null
const catalog: CatalogIndex | undefined = ctx.services.get(CATALOG_SERVICE)
const judgments = computed(() => {
  void revision.value
  return catalog?.judgments() ?? []
})

// ── 现算模型（不缓存文档副本）───────────────────────────────────────────────────

const root = computed<JsonObject | null>(() => {
  void revision.value
  return documentService?.root() ?? null
})

const clips = computed(() => {
  void revision.value
  return documentService?.clips() ?? []
})

const model = computed<BehaviorModel>(() => buildBehaviorModel(root.value, clips.value, judgments.value))

const metaObject = computed<JsonObject | null>(() => {
  void revision.value
  return documentService?.metaObject() ?? null
})

const scriptContext = computed<PanelScriptContext>(() => {
  void revision.value
  const graph: GraphServicePort | null = ctx.services.get(GRAPH_SERVICE) ?? null
  const selfScriptId = typeof metaObject.value?.id === 'string' ? metaObject.value.id : undefined
  const counts = new Map<string, number>()
  for (const node of graph?.current()?.nodes ?? []) {
    if (typeof node.scriptId === 'string' && node.scriptId.length > 0) {
      counts.set(node.scriptId, (counts.get(node.scriptId) ?? 0) + 1)
    }
  }
  return {
    selfScriptId,
    knownScriptIds: [...counts.keys()],
    ambiguousScriptIds: [...counts].filter(([, count]) => count > 1).map(([id]) => id),
    judgments: judgments.value,
  }
})

const triggerRows = computed(() => buildPanelTriggers(root.value, scriptContext.value))

const docExists = computed(() => root.value !== null)

// ── 会话态（不写 localStorage）─────────────────────────────────────────────────

type Pane = 'triggers' | 'rules' | 'events' | 'facts'
const pane = ref<Pane>('triggers')
/** 依赖是同一单列里的临时替换视图：全量只读，或按一条选中记录的只读依赖。 */
const depsAll = ref(false)
const depsRecord = ref<RecordRef | null>(null)
const depsOpen = computed(() => depsAll.value || depsRecord.value !== null)
/** 事件页首次进入后才挂载；之后只用 v-show 隐藏，保留其选择与局部编辑状态。 */
const eventsMounted = ref(false)
const selected = ref<RecordRef | null>(null)
const filter = ref('')
const onlyMatch = ref(true)
const expanded = ref<ReadonlySet<string>>(new Set(['group:trigger', 'group:rule', 'group:event']))
const notice = ref('')
const triggerDialog = ref<{ identity: string | null; createNew: boolean } | null>(null)

// ── 草稿 ────────────────────────────────────────────────────────────────────────

const draft = ref<RecordDraft | null>(null)
const conflict = ref<{ active: RecordDraft; pendingRef: RecordRef } | null>(null)

const resolved = computed<ResolvedRow | null>(() =>
  selected.value === null ? null : resolveRecord(model.value, selected.value),
)

// ── 修订回落：目标消失 → 总览，不跳相邻 ──────────────────────────────────────────

watch(revision, () => {
  if (depsRecord.value !== null && resolveRecord(model.value, depsRecord.value) === null) {
    depsRecord.value = null
  }
  if (selected.value === null) return
  if (resolveRecord(model.value, selected.value) === null) {
    selected.value = null
    draft.value = null
    notice.value = '原目标已删除'
  }
})

// ── 跨面板定位 ──────────────────────────────────────────────────────────────────

let offFocus: (() => void) | null = null

function consumeFocus(): void {
  const request = takeFocus('behavior-drawer')
  if (request === null) return
  const row = resolveRecord(model.value, request.target)
  if (row === null) return
  revealRecord(request.target)
  // 同一目标再次定位只切入口，不重开记录，避免把未应用的草稿重置成文档值。
  if (selected.value !== null && request.target.kind !== 'trigger' && sameRecordRef(selected.value, request.target)) {
    return
  }
  if (request.target.kind === 'trigger') {
    openTrigger(request.target.identity)
    return
  }
  selectRecord(request.target)
}

/** 把给定记录所在的入口切到前台，并关掉临时替换的依赖单列。 */
function revealRecord(ref: RecordRef): void {
  closeDeps()
  if (ref.kind === 'trigger') {
    pane.value = 'triggers'
  } else if (ref.kind === 'rule' || ref.kind === 'binding') {
    pane.value = 'rules'
  } else if (ref.kind === 'event') {
    eventsMounted.value = true
    pane.value = 'events'
  }
}

function switchPane(next: Pane): void {
  pane.value = next
  if (next === 'events') eventsMounted.value = true
  closeDeps()
}

onMounted(() => {
  consumeFocus()
  offFocus = onFocus(() => consumeFocus())
})

onBeforeUnmount(() => {
  offFocus?.()
  clearFocus()
})

// ── 选择与草稿生命周期 ──────────────────────────────────────────────────────────

function openRecord(ref: RecordRef): void {
  draft.value = null
  selected.value = ref
  const row = resolveRecord(model.value, ref)
  if (row === null) return
  if (ref.kind === 'rule') {
    const ruleRow = row as RuleRow
    draft.value = { ref, isNew: false, body: cloneBody(ruleRow.node), dirty: false }
  } else if (ref.kind === 'binding') {
    const bindingRow = row as BindingRow
    draft.value = { ref, isNew: false, body: cloneBody(bindingRow.node), dirty: false }
  }
}

function selectRecord(ref: RecordRef): void {
  notice.value = ''
  if (draft.value !== null && draft.value.dirty && !sameRecordRef(draft.value.ref, ref)) {
    conflict.value = { active: draft.value, pendingRef: ref }
    return
  }
  openRecord(ref)
}

function resolveConflict(choice: 'apply' | 'discard' | 'cancel'): void {
  const current = conflict.value
  if (current === null) return
  if (choice === 'cancel') {
    conflict.value = null
    return
  }
  if (choice === 'apply') {
    const outcome = applyDraft(current.active)
    if (!outcome.ok) {
      conflict.value = null
      return
    }
  } else {
    draft.value = null
  }
  conflict.value = null
  openRecord(current.pendingRef)
}

function discardDraft(): void {
  draft.value = null
}

// ── 草稿应用（命令层事务 / 一次撤销）────────────────────────────────────────────

function applyDraft(entry: RecordDraft): CommitOutcome {
  if (entry.ref.kind === 'rule') return commitRuleDraft(entry)
  if (entry.ref.kind === 'binding') return commitBindingDraft(entry)
  return { ok: false, error: '该记录类型不可编辑', warnings: [] }
}

function commitRuleDraft(entry: RecordDraft): CommitOutcome {
  const ref = entry.ref
  if (ref.kind !== 'rule') return { ok: false, error: '当前草稿不是规则', warnings: [] }
  const body = entry.body
  const condition = isJsonObject(body.condition) ? body.condition : {}
  const actions = Array.isArray(body.actions) ? (body.actions as JsonObject[]) : []
  const policy = isJsonObject(body.policy) ? body.policy : {}

  if (entry.isNew) {
    const id = typeof body.id === 'string' ? body.id : ''
    const outcome = ctx.commands.commit(
      ruleAddIntent(model.value.rules.length, id, { condition, actions, policy }),
    )
    if (outcome.ok) afterApplied({ kind: 'rule', id })
    return outcome
  }

  const oldId = ref.id
  const newId = typeof body.id === 'string' ? body.id : oldId
  const intents: DocCommand[] = [
    ruleSetFieldsIntent(oldId, { policy, condition, actions }),
  ]
  if (newId !== oldId) intents.push(ruleSetIdIntent(oldId, newId))
  const outcome = ctx.commands.commitBatch(intents)
  if (outcome.ok) afterApplied({ kind: 'rule', id: newId })
  return outcome
}

function commitBindingDraft(entry: RecordDraft): CommitOutcome {
  const ref = entry.ref
  if (ref.kind !== 'binding') return { ok: false, error: '当前草稿不是绑定', warnings: [] }
  const body = entry.body

  if (entry.isNew) {
    const outcome = ctx.commands.commit(bindingAddIntent(model.value.bindings.length, body))
    if (outcome.ok) afterApplied({ kind: 'binding', id: String(body.id) })
    return outcome
  }

  const oldId = ref.id
  const newId = typeof body.id === 'string' ? body.id : oldId
  const intents: DocCommand[] = [
    bindingSetFieldsIntent(oldId, {
      gate: isJsonObject(body.gate) ? body.gate : undefined,
      control: typeof body.control === 'string' ? body.control : undefined,
      schedule: isJsonObject(body.schedule) ? body.schedule : undefined,
      exit: isJsonObject(body.exit) ? body.exit : undefined,
    }),
  ]
  if (newId !== oldId) intents.push(bindingSetIdIntent(oldId, newId))
  const outcome = ctx.commands.commitBatch(intents)
  if (outcome.ok) afterApplied({ kind: 'binding', id: newId })
  return outcome
}

function afterApplied(ref: RecordRef): void {
  draft.value = null
  selected.value = ref
}

function onApply(): void {
  if (draft.value === null) return
  const outcome = applyDraft(draft.value)
  if (!outcome.ok) {
    ctx.status.notify(outcome.error ?? '应用失败', 'error')
    return
  }
  if (outcome.warnings.length > 0) {
    ctx.status.notify(outcome.warnings.join('；'), 'warning')
  }
}

// ── 删除 / 复制 / 迁移 ──────────────────────────────────────────────────────────

function removeRule(row: RuleRow): void {
  const outcome = ctx.commands.commit(ruleRemoveIntent(row.id))
  if (!outcome.ok) ctx.status.notify(outcome.error ?? '删除失败', 'error')
}

function migrateRule(row: RuleRow, targetRuleId: string): void {
  const rootDoc = root.value
  if (rootDoc === null) return
  const referrers = row.bindings
  const commands: DocCommand[] = []
  for (const referrer of referrers) {
    const rewired: JsonObject = { ...referrer.node, rule: targetRuleId }
    commands.push({ kind: 'binding.remove', bindingId: referrer.ref.id })
    commands.push({ kind: 'binding.add', index: referrer.index, binding: rewired })
  }
  commands.push(ruleRemoveIntent(row.id))
  const outcome = ctx.commands.commitBatch(commands)
  if (!outcome.ok) ctx.status.notify(outcome.error ?? '迁移并删除失败', 'error')
}

function onDuplicateRule(row: RuleRow): void {
  const newId = suggestRecordId(model.value.refs.ruleIds, 'rule')
  // 复制只复制定义，不复制绑定（duplicateRule 口径）；副本 id 由调用方生成。
  const copy = duplicateRuleDefinition(row.node, newId)
  const outcome = ctx.commands.commit(
    ruleAddIntent(model.value.rules.length, newId, {
      condition: isJsonObject(copy.condition) ? copy.condition : {},
      actions: Array.isArray(copy.actions) ? (copy.actions as JsonObject[]) : [],
      policy: isJsonObject(copy.policy) ? copy.policy : {},
    }),
  )
  if (!outcome.ok) ctx.status.notify(outcome.error ?? '复制失败', 'error')
}

function removeBinding(row: BindingRow): void {
  const outcome = ctx.commands.commit({ kind: 'binding.remove', bindingId: row.ref.id })
  if (!outcome.ok) ctx.status.notify(outcome.error ?? '删除失败', 'error')
}

const bindingReferrers = computed(() => {
  const current = selected.value
  if (root.value === null || current === null || current.kind !== 'binding') return []
  return referencesToBinding(root.value, current.id)
})

// ── 工具条动作 ──────────────────────────────────────────────────────────────────

const selectedRuleRow = computed<RuleRow | null>(() => {
  if (resolved.value?.ref.kind === 'rule') return resolved.value as RuleRow
  if (resolved.value?.ref.kind === 'binding') {
    const binding = resolved.value as BindingRow
    return model.value.ruleById.get(binding.ruleId) ?? null
  }
  return null
})

const currentClipKey = computed(() => {
  const selection = ctx.selection
  return selection.domain === 'clip' ? selection.clipKey : null
})

const addRuleDisabled = computed(() => !docExists.value)
const addBindingDisabled = computed(
  () => !docExists.value || pane.value !== 'rules' || selectedRuleRow.value === null,
)
const addBindingDisabledReason = computed(() => {
  if (!docExists.value) return '当前无文档'
  if (pane.value !== 'rules') return '需切到规则视图并选择一条规则'
  return '需先选择一条规则'
})
const addEventDisabled = computed(() => !docExists.value || currentClipKey.value === null)

function addRule(): void {
  if (addRuleDisabled.value) return
  const id = suggestRecordId(model.value.refs.ruleIds, 'rule')
  const body = createDefaultRule(id)
  const ref: RecordRef = { kind: 'rule', id }
  draft.value = { ref, isNew: true, body, dirty: false }
  selected.value = ref
  switchPane('rules')
}

function addBinding(): void {
  const rule = selectedRuleRow.value
  if (addBindingDisabled.value || rule === null) return
  const id = suggestRecordId(model.value.refs.bindingIds, 'binding')
  const body: JsonObject = { id, rule: rule.id, clip: '', gate: { at: 0 } }
  const ref: RecordRef = { kind: 'binding', id }
  draft.value = { ref, isNew: true, body, dirty: false }
  selected.value = ref
  switchPane('rules')
}

function addTrigger(): void {
  if (!docExists.value) return
  switchPane('triggers')
  triggerDialog.value = { identity: null, createNew: true }
}

function addEvent(): void {
  if (addEventDisabled.value) return
  switchPane('events')
}

function toggleDeps(): void {
  if (depsOpen.value) {
    closeDeps()
    return
  }
  // 全量依赖是同一单列的全宽临时替换视图，事件 / 事实入口也可用；关闭后回到原入口。
  if (!docExists.value) return
  depsAll.value = true
  depsRecord.value = null
}

function openAllDeps(): void {
  if (!docExists.value) return
  depsAll.value = true
  depsRecord.value = null
}

/** 仅由详情内的显式按钮调用：只读挂载选中记录的依赖。 */
function openSelectedRecordDeps(): void {
  const ref = selected.value
  if (ref === null) return
  if (ref.kind !== 'trigger' && ref.kind !== 'rule' && ref.kind !== 'binding') return
  depsAll.value = false
  depsRecord.value = ref
}

function closeDeps(): void {
  depsAll.value = false
  depsRecord.value = null
}

function jumpTrigger(identity: string): void {
  openTrigger(identity)
}

function openTrigger(identity: string): void {
  const row = triggerRows.value.find((candidate) => candidate.identity === identity)
  if (row === undefined) {
    ctx.status.notify('触发器不存在', 'warning')
    return
  }
  const ref: RecordRef = { kind: 'trigger', identity }
  switchPane('triggers')
  // 同一触发器再次打开编辑弹窗时保留已选状态，不重开记录。
  if (selected.value === null || !sameRecordRef(selected.value, ref)) selectRecord(ref)
  triggerDialog.value = { identity, createNew: false }
}

function closeTrigger(): void {
  triggerDialog.value = null
}

function triggerSaved(identity: string): void {
  notice.value = '触发器已保存'
  switchPane('triggers')
  selectRecord({ kind: 'trigger', identity })
}

function triggerRemoved(): void {
  notice.value = '触发器已删除'
  selected.value = null
}

function triggerReordered(from: number, to: number): void {
  const moved = triggerRows.value.find((entry) => entry.node.index === to)
  if (moved !== undefined) selectRecord({ kind: 'trigger', identity: moved.identity })
  notice.value = `触发器已从第 ${from + 1} 位移到第 ${to + 1} 位`
}

function locateBinding(bindingId: string): void {
  switchPane('rules')
  selectRecord({ kind: 'binding', id: bindingId })
}

function locateRule(ruleId: string): void {
  switchPane('rules')
  selectRecord({ kind: 'rule', id: ruleId })
}

function openClip(clipKey: string): void {
  ctx.requestSelect({ domain: 'clip', clipKey })
}

function toggleGroup(key: string): void {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}

// ── 详情路由 ────────────────────────────────────────────────────────────────────

const ruleRow = computed(() => (resolved.value?.ref.kind === 'rule' ? (resolved.value as RuleRow) : null))
const bindingRow = computed(() => (resolved.value?.ref.kind === 'binding' ? (resolved.value as BindingRow) : null))
const triggerRow = computed(() => (resolved.value?.ref.kind === 'trigger' ? (resolved.value as TriggerRow) : null))

const structureView = computed<'triggers' | 'rules'>(() => (pane.value === 'rules' ? 'rules' : 'triggers'))
/** 依赖单列打开、或处于事件 / 事实入口时，筛选没有作用对象。 */
const treeVisible = computed(
  () => (pane.value === 'triggers' || pane.value === 'rules') && !depsOpen.value,
)

/** 选择仍然只有一份；只在当前入口包含它时渲染详情，避免跨入口误导。 */
const selectionInView = computed(() => {
  const ref = selected.value
  if (ref === null) return false
  if (pane.value === 'triggers') return ref.kind === 'trigger'
  if (pane.value === 'rules') return ref.kind === 'rule' || ref.kind === 'binding'
  if (pane.value === 'events') return ref.kind === 'event'
  return ref.kind === 'fact'
})

const selectedPaneLabel = computed(() => {
  const ref = selected.value
  if (ref === null) return ''
  if (ref.kind === 'trigger') return '触发器'
  if (ref.kind === 'rule' || ref.kind === 'binding') return '规则'
  if (ref.kind === 'event') return '事件'
  return '事实'
})

const paneLabel = computed(() => {
  if (pane.value === 'triggers') return '触发器'
  if (pane.value === 'rules') return '规则'
  if (pane.value === 'events') return '事件'
  return '事实'
})

const depsTitle = computed(() => {
  const ref = depsRecord.value
  if (ref === null) return '全部依赖'
  if (ref.kind === 'rule') return `规则 ${ref.id} 的依赖`
  if (ref.kind === 'binding') return `绑定 ${ref.id} 的依赖`
  if (ref.kind === 'trigger') return `触发器 ${ref.identity} 的依赖`
  return '依赖'
})

/** 触发器没有 DepsPane 的选中分支，这里只读展示其 requires 事实引用。 */
const triggerDeps = computed<FactReference[]>(() => {
  const ref = depsRecord.value
  const currentRoot = root.value
  if (ref === null || ref.kind !== 'trigger' || currentRoot === null) return []
  const row = model.value.triggerByIdentity.get(ref.identity)
  if (row === undefined) return []
  const index = factIndex(currentRoot, {
    scriptIds: model.value.selfScriptId ? new Set([model.value.selfScriptId]) : new Set(),
    clipIds: model.value.refs.clipIds,
    bindingIds: model.value.refs.bindingIds,
    selfScriptId: model.value.selfScriptId,
  })
  const prefix = `meta.triggers[${row.index}].requires`
  return index.references.filter((reference) => reference.location.startsWith(prefix))
})

/** 记录级只读依赖入口：触发器、规则与绑定都从详情内显式点击进入。 */
const showRecordDepsEntry = computed(
  () => selectionInView.value && (triggerRow.value !== null || ruleRow.value !== null || bindingRow.value !== null),
)

const detailTitle = computed(() => {
  if (ruleRow.value !== null) return `规则 ${ruleRow.value.id}`
  if (bindingRow.value !== null) return `绑定 ${bindingRow.value.ref.id}`
  if (triggerRow.value !== null) return `触发器 ${triggerRow.value.identity}`
  return ''
})

function revealSelected(): void {
  if (selected.value !== null) revealRecord(selected.value)
}

function handleDuplicateRule(): void {
  if (ruleRow.value !== null) onDuplicateRule(ruleRow.value)
}

function handleRemoveRule(): void {
  if (ruleRow.value !== null) removeRule(ruleRow.value)
}

function handleMigrateRule(target: string): void {
  if (ruleRow.value !== null) migrateRule(ruleRow.value, target)
}

function handleRemoveBinding(): void {
  if (bindingRow.value !== null) removeBinding(bindingRow.value)
}
</script>

<template>
  <div class="behavior-drawer">
    <!-- 工具条 -->
    <div class="behavior-drawer__toolbar">
      <div class="behavior-drawer__toolbar-group">
        <button type="button" :disabled="addRuleDisabled" :title="addRuleDisabled ? '当前无文档' : '新增规则'" @click="addRule">新增规则</button>
        <button type="button" :disabled="addBindingDisabled" :title="addBindingDisabled ? addBindingDisabledReason : '新增绑定'" @click="addBinding">新增绑定</button>
        <button type="button" :disabled="!docExists" title="在居中弹窗新建触发器" @click="addTrigger">添加触发器</button>
        <button type="button" :disabled="addEventDisabled" :title="addEventDisabled ? '需先选中一个片段' : '在当前片段新增事件'" @click="addEvent">新增事件</button>
        <button
          type="button"
          :disabled="!docExists"
          :aria-pressed="depsOpen"
          :title="depsOpen ? '关闭依赖，返回原视图' : !docExists ? '当前无文档' : '在同一单列查看全部依赖'"
          @click="toggleDeps"
        >{{ depsOpen ? '关闭依赖' : '依赖总览' }}</button>
      </div>
      <div class="behavior-drawer__toolbar-group">
        <input
          v-model="filter"
          type="search"
          placeholder="筛选…"
          class="behavior-drawer__filter"
          :disabled="!treeVisible"
          :title="treeVisible ? '筛选当前视图' : '当前视图没有可筛选的列表'"
        />
        <label class="behavior-drawer__dim-toggle" :title="treeVisible ? '仅高亮匹配项' : '当前视图没有可筛选的列表'">
          <input v-model="onlyMatch" type="checkbox" :disabled="!treeVisible" />
          仅高亮匹配
        </label>
      </div>
    </div>

    <!-- 入口页签：触发器 / 规则 / 事件 / 事实 -->
    <div class="behavior-drawer__tabs">
      <button type="button" :class="{ 'behavior-drawer__tab--active': pane === 'triggers' }" @click="switchPane('triggers')">触发器</button>
      <button type="button" :class="{ 'behavior-drawer__tab--active': pane === 'rules' }" @click="switchPane('rules')">规则</button>
      <button type="button" :class="{ 'behavior-drawer__tab--active': pane === 'events' }" @click="switchPane('events')">事件</button>
      <button type="button" :class="{ 'behavior-drawer__tab--active': pane === 'facts' }" @click="switchPane('facts')">事实</button>
    </div>

    <p v-if="notice" class="behavior-drawer__notice">{{ notice }}</p>

    <!-- 依赖：同一单列的全宽临时替换视图；隐藏原入口但不清选择 / 草稿，关闭即回原视图 -->
    <div v-if="depsOpen" class="behavior-drawer__deps-view">
      <div class="behavior-drawer__column-head">
        <span>{{ depsTitle }}</span>
        <div class="behavior-drawer__head-actions">
          <button v-if="depsRecord !== null" type="button" @click="openAllDeps">全部依赖</button>
          <button type="button" @click="closeDeps">返回{{ paneLabel }}</button>
        </div>
      </div>
      <DepsPane v-if="depsRecord === null || depsRecord.kind !== 'trigger'" :root="root" :model="model" :selected="depsRecord" />
      <section v-else class="behavior-drawer__trigger-deps">
        <p v-if="triggerDeps.length === 0" class="behavior-drawer__empty">该触发器没有外层前置（requires）事实引用。</p>
        <ul v-else class="behavior-drawer__deps-list">
          <li v-for="reference in triggerDeps" :key="`${reference.location}:${reference.name}`">
            <span class="behavior-drawer__deps-name">{{ reference.name }}</span>
            <span class="behavior-drawer__deps-status">{{ reference.status }}</span>
            <span class="behavior-drawer__deps-location">{{ reference.location }}</span>
          </li>
        </ul>
      </section>
    </div>

    <!-- 触发器 / 规则入口：单列竖向，列表在上、详情在下，各自在有限高度内滚动 -->
    <div v-show="!depsOpen && (pane === 'triggers' || pane === 'rules')" class="behavior-drawer__structure">
      <div class="behavior-drawer__column">
        <BehaviorTree
          class="behavior-drawer__tree"
          :view="structureView"
          :model="model"
          :selected="selected"
          :filter="filter"
          :only-match="onlyMatch"
          :expanded="expanded"
          @select="selectRecord"
          @jump-trigger="jumpTrigger"
          @toggle="toggleGroup"
        />
      </div>

      <div class="behavior-drawer__detail-panel">
        <div v-if="showRecordDepsEntry" class="behavior-drawer__detail-head">
          <span class="behavior-drawer__detail-title">{{ detailTitle }}</span>
          <button type="button" title="只读查看该记录的依赖，不离开当前编辑" @click="openSelectedRecordDeps">查看依赖</button>
        </div>

        <div class="behavior-drawer__detail">
          <p v-if="selected === null" class="behavior-drawer__empty">从上方选择一条记录查看详情。</p>

          <section v-else-if="!selectionInView" class="behavior-drawer__readonly">
            <p class="behavior-drawer__summary">选中的{{ selectedPaneLabel }}记录不在当前视图。</p>
            <button type="button" @click="revealSelected">切到{{ selectedPaneLabel }}</button>
          </section>

          <!-- 规则 -->
          <RuleDetail
            v-else-if="ruleRow !== null"
            :row="ruleRow"
            :draft="draft"
            :refs="model.refs"
            :model="model"
            :judgments="judgments"
            @apply="onApply"
            @discard="discardDraft"
            @duplicate="handleDuplicateRule"
            @remove="handleRemoveRule"
            @migrate="handleMigrateRule"
            @locate-binding="locateBinding"
          />

          <!-- 绑定 -->
          <BindingDetail
            v-else-if="bindingRow !== null"
            :row="bindingRow"
            :draft="draft"
            :refs="model.refs"
            :model="model"
            :clips="clips"
            :referrers="bindingReferrers"
            @apply="onApply"
            @discard="discardDraft"
            @remove="handleRemoveBinding"
            @locate-rule="locateRule"
          />

          <!-- 触发器摘要 -->
          <section v-else-if="triggerRow !== null" class="behavior-drawer__readonly">
            <p class="behavior-drawer__summary">{{ triggerRow.summary }}</p>
            <button type="button" @click="jumpTrigger(triggerRow.identity)">编辑触发器</button>
          </section>

          <p v-else class="behavior-drawer__empty">当前视图没有可显示的选中记录。</p>
        </div>
      </div>
    </div>

    <!-- 事件入口（冻结契约，另一位代理落盘）；首次进入后保持挂载，仅隐藏 -->
    <EventRecordsTab
      v-if="eventsMounted"
      v-show="!depsOpen && pane === 'events'"
      :doc-revision="revision"
      :selected="selected"
      @select="selectRecord"
      @open-clip="openClip"
    />

    <!-- 事实入口（冻结契约，另一位代理落盘） -->
    <FactInspectorTab v-if="pane === 'facts' && !depsOpen" :doc-revision="revision" />

    <!-- 草稿冲突询问 -->
    <div v-if="conflict !== null" class="behavior-drawer__conflict">
      <p>当前记录有未应用的草稿：应用后再切换，还是放弃草稿？</p>
      <div class="behavior-drawer__conflict-actions">
        <button type="button" @click="resolveConflict('apply')">应用并切换</button>
        <button type="button" @click="resolveConflict('discard')">放弃草稿</button>
        <button type="button" @click="resolveConflict('cancel')">取消</button>
      </div>
    </div>

    <TriggerDialog
      v-if="triggerDialog !== null"
      :rows="triggerRows"
      :meta="metaObject"
      :script-context="scriptContext"
      :initial-identity="triggerDialog.identity"
      :create-new="triggerDialog.createNew"
      @close="closeTrigger"
      @saved="triggerSaved"
      @removed="triggerRemoved"
      @reorder="triggerReordered"
    />
  </div>
</template>

<style scoped>
.behavior-drawer {
  display: flex;
  flex-direction: column;
  height: 100%;
  font-size: 11px;
}

.behavior-drawer__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
}

.behavior-drawer__toolbar-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.behavior-drawer__filter {
  font: inherit;
  width: 120px;
}

.behavior-drawer__dim-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--text-secondary);
}

.behavior-drawer__tabs {
  display: flex;
  gap: 2px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);
}

.behavior-drawer__tab--active {
  background: var(--bg-raised);
  border-bottom: 1px solid var(--focus, #4a90d9);
}

.behavior-drawer__notice {
  margin: 0;
  padding: 4px 8px;
  color: var(--warning, #b8860b);
}

.behavior-drawer__structure {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.behavior-drawer__column {
  display: flex;
  flex: 0 1 auto;
  flex-direction: column;
  width: 100%;
  max-height: 40%;
  min-height: 0;
  border-bottom: 1px solid var(--border);
}

.behavior-drawer__column-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
  font-weight: 600;
}

.behavior-drawer__head-actions {
  display: flex;
  gap: 6px;
}

.behavior-drawer__tree {
  flex: 1;
  min-height: 0;
}

.behavior-drawer__detail-panel {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.behavior-drawer__detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
}

.behavior-drawer__detail-title {
  font-weight: 600;
}

.behavior-drawer__detail {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
}

.behavior-drawer__deps-view {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.behavior-drawer__trigger-deps {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  padding: 10px 12px;
  overflow-y: auto;
}

.behavior-drawer__deps-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.behavior-drawer__deps-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
}

.behavior-drawer__deps-name {
  font-family: var(--font-mono, monospace);
  overflow-wrap: anywhere;
}

.behavior-drawer__deps-status {
  color: var(--text-muted);
  font-size: 10px;
}

.behavior-drawer__deps-location {
  margin-left: auto;
  color: var(--text-muted);
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  overflow-wrap: anywhere;
}

.behavior-drawer__empty {
  margin: 0;
  padding: 10px 12px;
  color: var(--text-muted);
}

.behavior-drawer__readonly {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
}

.behavior-drawer__summary {
  margin: 0;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-raised);
}

.behavior-drawer__conflict {
  position: absolute;
  right: 12px;
  bottom: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-raised);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
}

.behavior-drawer__conflict-actions {
  display: flex;
  gap: 6px;
}

button,
input,
select {
  font: inherit;
}
</style>
