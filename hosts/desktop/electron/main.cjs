const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeTheme, screen, session, shell } = require('electron')
const crypto = require('crypto')
const fs = require('fs')
const fsp = require('node:fs/promises')
const os = require('os')
const path = require('path')
const { fileURLToPath } = require('url')
const { createUpdater } = require('./updater.cjs')
const { scanWorkspace: scanLegacyV3, convertFiles: convertLegacyV3Files } = require('./legacyV3Fs.cjs')
const { createAutomationTransport, isAutomationEnabled } = require('./automationTransport.cjs')

const APP_TITLE = 'Immersive Cinematics Editor'

// 窗口默认值与最小尺寸（04-09）。
const DEFAULT_WIDTH = 1600
const DEFAULT_HEIGHT = 900
const MIN_WIDTH = 1280
const MIN_HEIGHT = 720
const WINDOW_STATE_DEBOUNCE_MS = 500
const OVERLAY_HEIGHT = 36

// 草稿约束（04-08/04-09）。
const DRAFT_MAX_BYTES = 5 * 1024 * 1024
const DRAFT_MAX_COUNT = 50
const DRAFT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/

// 字幕导入约束（12-12）：扩展名白名单 + 大小上限；解码失败给信号，不猜编码。
const SUBTITLE_MAX_BYTES = 2 * 1024 * 1024
const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt'])

// 目录 Schema 导入（Issue #1）：只读、只接受 .json；路径只能来自原生对话框。
const SCHEMA_IMPORT_MAX_BYTES = 32 * 1024 * 1024
const SCHEMA_IMPORT_EXPORTS_DIR = 'exports'
const SCHEMA_IMPORT_FILE_NAME = 'schema.json'

/** 目录 Schema 导入的集中错误代码：UI 只对接这些稳定字符串，不解析消息文本。 */
const SCHEMA_IMPORT_ERRORS = Object.freeze({
  cancelled: 'cancelled',
  invalidRequest: 'invalid-request',
  noAuthorizedFile: 'no-authorized-file',
  invalidExtension: 'invalid-extension',
  notFound: 'not-found',
  notAFile: 'not-a-file',
  tooLarge: 'too-large',
  readFailed: 'read-failed',
  unavailable: 'unavailable',
})

// 启动底色兜底（preferences.json 没有 themeCache 时）：与默认浅色主题一致。
const DEFAULT_BACKGROUND = '#f3eee4'
const DEFAULT_SYMBOL_COLOR = '#2b2620'

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:*",
  "object-src 'none'",
  "frame-src 'none'",
].join('; ')

// storage 端口白名单：三个固定文件 + themes/、drafts/ 命名空间。
const STORAGE_ROOT_FILES = new Set(['preferences.json', 'layout.json', 'window-state.json', 'graph-layout.json'])
const STORAGE_NAMESPACES = ['themes', 'drafts']

const APPEARANCES = new Set(['dark', 'light', 'high-contrast'])
const MENU_GROUPS = ['file', 'edit', 'view', 'plugins', 'help']

const DIST_ROOT = path.join(__dirname, '..', '..', '..', 'packages', 'webui', 'dist')
const PRELOAD_PATH = path.join(__dirname, 'preload.cjs')
/** 运行时窗口/任务栏图标（构建产物里随 hosts/desktop/electron/ 一起打包）。 */
const WINDOW_ICON_PATH = path.join(__dirname, 'icon.png')
// 可选：dev server URL（正常 `electron .` 加载 packages/webui/dist；开发时可指向 vite）。
const DEV_SERVER_URL = process.env.ELECTRON_RENDERER_URL || process.env.IC_EDITOR_DEV_URL || ''

let mainWindow = null
let closeConfirmed = false
let quitRequested = false
let lastMenuState = []
let lastWindowBackground = DEFAULT_BACKGROUND
// 真实系统外观：themeSource 被 manual 主题固定后 shouldUseDarkColors 不再反映 OS，
// 单独记录最后一次 system 模式下的值，供启动/reload 时 system 模式解析。
// app ready 后（registerIpcHandlers）初始化，避免在 ready 前触碰 nativeTheme。
let realSystemState = null
let windowStateAdapter = null
/** 03：更新实例（registerIpcHandlers 里创建，whenReady 里 start）。 */
let updater = null
/** 03：安装前守卫的挂起请求（等渲染层 UnsavedGuard 走完 close 流程）。 */
let pendingInstall = null
/**
 * 本机 MCP 服务传输：随应用常驻（页面握手先注册）；监听由界面启停，
 * IC_EDITOR_AUTOMATION=1 / 非空 IC_EDITOR_TOKEN 仍保留自动启动入口。
 */
let automationTransport = null

/** 经 file 对话框 / 最近项目批准过的路径（shell 端口白名单）。 */
const approvedShellPaths = new Set()

/**
 * 目录 Schema 导入：主进程记住的上一次成功读取的文件。
 * 只由无参导入（原生对话框）更新；`refresh` 只能重读它，渲染层不提供路径。
 */
let authorizedSchemaFile = null

// ── 基础工具 ────────────────────────────────────────────────

// 测试/多实例隔离：允许用 IC_EDITOR_USER_DATA 覆盖 userData（E2E 用临时目录，
// 避免把测试语言/主题写进真实用户数据）。必须在 app ready 之前设置。
const USER_DATA_OVERRIDE = process.env.IC_EDITOR_USER_DATA
if (USER_DATA_OVERRIDE && USER_DATA_OVERRIDE.trim()) {
  const overrideDir = path.resolve(USER_DATA_OVERRIDE.trim())
  fs.mkdirSync(overrideDir, { recursive: true })
  app.setPath('userData', overrideDir)
}

function userDataDir() {
  return app.getPath('userData')
}

function webuiTokenFile() {
  const override = process.env.IC_WEBUI_TOKEN_FILE
  if (override && override.trim()) return override.trim()
  return path.join(os.homedir(), '.immersivecinematics', 'webui-token')
}

/**
 * WebUI 握手 token：异步读文件（游戏重启会轮换 token，每次连接前重新取）。
 * 读不到返回空串，由渲染层如实显示「缺少 token」，不伪造令牌。
 */
async function readWebuiToken() {
  try {
    const text = await fsp.readFile(webuiTokenFile(), 'utf8')
    return text.trim()
  } catch {
    return ''
  }
}

/** 主题 token 是纯 CSS 字面量；主进程只接受无注入风险的颜色字符串。 */
function isColorLiteral(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 64
    && /^[#a-zA-Z0-9(),.%\s-]+$/.test(value)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function intersects(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  if (width <= 0 || height <= 0) return null
  return { width, height }
}

function isVisibleOnArea(bounds, area) {
  const overlap = intersects(bounds, area)
  return overlap !== null && overlap.width >= 64 && overlap.height >= 32
}

function clampSize(width, height, area) {
  const maxWidth = Math.max(MIN_WIDTH, Math.round(area.width))
  const maxHeight = Math.max(MIN_HEIGHT, Math.round(area.height))
  return {
    width: Math.min(Math.max(Math.round(width), MIN_WIDTH), maxWidth),
    height: Math.min(Math.max(Math.round(height), MIN_HEIGHT), maxHeight),
  }
}

function centerInside(area, width, height) {
  return {
    x: Math.max(area.x, Math.round(area.x + (area.width - width) / 2)),
    y: Math.max(area.y, Math.round(area.y + (area.height - height) / 2)),
    width,
    height,
  }
}

function clampInside(bounds, area) {
  const size = clampSize(bounds.width, bounds.height, area)
  const maxX = Math.max(area.x, Math.round(area.x + area.width - size.width))
  const maxY = Math.max(area.y, Math.round(area.y + area.height - size.height))
  return {
    x: Math.min(Math.max(Math.round(bounds.x), area.x), maxX),
    y: Math.min(Math.max(Math.round(bounds.y), area.y), maxY),
    width: size.width,
    height: size.height,
  }
}

/**
 * 同步原子写（**仅保留给窗口状态 `window-state.json`**：防抖保存 + 关闭 flush，
 * 单文件、KB 级、不在脚本/资源热路径上）。其余 IPC 文件读写一律用
 * `atomicWriteTextAsync` / `fsp` 异步版本。
 *
 * **不生成 `.bak`**：工作区脚本可能有上万个，逐个备份既浪费空间又拖慢写入；
 * 版本历史交给 git（工作区本身就是仓库），损坏文件另有 `quarantineCorrupt` 单独处理。
 */
function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // ignore
    }
    throw error
  }
}

function writeJsonAtomic(file, value) {
  atomicWriteText(file, JSON.stringify(value, null, 2))
}

/** 异步原子写（IPC 热路径用；不生成 `.bak`，版本历史交给 git）。 */
async function atomicWriteTextAsync(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  try {
    await fsp.writeFile(tmp, text, 'utf8')
    await fsp.rename(tmp, file)
  } catch (error) {
    try {
      await fsp.unlink(tmp)
    } catch {
      // ignore
    }
    throw error
  }
}

async function writeJsonAtomicAsync(file, value) {
  await atomicWriteTextAsync(file, JSON.stringify(value, null, 2))
}

/**
 * 有界并发映射：一次 `Promise.all` 可能对上万个文件打爆文件句柄与事件循环，
 * 这里用固定数量的 worker 消费队列，结果按原顺序回传。
 */
