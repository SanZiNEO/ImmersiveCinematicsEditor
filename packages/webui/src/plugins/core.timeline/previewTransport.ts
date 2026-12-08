/**
 * 预览底栏传输控件契约（core.timeline 提供，core.workbench 消费）。
 *
 * 这里只放 token 与类型，不 import 任何组件：预览面板按 token 取控件，
 * 不静态依赖时间轴插件的 Vue 实现。
 */
import type { Component } from 'vue'
import { createServiceToken } from '../../workbench/api/services.ts'

export interface TimelinePreviewTransport {
  /** 由 core.timeline 提供的传输控件（播放头时间 / 播放 / 暂停 / 停止）。 */
  component: Component
}

export const TIMELINE_PREVIEW_TRANSPORT = createServiceToken<TimelinePreviewTransport>(
  'core.timeline 预览底栏传输控件',
)
