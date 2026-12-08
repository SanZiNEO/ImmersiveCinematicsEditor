/**
 * 应用内确认总线（子任务 A）。
 *
 * IngameFiles 等端口拿不到浏览器原生 `window.confirm`（RPC/无头环境），统一走这里：
 * 由 `ConfirmDialog` 注册唯一宿主渲染卡片，请求按 FIFO 串行展示，绝不覆盖未决 Promise。
 *
 * 关闭语义：按钮索引 `0..buttons.length - 1`；遮罩 / Esc / 右上角 ✕ 一律 `-1`。
 * 没有宿主时直接 `-1`，绝不回退到 `window.confirm`。
 */

/** 一条待展示的确认请求。 */
export interface InAppConfirmRequest {
  readonly id: number
  readonly message: string
  readonly detail?: string
  readonly buttons: readonly string[]
  readonly resolve: (index: number) => void
}

interface PendingConfirm {
  readonly id: number
  readonly message: string
  readonly detail?: string
  readonly buttons: readonly string[]
  readonly resolve: (index: number) => void
}

const DEFAULT_BUTTONS: readonly string[] = ['确定', '取消']

let host: ((request: InAppConfirmRequest) => void) | null = null
let current: PendingConfirm | null = null
let nextId = 1
const queue: PendingConfirm[] = []

/** 展示排队中的下一条（已有在展示、没有宿主或队列为空时什么都不做）。 */
function pump(): void {
  if (host === null || current !== null) {
    return
  }
  const next = queue.shift()
  if (next === undefined) {
    return
  }
  current = next
  const target = host
  try {
    target({
      id: next.id,
      message: next.message,
      detail: next.detail,
      buttons: next.buttons,
      resolve: (index) => settle(next.id, index),
    })
  } catch {
    if (current?.id === next.id) {
      settle(next.id, -1)
    }
  }
}

/** 结算某条正在展示的请求；过期/重复调用一律忽略。 */
function settle(id: number, index: number): void {
  if (current === null || current.id !== id) {
    return
  }
  const settled = current
  current = null
  settled.resolve(index)
  pump()
}

/** 把所有未决与排队中的请求按同一结果结清（宿主卸载/替换时用）。 */
function flush(index: number): void {
  const active = current
  current = null
  const queued = queue.splice(0, queue.length)
  active?.resolve(index)
  for (const item of queued) {
    item.resolve(index)
  }
}

/** 注册唯一宿主；返回注销函数。注销时挂起与排队中的请求全部 `-1`。 */
export function registerInAppConfirmHost(handler: (request: InAppConfirmRequest) => void): () => void {
  if (host !== null) {
    // 换宿主：旧宿主来不及回答的请求按取消处理，避免 Promise 悬挂。
    flush(-1)
  }
  host = handler
  pump()
  return () => {
    if (host !== handler) {
      return
    }
    host = null
    flush(-1)
  }
}

/** 当前是否已有宿主可展示确认卡片。 */
export function hasInAppConfirmHost(): boolean {
  return host !== null
}

/**
 * 请求一次应用内确认。
 *
 * `buttons` 为空或未传时默认 `['确定', '取消']`；点击第 `i` 个按钮 resolve 为 `i`，
 * 关闭（遮罩 / Esc / ✕）resolve 为 `-1`。未注册宿主时直接 `-1`。
 */
export function requestInAppConfirm(message: string, detail?: string, buttons?: string[]): Promise<number> {
  if (host === null) {
    return Promise.resolve(-1)
  }
  const labels = buttons === undefined || buttons.length === 0 ? DEFAULT_BUTTONS : buttons
  return new Promise<number>((resolve) => {
    queue.push({
      id: nextId++,
      message,
      detail,
      buttons: labels,
      resolve,
    })
    pump()
  })
}