async function mapBounded(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

/** 脚本 stat 并发上限（增量扫描热路径）。 */
const SCRIPT_STAT_CONCURRENCY = 16
/** 目录遍历中每收集多少条目让出一次事件循环，避免长递归阻塞主进程。 */
const WALK_YIELD_BUDGET = 64

// ── 工作区（<gameDir>/immersive_cinematics）───────────────
//
// 编辑器直接读写这里的脚本与资源，不经模组 WebSocket：
// 一次目录扫描拿全量路径，按 mtime+size 做增量解析（10 万脚本可用）。
// 注意：脚本写入不生成 .bak（脚本是用户作品，不引入备份文件）。

const WORKSPACE_DIR_NAME = 'immersive_cinematics'
const WORKSPACE_SCRIPTS_DIR = 'scripts'
const WORKSPACE_MARKER_FILE = 'workspace.json'

/**
 * 归一化用户选择的工作区路径。
 *
 * 用户可能选游戏目录、`immersive_cinematics` 本身，或它的 `scripts` 子目录；
 * 最后一种必须折回 `immersive_cinematics`，否则会把 `scripts/scripts` 当成
 * 真正的脚本目录，扫描结果永远是空图。
 */
function normalizeWorkspaceRootPath(target) {
  const resolved = path.resolve(target)
  if (path.basename(resolved).toLowerCase() === WORKSPACE_SCRIPTS_DIR) {
    const parent = path.dirname(resolved)
    if (path.basename(parent).toLowerCase() === WORKSPACE_DIR_NAME) {
      return parent
    }
  }
  return resolved
}

/** 显式根候选：拒绝 UNC / 设备 / 远程路径；空串返回 null。 */
function workspaceRootCandidate(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '' || isRemoteOrDevicePath(text)) return null
  const root = normalizeWorkspaceRootPath(text)
  return isRemoteOrDevicePath(root) ? null : root
}

/** 工作区根：用户显式设置过的优先，其次猜游戏目录旁的默认位置。 */
function workspaceRootFile() {
  return path.join(userDataDir(), WORKSPACE_MARKER_FILE)
}

/** 工作区根：显式设置过的优先；E2E 可用 `IC_EDITOR_WORKSPACE` 直接指定。 */
async function readWorkspaceRoot() {
  const override = process.env.IC_EDITOR_WORKSPACE
  if (typeof override === 'string' && override.trim() !== '') {
    return workspaceRootCandidate(override)
  }
  try {
    const raw = JSON.parse(await fsp.readFile(workspaceRootFile(), 'utf8'))
    const root = typeof raw?.root === 'string' ? raw.root.trim() : ''
    return root === '' ? null : workspaceRootCandidate(root)
  } catch {
    return null
  }
}

function scriptsDirOf(root) {
  return path.join(root, WORKSPACE_SCRIPTS_DIR)
}

/** 归一化脚本相对路径：只接受 `scripts/` 下的 .json，拒绝绝对路径、`..` 与 Win32 非法字符。 */
function normalizeScriptRelative(relativePath) {
  if (typeof relativePath !== 'string') return null
  const raw = relativePath.replace(/\\/g, '/').trim()
  if (raw === '' || raw.length > 512) return null
  if (!raw.toLowerCase().endsWith('.json')) return null
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null
    // 冒号单独拒绝：`a:stream.json` 在 NTFS 上是备用数据流（ADS），不是脚本文件。
    // 其余 Win32 非法字符与结尾的点 / 空格也会被文件系统静默改写。
    if (/[<>:"|?*\u0000-\u001f]/.test(segment)) return null
    if (/[. ]$/.test(segment)) return null
  }
  return segments.join('/')
}

function scriptAbsolutePath(root, relativePath) {
  const normalized = normalizeScriptRelative(relativePath)
  if (normalized === null) throw new Error(`工作区: 非法脚本路径 ${String(relativePath)}`)
  const full = path.join(scriptsDirOf(root), ...normalized.split('/'))
  // 二次防线：拼出来的路径必须仍在 scripts/ 下。
  const base = path.resolve(scriptsDirOf(root))
  if (!path.resolve(full).startsWith(base + path.sep) && path.resolve(full) !== base) {
    throw new Error(`工作区: 路径越界 ${normalized}`)
  }
  return full
}

/** 递归列出脚本相对路径（跳过隐藏目录、链接与 .bak/.tmp）；异步遍历，分批让出事件循环。 */
async function listScriptFiles(root) {
  const resolved = await resolveScriptsRoot(root, false)
  if (resolved.realScripts === null) return []
  const base = scriptsDirOf(root)
  const out = []
  let yieldBudget = 0
  const walk = async (dir, prefix) => {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const name = entry.name
      if (name.startsWith('.')) continue
      // 不跟随 symlink / junction：外部链接可能把遍历带出工作区。
      if (entry.isSymbolicLink()) continue
      const relative = prefix === '' ? name : `${prefix}/${name}`
      if (entry.isDirectory()) {
        await walk(path.join(dir, name), relative)
        continue
      }
      if (!entry.isFile()) continue
      if (!name.toLowerCase().endsWith('.json')) continue
      if (name.endsWith('.bak') || name.includes('.tmp-')) continue
      out.push(relative)
      yieldBudget += 1
      if (yieldBudget >= WALK_YIELD_BUDGET) {
        yieldBudget = 0
        await Promise.resolve()
      }
    }
  }
  await walk(base, '')
  out.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  return out
}

/** 脚本指纹（`mtime:size`）；增量扫描用。stat 有界并发，不一次性 `Promise.all` 上万个。 */
async function scriptStamps(root) {
  const files = await listScriptFiles(root)
  const pairs = await mapBounded(files, SCRIPT_STAT_CONCURRENCY, async (relative) => {
    try {
      const stat = await fsp.stat(scriptAbsolutePath(root, relative))
      return [relative, `${Math.round(stat.mtimeMs)}:${stat.size}`]
    } catch {
      // 扫描与 stat 之间被删掉：当作不存在，下次扫描自然消失。
      return null
    }
  })
  const stamps = {}
  for (const pair of pairs) {
    if (pair !== null) stamps[pair[0]] = pair[1]
  }
  return stamps
}

async function requireWorkspaceRoot() {
  const root = await readWorkspaceRoot()
  if (root === null) throw new Error('工作区未设置：请先选择游戏目录')
  return root
}

/**
 * 远程 / 设备路径：UNC、`\\?\`、`\\.\`（POSIX 下 `//` 同样拒绝）。
 * Windows 把 `/` 与 `\` 都当分隔符，混写（`\\/`、`/\`）同样按远程路径处理。
 */
