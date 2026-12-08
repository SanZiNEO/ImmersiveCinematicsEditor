/**
 * 预览覆盖层几何上报（ingame 宿主）。
 *
 * 只做 DOM 测量、遮挡计算与帧合并，不依赖 WebSocket / 预览解码：
 * - 观察预览面与根元素尺寸、窗口 resize、滚动（含任意滚动容器）；
 * - DOM 变动只检查新增/移除节点自身及其子树是否命中遮挡候选或原生 `dialog`；
 * - 指针按下、点击与按键只用于在 Vue 处理后的下一帧复核 CSS 显隐，不跟踪拖动；
 * - 所有变化合并到一帧 rAF，且与上次已上报的状态完全一致时不重复发送；
 * - 候选只来自显式遮挡选择器与原生 `dialog[open]`，相交后再做样式与命中叠层校验；
 * - 不可见、≤1px 或被模态遮罩完全覆盖时上报 `visible: false`，仍携带预览面真实矩形；
 * - 释放或预览面已不存在时上报零矩形隐藏。
 */
import type { PreviewOverlayRect, PreviewOverlayState } from '../api/host.ts'

export type { PreviewOverlayRect, PreviewOverlayState } from '../api/host.ts'

export interface PreviewOverlayWatchOptions {
  /** `.preview-surface` 元素。 */
  readonly surface: HTMLElement
  /** 状态上报；实现侧负责并发合并与 `keepalive` 发送。 */
  readonly update: (state: PreviewOverlayState) => void
}

/** 视为“完全覆盖”的覆盖率阈值。 */
const FULL_COVER_RATIO = 0.9999

/**
 * 明确列出的遮挡候选。
 *
 * 前五个是跨宿主语义；其余是本项目实际 DOM 类名：
 * 顶栏下拉（`.menu-list`）、时间轴/脚本图/分组右键菜单、命令面板、
 * 通用遮罩与弹窗、覆盖层预设、停靠拖拽高亮与提示、悬停卡片等。
 */
const OCCLUDER_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[data-fbo-occluder]',
  '.preview-sync',
  '.menu-dropdown',
  '.dropdown-menu',
  '.context-menu',
  '.dialog-backdrop',
  '.modal-backdrop',
  '.workbench-dialog',
  '.command-palette',
  '.popover',
  '.tooltip',
  '.dock-drag-overlay',
  '.menu-list',
  '.timeline-menu',
  '.graph-menu',
  '.group-renderer__menu',
  '.timeline-toolbar__menu',
  '.palette-backdrop',
  '.palette',
  '.backdrop',
  '.rename-backdrop',
  '.rename-dialog',
  '.legacy-backdrop',
  '.legacy-panel',
  '.overlay-presets__backdrop',
  '.overlay-presets__dialog',
  '.dock-drop-rect',
  '.dock-drop-line',
  '.dock-drop-blocked',
  '.edge-tooltip',
  '.hover-card',
  '.tool-popover',
  '.props-panel__popover',
  '.slot-picker',
].join(',')

/** 变动子树里值得复核的元素：显式候选或原生 `dialog`。 */
const OCCLUDER_TRIGGER_SELECTOR = `${OCCLUDER_SELECTOR},dialog`

function zeroRect(): PreviewOverlayRect {
  return { x: 0, y: 0, width: 0, height: 0 }
}

function hiddenState(): PreviewOverlayState {
  return { visible: false, rect: zeroRect(), occluders: [] }
}

/** 预览面存在但当前不可见 / 过小：保留它的真实矩形，仅隐藏覆盖层。 */
function invisibleState(rect: DOMRect): PreviewOverlayState {
  return {
    visible: false,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    occluders: [],
  }
}

interface SurfaceGeometry {
  readonly rect: DOMRect
  readonly visible: boolean
}

