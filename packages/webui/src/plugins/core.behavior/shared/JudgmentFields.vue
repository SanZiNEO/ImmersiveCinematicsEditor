<script setup lang="ts">
/**
 * 判定（judgment）字段编辑器：触发器条件树与规则条件树共用。
 *
 * 数据形态固定为 data = `{ id, args? }`；参数表来自 schema 的 `triggers.judgments`
 * （`CatalogIndex.judgments()`）。参数只接受静态值：标量 / 枚举 / 静态结构，不提供
 * 关键帧入口；已有的关键帧 / `{ value: ... }` 包装原样只读保留并明确提示。
 * 未知判定 id / 未知参数 / 未声明节点键一律只读保留，不静默删除。
 */
import { computed, ref } from 'vue'
import type { JsonObject, JsonValue } from '../../../core/doc/types.ts'
import { isFiniteNumber, isJsonObject } from '../../../core/doc/json.ts'
import type { FieldEntry, JudgmentCatalog } from '../../../core/schema/types.ts'
import {
  JUDGMENT_ID_PATTERN,
  findJudgment,
  isKeyframeEnvelope,
  judgmentArgAvailable,
  readJudgmentArgs,
  readJudgmentId,
} from '../../../features/behavior/judgment.ts'

const props = defineProps<{
  data: JsonObject
  judgments: readonly JudgmentCatalog[]
  disabled?: boolean
}>()

const emit = defineEmits<{
  'update:data': [data: JsonObject]
}>()

const args = computed<JsonObject>(() => readJudgmentArgs(props.data))
const id = computed<string | undefined>(() => readJudgmentId(props.data))
const entry = computed<JudgmentCatalog | undefined>(() => findJudgment(props.judgments, id.value))
const options = computed<readonly string[]>(() => props.judgments.map((item) => item.id))
const unknownCurrent = computed<boolean>(() =>
  props.judgments.length > 0 && id.value !== undefined && entry.value === undefined,
)
const idPatternOk = computed<boolean>(() => id.value === undefined || JUDGMENT_ID_PATTERN.test(id.value))

const declared = computed<readonly FieldEntry[]>(() => entry.value?.args ?? [])
const declaredKeys = computed<Set<string>>(() => new Set(declared.value.map((def) => def.key)))

/** data 顶层未声明键（切换类型留下的旧字段 / 非法平铺键），只读保留。 */
const extraNodeKeys = computed<[string, JsonValue][]>(() =>
  Object.entries(props.data).filter(([key]) =>
    key !== 'id'
    && (key !== 'args' || !isJsonObject(props.data.args))
    && !declaredKeys.value.has(key),
  ),
)

/** args 内未声明参数（判定定义变更 / 未知 id），只读保留。 */
const extraArgKeys = computed<[string, JsonValue][]>(() =>
  Object.entries(args.value).filter(([key]) => entry.value !== undefined && !declaredKeys.value.has(key)),
)

/** 参数若为时间轴包装（标量参数），只读展示并提示。 */
const keyframeKeys = computed<Set<string>>(() => {
  const out = new Set<string>()
  for (const def of declared.value) {
    const value = args.value[def.key]
    if (value !== undefined && def.type !== 'struct' && isKeyframeEnvelope(value)) out.add(def.key)
  }
  return out
})

const structErrors = ref<Record<string, string>>({})
const structDrafts = ref<Record<string, string>>({})

function emitData(next: JsonObject): void {
  emit('update:data', next)
}

function setId(value: string): void {
  if (value !== (id.value ?? '')) {
    structErrors.value = {}
    structDrafts.value = {}
  }
  const next: JsonObject = { ...props.data }
  if (value.length === 0) delete next.id
  else next.id = value
  emitData(next)
}

function onIdInput(event: Event): void {
  setId((event.target as HTMLInputElement).value.trim())
}

