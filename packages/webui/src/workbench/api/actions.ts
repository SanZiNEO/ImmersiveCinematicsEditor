/**
 * 外壳动作端口（05 图面板 / 页头 / 命令共用）。
 *
 * 新建、打开、保存守卫、切页只有一份实现；插件不重复实现 `UnsavedGuard`。
 */
import type { RecentProject } from './preferences.ts'
import type { JsonValue } from '../../core/doc/types.ts'

/** 守卫结果：`proceed` 才允许继续。 */
export type GuardResult = 'proceed' | 'cancel' | 'failed'

/** 外壳动作端口。 */
export interface ShellActionsPort {
  newDocument(): Promise<void>
  openScriptFile(): Promise<void>
  openPath(path: string, kind?: RecentProject['kind']): Promise<void>
  openFolder(): Promise<void>
  revertDocument(): Promise<void>
  guard(): Promise<GuardResult>
  closeDocument(): void
  /** 文档页「返回项目」：经过同一未保存守卫。 */
  backToProject(): Promise<void>
  /** 打开当前文档的 id 改名对话框。 */
  openDocumentRename(): void
  /** 顶栏注册自身提供的文档改名对话框。 */
  setDocumentRenameHandler?(handler: (() => void) | null): void
  /** 打开设置弹窗（可带分区）。 */
  openSettings(sectionId?: string): void
  /** 外壳注册自身提供的设置弹窗；未注册时 `openSettings` 回退到设置页路由。 */
  setSettingsHandler?(handler: ((sectionId?: string) => void) | null): void
  /** 打开独立首启引导 surface。 */
  openOnboarding(): void
  /** 外壳注册引导 surface。 */
  setOnboardingHandler?(handler: (() => void) | null): void
  /** 打开独立只读 preferences JSON 查看器。 */
  openPreferencesJson(): void
  /** 外壳注册 JSON 查看器。 */
  setPreferencesJsonHandler?(handler: (() => void) | null): void
  /** 外壳注册首次新建使用的示例模板；返回的 JSON 不硬编码在代码里。 */
  setNewTemplateHandler?(handler: (() => Promise<JsonValue> | JsonValue) | null): void
  notify(message: string, severity?: 'info' | 'warning' | 'error'): void
}
