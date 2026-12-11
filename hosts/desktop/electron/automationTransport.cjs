/**
 * 本机 MCP 自动化传输（Electron 服务端）。
 *
 * 只监听回环地址，一次启动一个实例：持久 Bearer、固定 POST /v1/call、
 * 严格 Host / URL / 来源校验、请求体与待处理队列上限。
 *
 * 请求信封经 preload 的 `automation.install(handler)` 送到页面；页面回执按
 * 页面代次（epoch）隔离：重载 / 崩溃 / 关闭时在途请求立即失败，绝不把
 * 「没有回执」当成成功。
 *
 * Bearer 首次生成后写入 userData/automation/token，跨启动复用；发现描述只写
 * 同一 automation/ 目录，原子发布；关闭时只删除本实例自己那一份。token 不进日志。
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')
const { ipcMain } = require('electron')

const PROTOCOL_VERSION = 1
const PROTOCOL_NAME = 'ic-editor-automation'
const CALL_PATH = '/v1/call'
const DESCRIPTOR_DIR = 'automation'
const DESCRIPTOR_PREFIX = 'instance-'
const TOKEN_FILE_NAME = 'token'
const LOOPBACK_HOST = '127.0.0.1'
/** 固定默认端口；客户端配置跨启动可复用。IC_EDITOR_PORT 可覆盖。 */
const DEFAULT_PORT = 47825

/** 请求体上限（JSON 信封，包含一组对象修改足够）。 */
const MAX_BODY_BYTES = 1024 * 1024
/** 在途 / 排队请求上限；等待请求体与已进入 renderer 的请求合计，超过直接回结构化错误。 */
const MAX_PENDING = 32
/** 同时接受的 TCP 连接上限。 */
const MAX_CONNECTIONS = 32
/** 等待页面回执的时长；超时如实失败。 */
const REQUEST_TIMEOUT_MS = 60_000

const JSON_HEADERS = Object.freeze({
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  Connection: 'close',
})

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRequestId(value) {
  if (typeof value === 'string') return value.length > 0 && value.length <= 256
  return typeof value === 'number' && Number.isFinite(value)
}

/** 显式自动启动：IC_EDITOR_AUTOMATION=1，或非空 IC_EDITOR_TOKEN（只作启动信号）。 */
function isAutomationEnabled(env = process.env) {
  if (env.IC_EDITOR_AUTOMATION === '1') return true
  return typeof env.IC_EDITOR_TOKEN === 'string' && env.IC_EDITOR_TOKEN.trim() !== ''
}

/** IC_EDITOR_PORT 缺省 DEFAULT_PORT；非法值同样退回默认端口，不阻断编辑器启动。 */
function parsePort(raw) {
  if (raw === undefined || raw === null) return DEFAULT_PORT
  const text = String(raw).trim()
  if (!/^[0-9]{1,5}$/.test(text)) return DEFAULT_PORT
  const port = Number(text)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT
}

/** 可展示的失败文本；listen / 描述发布错误不会带 token。 */
function describeFailure(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message.trim() !== '') {
    return error.message
  }
  if (typeof error === 'string' && error.trim() !== '') return error
  return '未知错误'
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/

/**
 * 读取持久 Bearer；不存在时生成一次并落盘（0600）。
 * 文件损坏或不可写时退回进程内随机 token，保证编辑器仍能启动。
 */
function loadOrCreateToken(file, logger) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    try {
      const existing = fs.readFileSync(file, 'utf8').trim()
      if (TOKEN_PATTERN.test(existing)) return existing
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }

    const next = crypto.randomBytes(32).toString('base64url')
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      try {
        fs.writeSync(fd, `${next}\n`)
      } finally {
        fs.closeSync(fd)
      }
      return next
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const existing = fs.readFileSync(file, 'utf8').trim()
        if (TOKEN_PATTERN.test(existing)) return existing
        // 已有文件内容损坏：原子覆盖，避免每次启动都退化成临时 token。
        const tempPath = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
        fs.writeFileSync(tempPath, `${next}\n`, { encoding: 'utf8', mode: 0o600 })
        fs.renameSync(tempPath, file)
        return next
      }
      throw error
    }
  } catch (error) {
    logger.warn('[automation] 持久 token 不可用，本次使用临时 token', error)
    return crypto.randomBytes(32).toString('base64url')
  }
}

