const { contextBridge, ipcRenderer } = require('electron')

// 只暴露 typed `window.workbench`（形状来自 src/workbench/api/host.ts 的 WorkbenchBridge）
// 和 `window.editorFiles`（形状来自 src/env.d.ts）。
// 不暴露 ipcRenderer / require / process / fs / path；所有能力都是薄 IPC 封装。

const PLATFORM = ['win32', 'darwin', 'linux'].includes(process.platform) ? process.platform : 'linux'

/**
 * 启动主题缓存 + 真实系统外观：同步读一次，首屏应用 token 后再显示窗口（防白闪）。
 * `system` 是主进程在 system 模式下跟踪的真实值，供 renderer 的 system 模式启动解析。
 */
const initialThemePayload = ipcRenderer.sendSync('theme:initial')
const initialTheme =
  initialThemePayload !== null && typeof initialThemePayload === 'object'
    ? initialThemePayload.cache
    : null
const initialSystemTheme =
  initialThemePayload !== null && typeof initialThemePayload === 'object'
    ? initialThemePayload.system
    : null

function subscribe(channel, listener) {
  const wrapped = (_event, payload) => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => {
    ipcRenderer.removeListener(channel, wrapped)
  }
}

// ── 本机 MCP 自动化桥 ──────────────────────────────────────
//
// 主进程把回环 HTTP 请求经 `automation:request` 送到这里；页面通过
// `workbench.automation.install(handler)` 安装业务处理器。只主 frame 可用；
// 回执带回请求代次，重载后的旧回执由主进程丢弃。

const IS_MAIN_FRAME = typeof process.isMainFrame === 'boolean' ? process.isMainFrame : true
let automationHandler = null
let automationGeneration = 0

function automationError(requestId, code, message) {
  return { version: 1, requestId, ok: false, error: { code, message } }
}

function installAutomationHandler(handler) {
  if (!IS_MAIN_FRAME) throw new Error('automation.install 只能在主 frame 调用')
  if (typeof handler !== 'function') throw new TypeError('automation.install 需要处理函数')
  automationHandler = handler
  automationGeneration += 1
  const generation = automationGeneration
  ipcRenderer.send('automation:ready')
  // 同步卸载：只撤销本次注册；之后的 install 即使传入同一个函数也不受影响。
  return () => {
    if (automationGeneration !== generation) return
    automationGeneration += 1
    automationHandler = null
    ipcRenderer.send('automation:uninstall')
  }
}

if (IS_MAIN_FRAME) {
  ipcRenderer.on('automation:request', (_event, message) => {
    if (message === null || typeof message !== 'object') return
    const requestId = message.requestId
    const epoch = message.epoch
    const sequence = message.sequence
    const reply = (response) => {
      try {
        ipcRenderer.send('automation:reply', { requestId, epoch, sequence, response })
      } catch (error) {
        console.error('[automation] 回执无法发送', error)
      }
    }
    const handler = automationHandler
    if (typeof handler !== 'function') {
      reply(automationError(requestId, 'editor_not_ready', '编辑器尚未安装自动化处理器'))
      return
    }
    let result
    try {
      result = handler(message.envelope)
    } catch (error) {
      console.error('[automation] 处理请求失败', error)
      reply(automationError(requestId, 'internal_error', '编辑器自动化处理器失败'))
      return
    }
    Promise.resolve(result).then(
      (response) => reply(response),
      (error) => {
        console.error('[automation] 处理请求失败', error)
        reply(automationError(requestId, 'internal_error', '编辑器自动化处理器失败'))
      },
    )
  })
}