function isRemoteOrDevicePath(target) {
  if (typeof target !== 'string') return false
  const text = target.trim().replace(/\//g, '\\')
  return text.startsWith('\\\\')
}

/**
 * realpath 后的远程判定：只接受 `\\?\C:\...` 这类本机盘符卷前缀；
 * UNC、`\\.\`、`\\?\UNC\` / `\\?\GLOBALROOT\` / `\\?\Volume{...}` 等
 * 未识别的设备前缀一律拒绝。
 */
function isRemoteResolvedPath(target) {
  if (typeof target !== 'string') return false
  const text = target.trim().replace(/\//g, '\\')
  if (!text.startsWith('\\\\')) return false
  return !/^\\\\\?\\[a-zA-Z]:(?:\\|$)/.test(text)
}

/**
 * 工作区脚本 I/O 的统一边界错误。exists/read/write/create 遇到链接越界时
 * 都抛这个 code，调用方不会把「越界」误判成「不存在」。
 */
const WORKSPACE_BOUNDARY_CODE = 'EWORKSPACEBOUNDARY'

function workspaceBoundaryError(message) {
  const error = new Error(message)
  error.code = WORKSPACE_BOUNDARY_CODE
  return error
}

/** 从目标路径向上找最近一个已存在目录（用于 realpath 越界检查）。 */
async function nearestExistingDirectory(target) {
  let current = path.resolve(target)
  while (true) {
    try {
      const stat = await fsp.stat(current)
      if (stat.isDirectory()) return current
      throw new Error(`工作区: 路径的上级不是目录 ${current}`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
}

/**
 * 解析工作区 scripts 的真实根：
 * - root / scripts 都经 realpath；
 * - scripts 必须在 root 内，拒绝 symlink / junction 把脚本目录引到工作区外；
 * - scripts 或 root 缺失：create 时建立，只读时返回 `realScripts: null`（等价于没有脚本）。
 */
async function resolveScriptsRoot(root, create) {
  if (isRemoteOrDevicePath(root)) {
    throw workspaceBoundaryError('工作区: 不支持远程或设备路径')
  }
  let realRoot
  try {
    realRoot = await fsp.realpath(root)
  } catch (error) {
    if (error?.code !== 'ENOENT' || !create) {
      if (error?.code === 'ENOENT') return { realRoot: null, realScripts: null, scriptsRoot: scriptsDirOf(root) }
      throw error
    }
    await fsp.mkdir(root, { recursive: true })
    realRoot = await fsp.realpath(root)
  }
  if (isRemoteResolvedPath(realRoot)) {
    throw workspaceBoundaryError('工作区: 解析后的根指向远程路径')
  }
  const scriptsRoot = scriptsDirOf(root)
  let realScripts
  try {
    realScripts = await fsp.realpath(scriptsRoot)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    if (!create) return { realRoot, realScripts: null, scriptsRoot }
    await fsp.mkdir(scriptsRoot, { recursive: true })
    realScripts = await fsp.realpath(scriptsRoot)
  }
  if (!isInsidePath(realRoot, realScripts)) {
    throw workspaceBoundaryError('工作区: scripts 目录经链接越出工作区')
  }
  return { realRoot, realScripts, scriptsRoot }
}

/**
 * read / write / exists / create / remove 共用的脚本路径解析：
 * 先做相对路径归一化，再把目标父目录与已存在目标经 realpath 收束到真实 scripts/。
 * write 会建立父目录；只读不创建任何目录。
 */
async function resolveScriptFile(root, relativePath, write) {
  const file = scriptAbsolutePath(root, relativePath)
  const { realScripts } = await resolveScriptsRoot(root, write)
  if (realScripts === null) return { file, realScripts: null }

  const parent = path.dirname(file)
  const existing = await nearestExistingDirectory(parent)
  if (existing !== null) {
    const realExisting = await fsp.realpath(existing)
    if (!isInsidePath(realScripts, realExisting)) {
      throw workspaceBoundaryError('工作区: 脚本路径经链接越出工作区')
    }
  }
  if (write) {
    await fsp.mkdir(parent, { recursive: true })
    const realParent = await fsp.realpath(parent)
    if (!isInsidePath(realScripts, realParent)) {
      throw workspaceBoundaryError('工作区: 脚本路径经链接越出工作区')
    }
  }

  // 已存在的目标本身也必须是真实 scripts/ 内文件：read/exists 不能跟随外部链接。
  let realTarget = null
  try {
    realTarget = await fsp.realpath(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (realTarget !== null && !isInsidePath(realScripts, realTarget)) {
    throw workspaceBoundaryError('工作区: 脚本路径经链接越出工作区')
  }
  return { file, realScripts }
}

// ── 目录 Schema 导入（Issue #1）──────────────────────────────
//
// 渲染层永远不提供待读路径：无参导入走原生对话框；`refresh` 只重读主进程
// 记住的上一次成功选择。六段内容 / 版本的语义校验留给核心 importSchemaText，
// 这里只负责文件层面的安全校验与可识别错误。

/**
 * 由工作区根推导导入对话框的初始位置：
 * `<gameDir>/immersive_cinematics/exports/schema.json`。
 *
 * 工作区根本身就是 `immersive_cinematics`（`workspace.json` 的既有语义），
 * 所以游戏目录取它的父目录；未知时返回 `undefined`，让系统选择器决定。
 */
function schemaImportDefaultPath(root) {
  if (typeof root !== 'string' || root.trim() === '') return undefined
  const resolved = path.resolve(root.trim())
  const gameDir = path.basename(resolved).toLowerCase() === WORKSPACE_DIR_NAME
    ? path.dirname(resolved)
    : resolved
  return path.join(gameDir, WORKSPACE_DIR_NAME, SCHEMA_IMPORT_EXPORTS_DIR, SCHEMA_IMPORT_FILE_NAME)
}

/** 读一个已授权的 Schema 文件；失败返回集中错误代码，不把异常抛给 IPC 层。 */
async function readSchemaFile(file) {
  if (typeof file !== 'string' || file.trim() === '') {
    return { ok: false, error: SCHEMA_IMPORT_ERRORS.noAuthorizedFile }
  }
  const resolved = path.resolve(file)
  if (!resolved.toLowerCase().endsWith('.json')) {
    return { ok: false, error: SCHEMA_IMPORT_ERRORS.invalidExtension }
  }
  // O_NONBLOCK：POSIX 下直接打开 FIFO 会等到写端出现；对普通文件没有副作用，
  // Windows 未定义该标志（按 0 处理），非常规文件交给句柄上的 stat 判定。
  let handle
  try {
    handle = await fsp.open(resolved, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
  } catch (error) {
    return {
      ok: false,
      error: error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        ? SCHEMA_IMPORT_ERRORS.notFound
        : SCHEMA_IMPORT_ERRORS.readFailed,
    }
  }
  try {
    // 类型和长度都以实际打开的句柄为准：路径可能在检查与读取之间被替换。
    const stat = await handle.stat()
    if (!stat.isFile()) return { ok: false, error: SCHEMA_IMPORT_ERRORS.notAFile }
    if (stat.size > SCHEMA_IMPORT_MAX_BYTES) return { ok: false, error: SCHEMA_IMPORT_ERRORS.tooLarge }
    // 只申请「已知长度 + 1」字节，读到 EOF 为止；短读用循环补齐。
    const buffer = Buffer.allocUnsafe(stat.size + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    // stat 之后文件若继续增长，最多只会多读这 1 字节；越界即按超限处理。
    if (total > SCHEMA_IMPORT_MAX_BYTES) return { ok: false, error: SCHEMA_IMPORT_ERRORS.tooLarge }
    // 未超上限但比 stat.size 多读，说明文件在读取期间增长、当前缓冲区可能截断内容；
    // 宁可报可重试的读取失败，也不返回不完整文本。
    if (total > stat.size) return { ok: false, error: SCHEMA_IMPORT_ERRORS.readFailed }
    return { ok: true, path: resolved, text: buffer.toString('utf8', 0, total) }
  } catch {
    return { ok: false, error: SCHEMA_IMPORT_ERRORS.readFailed }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** 无参导入：原生对话框选择，成功读取后才替换记住的文件（失败不破坏旧来源）。 */
async function pickSchemaFile() {
  const win = mainWindow
  if (win === null || win.isDestroyed()) {
    return { ok: false, error: SCHEMA_IMPORT_ERRORS.unavailable }
  }
  const options = {
    title: '导入模组 Schema',
    filters: [{ name: 'Immersive Cinematics Schema', extensions: ['json'] }],
    properties: ['openFile'],
  }
  const defaultPath = schemaImportDefaultPath(await readWorkspaceRoot())
  if (defaultPath !== undefined) options.defaultPath = defaultPath
  let result
  try {
    result = await dialog.showOpenDialog(win, options)
  } catch {
    // 窗口在对话框期间被销毁等异常：如实报不可用，不改变已记住的来源。
    return { ok: false, error: SCHEMA_IMPORT_ERRORS.unavailable }
  }
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, error: SCHEMA_IMPORT_ERRORS.cancelled }
  }
  const read = await readSchemaFile(result.filePaths[0])
  if (read.ok) authorizedSchemaFile = read.path
  return read
}

/** `refresh`：只重读主进程记住的文件；渲染层传什么参数都不影响目标路径。 */
function refreshSchemaFile() {
  return readSchemaFile(authorizedSchemaFile)
}

/** 坏文件另存一份（按内容 hash 去重），原文件保留给上层决定如何回退。 */
function quarantineCorrupt(file, text) {
  try {
    const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 8)
    const target = `${file}.corrupt-${hash}.json`
    if (!fs.existsSync(target)) fs.writeFileSync(target, text, 'utf8')
    return target
  } catch {
    return null
  }
}

function readPreferencesFile() {
  try {
    const text = fs.readFileSync(path.join(userDataDir(), 'preferences.json'), 'utf8')
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 主进程只消费 themeCache（防白闪），不解释偏好其他字段。 */
function readThemeCache() {
  const preferences = readPreferencesFile()
  const theme = preferences !== null && isPlainObject(preferences.theme) ? preferences.theme : null
  const cache = theme !== null && isPlainObject(theme.themeCache) ? theme.themeCache : null
  if (cache === null) return null
  if (typeof cache.themeId !== 'string' || !APPEARANCES.has(cache.appearance)) return null
  if (!isColorLiteral(cache.bgApp)) return null
  const tokens = {}
  const rawTokens = isPlainObject(cache.tokens) ? cache.tokens : {}
  for (const [key, value] of Object.entries(rawTokens)) {
    if (typeof value === 'string' && isColorLiteral(value)) tokens[key] = value
  }
  return {
    themeId: cache.themeId,
    appearance: cache.appearance,
    bgApp: cache.bgApp,
    tokens,
  }
}

function preferencesLanguage() {
  const preferences = readPreferencesFile()
  return preferences !== null && preferences.language === 'en_us' ? 'en_us' : 'zh_cn'
}

/**
 * 界面偏好：启动编辑器时自动启动本机 MCP。默认关闭；只有 preferences v1 的
 * `settings.mcpAutoStart === true` 才生效。环境变量自动启动入口仍独立保留。
 */
function preferencesMcpAutoStart() {
  const preferences = readPreferencesFile()
  if (preferences === null || preferences.version !== 1) return false
  const settings = isPlainObject(preferences.settings) ? preferences.settings : null
  return settings !== null && settings.mcpAutoStart === true
}

function approveShellPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return
  try {
    approvedShellPaths.add(path.resolve(raw))
  } catch {
    // ignore
  }
}

function isInsidePath(parent, child) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

async function isShellPathAllowed(target) {
  if (isInsidePath(userDataDir(), target)) return true
  for (const approved of approvedShellPaths) {
    if (target === approved || isInsidePath(approved, target)) return true
    try {
      const stat = await fsp.stat(approved)
      if (stat.isFile() && path.dirname(approved) === target) return true
    } catch {
      // ignore
    }
  }
  return false
}

/**
 * 解码字幕字节（12-12）：BOM（UTF-8 / UTF-16LE / UTF-16BE）优先；无标记先按严格
 * UTF-8；`forcedEncoding` 为作者显式选择（utf-8 / gb18030）。解码失败返回 `null`，
 * 由调用方给「需要选择编码 / 无法解码」信号，主进程不猜编码。
 */
function decodeSubtitleBytes(bytes, forcedEncoding) {
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3)), encoding: 'utf-8' }
    } catch {
      return null
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    try {
      return { text: new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2)), encoding: 'utf-16le' }
    } catch {
      return null
    }
  }
  if (bytes.length >= 2 && bytes[1] !== undefined && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    try {
      return { text: new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2)), encoding: 'utf-16be' }
    } catch {
      return null
    }
  }
  const encoding = forcedEncoding === 'gb18030' ? 'gb18030' : 'utf-8'
  try {
    return { text: new TextDecoder(encoding, { fatal: true }).decode(bytes), encoding }
  } catch {
    return null
  }
}

function approveRecentProjectPaths() {
  const preferences = readPreferencesFile()
  const recent = preferences !== null && Array.isArray(preferences.recentProjects) ? preferences.recentProjects : []
  for (const entry of recent) {
    if (isPlainObject(entry) && typeof entry.path === 'string') approveShellPath(entry.path)
  }
}

// ── 窗口状态（43.2 自研 adapter） ────────────────────────────

function normalizeWindowState(raw) {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.bounds)) return null
  const { x, y, width, height } = raw.bounds
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) return null
  if (width <= 0 || height <= 0) return null
  return {
    version: 1,
    bounds: {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    },
    maximized: raw.maximized === true,
    displayId: typeof raw.displayId === 'string' ? raw.displayId : undefined,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  }
}