function errorEnvelope(requestId, code, message) {
  return {
    version: PROTOCOL_VERSION,
    requestId: isRequestId(requestId) ? requestId : null,
    ok: false,
    error: { code, message },
  }
}

function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded || res.headersSent) return
  let text
  try {
    text = JSON.stringify(body)
  } catch {
    text = undefined
  }
  if (typeof text !== 'string') {
    status = 502
    const fallbackId = isPlainObject(body) && isRequestId(body.requestId) ? body.requestId : null
    text = JSON.stringify(errorEnvelope(fallbackId, 'invalid_response', '响应不是可序列化 JSON'))
  }
  try {
    res.writeHead(status, JSON_HEADERS)
    res.end(text)
  } catch {
    try {
      res.destroy()
    } catch {
      // 连接已断开。
    }
  }
}

function sendError(res, status, requestId, code, message) {
  sendJson(res, status, errorEnvelope(requestId, code, message))
}

function bearerMatches(header, token) {
  if (typeof header !== 'string') return false
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  const actual = Buffer.from(header, 'utf8')
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function normalizedResponse(raw, requestId) {
  if (!isPlainObject(raw) || raw.version !== PROTOCOL_VERSION) return null
  if (raw.requestId !== requestId) return null
  if (raw.ok === true) {
    if (!Object.prototype.hasOwnProperty.call(raw, 'result') || raw.result === undefined) return null
    return { version: PROTOCOL_VERSION, requestId, ok: true, result: raw.result }
  }
  if (raw.ok === false) {
    const error = raw.error
    if (!isPlainObject(error) || typeof error.code !== 'string' || error.code === '') return null
    if (typeof error.message !== 'string') return null
    const out = {
      version: PROTOCOL_VERSION,
      requestId,
      ok: false,
      error: { code: error.code, message: error.message },
    }
    if (Object.prototype.hasOwnProperty.call(error, 'details')) out.error.details = error.details
    return out
  }
  return null
}

/** 有界读取请求体：超过上限就停止收集，交给调用方回 413。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (code) => {
      if (settled) return
      settled = true
      const error = new Error(code)
      error.code = code
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0
        fail('payload_too_large')
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('aborted', () => fail('invalid_request'))
    req.on('error', () => fail('invalid_request'))
  })
}

/**
 * @param {{
 *   userDataDir: string,
 *   isTrustedSender: (event: Electron.IpcMainEvent) => boolean,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>,
 * }} options
 */
function createAutomationTransport(options) {
  const userDataDir = options.userDataDir
  const isTrustedSender = options.isTrustedSender
  const env = options.env ?? process.env
  const logger = options.logger ?? console

  const token = loadOrCreateToken(path.join(userDataDir, DESCRIPTOR_DIR, TOKEN_FILE_NAME), logger)
  const instanceId = crypto.randomBytes(8).toString('hex')
  const descriptorPath = path.join(
    userDataDir,
    DESCRIPTOR_DIR,
    `${DESCRIPTOR_PREFIX}${process.pid}-${instanceId}.json`,
  )

  /**
   * 已进入 renderer 的请求槽：按 requestId 占用，直到收到真实回执或页面生命周期撤销。
   * HTTP 连接关闭 / 60s 超时只结束响应，不释放这里的槽位。
   * @type {Map<string|number, {key: string|number, requestId: string|number, epoch: number, sequence: number, res: import('node:http').ServerResponse|null, timer: NodeJS.Timeout|null, responseDone: boolean, released: boolean}>}
   */
  const pending = new Map()
  /** 容量计数：等待请求体 + 已进入 renderer 的槽位都算，防 HTTP pipelining 绕过上限。 */
  let activeSlots = 0
  const sockets = new Set()

  let server = null
  let startingServer = null
  let port = 0
  /** 服务生命周期：只由 start / stop 驱动；ready 是页面握手，独立于监听。 */
  let state = 'stopped'
  let lastError = null
  /** 代次：stop 会作废正在进行的 start，避免 listen 间隙里启停互踩。 */
  let lifecycleGeneration = 0
  let startPromise = null
  /** stop 时用来让尚未完成的 listen Promise 立即收尾。 */
  let cancelStart = null
  let disposed = false
  let descriptorPublished = false
  let descriptorTempPath = null

  /** 页面代次：每次主 frame 导航 / 崩溃 / 卸载 / 重装 handler 都递增，旧回执一律丢弃。 */
  let epoch = 0
  /** 每笔请求的唯一顺序号：即使 requestId 复用、超时后迟到回执也不能命中新请求。 */
  let requestSequence = 0
  /** 页面是否已通过 preload 安装 handler。 */
  let ready = false
  /** 当前绑定的页面；只接受它的回执。 */
  let webContents = null
  let bound = null

  function failAllPending(code, message) {
    for (const entry of Array.from(pending.values())) {
      finishEntry(entry, 503, errorEnvelope(entry.requestId, code, message))
    }
    pending.clear()
  }

  /** 标记响应已结束（客户端断开）；不释放 renderer 槽位。 */
  function closeResponse(entry) {
    if (entry.responseDone) return
    entry.responseDone = true
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    entry.res = null
  }

  /** 结束 HTTP 响应（每个请求至多一次）；已超时 / 客户端已断开时不再写响应。 */
  function settleResponse(entry, status, response) {
    if (entry.responseDone) return
    const res = entry.res
    closeResponse(entry)
    if (res !== null) sendJson(res, status, response)
  }

  /** 释放 renderer 槽位；只有真实回执或页面生命周期撤销才会走到这里。 */
  function releaseSlot(entry) {
    if (entry.released) return
    entry.released = true
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    entry.res = null
    if (pending.get(entry.key) === entry) pending.delete(entry.key)
    if (activeSlots > 0) activeSlots -= 1
  }

  function finishEntry(entry, status, response) {
    settleResponse(entry, status, response)
    releaseSlot(entry)
  }

  function invalidate(code, message) {
    epoch += 1
    ready = false
    failAllPending(code, message)
  }

  function detach() {
    if (webContents !== null && bound !== null) {
      try {
        webContents.removeListener('did-start-navigation', bound.navigation)
        webContents.removeListener('render-process-gone', bound.gone)
        webContents.removeListener('destroyed', bound.destroyed)
      } catch {
        // webContents 已销毁时移除监听可能抛错，忽略。
      }
    }
    bound = null
    if (webContents !== null) {
      webContents = null
      invalidate('editor_unavailable', '编辑器页面不可用，原请求未得到回执')
    }
  }

  /** 绑定窗口页面；重复绑定 / 新窗口会先卸载旧页面并让旧回执全部失败。 */
  function attach(win) {
    if (win === null || win === undefined || win.isDestroyed()) return
    const contents = win.webContents
    if (contents === null || contents === undefined) return
    if (webContents === contents && bound !== null) return
    if (webContents !== contents) {
      detach()
      webContents = contents
      epoch += 1
      ready = false
    }

    const navigation = (event, _url, isInPlace, isMainFrame) => {
      const main = typeof isMainFrame === 'boolean' ? isMainFrame : Boolean(event?.isMainFrame)
      const inPlace = typeof isInPlace === 'boolean'
        ? isInPlace
        : Boolean(event?.isSameDocument ?? event?.isInPlace)
      if (!main || inPlace) return
      // 主 frame 开始新文档：旧页面的异步回执从此不再可信。
      invalidate('editor_reloaded', '编辑器页面已重载，原请求未得到回执')
    }
    const gone = () => {
      invalidate('editor_unavailable', '编辑器页面已崩溃，原请求未得到回执')
    }
    const destroyed = () => {
      detach()
    }

    contents.on('did-start-navigation', navigation)
    contents.on('render-process-gone', gone)
    contents.on('destroyed', destroyed)
    bound = { navigation, gone, destroyed }
  }

  function trusted(event) {
    if (webContents !== null && event.sender !== webContents) return false
    return isTrustedSender(event)
  }

  function onReady(event) {
    if (!trusted(event)) return
    if (webContents === null) {
      webContents = event.sender
    }
    // 每次安装 handler 都换代次：卸载 / 重装期间旧 handler 的回执不可复用。
    epoch += 1
    failAllPending('editor_unavailable', '编辑器重新安装了自动化处理器，原请求未得到回执')
    ready = true
  }

  function onUninstall(event) {
    if (!trusted(event)) return
    epoch += 1
    ready = false
    failAllPending('editor_unavailable', '编辑器已卸载自动化处理器，原请求未得到回执')
  }

  function onReply(event, message) {
    if (!trusted(event)) return
    if (!isPlainObject(message) || !isRequestId(message.requestId)) return
    const entry = pending.get(message.requestId)
    if (entry === undefined) return
    // 页面代次 / 请求序号不一致：这是重载、卸载或同一 requestId 新请求之前的旧回执。
    // 只按序号精确命中，绝不能拿旧回执清掉新请求的槽位。
    if (message.epoch !== entry.epoch || entry.epoch !== epoch) return
    if (message.sequence !== entry.sequence) return
    const response = normalizedResponse(message.response, entry.requestId)
    if (response === null) {
      finishEntry(entry, 502, errorEnvelope(entry.requestId, 'invalid_response', '编辑器返回了无效回执'))
      return
    }
    finishEntry(entry, 200, response)
  }

  async function handleRequest(req, res) {
    try {
      if (req.method !== 'POST') {
        sendError(res, 405, null, 'method_not_allowed', '只接受 POST /v1/call')
        return
      }
      // 浏览器页面会带 Origin；MCP 本机客户端不应带。拒绝一切 Origin，防 DNS rebinding / 网页 CSRF。
      if (req.headers.origin !== undefined) {
        sendError(res, 403, null, 'forbidden_origin', '不接受带 Origin 的浏览器请求')
        return
      }
      const expectedHost = `${LOOPBACK_HOST}:${port}`
      if (req.headers.host !== expectedHost) {
        sendError(res, 403, null, 'forbidden_host', 'Host 必须是本实例的回环地址')
        return
      }
      if (req.socket.remoteAddress !== LOOPBACK_HOST) {
        sendError(res, 403, null, 'forbidden_host', '只接受本机回环连接')
        return
      }

      // 只接受原始请求目标恰好是 /v1/call：不做 URL 归一化，
      // 否则 dot-segment、反斜杠或默认端口会在解析后被悄悄改写成同一路径。
      if (req.url !== CALL_PATH) {
        sendError(res, 404, null, 'not_found', `只接受 ${CALL_PATH}`)
        return
      }

      if (!bearerMatches(req.headers.authorization, token)) {
        sendError(res, 401, null, 'unauthorized', '缺少或错误的本实例 Bearer')
        return
      }

      const contentType = req.headers['content-type']
      if (typeof contentType === 'string' && contentType !== '' && !/^application\/json(?:\s*;|$)/i.test(contentType)) {
        sendError(res, 415, null, 'unsupported_media_type', '请求体必须是 application/json')
        return
      }

      // 容量在读取请求体之前占用：HTTP pipelining 能在 pending 尚空时同时
      // 送来大量 POST，等 body 读完才计数就会绕过 MAX_PENDING。
      if (activeSlots >= MAX_PENDING) {
        sendError(res, 429, null, 'busy', '编辑器自动化队列已满，请稍后重试')
        return
      }
      activeSlots += 1
      let entry = null
      try {
        let text
        try {
          text = await readBody(req)
        } catch (error) {
          if (error?.code === 'payload_too_large') {
            sendError(res, 413, null, 'payload_too_large', `请求体超过 ${MAX_BODY_BYTES} 字节`)
            // 不再读取剩余请求体；响应结束后关闭连接。
            res.once('finish', () => req.destroy())
            return
          }
          sendError(res, 400, null, 'invalid_request', '读取请求体失败')
          return
        }

        let envelope
        try {
          envelope = JSON.parse(text)
        } catch {
          sendError(res, 400, null, 'invalid_json', '请求体不是合法 JSON')
          return
        }
        const requestId = isPlainObject(envelope) && isRequestId(envelope.requestId)
          ? envelope.requestId
          : null
        if (!isPlainObject(envelope)) {
          sendError(res, 400, requestId, 'invalid_request', '请求信封必须是对象')
          return
        }
        if (envelope.version !== PROTOCOL_VERSION) {
          sendError(res, 400, requestId, 'unsupported_version', `只支持协议版本 ${PROTOCOL_VERSION}`)
          return
        }
        if (!isRequestId(envelope.requestId)) {
          sendError(res, 400, null, 'invalid_request', 'requestId 必须是非空字符串或有限数字')
          return
        }
        if (typeof envelope.method !== 'string' || envelope.method.length === 0 || envelope.method.length > 128) {
          sendError(res, 400, envelope.requestId, 'invalid_request', 'method 必须是非空短字符串')
          return
        }
        if (!isPlainObject(envelope.params)) {
          sendError(res, 400, envelope.requestId, 'invalid_request', 'params 必须是对象')
          return
        }
        if (pending.has(envelope.requestId)) {
          sendError(res, 409, envelope.requestId, 'duplicate_request', '同一 requestId 仍在处理中')
          return
        }
        if (!ready || webContents === null || webContents.isDestroyed()) {
          sendError(res, 503, envelope.requestId, 'editor_not_ready', '编辑器自动化处理器尚未就绪')
          return
        }

        entry = {
          key: envelope.requestId,
          requestId: envelope.requestId,
          epoch,
          sequence: ++requestSequence,
          res,
          timer: null,
          responseDone: false,
          released: false,
        }
        pending.set(entry.key, entry)
        entry.timer = setTimeout(() => {
          // 只结束响应，不释放 renderer 槽位：串行队列里迟到的执行仍要占容量。
          settleResponse(entry, 504, errorEnvelope(entry.requestId, 'timeout', '等待编辑器回执超时'))
        }, REQUEST_TIMEOUT_MS)
        if (typeof entry.timer.unref === 'function') entry.timer.unref()

        res.on('close', () => {
          // 客户端断开同样只结束响应；等真实回执或页面生命周期撤销才释放槽位。
          closeResponse(entry)
        })

        try {
          webContents.send('automation:request', {
            requestId: envelope.requestId,
            epoch: entry.epoch,
            sequence: entry.sequence,
            envelope,
          })
        } catch {
          finishEntry(entry, 503, errorEnvelope(entry.requestId, 'editor_unavailable', '编辑器页面不可用'))
        }
      } finally {
        // 槽位已转移给 pending entry；任何提前返回都还回容量。
        if (entry === null) activeSlots -= 1
      }
    } catch (error) {
      logger.error('[automation] 处理请求失败', error)
      if (!res.headersSent && !res.destroyed) {
        sendError(res, 500, null, 'internal_error', '自动化传输内部错误')
      } else if (!res.destroyed) {
        res.destroy()
      }
    }
  }

  function onClientError(_error, socket) {
    if (socket.destroyed) return
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    } catch {
      socket.destroy()
    }
  }

  async function publishDescriptor() {
    const dir = path.dirname(descriptorPath)
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    const body = `${JSON.stringify({
      schemaVersion: 1,
      protocol: PROTOCOL_NAME,
      host: LOOPBACK_HOST,
      port,
      path: CALL_PATH,
      token,
      pid: process.pid,
      instanceId,
      startedAt: new Date().toISOString(),
    }, null, 2)}\n`
    const tempPath = `${descriptorPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    descriptorTempPath = tempPath
    try {
      await fsp.writeFile(tempPath, body, { encoding: 'utf8', mode: 0o600 })
      await fsp.rename(tempPath, descriptorPath)
      descriptorTempPath = null
      descriptorPublished = true
    } catch (error) {
      descriptorTempPath = null
      try {
        await fsp.unlink(tempPath)
      } catch {
        // 临时文件可能尚未创建。
      }
      throw error
    }
  }

  function registerIpc() {
    ipcMain.on('automation:ready', onReady)
    ipcMain.on('automation:uninstall', onUninstall)
    ipcMain.on('automation:reply', onReply)
  }

  function unregisterIpc() {
    ipcMain.removeListener('automation:ready', onReady)
    ipcMain.removeListener('automation:uninstall', onUninstall)
    ipcMain.removeListener('automation:reply', onReply)
  }

  /** 清空套接字并关闭给定 server；身份由调用方判断，避免误关新实例。 */
  function closeServer(target) {
    if (target === null) return
    try {
      if (typeof target.closeAllConnections === 'function') target.closeAllConnections()
      target.close()
    } catch {
      // 尚未进入 listening 或已关闭。
    }
  }

  function clearDescriptor() {
    if (!descriptorPublished && descriptorTempPath === null) return
    descriptorPublished = false
    try {
      fs.unlinkSync(descriptorPath)
    } catch {
      // 描述可能尚未发布或已被外部清理；不删除目录，也不碰其他实例文件。
    }
    if (descriptorTempPath !== null) {
      try {
        fs.unlinkSync(descriptorTempPath)
      } catch {
        // 临时文件可能已被发布流程清理。
      }
      descriptorTempPath = null
    }
  }

  async function runStart(generation) {
    state = 'starting'
    lastError = null

    const instanceServer = http.createServer((req, res) => {
      void handleRequest(req, res)
    })
    startingServer = instanceServer
    instanceServer.maxConnections = MAX_CONNECTIONS
    instanceServer.headersTimeout = 10_000
    instanceServer.requestTimeout = REQUEST_TIMEOUT_MS + 5_000
    instanceServer.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    instanceServer.on('clientError', onClientError)

    let listenError = null
    try {
      await new Promise((resolve, reject) => {
        cancelStart = (error) => reject(error)
        const onError = (error) => reject(error)
        instanceServer.once('error', onError)
        instanceServer.listen(
          { host: LOOPBACK_HOST, port: parsePort(env.IC_EDITOR_PORT), exclusive: true },
          () => {
            instanceServer.removeListener('error', onError)
            resolve()
          },
        )
      })
    } catch (error) {
      listenError = error
    }
    cancelStart = null
    if (startingServer === instanceServer) startingServer = null

    // 失败或被 stop() 抢先：不再对外提供监听，也不留下半成品描述。
    if (listenError !== null || generation !== lifecycleGeneration) {
      closeServer(instanceServer)
      if (generation === lifecycleGeneration) {
        state = 'error'
        lastError = describeFailure(listenError)
      }
      return
    }

    const address = instanceServer.address()
    port = isPlainObject(address) && typeof address.port === 'number' ? address.port : 0
    server = instanceServer
    state = 'running'
    server.on('error', (error) => {
      logger.error('[automation] HTTP 服务错误', error)
    })

    try {
      await publishDescriptor()
    } catch (error) {
      if (generation === lifecycleGeneration) logger.error('[automation] 发布发现描述失败', error)
    }
    // 发布期间被 stop()：不让描述残留。
    if (generation !== lifecycleGeneration) {
      clearDescriptor()
      return
    }
    // 只记录地址与描述路径，token 永不进日志。
    logger.info(`[automation] 监听 ${LOOPBACK_HOST}:${port}；发现描述 ${descriptorPath}`)
  }

  /**
   * 启动服务并等待真实 listener 就绪。重复调用复用同一次启动；
   * 失败不抛给 IPC，而是落到 `state: 'error'`，由卡片展示原因。
   */
  function start() {
    if (state === 'running' && server !== null) return Promise.resolve(status())
    if (startPromise !== null) {
      // 调用时的代次：只有 stop 会把代次推进，用它区分「stop 在调用之后」。
      const requestGeneration = lifecycleGeneration
      const pending = startPromise
      return pending.then(() => {
        // stop 发生在本调用之后：不得替调用方重启，如实返回已停止。
        if (requestGeneration !== lifecycleGeneration) return status()
        if (state === 'running' && server !== null) return status()
        // 新的启动已在收尾的间隙里发起：共享同一 Promise，不另开一轮。
        if (startPromise !== null) return startPromise.then(() => status())
        // 本调用发出时 stop 已发生（旧一轮仍未收尾）：补齐一次启动。
        if (state === 'stopped') return start()
        // 同一轮的失败结果对所有并发调用一致。
        return status()
      })
    }
    // 只有 stop / dispose 推进代次；新启动沿用当前代次，便于失败原因判定。
    const generation = lifecycleGeneration
    const promise = runStart(generation).then(
      () => status(),
      (error) => {
        // stop 已终止这一轮时，不再用上轮的意外异常覆盖已停止状态。
        if (generation === lifecycleGeneration) {
          state = 'error'
          lastError = describeFailure(error)
          port = 0
        }
        return status()
      },
    )
    startPromise = promise
    void promise.then(() => {
      if (startPromise === promise) startPromise = null
    })
    return promise
  }

  /** 同步清理：关闭监听，让在途请求如实失败；页面握手保留，便于原地重启。 */
  function stop() {
    lifecycleGeneration += 1
    const hadActivity = state !== 'stopped' || server !== null || startingServer !== null
    state = 'stopped'
    lastError = null
    if (hadActivity) {
      failAllPending('transport_stopped', '编辑器自动化服务已停止，原请求未得到回执')
    }
    if (cancelStart !== null) {
      const cancel = cancelStart
      cancelStart = null
      cancel(new Error('start cancelled'))
    }
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // 已关闭的连接。
      }
    }
    sockets.clear()
    if (startingServer !== null) {
      closeServer(startingServer)
      startingServer = null
    }
    if (server !== null) {
      closeServer(server)
      server = null
    }
    clearDescriptor()
    port = 0
    return status()
  }

  /** 进程退出：停服务并卸下 IPC 监听；之后不再应答页面握手。 */
  function dispose() {
    if (disposed) return
    disposed = true
    stop()
    unregisterIpc()
    detach()
  }

  /** 固定契约的 McpStatus：host/port 来自实际 listener，ready 来自页面握手。 */
  function status() {
    const address = server !== null ? server.address() : null
    const listening = state === 'running' && isPlainObject(address)
    const host = listening && typeof address.address === 'string' ? address.address : null
    const actualPort = listening && typeof address.port === 'number' ? address.port : null
    const rendererReady = ready && webContents !== null && !webContents.isDestroyed()
    const out = {
      state,
      host,
      port: actualPort,
      pid: state === 'running' && server !== null ? process.pid : null,
      ready: rendererReady,
    }
    if (state === 'error' && lastError !== null) out.error = lastError
    return out
  }

  /** 运行中的连接信息（含 token）；未运行时返回 null。只供主进程组装客户端配置。 */
  function connection() {
    const address = server !== null ? server.address() : null
    if (state !== 'running' || !isPlainObject(address) || typeof address.port !== 'number') return null
    return {
      host: typeof address.address === 'string' ? address.address : LOOPBACK_HOST,
      port: address.port,
      path: CALL_PATH,
      token,
    }
  }

  // 页面握手与 HTTP 监听解耦：页面先安装 handler（automation:ready），
  // 之后才点击启动时也能立即拿到 ready。
  registerIpc()

  return {
    attach,
    start,
    stop,
    dispose,
    status,
    connection,
    /** 供主进程诊断（不暴露 token / 描述路径）。 */
    stats: () => ({ listening: server !== null, pending: pending.size, ready }),
  }
}

module.exports = {
  CALL_PATH,
  MAX_BODY_BYTES,
  MAX_PENDING,
  REQUEST_TIMEOUT_MS,
  createAutomationTransport,
  isAutomationEnabled,
  parsePort,
}
