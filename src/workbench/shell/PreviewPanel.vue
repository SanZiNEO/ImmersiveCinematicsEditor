<script setup lang="ts">
/**
 * 预览面板（04-02 中栏 / 04-09 宿主层 / 13 轮硬化）。
 *
 * 只消费宿主提供的**已解析**预览帧（传输层是唯一解析点，这里不再二次解析）：
 * - RGBA 帧复用同一像素缓冲与 ImageData，走 ImageData 直写；
 * - H.264 Annex B access unit 经 WebCodecs VideoDecoder 解码，等首个关键帧再解码，
 *   输出 VideoFrame 入显示队列，drawImage 上屏后立即 close；
 * - 两条路径共用同一画布、同一条 rAF 显示循环（100ms 固定抖动延迟 + 有界队列），
 *   不并行跑两套绘制循环；漂移修正只在显示循环这一处生效。
 *
 * 首帧真正上屏前，底部状态区展示接收、解码与超时状态。
 */
import { computed, inject, markRaw, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'

import { TIMELINE_PREVIEW_TRANSPORT } from '../../plugins/core.timeline/previewTransport.ts'
import type { PreviewSyncSummary } from '../api/documents.ts'
import type { PreviewFrame } from '../api/preview.ts'
import { PREVIEW_TYPE_RGBA } from '../api/preview.ts'
import { DOCUMENT_SERVICE, PREVIEW_SERVICE } from '../api/tokens.ts'
import {
  PREVIEW_RENDER_STATUS_KEY,
  useDocumentSummary,
  useHost,
  useI18n,
  useServices,
  type PreviewRenderStatus,
} from './useWorkbench.ts'
import { watchPreviewOverlay } from './previewOverlay.ts'

const services = useServices()
const host = useHost()
/**
 * ingame 宿主：原生 FBO 覆盖层接管画面。
 *
 * 存在该端口时不连 WS 视频、不解码、不报离线/首帧状态，预览面只作为几何基准
 * 与深色底；Electron / 浏览器 dev 没有这个端口，原视频路径完全不变。
 */
const overlayPort = host.previewOverlay
const overlayMode = overlayPort !== undefined
const i18n = useI18n()
const renderStatus = inject(PREVIEW_RENDER_STATUS_KEY)

// 传输底栏：唯一播放头 / transport 由时间轴插件提供，这里只按可选服务取组件，
// 不 import 时间轴控制器，也不另建第二份播放状态。
const summary = useDocumentSummary()
const documents = services.get(DOCUMENT_SERVICE)
const transport = services.get(TIMELINE_PREVIEW_TRANSPORT)
const transportComponent = transport === undefined ? null : markRaw(transport.component)
const documentOpen = computed(() => summary.value.docId !== null)

/**
 * 预览同步状态（`editor.pushScript` ↔ `editor.ack` 身份握手）。
 *
 * 由文档服务定期取快照：失败 / 拒绝原因与 issues 直接显示在画面上方，
 * 解码与显示循环不受影响，画面继续出帧。
 */
const syncInfo = ref<PreviewSyncSummary | null>(null)

function refreshSyncInfo(): void {
  syncInfo.value = documents?.previewSync?.() ?? null
}

/** 等待首帧显示时检查超时。 */
const STATUS_REFRESH_MS = 125

/** 显示抖动缓冲：画面固定滞后 100ms，按 PTS 对齐显示，吸收网络/解码抖动。 */
const DISPLAY_DELAY_MS = 100
/** 显示队列上限：余量给解码突发，防止异常时内存增长。 */
const MAX_QUEUE = 90
/** PTS 回退阈值（微秒）：>1ms 回退意味着新编码器进程（暂停/seek 补帧/切分辨率）。 */
const PTS_RESYNC_BACKSTEP_US = 1_000
/** 断流阈值（毫秒）：超过该时长没有新帧则重建 PTS 基准。 */
const PTS_RESYNC_GAP_MS = 1000
/** 首帧超时：连接并收到帧后，限时内未解出可见帧则给出可见提示。 */
const FIRST_FRAME_TIMEOUT_MS = 5000

type DecodeState = 'idle' | 'awaiting-keyframe' | 'decoding' | 'broken' | 'unsupported'

interface DisplayFrame {
  /** 微秒，已映射到本地时钟（performance.now() * 1000 为基准）。 */
  timestamp: number
  width: number
  height: number
  rgba: Uint8Array | null
  video: VideoFrame | null
}

const canvas = ref<HTMLCanvasElement | null>(null)
/** 覆盖层几何基准；ingame 宿主按它的实际矩形上报遮挡。 */
const surface = ref<HTMLElement | null>(null)
const connected = ref(false)
const hasPresentedFrame = ref(false)
const error = ref<string | null>(null)
const decodeState = shallowRef<DecodeState>('idle')
/** 收到首帧（任意类型）的本地时间；未收到为 `null`。 */
const frameArrivedAt = ref<number | null>(null)
/** 首帧超时：收到帧但限时内没有解出可见帧。 */
const firstFrameTimedOut = ref(false)

let unsubscribeFrame: (() => void) | null = null
let unsubscribeState: (() => void) | null = null
let statusTimer: ReturnType<typeof setInterval> | undefined
let stopOverlayWatch: (() => void) | null = null

// ── 显示队列：RGBA 缓冲复用 + VideoFrame 逐条释放 ──────────────
const queue: DisplayFrame[] = []
let pixelBuffer: Uint8ClampedArray<ArrayBuffer> | null = null
let reusedImageData: ImageData | null = null
let rafId: number | undefined

// ── PTS → 本地时钟 ────────────────────────────────────────────
// 服务端 PTS 以每个编码器首帧为 0（暂停/切分辨率/重连后归零），必须映射到本地时间轴
// 才能与 performance.now() - 100ms 比较；回退或断流超 1s 时重建基准并清空旧 epoch。
let ptsClockOffsetUs = 0
let ptsClockReady = false
let ptsResynced = false
let lastRawPtsUs = 0
let lastArrivalMs = 0

// ── H.264 / WebCodecs ─────────────────────────────────────────
// 每消息一个 Annex B access unit（关键帧含 SPS/PPS/IDR）；无 description 时
// H.264 按 Annex B 解析。未见到首个关键帧前的 delta 直接丢弃。
let decoder: VideoDecoder | null = null
let decoderSizeKey = ''
let decoderBroken = false
let awaitingKeyframe = true

// ── PTS 重整与队列 ───────────────────────────────────────────

function clearQueue(): void {
  for (const item of queue) {
    if (item.video !== null) item.video.close()
  }
  queue.length = 0
}

function normalizePts(rawPtsUs: number): number {
  const nowMs = performance.now()
  const gapMs = nowMs - lastArrivalMs
  const backstep = ptsClockReady && rawPtsUs + PTS_RESYNC_BACKSTEP_US < lastRawPtsUs
  if (!ptsClockReady || backstep || gapMs > PTS_RESYNC_GAP_MS) {
    ptsClockOffsetUs = nowMs * 1000 - rawPtsUs
    ptsClockReady = true
    ptsResynced = true
    clearQueue()
  }
  lastRawPtsUs = rawPtsUs
  lastArrivalMs = nowMs
  return rawPtsUs + ptsClockOffsetUs
}

function enqueue(frame: DisplayFrame): void {
  queue.push(frame)
  while (queue.length > MAX_QUEUE) {
    const stale = queue.shift()
    if (stale !== undefined && stale.video !== null) stale.video.close()
  }
}

/** 取时间戳 <= target 的最新一帧；更早的帧直接丢弃（VideoFrame 必须 close）。 */
function pickDueFrame(targetUs: number): DisplayFrame | null {
  let lastIndex = -1
  for (let index = 0; index < queue.length; index += 1) {
    if (queue[index].timestamp <= targetUs) lastIndex = index
    else break
  }
  if (lastIndex < 0) return null
  const picked = queue[lastIndex]
  for (let index = 0; index < lastIndex; index += 1) {
    const stale = queue[index]
    if (stale.video !== null) stale.video.close()
  }
  const rest = queue.length - lastIndex - 1
  for (let index = 0; index < rest; index += 1) queue[index] = queue[lastIndex + 1 + index]
  queue.length = rest
  return picked
}

function drawFrame(item: DisplayFrame): void {
  const element = canvas.value
  if (element === null) {
    item.video?.close()
    return
  }
  const context = element.getContext('2d')
  if (context === null) {
    item.video?.close()
    return
  }
  if (element.width !== item.width || element.height !== item.height) {
    element.width = item.width
    element.height = item.height
    pixelBuffer = null
    reusedImageData = null
  }
  if (item.video !== null) {
    context.drawImage(item.video, 0, 0, element.width, element.height)
    item.video.close()
  } else if (item.rgba !== null) {
    const byteLength = item.width * item.height * 4
    if (pixelBuffer === null || pixelBuffer.length < byteLength) {
      pixelBuffer = new Uint8ClampedArray(new ArrayBuffer(byteLength))
      reusedImageData = new ImageData(pixelBuffer, item.width, item.height)
    }
    pixelBuffer.set(item.rgba.subarray(0, byteLength))
    if (reusedImageData !== null) context.putImageData(reusedImageData, 0, 0)
  }
  hasPresentedFrame.value = true
  firstFrameTimedOut.value = false
  // 解码器恢复并出帧后清掉可恢复错误；不支持 WebCodecs 的错误保留到下次重连。
  if (decodeState.value !== 'unsupported') error.value = null
}

function renderLoop(): void {
  rafId = requestAnimationFrame(renderLoop)
  const nowUs = performance.now() * 1000
  // 服务端固定 -r FPS，捕获端丢帧会让 PTS 逐渐落后本地时钟；偏差超阈值时
  // 平滑平移队列时间戳，把显示延迟拉回 100ms（漂移修正只在此处生效一处）。
  const newest = queue.length > 0 ? queue[queue.length - 1] : null
  if (newest !== null) {
    const driftUs = nowUs - DISPLAY_DELAY_MS * 1000 - newest.timestamp
    if (driftUs > 250_000 || driftUs < -250_000) {
      ptsClockOffsetUs += driftUs
      for (const item of queue) item.timestamp += driftUs
    }
  }
  const due = pickDueFrame(nowUs - DISPLAY_DELAY_MS * 1000)
  if (due !== null) drawFrame(due)
}

// ── H.264 解码 ───────────────────────────────────────────────

function closeDecoder(): void {
  const dec = decoder
  decoder = null
  decoderSizeKey = ''
  if (dec === null) return
  try {
    if (dec.state !== 'closed') dec.close()
  } catch {
    /* 已关闭/已失效，忽略 */
  }
}

function markDecoderBroken(reason: string): void {
  decoderBroken = true
  awaitingKeyframe = true
  decodeState.value = 'broken'
  error.value = i18n.t('preview.decoderError', { reason })
  closeDecoder()
}

function ensureDecoder(frame: PreviewFrame): void {
  if (typeof VideoDecoder === 'undefined') {
    decoderBroken = true
    decodeState.value = 'unsupported'
    error.value = i18n.t('preview.decoderUnsupported')
    return
  }
  const sizeKey = `${frame.width}x${frame.height}`
  if (decoder !== null && !decoderBroken && decoderSizeKey === sizeKey) return
  closeDecoder()
  decoderBroken = false
  decoderSizeKey = sizeKey
  try {
    const dec = new VideoDecoder({
      output: (video: VideoFrame) => {
        enqueue({
          timestamp: video.timestamp,
          width: video.displayWidth || video.codedWidth,
          height: video.displayHeight || video.codedHeight,
          rgba: null,
          video,
        })
      },
      error: (err: DOMException) => {
        console.warn('[IC-WebUI] 预览解码器错误，等待下一个关键帧', err?.message ?? err)
        decoderBroken = true
        awaitingKeyframe = true
        decodeState.value = 'broken'
        error.value = i18n.t('preview.decoderError', { reason: err?.message ?? String(err) })
        closeDecoder()
      },
    })
    const config = {
      codec: 'avc1.42E033',
      codedWidth: frame.width,
      codedHeight: frame.height,
      optimizeForLatency: true,
      hardwareAcceleration: 'no-preference',
      // Annex B：显式声明，避免某些实现按 avcC 长度前缀解析。
      avc: { format: 'annexb' },
    } as VideoDecoderConfig & { avc: { format: 'annexb' } }
    dec.configure(config)
    decoder = dec
    decodeState.value = 'awaiting-keyframe'
  } catch (e) {
    console.warn('[IC-WebUI] 预览解码器初始化失败', e)
    markDecoderBroken(e instanceof Error ? e.message : String(e))
  }
}

function handleH264(frame: PreviewFrame): void {
  const timestamp = Math.round(normalizePts(frame.ptsMicros))
  // PTS 重建：seek/pushScript/setCamera 补帧或暂停恢复后，服务端新编码器首帧 PTS 回绕到
  // 接近 0，说明旧解码器里的参考帧已作废，必须从本帧（关键帧）重新配置再从 Annex B 解起。
  if (ptsResynced) {
    ptsResynced = false
    decoderBroken = false
    awaitingKeyframe = true
    closeDecoder()
  }
  if (frame.keyframe) {
    awaitingKeyframe = false
    ensureDecoder(frame)
  } else if (awaitingKeyframe) {
    return
  }
  const dec = decoder
  if (dec === null || dec.state !== 'configured') return
  try {
    dec.decode(new EncodedVideoChunk({
      type: frame.keyframe ? 'key' : 'delta',
      timestamp,
      data: frame.payload,
    }))
    if (decodeState.value === 'idle' || decodeState.value === 'awaiting-keyframe') {
      decodeState.value = 'decoding'
    }
  } catch (e) {
    console.warn('[IC-WebUI] 预览解码失败，等待下一个关键帧', e)
    markDecoderBroken(e instanceof Error ? e.message : String(e))
  }
}

// ── 会话重置（断连/重连/卸载） ────────────────────────────────

function resetSession(): void {
  clearQueue()
  closeDecoder()
  decoderBroken = false
  awaitingKeyframe = true
  ptsClockReady = false
  ptsResynced = false
  hasPresentedFrame.value = false
  frameArrivedAt.value = null
  firstFrameTimedOut.value = false
  decodeState.value = 'idle'
  error.value = null
}

function checkFirstFrameTimeout(): void {
  if (!connected.value || hasPresentedFrame.value) return
  const arrived = frameArrivedAt.value
  if (arrived === null) return
  if (Date.now() - arrived > FIRST_FRAME_TIMEOUT_MS) firstFrameTimedOut.value = true
}

// ── 状态派生 ──────────────────────────────────────────────────

const currentRenderStatus = computed<PreviewRenderStatus | null>(() => {
  if (error.value !== null) return { text: error.value, severity: 'error' }
  if (!connected.value || hasPresentedFrame.value) return null
  if (firstFrameTimedOut.value) {
    return { text: i18n.t('preview.firstFrameTimeout'), severity: 'warning' }
  }
  const key = decodeState.value === 'awaiting-keyframe'
    ? 'preview.awaitingKeyframe'
    : frameArrivedAt.value === null ? 'preview.waiting' : 'preview.decoding'
  return { text: i18n.t(key), severity: 'normal' }
})

const syncView = computed<{
  label: string
  reason: string | null
  issues: readonly string[]
  severity: 'normal' | 'warning' | 'error'
} | null>(() => {
  const info = syncInfo.value
  if (info === null) return null
  const zh = i18n.locale() === 'zh_cn'
  const revision = `#${info.revision}`
  switch (info.status) {
    case 'pending':
      return {
        label: zh ? `正在推送修订 ${revision}…` : `Pushing revision ${revision}…`,
        reason: info.reason ?? null,
        issues: info.issues,
        severity: 'normal',
      }
    case 'ready':
      return {
        label: zh ? `预览已同步（修订 ${revision}）` : `Preview synced (revision ${revision})`,
        reason: null,
        issues: info.issues,
        severity: 'normal',
      }
    case 'rejected':
      return {
        label: zh ? `模组拒绝修订 ${revision}` : `Mod rejected revision ${revision}`,
        reason: info.reason ?? null,
        issues: info.issues,
        severity: 'error',
      }
    case 'unsupported':
      return {
        label: zh ? '模组不支持此同步' : 'Mod does not support document sync',
        reason: info.reason ?? null,
        issues: info.issues,
        severity: 'warning',
      }
    case 'offline':
      return {
        label: zh ? '预览未连接游戏' : 'Preview not connected to the game',
        reason: info.reason ?? null,
        issues: info.issues,
        severity: 'warning',
      }
  }
})

if (renderStatus !== undefined) {
  watch(currentRenderStatus, (value) => { renderStatus.value = value })
}

onMounted(() => {
  const overlay = overlayPort
  if (overlay !== undefined) {
    // ingame：只上报几何/遮挡；WS 视频、解码首帧与离线状态一律不参与。
    const element = surface.value
    if (element !== null) {
      stopOverlayWatch = watchPreviewOverlay({
        surface: element,
        update: (state) => overlay.update(state),
      })
    }
    if (renderStatus !== undefined) renderStatus.value = null
    return
  }
  const current = services.get(PREVIEW_SERVICE)
  if (current === undefined) {
    error.value = i18n.t('preview.unavailable')
    return
  }
  unsubscribeFrame = current.onFrame((frame) => {
    if (frameArrivedAt.value === null) frameArrivedAt.value = Date.now()
    if (frame.type === PREVIEW_TYPE_RGBA) {
      const timestamp = normalizePts(frame.ptsMicros)
      ptsResynced = false
      enqueue({
        timestamp,
        width: frame.width,
        height: frame.height,
        rgba: frame.payload,
        video: null,
      })
    } else {
      handleH264(frame)
    }
  })
  unsubscribeState = current.subscribe(() => {
    const next = current.connected()
    if (next === connected.value) return
    connected.value = next
    if (!next) resetSession()
  })
  connected.value = current.connected()
  refreshSyncInfo()
  statusTimer = setInterval(() => {
    checkFirstFrameTimeout()
    refreshSyncInfo()
  }, STATUS_REFRESH_MS)
  rafId = requestAnimationFrame(renderLoop)
})

onBeforeUnmount(() => {
  // 必须先发零矩形隐藏：此时 surface 还在，但马上会被 Vue 卸载。
  stopOverlayWatch?.()
  stopOverlayWatch = null
  unsubscribeFrame?.()
  unsubscribeState?.()
  unsubscribeFrame = null
  unsubscribeState = null
  if (statusTimer !== undefined) {
    clearInterval(statusTimer)
    statusTimer = undefined
  }
  if (rafId !== undefined) {
    cancelAnimationFrame(rafId)
    rafId = undefined
  }
  resetSession()
  if (renderStatus !== undefined) renderStatus.value = null
})
</script>

<template>
  <section class="preview-panel">
    <div ref="surface" class="preview-surface" :class="{ 'preview-surface--ingame': overlayMode }">
      <canvas ref="canvas" class="preview-canvas" />
      <div
        v-if="documentOpen && syncView !== null"
        class="preview-sync"
        :class="`preview-sync--${syncView.severity}`"
        role="status"
        aria-live="polite"
      >
        <p class="preview-sync__label">{{ syncView.label }}</p>
        <p v-if="syncView.reason !== null" class="preview-sync__reason">{{ syncView.reason }}</p>
        <ul v-if="syncView.issues.length > 0" class="preview-sync__issues">
          <li v-for="(issue, index) in syncView.issues" :key="`${index}-${issue}`">{{ issue }}</li>
        </ul>
      </div>
    </div>
    <div v-if="transportComponent !== null && documentOpen" class="preview-panel__transport">
      <component :is="transportComponent" />
    </div>
  </section>
</template>

<style scoped>
.preview-panel { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; background: var(--bg-panel); }
.preview-surface {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-app);
  overflow: hidden;
}
.preview-canvas { max-width: 100%; max-height: 100%; object-fit: contain; }
/* ingame 宿主：原生 FBO 覆盖层接管画面，预览面只作几何基准，保持深色。 */
.preview-surface--ingame { background: #0b0b0b; }
.preview-surface--ingame .preview-canvas { background: #0b0b0b; }
/* 同步状态浮层：只读状态，不吃指针事件，画面仍持续解码上屏。 */
.preview-sync {
  position: absolute;
  top: 8px;
  left: 8px;
  max-width: min(70%, 520px);
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg-panel) 88%, transparent);
  color: var(--text);
  font-size: 12px;
  line-height: 1.45;
  pointer-events: none;
}
.preview-sync--warning { border-color: var(--warning, #c98a12); }
.preview-sync--error { border-color: var(--danger, #c0392b); color: var(--danger, #c0392b); }
.preview-sync__label { margin: 0; font-weight: 600; }
.preview-sync__reason { margin: 2px 0 0; opacity: 0.85; word-break: break-word; }
.preview-sync__issues { margin: 2px 0 0; padding-left: 16px; opacity: 0.85; }
/* 整栏底栏：画布区在上并让出高度；底栏自身不缩，内部左/中与窄宽由时间轴组件负责。 */
.preview-panel__transport {
  flex: 0 0 auto;
  min-width: 0;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
}
</style>