function displayWithLargestIntersection(displays, bounds) {
  let best = null
  let bestArea = 0
  for (const display of displays) {
    const overlap = intersects(bounds, display.workArea)
    const area = overlap === null ? 0 : overlap.width * overlap.height
    if (area > bestArea) {
      best = display
      bestArea = area
    }
  }
  return best
}

class WindowStateAdapter {
  constructor(file) {
    this.file = file
    this.win = null
    this.dirty = false
    this.timer = null
    this.disposers = []
    this.saved = this.load()
  }

  load() {
    let text
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch {
      return null
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      quarantineCorrupt(this.file, text)
      return null
    }
    const state = normalizeWindowState(parsed)
    if (state === null) quarantineCorrupt(this.file, text)
    return state
  }

  /** 启动时把保存的 bounds 夹到某个 workArea 内；不可见则主屏居中。 */
  resolveInitialBounds() {
    const displays = screen.getAllDisplays()
    const primary = screen.getPrimaryDisplay()
    const saved = this.saved
    if (saved === null) {
      const size = clampSize(DEFAULT_WIDTH, DEFAULT_HEIGHT, primary.workArea)
      return {
        bounds: centerInside(primary.workArea, size.width, size.height),
        maximized: false,
        displayId: String(primary.id),
      }
    }

    let target = primary
    if (saved.displayId !== undefined) {
      // displayId 是上次保存的屏幕；拔屏后回主屏。
      target = displays.find((display) => String(display.id) === saved.displayId) || primary
    } else {
      target = displayWithLargestIntersection(displays, saved.bounds) || primary
    }

    // 不在任何 workArea 内（或原 display 已拔掉）→ 主屏居中，保证可见。
    if (!isVisibleOnArea(saved.bounds, target.workArea)) {
      const primarySize = clampSize(saved.bounds.width, saved.bounds.height, primary.workArea)
      return {
        bounds: centerInside(primary.workArea, primarySize.width, primarySize.height),
        maximized: saved.maximized,
        displayId: String(primary.id),
      }
    }
    return {
      bounds: clampInside(saved.bounds, target.workArea),
      maximized: saved.maximized,
      displayId: String(target.id),
    }
  }

  attach(win) {
    this.win = win
    const onGeometry = () => this.scheduleSave()
    const onMaximize = () => this.saveNow()
    const onUnmaximize = () => this.saveNow()
    const onClose = () => {
      this.dirty = true
      this.flush()
    }
    win.on('move', onGeometry)
    win.on('resize', onGeometry)
    win.on('maximize', onMaximize)
    win.on('unmaximize', onUnmaximize)
    win.on('close', onClose)
    this.disposers.push(() => {
      win.removeListener('move', onGeometry)
      win.removeListener('resize', onGeometry)
      win.removeListener('maximize', onMaximize)
      win.removeListener('unmaximize', onUnmaximize)
      win.removeListener('close', onClose)
    })
  }

  observeScreens() {
    const refit = () => this.fitToVisibleArea()
    screen.on('display-metrics-changed', refit)
    screen.on('display-removed', refit)
    screen.on('display-added', refit)
    this.disposers.push(() => {
      screen.removeListener('display-metrics-changed', refit)
      screen.removeListener('display-removed', refit)
      screen.removeListener('display-added', refit)
    })
  }

  scheduleSave() {
    this.dirty = true
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.persist()
    }, WINDOW_STATE_DEBOUNCE_MS)
  }

  saveNow() {
    this.dirty = true
    this.flush()
  }

  flush() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return
    this.persist()
  }

  persist() {
    this.dirty = false
    const win = this.win
    if (win === null || win.isDestroyed()) return
    try {
      const bounds = win.getNormalBounds()
      const display = screen.getDisplayMatching(bounds)
      const state = {
        version: 1,
        bounds,
        maximized: win.isMaximized(),
        displayId: String(display.id),
        updatedAt: new Date().toISOString(),
      }
      writeJsonAtomic(this.file, state)
    } catch (error) {
      console.error('[window-state] 保存失败', error)
    }
  }

  /** 换屏 / 拔屏 / 改 DPI：把窗口夹回可见 workArea。 */
  fitToVisibleArea() {
    const win = this.win
    if (win === null || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return
    const displays = screen.getAllDisplays()
    const bounds = win.getBounds()
    const target = displays.find((display) => isVisibleOnArea(bounds, display.workArea))
      || screen.getPrimaryDisplay()
    const size = clampSize(bounds.width, bounds.height, target.workArea)
    const next = isVisibleOnArea(bounds, target.workArea)
      ? clampInside(bounds, target.workArea)
      : centerInside(target.workArea, size.width, size.height)
    if (next.x !== bounds.x || next.y !== bounds.y || next.width !== bounds.width || next.height !== bounds.height) {
      win.setBounds(next)
    }
    this.saveNow()
  }

  dispose() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // ignore
      }
    }
    this.win = null
  }
}

// ── storage 白名单 ──────────────────────────────────────────

function normalizeStorageName(raw) {
  if (typeof raw !== 'string') return null
  const name = raw.replace(/\\/g, '/').trim()
  if (name.length === 0 || name.length > 512) return null
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null
  const segments = name.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  if (segments.length === 1) {
    if (STORAGE_ROOT_FILES.has(name)) return name
    if (/^graph-layout\.corrupt[.-][A-Za-z0-9._-]+\.json$/.test(name)) return name
    return null
  }
  if (!STORAGE_NAMESPACES.includes(segments[0])) return null
  return name
}

function normalizeStoragePrefix(raw) {
  if (raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string') return null
  const name = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (name === '') return ''
  if (STORAGE_ROOT_FILES.has(name)) return name
  const segments = name.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  if (!STORAGE_NAMESPACES.includes(segments[0])) return null
  return name
}

function storagePathOf(name) {
  return path.join(userDataDir(), ...name.split('/'))
}

function isAuxiliaryName(fileName) {
  return fileName.endsWith('.bak') || fileName.includes('.tmp-') || fileName.includes('.corrupt-')
}

async function walkFiles(dir, base, out) {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const relative = base === '' ? entry.name : `${base}/${entry.name}`
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walkFiles(full, relative, out)
    else if (entry.isFile()) out.push(relative)
  }
}

async function storageEntryExists(target) {
  try {
    await fsp.stat(target)
    return true
  } catch {
    return false
  }
}

async function listStorageNames(rawPrefix, corruptOnly) {
  const prefix = normalizeStoragePrefix(rawPrefix)
  if (prefix === null) throw new Error(`storage: 非法前缀 ${String(rawPrefix)}`)
  const root = userDataDir()
  const files = []
  if (prefix === '') {
    for (const file of STORAGE_ROOT_FILES) {
      if (await storageEntryExists(path.join(root, file))) files.push(file)
    }
    for (const namespace of STORAGE_NAMESPACES) {
      await walkFiles(path.join(root, namespace), namespace, files)
    }
  } else if (STORAGE_ROOT_FILES.has(prefix)) {
    if (await storageEntryExists(path.join(root, prefix))) files.push(prefix)
  } else {
    const full = storagePathOf(prefix)
    let stat = null
    try {
      stat = await fsp.stat(full)
    } catch {
      stat = null
    }
    if (stat !== null && stat.isDirectory()) await walkFiles(full, prefix, files)
    else if (stat !== null && stat.isFile()) files.push(prefix)
  }
  const filtered = files.filter((name) => {
    const base = path.posix.basename(name)
    return corruptOnly ? base.includes('.corrupt-') : !isAuxiliaryName(base)
  })
  return filtered.sort()
}

// ── 草稿（drafts 端口） ─────────────────────────────────────