interface Overlap {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

function clamp01(value: number): number {
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function sameRect(a: PreviewOverlayRect, b: PreviewOverlayRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function sameState(a: PreviewOverlayState, b: PreviewOverlayState): boolean {
  if (a.visible !== b.visible || !sameRect(a.rect, b.rect)) return false
  if (a.occluders.length !== b.occluders.length) return false
  for (let index = 0; index < a.occluders.length; index += 1) {
    if (!sameRect(a.occluders[index], b.occluders[index])) return false
  }
  return true
}

function isStyleVisible(style: CSSStyleDeclaration): boolean {
  if (style.display === 'none') return false
  if (style.visibility === 'hidden' || style.visibility === 'collapse') return false
  if (style.opacity !== '' && Number.parseFloat(style.opacity) === 0) return false
  return true
}

function overlapOf(rect: DOMRect, surfaceRect: DOMRect): Overlap | null {
  const left = Math.max(rect.left, surfaceRect.left)
  const top = Math.max(rect.top, surfaceRect.top)
  const right = Math.min(rect.right, surfaceRect.right)
  const bottom = Math.min(rect.bottom, surfaceRect.bottom)
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0) return null
  return { left, top, right, bottom, width, height }
}

/**
 * 明确表示“遮住预览画面”的信号：自身可能 `pointer-events: none`，
 * 无法用命中测试确认叠层，按已知语义直接采信。
 */
function isExplicitOccluder(element: HTMLElement): boolean {
  return element.matches(
    '.preview-sync, .dock-drag-overlay, .dock-drop-rect, .dock-drop-line, .dock-drop-blocked, [data-fbo-occluder]',
  )
}

function ownsHit(element: HTMLElement, hit: Element): boolean {
  return hit === element || element.contains(hit)
}

/**
 * 在一点上比较候选与预览面的实际叠层顺序。
 *
 * @returns 候选在前面为 `true`，在后面为 `false`，该点无法判定为 `null`。
 */
function compareStackAt(
  x: number,
  y: number,
  candidate: HTMLElement,
  surface: HTMLElement,
): boolean | null {
  const viewportWidth = document.documentElement.clientWidth
  const viewportHeight = document.documentElement.clientHeight
  if (viewportWidth > 0 && viewportHeight > 0
    && (x < 0 || y < 0 || x >= viewportWidth || y >= viewportHeight)) {
    return null
  }
  const hits = document.elementsFromPoint(x, y)
  if (hits.length === 0) return null
  let candidateIndex = -1
  let surfaceIndex = -1
  for (let index = 0; index < hits.length; index += 1) {
    const hit = hits[index]
    if (candidateIndex < 0 && ownsHit(candidate, hit)) candidateIndex = index
    if (surfaceIndex < 0 && ownsHit(surface, hit)) surfaceIndex = index
    if (candidateIndex >= 0 && surfaceIndex >= 0) break
  }
  if (candidateIndex < 0 || surfaceIndex < 0) return null
  return candidateIndex < surfaceIndex
}

/** 交集内的代表点：中心优先，再补四个内缩角点。 */
function stackProbePoints(overlap: Overlap): Array<[number, number]> {
  const insetX = Math.min(1, overlap.width / 4)
  const insetY = Math.min(1, overlap.height / 4)
  return [
    [(overlap.left + overlap.right) / 2, (overlap.top + overlap.bottom) / 2],
    [overlap.left + insetX, overlap.top + insetY],
    [overlap.right - insetX, overlap.top + insetY],
    [overlap.left + insetX, overlap.bottom - insetY],
    [overlap.right - insetX, overlap.bottom - insetY],
  ]
}

/**
 * 用浏览器实际命中顺序推断候选与预览面的叠层关系。
 *
 * @returns 候选在前为 `true`，确认在后为 `false`，没有有效证据为 `null`。
 */
function stackOrderVsSurface(
  candidate: HTMLElement,
  surface: HTMLElement,
  overlap: Overlap,
): boolean | null {
  let behind = false
  for (const [x, y] of stackProbePoints(overlap)) {
    const relation = compareStackAt(x, y, candidate, surface)
    if (relation === true) return true
    if (relation === false) behind = true
  }
  return behind ? false : null
}

/** 原生模态 `<dialog>` 的 `::backdrop` 覆盖整个视口，但伪元素无法测量。 */
function hasOpenModalDialog(dialogs: NodeListOf<HTMLElement>): boolean {
  for (const dialog of dialogs) {
    try {
      if (dialog.matches(':modal')) return true
    } catch {
      // 旧内核不支持 `:modal`：本项目弹窗都走 showModal，按模态处理。
      return true
    }
  }
  return false
}

/**
 * 开始监听并上报 `.preview-surface` 的可见矩形与遮挡。
 *
 * @returns 释放函数：停止全部监听与待执行帧，并无条件上报零矩形隐藏。
 */
export function watchPreviewOverlay(options: PreviewOverlayWatchOptions): () => void {
  const { surface, update } = options

  let disposed = false
  let frame: number | null = null
  let last: PreviewOverlayState | null = null

  function measureSurface(): SurfaceGeometry | null {
    if (!surface.isConnected) return null
    const rect = surface.getBoundingClientRect()
    if (!isStyleVisible(window.getComputedStyle(surface))) return { rect, visible: false }
    if (rect.width <= 1 || rect.height <= 1) return { rect, visible: false }
    const viewportWidth = document.documentElement.clientWidth
    const viewportHeight = document.documentElement.clientHeight
    if (viewportWidth > 0 && viewportHeight > 0) {
      const visibleWidth = Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0)
      const visibleHeight = Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0)
      if (visibleWidth <= 1 || visibleHeight <= 1) return { rect, visible: false }
    }
    return { rect, visible: true }
  }

  /**
   * 新增/移除节点是否值得复核：自身或子树命中遮挡候选/原生 `dialog`，
   * 或者正好是预览面自身及祖先（祖先移除后预览面即失效）。
   */
  function affectsOverlay(node: Node): boolean {
    if (node === surface) return true
    if (!(node instanceof Element)) return false
    if (node.contains(surface)) return true
    return node.matches(OCCLUDER_TRIGGER_SELECTOR)
      || node.querySelector(OCCLUDER_TRIGGER_SELECTOR) !== null
  }