function setArg(key: string, value: JsonValue | undefined): void {
  const nextArgs: JsonObject = { ...args.value }
  if (value === undefined) delete nextArgs[key]
  else nextArgs[key] = value
  const next: JsonObject = { ...props.data }
  if (Object.keys(nextArgs).length > 0) next.args = nextArgs
  else delete next.args
  emitData(next)
}

function removeArg(key: string): void {
  structErrors.value = { ...structErrors.value, [key]: '' }
  structDrafts.value = { ...structDrafts.value, [key]: '' }
  setArg(key, undefined)
}

function numberText(value: JsonValue | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

function scalarText(value: JsonValue | undefined): string {
  return typeof value === 'string' || isFiniteNumber(value) ? String(value) : ''
}

function onScalarInput(def: FieldEntry, event: Event): void {
  const raw = (event.target as HTMLInputElement).value
  if (raw.length === 0) {
    setArg(def.key, undefined)
    return
  }
  if (def.type === 'int' || def.type === 'float' || def.type === 'nullable_float') {
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return
    setArg(def.key, parsed)
    return
  }
  setArg(def.key, raw)
}

function onNullableToggle(def: FieldEntry, event: Event): void {
  if ((event.target as HTMLInputElement).checked) {
    setArg(def.key, null)
    return
  }
  setArg(def.key, undefined)
}

function onEnumChange(def: FieldEntry, event: Event): void {
  const raw = (event.target as HTMLSelectElement).value
  setArg(def.key, raw.length === 0 ? undefined : raw)
}

function onBoolSelect(def: FieldEntry, event: Event): void {
  const raw = (event.target as HTMLSelectElement).value
  if (raw === '') setArg(def.key, undefined)
  else setArg(def.key, raw === 'true')
}

function structText(def: FieldEntry): string {
  const draft = structDrafts.value[def.key]
  if (draft !== undefined) return draft
  const value = args.value[def.key]
  return value === undefined ? '' : JSON.stringify(value, null, 2)
}

function onStructInput(def: FieldEntry, event: Event): void {
  structDrafts.value = { ...structDrafts.value, [def.key]: (event.target as HTMLTextAreaElement).value }
}

function onStructCommit(def: FieldEntry): void {
  const text = structText(def).trim()
  if (text.length === 0) {
    structErrors.value = { ...structErrors.value, [def.key]: '' }
    structDrafts.value = { ...structDrafts.value, [def.key]: '' }
    setArg(def.key, undefined)
    return
  }
  try {
    const parsed = JSON.parse(text) as JsonValue
    structErrors.value = { ...structErrors.value, [def.key]: '' }
    structDrafts.value = { ...structDrafts.value, [def.key]: '' }
    setArg(def.key, parsed)
  } catch (error) {
    structErrors.value = {
      ...structErrors.value,
      [def.key]: `JSON 语法错误：${error instanceof Error ? error.message : '无法解析'}`,
    }
  }
}

function available(def: FieldEntry): boolean {
  return judgmentArgAvailable(def, args.value, declared.value)
}

function hasValue(def: FieldEntry): boolean {
  return Object.prototype.hasOwnProperty.call(args.value, def.key)
}

function valueText(def: FieldEntry): string {
  return scalarText(args.value[def.key])
}

function defaultHint(def: FieldEntry): string {
  const parts: string[] = []
  if (def.hasDefault) parts.push(`缺省 ${JSON.stringify(def.default)}`)
  else if (def.required) parts.push('必填（无默认值）')
  if (isFiniteNumber(def.min) || isFiniteNumber(def.max)) {
    parts.push(`范围 ${isFiniteNumber(def.min) ? def.min : '-∞'} ~ ${isFiniteNumber(def.max) ? def.max : '+∞'}`)
  }
  if (def.requires !== undefined) parts.push(`requires=${def.requires}`)
  if (def.section !== undefined) parts.push(def.section)
  if (def.unit !== undefined) parts.push(`单位 ${def.unit}`)
  return parts.join('；')
}

function label(def: FieldEntry): string {
  return def.labelKey !== undefined && def.labelKey.length > 0 ? def.labelKey : def.key
}

function description(def: FieldEntry): string {
  return def.doc ?? ''
}

function isNumberType(def: FieldEntry): boolean {
  return def.type === 'int' || def.type === 'float' || def.type === 'nullable_float'
}
</script>

<template>
  <div class="judgment-fields">
    <label class="judgment-fields__field">
      <span class="judgment-fields__label">
        判定 id
        <span class="judgment-fields__required">*</span>
      </span>

      <select
        v-if="judgments.length > 0"
        class="judgment-fields__input"
        :value="id ?? ''"
        :disabled="disabled"
        @change="setId(($event.target as HTMLSelectElement).value)"
      >
        <option value="">（未选择判定）</option>
        <option v-for="option in options" :key="option" :value="option">{{ option }}</option>
        <option v-if="unknownCurrent" :value="id">{{ id }}（未注册，保留原文）</option>
      </select>

      <input
        v-else
        class="judgment-fields__input"
        type="text"
        :value="id ?? ''"
        :disabled="disabled"
        placeholder="modid:name（当前 schema 未提供判定定义）"
        @input="onIdInput"
      />

      <span v-if="!idPatternOk" class="judgment-fields__hint judgment-fields__hint--warn">
        判定 id 必须匹配 {{ JUDGMENT_ID_PATTERN.source }}
      </span>
      <span v-else-if="judgments.length === 0" class="judgment-fields__hint">
        当前 schema 没有 `triggers.judgments`；输入未注册 id 会保留原文并由诊断区报错。
      </span>
    </label>

    <!-- 未知 id：参数原文只读保留 -->
    <div v-if="entry === undefined" class="judgment-fields__readonly">
      <p v-if="id !== undefined" class="judgment-fields__warn">
        未知判定 id：{{ id }}；参数原文只读，不删除。
      </p>
      <p v-if="Object.keys(args).length === 0" class="judgment-fields__hint">无参数。</p>
      <code v-for="(value, key) in args" :key="key">
        {{ key }} = {{ JSON.stringify(value) }}
      </code>
    </div>

    <template v-else>
      <div
        v-for="def in declared"
        :key="def.key"
        class="judgment-fields__field"
        :class="{ 'judgment-fields__field--unavailable': !available(def) }"
      >
        <span class="judgment-fields__label">
          {{ label(def) }}
          <span v-if="def.required && !def.hasDefault" class="judgment-fields__required">*</span>
          <span class="judgment-fields__type">{{ def.type }}</span>
        </span>

        <p v-if="keyframeKeys.has(def.key)" class="judgment-fields__warn">
          该参数是时间轴包装（value / keyframes），判定只接受静态值；原文保留，清除后可重新填静态值。
          <button type="button" :disabled="disabled" @click="removeArg(def.key)">清除该参数</button>
        </p>

        <template v-else-if="!available(def)">
          <p class="judgment-fields__hint">前置条件不满足（requires={{ def.requires }}），该参数不可编辑。</p>
          <code v-if="hasValue(def)">{{ def.key }} = {{ JSON.stringify(args[def.key]) }}</code>
          <button v-if="hasValue(def)" type="button" :disabled="disabled" @click="removeArg(def.key)">
            清除该参数
          </button>
        </template>

        <template v-else>
          <select
            v-if="def.type === 'enum'"
            class="judgment-fields__input"
            :value="valueText(def)"
            :disabled="disabled"
            @change="onEnumChange(def, $event)"
          >
            <option value="">（省略 / 缺省）</option>
            <option v-for="option in def.enumValues ?? []" :key="option" :value="option">{{ option }}</option>
          </select>

          <select
            v-else-if="def.type === 'bool'"
            class="judgment-fields__input"
            :value="hasValue(def) ? String(args[def.key] === true) : ''"
            :disabled="disabled"
            @change="onBoolSelect(def, $event)"
          >
            <option value="">（省略 / 缺省）</option>
            <option value="true">true</option>
            <option value="false">false</option>
          </select>

          <template v-else-if="def.type === 'nullable_float'">
            <label class="judgment-fields__null">
              <input
                type="checkbox"
                :checked="hasValue(def) && args[def.key] === null"
                :disabled="disabled"
                @change="onNullableToggle(def, $event)"
              />
              null
            </label>
            <input
              class="judgment-fields__input"
              type="number"
              step="any"
              :value="numberText(args[def.key])"
              :disabled="disabled || args[def.key] === null"
              @input="onScalarInput(def, $event)"
            />
          </template>

          <input
            v-else-if="isNumberType(def)"
            class="judgment-fields__input"
            type="number"
            :step="def.type === 'int' ? '1' : 'any'"
            :value="numberText(args[def.key])"
            :disabled="disabled"
            @input="onScalarInput(def, $event)"
          />

          <textarea
            v-else-if="def.type === 'struct'"
            class="judgment-fields__textarea"
            :value="structText(def)"
            :disabled="disabled"
            spellcheck="false"
            @input="onStructInput(def, $event)"
            @blur="onStructCommit(def)"
          />

          <input
            v-else
            class="judgment-fields__input"
            type="text"
            :value="valueText(def)"
            :disabled="disabled"
            @input="onScalarInput(def, $event)"
          />

          <span v-if="def.type === 'struct' && structErrors[def.key]" class="judgment-fields__hint judgment-fields__hint--warn">
            {{ structErrors[def.key] }}
          </span>
          <span class="judgment-fields__hint">{{ defaultHint(def) }}</span>
          <span v-if="description(def)" class="judgment-fields__description">{{ description(def) }}</span>
        </template>
      </div>

      <div v-if="extraArgKeys.length > 0" class="judgment-fields__readonly">
        <p class="judgment-fields__warn">未声明参数（判定定义里没有），只读保留：</p>
        <code v-for="entry in extraArgKeys" :key="entry[0]">{{ entry[0] }} = {{ JSON.stringify(entry[1]) }}</code>
      </div>
    </template>

    <div v-if="extraNodeKeys.length > 0" class="judgment-fields__readonly">
      <p class="judgment-fields__warn">判定节点上的未声明键，只读保留：</p>
      <code v-for="entry in extraNodeKeys" :key="entry[0]">{{ entry[0] }} = {{ JSON.stringify(entry[1]) }}</code>
    </div>
  </div>
</template>

<style scoped>
.judgment-fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.judgment-fields__field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.judgment-fields__field--unavailable {
  opacity: 0.8;
}

.judgment-fields__label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-muted, #999);
}