const workbench = {
  kind: 'electron',
  platform: PLATFORM,

  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onMaximizeChange: (listener) => subscribe('window:maximize-changed', listener),
    setBackground: (color) => ipcRenderer.send('theme:set-background', color),
    onCloseRequest: (listener) => subscribe('window:close-requested', listener),
    confirmClose: () => ipcRenderer.send('window:confirm-close'),
  },

  files: {
    openScript: () => ipcRenderer.invoke('files:open-script'),
    openFolder: () => ipcRenderer.invoke('files:open-folder'),
    saveScript: (defaultPath) => ipcRenderer.invoke('files:save-script', defaultPath),
    importTheme: () => ipcRenderer.invoke('files:import-theme'),
    confirm: (message, detail, buttons) => ipcRenderer.invoke('files:confirm', message, detail, buttons),
    readText: (path) => ipcRenderer.invoke('files:read-text', path),
    pickSubtitleFile: () => ipcRenderer.invoke('files:pick-subtitle'),
    readSubtitleFile: (path, encoding) => ipcRenderer.invoke('files:read-subtitle', path, encoding),
  },

  shell: {
    showItemInFolder: (path) => ipcRenderer.send('shell:show-item-in-folder', path),
    openExternal: (url) => ipcRenderer.send('shell:open-external', url),
  },

  theme: {
    setSource: (source) => ipcRenderer.send('theme:set-source', source),
    setWindowBackground: (color) => ipcRenderer.send('theme:set-background', color),
    onSystemChange: (listener) => subscribe('theme:system-changed', listener),
    initialTheme: () => initialTheme,
    initialSystemState: () => initialSystemTheme,
  },

  drafts: {
    list: () => ipcRenderer.invoke('drafts:list'),
    read: (draftId) => ipcRenderer.invoke('drafts:read', draftId),
    write: (record) => ipcRenderer.invoke('drafts:write', record),
    remove: (draftId) => ipcRenderer.invoke('drafts:remove', draftId),
  },

  menu: {
    sync: (items) => ipcRenderer.send('menu:sync', items),
    onCommand: (listener) => subscribe('menu:command', listener),
  },

  storage: {
    read: (name) => ipcRenderer.invoke('storage:read', name),
    write: (name, text) => ipcRenderer.invoke('storage:write', name, text),
    remove: (name) => ipcRenderer.invoke('storage:remove', name),
    list: (prefix) => ipcRenderer.invoke('storage:list', prefix),
    listCorrupt: (prefix) => ipcRenderer.invoke('storage:list-corrupt', prefix),
    exists: (path) => ipcRenderer.invoke('storage:exists', path),
    revealUserData: () => ipcRenderer.send('storage:reveal'),
  },

  // 纯文本写入；主进程只接受可信主窗口，不开放剪贴板读取。
  clipboard: {
    writeText: (text) => ipcRenderer.invoke('clipboard:write-text', text),
  },

  // 工作区：直接读写 <gameDir>/immersive_cinematics（不经模组）。
  workspace: {
    root: () => ipcRenderer.invoke('workspace:root'),
    setRoot: (path, create) => ipcRenderer.invoke('workspace:set-root', path, create),
    listScripts: () => ipcRenderer.invoke('workspace:list-scripts'),
    readScript: (path) => ipcRenderer.invoke('workspace:read-script', path),
    writeScript: (path, text) => ipcRenderer.invoke('workspace:write-script', path, text),
    removeScript: (path) => ipcRenderer.invoke('workspace:remove-script', path),
    scriptStamps: () => ipcRenderer.invoke('workspace:script-stamps'),
    scriptExists: (path) => ipcRenderer.invoke('workspace:script-exists', path),
  },

  // 旧版脚本扫描 / 转换：只处理当前工作区 scripts/，备份由主进程负责。
  legacy: {
    scan: () => ipcRenderer.invoke('legacy:scan'),
    convert: (items) => ipcRenderer.invoke('legacy:convert', items),
  },

  // 应用信息：版本只来自主进程 app.getVersion()（dev 读 package.json，打包后读注入值）。
  app: {
    version: () => ipcRenderer.invoke('app:version'),
  },

  // 自动更新（03）：版本复用 app:version；检查 / 安装 / 状态订阅走三条更新通道。
  // 只暴露这四个方法，不暴露 ipcRenderer，也不允许任意通道名。
  updates: {
    version: () => ipcRenderer.invoke('app:version'),
    check: () => ipcRenderer.invoke('updates:check'),
    install: () => ipcRenderer.invoke('updates:install'),
    onState: (listener) => {
      const off = subscribe('updates:state', listener)
      // 订阅时拉一次当前态：打开设置页能看到上一次检查的结果（不触发新的检查）。
      void ipcRenderer.invoke('updates:state').then((state) => listener(state)).catch(() => {})
      return off
    },
  },

  // WebUI 握手 token：异步取（主进程每次重读 token 文件，支持令牌轮换）；返回 Promise。
  webuiToken: () => ipcRenderer.invoke('webui:token'),

  // 本机 MCP 服务控制（Issue #7）：独立于 automation 端口，
  // 形状固定为 status / start / stop / clientConfig，均由主进程校验主窗口来源。
  mcp: {
    status: () => ipcRenderer.invoke('mcp:status'),
    start: () => ipcRenderer.invoke('mcp:start'),
    stop: () => ipcRenderer.invoke('mcp:stop'),
    clientConfig: () => ipcRenderer.invoke('mcp:clientConfig'),
  },

  // 本机 MCP 自动化：安装业务 handler（接收请求信封、返回响应信封，允许 Promise）。
  // 服务未启动时主进程没有监听，但桥保持同形；启动入口见上方 mcp 命名空间。
  automation: {
    install: (handler) => installAutomationHandler(handler),
    // 独占创建脚本：true = 已创建；false 只表示目标已存在；失败直接 reject。
    createScript: (relativePath, text) => {
      if (!IS_MAIN_FRAME) return Promise.reject(new Error('automation.createScript 只能在主 frame 调用'))
      return ipcRenderer.invoke('automation:create-script', relativePath, text)
    },
  },
}

// 目录 Schema 文件（Issue #1）：独立端口，形状见 src/env.d.ts。
// 无参弹原生对话框；'refresh' 只重读主进程记住的文件；不接受路径参数。
const editorFiles = {
  importSchema: (mode) => ipcRenderer.invoke('schema:import-file', mode),
}

contextBridge.exposeInMainWorld('workbench', workbench)
contextBridge.exposeInMainWorld('editorFiles', editorFiles)