function draftDir() {
  return path.join(userDataDir(), 'drafts')
}

function draftFilePath(draftId) {
  return path.join(draftDir(), `${draftId}.json`)
}

function isValidDraftId(draftId) {
  return typeof draftId === 'string' && DRAFT_ID_PATTERN.test(draftId)
}

async function countDraftFiles() {
  let entries
  try {
    entries = await fsp.readdir(draftDir(), { withFileTypes: true })
  } catch {
    return 0
  }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !isAuxiliaryName(entry.name)).length
}

function normalizeDraftRecord(raw) {
  if (!isPlainObject(raw)) return null
  if (raw.version !== 1 || !isValidDraftId(raw.draftId)) return null
  if (typeof raw.docId !== 'string' || raw.docId.length === 0) return null
  if (typeof raw.capturedAt !== 'string' || raw.capturedAt.length === 0) return null
  if (!isFiniteNumber(raw.docRevision) || raw.docRevision < 0) return null
  if (typeof raw.hash !== 'string' || raw.hash.length === 0) return null
  if (typeof raw.payload !== 'string') return null
  if (raw.sourcePath !== undefined && typeof raw.sourcePath !== 'string') return null
  const record = {
    version: 1,
    draftId: raw.draftId,
    docId: raw.docId,
    capturedAt: raw.capturedAt,
    docRevision: Math.floor(raw.docRevision),
    hash: raw.hash,
    payload: raw.payload,
  }
  if (typeof raw.sourcePath === 'string') record.sourcePath = raw.sourcePath
  return record
}

async function readDraftRecord(draftId) {
  if (!isValidDraftId(draftId)) return null
  const file = draftFilePath(draftId)
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    quarantineCorrupt(file, text)
    return null
  }
  return normalizeDraftRecord(parsed)
}

async function listDraftSummaries() {
  let entries
  try {
    entries = await fsp.readdir(draftDir(), { withFileTypes: true })
  } catch {
    return []
  }
  const draftIds = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || isAuxiliaryName(entry.name)) continue
    const draftId = entry.name.slice(0, -'.json'.length)
    if (isValidDraftId(draftId)) draftIds.push(draftId)
  }
  const records = await mapBounded(draftIds, SCRIPT_STAT_CONCURRENCY, async (draftId) => {
    const record = await readDraftRecord(draftId)
    if (record === null) return null
    let bytes = 0
    try {
      bytes = (await fsp.stat(draftFilePath(draftId))).size
    } catch {
      bytes = 0
    }
    const summary = {
      draftId: record.draftId,
      docId: record.docId,
      capturedAt: record.capturedAt,
      docRevision: record.docRevision,
      hash: record.hash,
      bytes,
    }
    if (record.sourcePath !== undefined) summary.sourcePath = record.sourcePath
    return summary
  })
  const summaries = records.filter((summary) => summary !== null)
  summaries.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))
  return summaries
}

async function writeDraftRecord(raw) {
  const record = normalizeDraftRecord(raw)
  if (record === null) throw new Error('drafts: 记录格式错误')
  const file = draftFilePath(record.draftId)
  const serialized = JSON.stringify(record)
  if (Buffer.byteLength(serialized, 'utf8') > DRAFT_MAX_BYTES) {
    throw new Error('drafts: 单条草稿超过 5 MB，拒绝写入')
  }
  const exists = await storageEntryExists(file)
  if (!exists && await countDraftFiles() >= DRAFT_MAX_COUNT) {
    throw new Error('drafts: 草稿数量已达上限 50 条，拒绝新增')
  }
  await writeJsonAtomicAsync(file, record)
}

async function removeDraftRecord(draftId) {
  if (!isValidDraftId(draftId)) return
  try {
    await fsp.unlink(draftFilePath(draftId))
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error
  }
}

// ── IPC 公共 ────────────────────────────────────────────────

function isMainSender(event) {
  const win = mainWindow
  if (win === null || win.isDestroyed()) return false
  if (event.sender !== win.webContents) return false
  const frame = event.senderFrame
  if (frame === undefined || frame === null) return false
  return frame === win.webContents.mainFrame
}

function sendToMain(channel, payload) {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

/** 读取当前真实系统外观；仅当 nativeTheme.themeSource === 'system' 时代表 OS 值。 */
function readRealSystemState() {
  return {
    dark: nativeTheme.shouldUseDarkColors,
    highContrast: nativeTheme.shouldUseHighContrastColors,
  }
}

function onMain(channel, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!isMainSender(event)) return
    handler(...args)
  })
}

function handleMain(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isMainSender(event)) throw new Error(`IPC 拒绝非主窗口来源: ${channel}`)
    return handler(...args)
  })
}

// ── 本机 MCP 服务控制（Issue #7）───────────────────────────
//
// host.mcp 与 host.automation 独立：automation 只负责页面回执，
// mcp 负责启停、真实监听元数据与可复制的 stdio 客户端配置。

const MCP_CLIENT_SERVER_NAME = 'ic-editor'

/** 传输未创建（理论上只在 whenReady 之前）时的安全状态。 */
function mcpStoppedStatus() {
  return { state: 'stopped', host: null, port: null, pid: null, ready: false }
}

function mcpStatus() {
  return automationTransport !== null ? automationTransport.status() : mcpStoppedStatus()
}

/** 打包后 stdio 包随 extraResources 放到 resources/mcp；开发时直接用仓库里的 tool/mcp。 */
function mcpStdioRoot() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'mcp')
    : path.join(__dirname, '..', '..', '..', 'tool', 'mcp')
}

/**
 * 复用现有 stdio 包入口；依赖缺失时如实拒绝，不给出跑不起来的配置。
 * 运行命令用编辑器自身的 Electron 二进制（ELECTRON_RUN_AS_NODE=1），
 * 不依赖用户另装 Node。
 */
function mcpStdioEntry() {
  const root = mcpStdioRoot()
  const entry = path.join(root, 'index.js')
  if (!fs.existsSync(entry)) {
    throw new Error(app.isPackaged
      ? `安装包缺少 MCP stdio 入口：${entry}`
      : `MCP stdio 入口缺失：${entry}`)
  }
  const missing = []
  for (const dependency of ['@modelcontextprotocol/sdk', 'zod']) {
    const manifest = path.join(root, 'node_modules', ...dependency.split('/'), 'package.json')
    if (!fs.existsSync(manifest)) missing.push(dependency)
  }
  if (missing.length > 0) {
    throw new Error(app.isPackaged
      ? `安装包缺少 MCP stdio 依赖：${missing.join('、')}`
      : `MCP stdio 依赖缺失：${missing.join('、')}；请在 tool/mcp 执行 npm install`)
  }
  return entry
}

/** 成功返回 JSON 字符串；未运行或资源缺失时 reject，由界面展示原因。 */
function mcpClientConfig() {
  if (automationTransport === null) throw new Error('MCP 服务不可用')
  const connection = automationTransport.connection()
  if (connection === null) throw new Error('MCP 服务未运行，请先启动服务')
  const entry = mcpStdioEntry()
  const config = {
    mcpServers: {
      [MCP_CLIENT_SERVER_NAME]: {
        command: process.execPath,
        args: [entry],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          IC_EDITOR_URL: `http://${connection.host}:${connection.port}`,
          IC_EDITOR_TOKEN: connection.token,
        },
      },
    },
  }
  // 配置含令牌，只交给界面复制；不写日志、不落盘。
  return JSON.stringify(config, null, 2)
}

// ── 更新安装守卫（03） ──────────────────────────────────────

/** 结束挂起的安装请求；没有挂起时返回 false。 */
function finishInstallGuard(result) {
  const pending = pendingInstall
  if (pending === null) return false
  pendingInstall = null
  clearTimeout(pending.timer)
  pending.resolve(result)
  return true
}

/**
 * 安装前走现有未保存守卫：复用关闭窗口的 close 流程
 * （`window:close-requested` → 渲染层 `UnsavedGuard` → `window:confirm-close`）。
 * 渲染层确认后才真正 quitAndInstall；取消 / 超时如实返回，不假装成功。
 */
async function requestInstallFromRenderer() {
  if (updater === null) return { ok: false, reason: 'unavailable' }
  if (updater.state().status !== 'downloaded') return { ok: false, reason: 'not-downloaded' }
  const win = mainWindow
  if (win === null || win.isDestroyed()) {
    updater.install()
    return { ok: true }
  }
  if (pendingInstall !== null) return { ok: false, reason: 'guard-pending' }
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      finishInstallGuard({ ok: false, reason: 'guard-timeout' })
    }, 180_000)
    pendingInstall = { resolve, timer }
    sendToMain('window:close-requested', {})
  })
}

// ── 菜单 ────────────────────────────────────────────────────

function menuGroupLabels() {
  if (process.platform === 'darwin' && preferencesLanguage() === 'en_us') {
    return { file: 'File', edit: 'Edit', view: 'View', plugins: 'Plugins', help: 'Help' }
  }
  return { file: '文件', edit: '编辑', view: '视图', plugins: '插件', help: '帮助' }
}