.judgment-fields__required {
  color: var(--error, #e05555);
}

.judgment-fields__type {
  font-size: 10px;
  padding: 0 4px;
  border: 1px solid var(--border, #444);
  border-radius: 3px;
}

.judgment-fields__input,
.judgment-fields__textarea {
  font: inherit;
  font-size: 12px;
  padding: 4px 6px;
  border: 1px solid var(--border, #444);
  border-radius: 4px;
  background: var(--panel-bg, #1c1c1c);
  color: var(--text, #eee);
}

.judgment-fields__textarea {
  min-height: 72px;
  font-family: var(--font-mono, monospace);
  resize: vertical;
}

.judgment-fields__null {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted, #999);
}

.judgment-fields__hint,
.judgment-fields__description {
  font-size: 10px;
  color: var(--text-muted, #999);
}

.judgment-fields__hint--warn,
.judgment-fields__warn {
  margin: 0;
  font-size: 10px;
  color: var(--warning, #b8860b);
}

.judgment-fields__readonly {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border: 1px dashed var(--border, #444);
  border-radius: 4px;
  font-size: 11px;
}

.judgment-fields__readonly code {
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  color: var(--text-muted, #999);
  word-break: break-all;
}

button {
  font: inherit;
  font-size: 11px;
}
</style>