  function emit(state: PreviewOverlayState): void {
    if (last !== null && sameState(last, state)) return
    last = state
    update(state)
  }

  function commit(): void {
    const geometry = measureSurface()
    if (geometry === null) {
      emit(hiddenState())
      return
    }
    const surfaceRect = geometry.rect
    if (!geometry.visible) {
      emit(invisibleState(surfaceRect))
      return
    }

    const occluders: PreviewOverlayRect[] = []
    const seen = new Set<string>()
    const dialogs = document.querySelectorAll<HTMLElement>('dialog[open]')
    let covered = hasOpenModalDialog(dialogs)

    const consider = (element: HTMLElement): void => {
      if (element === surface || element.contains(surface) || !element.isConnected) return
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const overlap = overlapOf(rect, surfaceRect)
      if (overlap === null) return
      const style = window.getComputedStyle(element)
      if (!isStyleVisible(style)) return
      if (style.zIndex !== 'auto' && Number.parseFloat(style.zIndex) < 0) return

      // 预览面内部的元素天然叠在画面上；其余候选必须由实际命中顺序证明在前。
      const insideSurface = surface.contains(element)
      if (!insideSurface && !isExplicitOccluder(element)) {
        if (stackOrderVsSurface(element, surface, overlap) === false) return
      }

      const x = clamp01((overlap.left - surfaceRect.left) / surfaceRect.width)
      const y = clamp01((overlap.top - surfaceRect.top) / surfaceRect.height)
      const normalizedWidth = clamp01(overlap.width / surfaceRect.width)
      const normalizedHeight = clamp01(overlap.height / surfaceRect.height)
      const key = `${x.toFixed(4)}:${y.toFixed(4)}:${normalizedWidth.toFixed(4)}:${normalizedHeight.toFixed(4)}`
      if (seen.has(key)) return
      seen.add(key)
      occluders.push({ x, y, width: normalizedWidth, height: normalizedHeight })
      if (normalizedWidth * normalizedHeight >= FULL_COVER_RATIO) covered = true
    }

    for (const element of document.querySelectorAll<HTMLElement>(OCCLUDER_SELECTOR)) {
      consider(element)
    }
    for (const element of dialogs) {
      // 已由显式选择器命中的原生弹窗不重复测量。
      if (!element.matches(OCCLUDER_SELECTOR)) consider(element)
    }

    emit({
      visible: !covered,
      rect: {
        x: surfaceRect.x,
        y: surfaceRect.y,
        width: surfaceRect.width,
        height: surfaceRect.height,
      },
      occluders,
    })
  }

  function schedule(): void {
    if (disposed || frame !== null) return
    frame = requestAnimationFrame(() => {
      frame = null
      if (!disposed) commit()
    })
  }

  const onChange = (): void => schedule()

  const resizeObserver = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver(onChange)
  resizeObserver?.observe(surface)
  resizeObserver?.observe(document.documentElement)

  const mutationObserver = new MutationObserver((records) => {
    for (const record of records) {
      const added = record.addedNodes
      for (let index = 0; index < added.length; index += 1) {
        if (affectsOverlay(added[index])) {
          schedule()
          return
        }
      }
      const removed = record.removedNodes
      for (let index = 0; index < removed.length; index += 1) {
        if (affectsOverlay(removed[index])) {
          schedule()
          return
        }
      }
    }
  })
  mutationObserver.observe(document.body, { subtree: true, childList: true })

  const onDialogToggle = (event: Event): void => {
    if (event.target instanceof HTMLDialogElement) schedule()
  }

  // 几何变化：窗口/视口尺寸与任意滚动容器。
  window.addEventListener('resize', onChange, { passive: true })
  window.addEventListener('scroll', onChange, { passive: true, capture: true })
  document.addEventListener('scroll', onChange, { passive: true, capture: true })
  window.visualViewport?.addEventListener('resize', onChange, { passive: true })

  // Vue 常在事件处理里同步更新显隐；事件捕获后复用下一帧复核，不监听 pointermove。
  window.addEventListener('pointerdown', onChange, { passive: true, capture: true })
  window.addEventListener('click', onChange, { passive: true, capture: true })
  window.addEventListener('keydown', onChange, { passive: true, capture: true })
  // 原生 showModal / close 不产生 childList 变动，用非冒泡的 toggle 事件补足。
  document.addEventListener('toggle', onDialogToggle, true)

  schedule()

  return () => {
    if (disposed) return
    disposed = true
    if (frame !== null) {
      cancelAnimationFrame(frame)
      frame = null
    }
    resizeObserver?.disconnect()
    mutationObserver.disconnect()
    window.removeEventListener('resize', onChange)
    window.removeEventListener('scroll', onChange, true)
    document.removeEventListener('scroll', onChange, true)
    window.visualViewport?.removeEventListener('resize', onChange)
    window.removeEventListener('pointerdown', onChange, true)
    window.removeEventListener('click', onChange, true)
    window.removeEventListener('keydown', onChange, true)
    document.removeEventListener('toggle', onDialogToggle, true)
    update(hiddenState())
  }
}
