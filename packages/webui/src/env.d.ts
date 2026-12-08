/**
 * 渲染进程环境声明（preload 暴露的补充端口）。
 *
 * `window.editorFiles` 的形状必须与 `electron/preload.cjs`、
 * `electron/main.cjs` 的 `schema:import-file` 保持一致。它只负责把
 * `SchemaExporter.exportAll()` 的原始六段 JSON 读成文本；解析 / 对账由核心
 * `importSchemaText(text, localCatalog)` 完成。
 */

/** 目录 Schema 导入失败时的集中错误代码（主进程 `SCHEMA_IMPORT_ERRORS`）。 */
export type SchemaImportErrorCode =
  | 'cancelled'
  | 'invalid-request'
  | 'no-authorized-file'
  | 'invalid-extension'
  | 'not-found'
  | 'not-a-file'
  | 'too-large'
  | 'read-failed'
  | 'unavailable'

export type SchemaImportResult =
  | { ok: true; path: string; text: string }
  | { ok: false; error: SchemaImportErrorCode }

/** 目录 Schema 文件端口；只在 Electron 构建里存在（浏览器 dev 没有文件系统）。 */
export interface EditorFilesPort {
  /**
   * 无参调用弹原生对话框选择 JSON；传 `'refresh'` 只重读主进程记住的上一次
   * 成功选择。渲染层不能提供路径，主进程也不接受任意路径。
   */
  importSchema(mode?: 'refresh'): Promise<SchemaImportResult>
}

declare global {
  interface Window {
    /** preload 注入的目录 Schema 文件端口；纯浏览器 dev 不存在。 */
    editorFiles?: EditorFilesPort
  }
}