function sanitizeMenuItems(input) {
  if (!Array.isArray(input)) return []
  const items = []
  for (const raw of input) {
    if (!isPlainObject(raw)) continue
    const commandId = typeof raw.commandId === 'string' ? raw.commandId.trim() : ''
    if (commandId.length === 0 || commandId.length > 200) continue
    const menu = MENU_GROUPS.includes(raw.menu) ? raw.menu : 'view'
    items.push({
      commandId,
      label: typeof raw.label === 'string' && raw.label.length > 0 ? raw.label.slice(0, 200) : commandId,
      enabled: raw.enabled !== false,
      checked: raw.checked === true,
      accelerator: typeof raw.accelerator === 'string' && raw.accelerator.length <= 100 ? raw.accelerator : undefined,
      menu,
      group: typeof raw.group === 'string' ? raw.group.slice(0, 100) : undefined,
      order: isFiniteNumber(raw.order) ? raw.order : 0,
    })
  }
  items.sort((a, b) => a.order - b.order || a.commandId.localeCompare(b.commandId))
  return items
}

function buildMenuSubmenu(items) {
  const submenu = []
  let lastGroup = null
  for (const item of items) {
    if (lastGroup !== null && item.group !== lastGroup) submenu.push({ type: 'separator' })
    lastGroup = item.group
    submenu.push({
      label: item.label,
      accelerator: item.accelerator,
      enabled: item.enabled,
      type: item.checked ? 'checkbox' : 'normal',
      checked: item.checked,
      click: () => sendToMain('menu:command', item.commandId),
    })
  }
  return submenu
}

/** macOS：native Menu；Windows/Linux 保持无原生菜单（04-09）。 */
function applyApplicationMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null)
    return
  }
  const labels = menuGroupLabels()
  const template = [{ role: 'appMenu' }]
  for (const group of MENU_GROUPS) {
    const items = lastMenuState.filter((item) => item.menu === group)
    if (items.length === 0) continue
    template.push({ label: labels[group], submenu: buildMenuSubmenu(items) })
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ── 安全 ────────────────────────────────────────────────────

function isApplicationUrl(raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (DEV_SERVER_URL !== '') {
    try {
      if (new URL(DEV_SERVER_URL).origin === parsed.origin) return true
    } catch {
      // ignore
    }
  }
  if (parsed.protocol !== 'file:') return false
  try {
    const resolved = path.resolve(fileURLToPath(parsed))
    const root = path.resolve(DIST_ROOT)
    return resolved === root || resolved.startsWith(root + path.sep)
  } catch {
    return false
  }
}

function installSecurity() {
  const defaultSession = session.defaultSession

  // CSP：本地页面 + 本机 WebUI socket，不加载远程脚本 / iframe。
  defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = {}
    for (const [key, value] of Object.entries(details.responseHeaders || {})) {
      if (key.toLowerCase() !== 'content-security-policy') responseHeaders[key] = value
    }
    responseHeaders['Content-Security-Policy'] = [CSP]
    callback({ responseHeaders })
  })

  defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  defaultSession.setPermissionCheckHandler(() => false)

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-attach-webview', (event) => event.preventDefault())
    contents.on('will-navigate', (event, url) => {
      if (!isApplicationUrl(url)) event.preventDefault()
    })
  })
}

// ── 窗口 ────────────────────────────────────────────────────

function createWindow() {
  const adapter = new WindowStateAdapter(path.join(userDataDir(), 'window-state.json'))
  windowStateAdapter = adapter
  const resolved = adapter.resolveInitialBounds()
  const themeCache = readThemeCache()
  const background = themeCache !== null ? themeCache.bgApp : lastWindowBackground || DEFAULT_BACKGROUND
  lastWindowBackground = background
  const symbolColor = themeCache !== null && isColorLiteral(themeCache.tokens.text)
    ? themeCache.tokens.text
    : DEFAULT_SYMBOL_COLOR

  const baseOptions = {
    x: resolved.bounds.x,
    y: resolved.bounds.y,
    width: resolved.bounds.width,
    height: resolved.bounds.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    title: APP_TITLE,
    icon: WINDOW_ICON_PATH,
    backgroundColor: background,
    webPreferences: {
      preload: PRELOAD_PATH,
      // 切到游戏窗口观察预览时，编辑器仍需按帧推进并发送预览时钟。
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  }

  const useOverlay = process.platform === 'win32' || process.platform === 'linux'
  let win = null
  if (useOverlay) {
    try {
      win = new BrowserWindow({
        ...baseOptions,
        titleBarStyle: 'hidden',
        titleBarOverlay: {
          color: background,
          symbolColor,
          height: OVERLAY_HEIGHT,
        },
      })
    } catch (error) {
      // 平台/桌面不支持 overlay 时回退自绘三键。
      console.warn('[window] titleBarOverlay 不可用，回落 frame:false', error)
      win = new BrowserWindow({ ...baseOptions, frame: false })
    }
  } else {
    win = new BrowserWindow(baseOptions)
  }

  mainWindow = win
  closeConfirmed = false
  quitRequested = false

  // 自动化传输跟随窗口页面：重载 / 崩溃 / 新窗口都会切代次，旧回执不再可信。
  if (automationTransport !== null) automationTransport.attach(win)

  adapter.attach(win)
  adapter.observeScreens()
  if (resolved.maximized) win.maximize()

  win.on('maximize', () => sendToMain('window:maximize-changed', true))
  win.on('unmaximize', () => sendToMain('window:maximize-changed', false))

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    if (!isApplicationUrl(url)) event.preventDefault()
  })

  // 关闭流程：先让渲染进程走 UnsavedGuard；确认后 window:confirm-close 才真正关闭。
  win.on('close', (event) => {
    if (closeConfirmed) return
    event.preventDefault()
    sendToMain('window:close-requested', {})
  })

  // 渲染进程崩溃时不再拦关闭，避免窗口关不掉。
  win.webContents.on('render-process-gone', () => {
    closeConfirmed = true
  })

  win.on('closed', () => {
    adapter.dispose()
    if (windowStateAdapter === adapter) windowStateAdapter = null
    if (mainWindow === win) mainWindow = null
  })

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show()
  })

  if (DEV_SERVER_URL !== '') {
    win.loadURL(DEV_SERVER_URL).catch((error) => console.error('[window] 加载 dev server 失败', error))
  } else {
    win.loadFile(path.join(DIST_ROOT, 'index.html')).catch((error) => console.error('[window] 加载页面失败', error))
  }
  return win
}

// ── IPC 注册 ────────────────────────────────────────────────

