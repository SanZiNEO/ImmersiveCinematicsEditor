/**
 * 预览覆盖层几何上报（ingame 宿主）。
 *
 * 只做 DOM 测量、遮挡计算与节流，不依赖 WebSocket / 预览解码：
 * - 监听预览面尺寸、窗口 resize、滚动（含任意滚动容器）、DOM 变化与周期轻检查；
 * - 所有变化合并到一帧 rAF，且与上次已上报的状态完全一致时不重复发送；
 * - mutation / resize 立即失效 `position: fixed` 候选缓存，新出现的固定层下一帧即可上报；
 * - 非预览面内的遮挡候选经 `elementsFromPoint` 实地叠层校验，排除位于预览面之后的元素；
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
  /** 周期轻检查间隔；缺省 500ms。 */
  readonly intervalMs?: number
}

const DEFAULT_INTERVAL_MS = 500
/** 兜底扫描 `position: fixed` 高层的间隔（仅扫与预览面相交的元素）。 */
const FIXED_SCAN_INTERVAL_MS = 1000
/** 视为“完全覆盖”的覆盖率阈值。 */
const FULL_COVER_RATIO = 0.9999

/**
 * 明确列出的遮挡候选。
 *
 * 前七个是跨宿主语义；其余是本项目实际 DOM 类名：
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

function isFullyTransparent(color: string): boolean {
  const value = color.trim().toLowerCase()
  if (value === '' || value === 'transparent') return true
  const match = /^rgba?\((.*)\)$/.exec(value)
  if (match === null) return false
  const parts = match[1].split(/[\s,/]+/).filter((part) => part.length > 0)
  if (parts.length < 4) return false
  return Number.parseFloat(parts[3]) === 0
}

/** 兜底识别“真的画出来了”的高层：透明点击捕获层不算遮挡。 */
function hasVisiblePaint(style: CSSStyleDeclaration): boolean {
  if (style.backgroundImage !== 'none') return true
  if (!isFullyTransparent(style.backgroundColor)) return true
  if (style.boxShadow !== 'none') return true
  if (style.outlineStyle !== 'none' && style.outlineWidth !== '0px') return true
  return style.borderTopWidth !== '0px'
    || style.borderRightWidth !== '0px'
    || style.borderBottomWidth !== '0px'
    || style.borderLeftWidth !== '0px'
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
function hasOpenModalDialog(): boolean {
  const dialogs = document.querySelectorAll('dialog[open]')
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
 * @returns 释放函数：先立即上报零矩形隐藏，再移除全部监听。
 */
export function watchPreviewOverlay(options: PreviewOverlayWatchOptions): () => void {
  const { surface, update } = options
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS

  let disposed = false
  let frame: number | null = null
  let timer: number | null = null
  let last: PreviewOverlayState | null = null
  let fixedCandidates: HTMLElement[] = []
  let fixedScannedAt = Number.NEGATIVE_INFINITY
  let fixedDirty = true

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
   * 兜底：扫出真正可见的 `position: fixed` 高层。
   *
   * 这里不按与预览面的相交过滤：几何每次上报都会重读，滚动只会改变相交关系，
   * 不会引入新的固定层；新固定层只能通过 mutation / resize 出现。
   */
  function scanFixedCandidates(): HTMLElement[] {
    const result: HTMLElement[] = []
    const elements = document.body.getElementsByTagName('*')
    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index] as HTMLElement
      if (element === surface || element.contains(surface)) continue
      const style = window.getComputedStyle(element)
      if (style.position !== 'fixed' || !isStyleVisible(style)) continue
      if (!hasVisiblePaint(style)) continue
      if (style.zIndex !== 'auto' && Number.parseFloat(style.zIndex) < 0) continue
      result.push(element)
    }
    return result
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

    const now = performance.now()
    if (fixedDirty || now - fixedScannedAt >= FIXED_SCAN_INTERVAL_MS) {
      fixedCandidates = scanFixedCandidates()
      fixedScannedAt = now
      fixedDirty = false
    }

    const occluders: PreviewOverlayRect[] = []
    const seen = new Set<string>()
    let covered = hasOpenModalDialog()

    const consider = (element: HTMLElement, known: boolean): void => {
      if (element === surface || element.contains(surface) || !element.isConnected) return
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const overlap = overlapOf(rect, surfaceRect)
      if (overlap === null) return
      const style = window.getComputedStyle(element)
      if (!isStyleVisible(style)) return
      if (!known && !hasVisiblePaint(style)) return
      if (style.zIndex !== 'auto' && Number.parseFloat(style.zIndex) < 0) return

      // 预览面内部的元素天然叠在画面上；其余候选必须由实际命中顺序证明在前。
      const insideSurface = surface.contains(element)
      if (!insideSurface && !isExplicitOccluder(element)) {
        const order = stackOrderVsSurface(element, surface, overlap)
        // 通用 fixed 候选必须证明在前；已知语义候选只在确认被预览面挡住时排除。
        if (order === false || (order === null && !known)) return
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
      consider(element, true)
    }
    for (const element of fixedCandidates) consider(element, false)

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

  const invalidate = (): void => {
    fixedDirty = true
    schedule()
  }

  // 滚动只改变几何与相交关系，候选缓存不按相交过滤，逐帧重读即可。
  const onScroll = (): void => schedule()

  const resizeObserver = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver(invalidate)
  resizeObserver?.observe(surface)
  resizeObserver?.observe(document.documentElement)

  const mutationObserver = new MutationObserver(invalidate)
  mutationObserver.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'open', 'hidden', 'aria-expanded', 'aria-hidden', 'data-fbo-occluder'],
  })

  window.addEventListener('resize', invalidate, { passive: true })
  window.addEventListener('scroll', onScroll, { passive: true, capture: true })
  document.addEventListener('scroll', onScroll, { passive: true, capture: true })
  window.visualViewport?.addEventListener('resize', invalidate, { passive: true })
  timer = window.setInterval(schedule, intervalMs)

  schedule()

  return () => {
    if (disposed) return
    disposed = true
    if (frame !== null) {
      cancelAnimationFrame(frame)
      frame = null
    }
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
    resizeObserver?.disconnect()
    mutationObserver.disconnect()
    window.removeEventListener('resize', invalidate)
    window.removeEventListener('scroll', onScroll, true)
    document.removeEventListener('scroll', onScroll, true)
    window.visualViewport?.removeEventListener('resize', invalidate)
    update(hiddenState())
  }
}
