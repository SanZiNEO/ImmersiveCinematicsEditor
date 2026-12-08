/**
 * 宿主入口（04-09）。
 *
 * 选择顺序：Electron（preload 暴露 `window.workbench`）→ ingame（Java HTTP 服务
 * 注入 `window.__IC_INGAME_HOST__`）→ 纯浏览器 dev（内存宿主）。
 * 浏览器 dev 会在控制台记录一条 info 诊断（浏览器不等于桌面宿主，不假装有文件系统）。
 */
import type { HostPort, IngameHostConfig, WorkbenchBridge } from '../api/host.ts'
import { createBrowserHost } from './browser/BrowserHost.ts'
import { createElectronHost } from './electron/ElectronHost.ts'
import { createIngameHost } from './ingame/IngameHost.ts'

declare global {
  interface Window {
    /** preload 注入的桥；只有 Electron 构建存在。 */
    workbench?: WorkbenchBridge
  }
}

/** 读取注入的 ingame 配置；形状不完整时按没有配置处理，不猜测部分字段。 */
function readIngameConfig(): IngameHostConfig | null {
  if (typeof window === 'undefined') return null
  const value = window.__IC_INGAME_HOST__
  if (value === null || typeof value !== 'object') return null
  if (typeof value.token !== 'string'
    || typeof value.version !== 'string'
    || typeof value.workspaceRoot !== 'string') {
    return null
  }
  return value
}

export function createHost(): HostPort {
  const bridge = typeof window === 'undefined' ? undefined : window.workbench
  if (bridge !== undefined && bridge !== null) {
    return createElectronHost(bridge)
  }
  const ingame = readIngameConfig()
  if (ingame !== null) {
    return createIngameHost(ingame)
  }
  console.info(
    '[workbench] 未检测到 window.workbench 或 ingame 配置，使用浏览器 dev 宿主：storage 仅内存、files 返回 null、无 nativeTheme；浏览器不持久化、不假装有文件系统。',
  )
  return createBrowserHost()
}