function registerIpcHandlers() {
  // 在 renderer 覆盖 themeSource 前记录真实系统外观。
  realSystemState = readRealSystemState()
  // nativeTheme 赋值可能同步触发 updated；此标记内由 theme:set-source 统一回写，
  // 避免同一次切换向 renderer 发送两遍导致可见的重复应用。
  let applyingThemeSource = false
  // WebUI 握手 token：异步读文件（游戏重启会轮换 token，每次连接/重连前由渲染层重新取）。
  ipcMain.handle('webui:token', async (event) => {
    if (!isMainSender(event)) return ''
    return readWebuiToken()
  })

  // 版本：唯一版本 IPC 通道；03 的 updates.version() 复用本通道，不另开第二条。
  handleMain('app:version', () => app.getVersion())

  // ── 本机 MCP 服务（Issue #7） ────────────────────────────
  // 固定四条 IPC，与 workbench.mcp 一一对应；独立于 automation 端口。
  handleMain('mcp:status', () => mcpStatus())
  handleMain('mcp:start', () => automationTransport !== null ? automationTransport.start() : mcpStoppedStatus())
  handleMain('mcp:stop', () => automationTransport !== null ? automationTransport.stop() : mcpStoppedStatus())
  handleMain('mcp:clientConfig', () => mcpClientConfig())

  // ── 自动更新（03） ────────────────────────────────────────
  // 状态推送走 sendToMain；渲染层订阅时再用 updates:state 拉一次当前态。
  updater = createUpdater({
    onState: (state) => sendToMain('updates:state', state),
    requestInstall: () => requestInstallFromRenderer(),
  })
  handleMain('updates:state', () => updater.state())
  handleMain('updates:check', () => updater.check())
  handleMain('updates:install', () => requestInstallFromRenderer())

  // 启动主题缓存 + 真实系统外观：**这是全主进程唯一保留的同步 IPC**。
  // 理由（04-09 合同）：preload 在页面脚本执行前同步取一次主题缓存，
  // 让首屏底色在窗口显示前就应用上，避免白闪；同时带一份尚未被 themeSource
  // 覆盖的真实系统外观，供 system 模式启动解析。只读一个小 JSON 文件，仅启动一次，
  // 不落在任何频繁调用的热路径上。除这里之外，其余文件读写一律走 `fs.promises` 异步版本。
  ipcMain.on('theme:initial', (event) => {
    if (!isMainSender(event)) {
      event.returnValue = null
      return
    }
    event.returnValue = {
      cache: readThemeCache(),
      // 取 system 模式下跟踪的真实值：不被 manual 主题固定的 themeSource 污染。
      system: { ...realSystemState },
    }
  })

  onMain('window:minimize', () => {
    if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.minimize()
  })

  onMain('window:maximize', () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })

  onMain('window:close', () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return
    win.close()
  })

  handleMain('window:isMaximized', () => {
    const win = mainWindow
    return win !== null && !win.isDestroyed() && win.isMaximized()
  })

  onMain('window:confirm-close', () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return
    if (pendingInstall !== null) {
      // 安装路径：渲染层的 UnsavedGuard 已放行；不关窗口，直接退出并安装。
      finishInstallGuard({ ok: true })
      closeConfirmed = true
      updater?.install()
      return
    }
    closeConfirmed = true
    const quitAfterClose = quitRequested
    quitRequested = false
    win.close()
    if (quitAfterClose) setImmediate(() => app.quit())
  })

  // ── 主题 ────────────────────────────────────────────────
  onMain('theme:set-source', (source) => {
    if (source !== 'system' && !APPEARANCES.has(source)) return
    // Electron 只有 system/light/dark；高对比度与跟随系统都交给系统设置，不强行覆盖。
    const next = source === 'high-contrast' ? 'system' : source
    const followsSystem = next === 'system'
    if (followsSystem && nativeTheme.themeSource === 'system') {
      // 已在跟随系统：renderer 应用系统主题时会再次下发，回推会形成 应用→host→应用 环路。
      return
    }
    applyingThemeSource = true
    try {
      nativeTheme.themeSource = next
    } finally {
      applyingThemeSource = false
    }
    if (!followsSystem) return
    // 从固定外观切回 system 时显式重读真实系统值：即使强制外观与真实外观相同、
    // nativeTheme 不再发 updated，renderer 也需要当前值重新解析系统槽位。
    realSystemState = readRealSystemState()
    sendToMain('theme:system-changed', { ...realSystemState })
  })

  onMain('theme:set-background', (color) => {
    if (!isColorLiteral(color)) return
    lastWindowBackground = color
    const win = mainWindow
    if (win === null || win.isDestroyed()) return
    try {
      win.setBackgroundColor(color)
    } catch (error) {
      console.error('[window] 设置底色失败', error)
    }
    if (process.platform !== 'darwin') {
      try {
        win.setTitleBarOverlay({ color })
      } catch {
        // overlay 不支持时忽略（frame:false 回退）。
      }
    }
  })

  // ── 文件对话框（renderer 不读文件、不拼路径） ─────────────
  handleMain('files:open-script', async () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return null
    const result = await dialog.showOpenDialog(win, {
      title: '打开脚本',
      filters: [{ name: 'Immersive Cinematics 脚本', extensions: ['json'] }],
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    approveShellPath(result.filePaths[0])
    return result.filePaths[0]
  })

  handleMain('files:open-folder', async () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return null
    const result = await dialog.showOpenDialog(win, {
      title: '打开项目文件夹',
      properties: ['openDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    approveShellPath(result.filePaths[0])
    return result.filePaths[0]
  })

  handleMain('files:save-script', async (defaultPath) => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return null
    const result = await dialog.showSaveDialog(win, {
      title: '保存脚本',
      defaultPath: typeof defaultPath === 'string' && defaultPath.length > 0 ? defaultPath : undefined,
      filters: [{ name: 'Immersive Cinematics 脚本', extensions: ['json'] }],
    })
    if (result.canceled || typeof result.filePath !== 'string') return null
    approveShellPath(result.filePath)
    return result.filePath
  })

  handleMain('files:import-theme', async () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return null
    const result = await dialog.showOpenDialog(win, {
      title: '导入主题',
      filters: [{ name: 'Immersive Cinematics 主题', extensions: ['json'] }],
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    approveShellPath(result.filePaths[0])
    return result.filePaths[0]
  })

  handleMain('files:read-text', async (targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.toLowerCase().endsWith('.json')) return null
    const resolved = path.resolve(targetPath)
    if (!(await isShellPathAllowed(resolved))) return null
    try {
      const stat = await fsp.stat(resolved)
      if (!stat.isFile() || stat.size > 256 * 1024) return null
      return await fsp.readFile(resolved, 'utf8')
    } catch {
      return null
    }
  })

  // 目录 Schema 导入（Issue #1）：无参走原生对话框；`'refresh'` 只重读已授权文件。
  handleMain('schema:import-file', async (mode) => {
    if (mode === undefined || mode === null) return pickSchemaFile()
    if (mode === 'refresh') return refreshSchemaFile()
    return { ok: false, error: SCHEMA_IMPORT_ERRORS.invalidRequest }
  })

  handleMain('files:pick-subtitle', async () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return null
    const result = await dialog.showOpenDialog(win, {
      title: '导入字幕',
      filters: [{ name: '字幕文件', extensions: ['srt', 'vtt'] }],
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const resolved = path.resolve(result.filePaths[0])
    approveShellPath(resolved)
    return { path: resolved, name: path.basename(resolved) }
  })

  handleMain('files:read-subtitle', async (targetPath, encoding) => {
    if (typeof targetPath !== 'string' || targetPath.length === 0) {
      return { status: 'rejected', reason: 'extension' }
    }
    let resolved
    try {
      resolved = path.resolve(targetPath)
    } catch {
      return { status: 'rejected', reason: 'extension' }
    }
    if (!(await isShellPathAllowed(resolved))) {
      return { status: 'rejected', reason: 'extension' }
    }
    const ext = path.extname(resolved).toLowerCase()
    if (!SUBTITLE_EXTENSIONS.has(ext)) {
      return { status: 'rejected', reason: 'extension' }
    }
    let stat
    try {
      stat = await fsp.stat(resolved)
    } catch {
      return { status: 'rejected', reason: 'not-a-file' }
    }
    if (!stat.isFile()) {
      return { status: 'rejected', reason: 'not-a-file' }
    }
    if (stat.size > SUBTITLE_MAX_BYTES) {
      return { status: 'rejected', reason: 'size' }
    }
    let bytes
    try {
      bytes = await fsp.readFile(resolved)
    } catch {
      return { status: 'rejected', reason: 'not-a-file' }
    }
    const forced = encoding === 'gb18030' ? 'gb18030' : encoding === 'utf-8' ? 'utf-8' : undefined
    const decoded = decodeSubtitleBytes(bytes, forced)
    if (decoded === null) {
      return forced === undefined
        ? { status: 'needs-encoding', path: resolved, name: path.basename(resolved) }
        : { status: 'decode-failed' }
    }
    return {
      status: 'ok',
      path: resolved,
      name: path.basename(resolved),
      text: decoded.text,
      encoding: decoded.encoding,
    }
  })

  handleMain('files:confirm', async (message, detail, buttons) => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) return -1
    const labels = Array.isArray(buttons) && buttons.length > 0
      ? buttons.slice(0, 8).map((button) => String(button).slice(0, 100))
      : ['确定', '取消']
    const result = await dialog.showMessageBox(win, {
      type: 'question',
      message: String(message ?? '').slice(0, 500),
      detail: typeof detail === 'string' ? detail.slice(0, 2000) : undefined,
      buttons: labels,
      defaultId: 0,
      cancelId: labels.length - 1,
      noLink: true,
    })
    // 安装前的守卫对话框：选「取消」（或关闭对话框）就终止这次安装，不留下挂起 Promise。
    if (pendingInstall !== null && result.response !== 0 && result.response !== 1) {
      finishInstallGuard({ ok: false, reason: 'guard-cancelled' })
    }
    return result.response
  })

  // ── shell（白名单） ─────────────────────────────────────
  onMain('shell:show-item-in-folder', async (target) => {
    if (typeof target !== 'string' || target.length === 0) return
    let resolved
    try {
      resolved = path.resolve(target)
    } catch {
      return
    }
    if (!(await isShellPathAllowed(resolved))) return
    if (!(await storageEntryExists(resolved))) return
    shell.showItemInFolder(resolved)
  })

  onMain('shell:open-external', (raw) => {
    if (typeof raw !== 'string') return
    let url
    try {
      url = new URL(raw)
    } catch {
      return
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return
    shell.openExternal(url.toString()).catch((error) => console.error('[shell] openExternal 失败', error))
  })

  // ── 草稿 ────────────────────────────────────────────────
  handleMain('drafts:list', async () => listDraftSummaries())
  handleMain('drafts:read', async (draftId) => readDraftRecord(draftId))
  handleMain('drafts:write', async (record) => {
    await writeDraftRecord(record)
  })
  handleMain('drafts:remove', async (draftId) => {
    await removeDraftRecord(draftId)
  })

  // ── 菜单同步（macOS native menu；其他平台只存快照） ───────
  onMain('menu:sync', (items) => {
    lastMenuState = sanitizeMenuItems(items)
    applyApplicationMenu()
  })

  // ── storage（原子写，不留 .bak）─────────────────────────
  handleMain('storage:read', async (name) => {
    const normalized = normalizeStorageName(name)
    if (normalized === null) throw new Error(`storage: 非法文件名 ${String(name)}`)
    const file = storagePathOf(normalized)
    let text
    try {
      text = await fs.promises.readFile(file, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return null
      throw error
    }
    if (normalized.endsWith('.json')) {
      try {
        JSON.parse(text)
      } catch {
        quarantineCorrupt(file, text)
      }
    }
    return text
  })

  // 只写纯文本；handleMain 已限制为可信主窗口的主 frame。
  handleMain('clipboard:write-text', (text) => {
    if (typeof text !== 'string') throw new Error('clipboard: 只接受文本')
    clipboard.writeText(text)
  })

  handleMain('storage:write', async (name, text) => {
    const normalized = normalizeStorageName(name)
    if (normalized === null) throw new Error(`storage: 非法文件名 ${String(name)}`)
    if (typeof text !== 'string') throw new Error('storage: 内容必须是字符串')
    await atomicWriteTextAsync(storagePathOf(normalized), text)
  })

  handleMain('storage:remove', async (name) => {
    const normalized = normalizeStorageName(name)
    if (normalized === null) throw new Error(`storage: 非法文件名 ${String(name)}`)
    try {
      await fsp.unlink(storagePathOf(normalized))
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error
    }
  })

  handleMain('storage:list', async (prefix) => listStorageNames(prefix, false))
  handleMain('storage:list-corrupt', async (prefix) => listStorageNames(prefix, true))

  // 最近项目 missing 探测：只读布尔，不返回内容；相对路径一律 false。
  handleMain('storage:exists', async (target) => {
    if (typeof target !== 'string' || !path.isAbsolute(target)) return false
    return storageEntryExists(target)
  })

  onMain('storage:reveal', () => {
    shell.openPath(userDataDir()).catch((error) => console.error('[storage] 打开 userData 失败', error))
  })

  // ── 工作区（脚本/资源直读直写）────────────────────────────
  handleMain('workspace:root', async () => readWorkspaceRoot())

  handleMain('workspace:set-root', async (target, create) => {
    // IC_EDITOR_WORKSPACE 固定了工作区：此时写 marker 永远不会被 readWorkspaceRoot 采用，
    // 只会留下与实际生效工作区不一致的旧记录，因此在任何目录/文件变更前直接拒绝。
    const pinnedWorkspace = process.env.IC_EDITOR_WORKSPACE
    if (typeof pinnedWorkspace === 'string' && pinnedWorkspace.trim() !== '') {
      throw new Error('工作区: IC_EDITOR_WORKSPACE 已固定工作区，不能从界面修改')
    }
    if (typeof target !== 'string' || !path.isAbsolute(target)) {
      throw new Error('工作区: 必须是绝对路径')
    }
    if (isRemoteOrDevicePath(target)) {
      throw new Error('工作区: 不支持远程或设备路径')
    }
    // 接受两种选择：`immersive_cinematics` 本身，或它所在的那一层目录。
    const direct = normalizeWorkspaceRootPath(target)
    if (isRemoteOrDevicePath(direct)) {
      throw new Error('工作区: 不支持远程或设备路径')
    }
    // create=false：只允许打开已存在的目标目录，不替作者初始化缺失目录。
    if (create === false) {
      let stat
      try {
        stat = await fsp.stat(direct)
      } catch {
        throw new Error('工作区: 目录不存在；create:true 才能初始化')
      }
      if (!stat.isDirectory()) {
        throw new Error('工作区: 目录不存在；create:true 才能初始化')
      }
    }
    const nested = path.join(direct, WORKSPACE_DIR_NAME)
    const root = path.basename(direct).toLowerCase() === WORKSPACE_DIR_NAME
      ? direct
      : await storageEntryExists(scriptsDirOf(direct)) ? direct
        : nested
    // 写入 marker 前就确认真实 scripts 仍在工作区内；远程 / 链接越界直接拒绝。
    await resolveScriptsRoot(root, true)
    await writeJsonAtomicAsync(workspaceRootFile(), { root })
    return root
  })

  handleMain('workspace:list-scripts', async () => {
    const root = await requireWorkspaceRoot()
    return listScriptFiles(root)
  })

  // 旧版脚本转换：转换规则在渲染进程的纯模块里，主进程只做扫描/备份/写回。
  handleMain('legacy:scan', async () => {
    const root = await requireWorkspaceRoot()
    return scanLegacyV3(root)
  })

  handleMain('legacy:convert', async (items) => {
    const root = await requireWorkspaceRoot()
    return convertLegacyV3Files(root, items)
  })

  handleMain('workspace:read-script', async (relativePath) => {
    const root = await requireWorkspaceRoot()
    const { file } = await resolveScriptFile(root, relativePath, false)
    try {
      const text = await fsp.readFile(file, 'utf8')
      const stat = await fsp.stat(file)
      // 指纹随内容一起返回：与 `scriptStamps()` 同格式，上层才能判断「没变」。
      return { text, stamp: `${Math.round(stat.mtimeMs)}:${stat.size}` }
    } catch (error) {
      if (error && error.code === 'ENOENT') return null
      throw error
    }
  })

  handleMain('workspace:write-script', async (relativePath, text) => {
    if (typeof text !== 'string') throw new Error('工作区: 内容必须是字符串')
    const root = await requireWorkspaceRoot()
    const { file } = await resolveScriptFile(root, relativePath, true)
    // 脚本是用户作品：原子写但不留 .bak。
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    try {
      await fsp.writeFile(tmp, text, 'utf8')
      await fsp.rename(tmp, file)
    } catch (error) {
      try {
        await fsp.unlink(tmp)
      } catch {
        // ignore
      }
      throw error
    }
  })

  // 自动化新建：独占创建（wx）绝不覆盖；false 只表示目标已存在。
  // 路径与 workspace:write-script 共用同一套相对路径归一化与 scripts/ 边界。
  handleMain('automation:create-script', async (relativePath, text) => {
    if (typeof text !== 'string') throw new Error('工作区: 内容必须是字符串')
    const root = await requireWorkspaceRoot()
    const { file } = await resolveScriptFile(root, relativePath, true)
    let handle
    try {
      handle = await fsp.open(file, 'wx')
    } catch (error) {
      if (error?.code === 'EEXIST' || error?.code === 'EISDIR') return false
      throw error
    }
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fsp.unlink(file).catch(() => undefined)
      throw error
    }
    await handle.close()
    return true
  })

  handleMain('workspace:remove-script', async (relativePath) => {
    const root = await requireWorkspaceRoot()
    const { file } = await resolveScriptFile(root, relativePath, false)
    try {
      await fsp.unlink(file)
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error
    }
  })

  handleMain('workspace:script-stamps', async () => {
    const root = await requireWorkspaceRoot()
    return scriptStamps(root)
  })

  handleMain('workspace:script-exists', async (relativePath) => {
    let root
    try {
      root = await requireWorkspaceRoot()
    } catch {
      return false
    }
    let file
    try {
      file = (await resolveScriptFile(root, relativePath, false)).file
    } catch (error) {
      // 链接越界 / 远程工作区是边界错误，不能伪装成「不存在」。
      if (error?.code === WORKSPACE_BOUNDARY_CODE) throw error
      return false
    }
    return storageEntryExists(file)
  })

  // ── 系统主题变化（nativeTheme → renderer） ────────────────
  nativeTheme.on('updated', () => {
    // set-source 内的同步 updated 由该处理函数统一回写，跳过以免重复发送。
    if (applyingThemeSource) return
    // 只有 system 模式下 shouldUseDarkColors 才跟随 OS；manual 固定时保留真实系统值。
    if (nativeTheme.themeSource === 'system') {
      realSystemState = readRealSystemState()
    }
    sendToMain('theme:system-changed', { ...realSystemState })
  })
}

// ── 生命周期 ────────────────────────────────────────────────

// 单实例锁（03-01）：更新安装会 relaunch，没有锁会出现两份实例。
// 拿不到锁的进程立即退出，不建窗口；拿到锁的进程在 second-instance 里恢复并聚焦已有窗口。
const singleInstanceLock = app.requestSingleInstanceLock()
if (!singleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = mainWindow
    if (win === null || win.isDestroyed()) {
      createWindow()
      return
    }
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
}

app.whenReady().then(() => {
  if (!singleInstanceLock) return
  Menu.setApplicationMenu(null)
  installSecurity()

  // 本机 MCP 服务：传输常驻，页面握手 IPC 在创建窗口前注册，
  // 因此已在运行的 renderer 先 install 再点击启动也能得到 ready。
  // 调试环境变量保留自动启动入口；HTTP 凭证是 transport 持久化复用的 Bearer。
  // 用户偏好 `settings.mcpAutoStart`（默认关闭）在下次启动时与调试入口一起生效；
  // 固定端口 / 鉴权逻辑不变。
  automationTransport = createAutomationTransport({
    userDataDir: userDataDir(),
    isTrustedSender: (event) => isMainSender(event),
  })
  if (isAutomationEnabled() || preferencesMcpAutoStart()) {
    // start() 把 listen 失败收进 McpStatus；这里转成 stderr，保留调试自动启动的可见性。
    automationTransport.start().then((mcpState) => {
      if (mcpState.state === 'error') {
        console.error('[automation] 启动本机 MCP 服务失败', mcpState.error ?? '未知错误')
      }
    }).catch((error) => {
      console.error('[automation] 启动本机 MCP 服务失败', error)
    })
  }

  registerIpcHandlers()
  approveRecentProjectPaths()

  applyApplicationMenu()
  createWindow()
  // 更新：启动后 5 s 首查、之后每 4 小时一次；未打包时 start() 直接落 unavailable。
  if (updater !== null) updater.start()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  quitRequested = true
  if (windowStateAdapter !== null) windowStateAdapter.flush()
})

app.on('will-quit', () => {
  if (automationTransport !== null) {
    automationTransport.dispose()
    automationTransport = null
  }
  if (updater !== null) {
    updater.dispose()
    updater = null
  }
  if (windowStateAdapter !== null) {
    windowStateAdapter.flush()
    windowStateAdapter.dispose()
    windowStateAdapter = null
  }
})

app.on('window-all-closed', () => {
  if (windowStateAdapter !== null) windowStateAdapter.flush()
  if (process.platform !== 'darwin') app.quit()
})
