import { watch } from 'vue'
import { backend } from '#src/backend.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { EDGE_HOVER_EXPAND_MS } from '#shared/types/pet-window.ts'
import { HIT_DILATE_PX, decidePassthrough, hasOpaquePixel } from '#src/utils/pet-hit-test.ts'

/** 寵物視窗的滑鼠穿透（透明處讓點擊穿過去）與貼邊時的停留展開。 */
export function usePetPassthrough() {
  const store = useAgentStore()
  let petMousePassthrough = false

  // getImageData is a synchronous GPU->CPU readback; cache the verdict briefly while the cursor rests.
  const HIT_CACHE_TTL_MS = 100
  let hitCache: { canvas: HTMLCanvasElement, x: number, y: number, at: number, hit: boolean } | null = null

  function isOpaqueCanvasPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): boolean {
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false

    const x = Math.floor((clientX - rect.left) * canvas.width / rect.width)
    const y = Math.floor((clientY - rect.top) * canvas.height / rect.height)
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return false

    const now = performance.now()
    if (hitCache && hitCache.canvas === canvas && hitCache.x === x && hitCache.y === y && now - hitCache.at < HIT_CACHE_TTL_MS) {
      return hitCache.hit
    }
    const hit = sampleOpaqueNeighbourhood(canvas, rect, x, y)
    hitCache = { canvas, x, y, at: now, hit }
    return hit
  }

  function sampleOpaqueNeighbourhood(canvas: HTMLCanvasElement, rect: DOMRect, x: number, y: number): boolean {
    try {
      // Sample a neighbourhood, not one pixel, so gaps between legs and arms do not make the pet ungrabbable.
      const radius = Math.max(1, Math.round(HIT_DILATE_PX * canvas.width / rect.width))
      const left = Math.max(0, x - radius)
      const top = Math.max(0, y - radius)
      const right = Math.min(canvas.width, x + radius + 1)
      const bottom = Math.min(canvas.height, y + radius + 1)
      const block = canvas.getContext('2d')?.getImageData(left, top, right - left, bottom - top).data
      return block ? hasOpaquePixel(block) : false
    } catch {
      // A custom file URL can make a canvas unreadable on some platforms; stay clickable.
      return true
    }
  }

  function isPetHitTarget(clientX: number, clientY: number): boolean {
    const target = document.elementFromPoint(clientX, clientY)
    if (!(target instanceof Element)) return false
    if (target.closest('[data-pet-hit-target="solid"]')) return true

    const canvas = target.closest('canvas.pet-canvas')
    return canvas instanceof HTMLCanvasElement && isOpaqueCanvasPoint(canvas, clientX, clientY)
  }

  let lastPointer: { x: number; y: number } | null = null
  let lastPointerAt = 0
  let passthroughSentAt = 0
  let reevaluateFrame: number | null = null
  let pointerFrame: number | null = null
  let layoutObserver: ResizeObserver | null = null
  let layoutMutationObserver: MutationObserver | null = null
  const POINTER_FRESH_MS = 4_000

  function sendPassthrough(ignore: boolean): void {
    const decision = decidePassthrough(ignore, petMousePassthrough, passthroughSentAt, performance.now())
    if (!decision.send) return
    petMousePassthrough = decision.next
    passthroughSentAt = performance.now()
    backend()?.setMousePassthrough(ignore)
  }

  function evaluatePointer(clientX: number, clientY: number): void {
    if (store.petWindowMode.mode === 'edge') {
      sendPassthrough(false)
      return
    }
    sendPassthrough(!store.isDragging && !isPetHitTarget(clientX, clientY))
  }

  function handlePetMouseMove(event: MouseEvent) {
    lastPointer = { x: event.clientX, y: event.clientY }
    lastPointerAt = performance.now()
    if (pointerFrame !== null) return
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = null
      if (lastPointer) evaluatePointer(lastPointer.x, lastPointer.y)
    })
  }

  // Expand only when the cursor lingers, so sweeping past does not pop the pet out.
  let edgeHoverTimer: ReturnType<typeof setTimeout> | null = null

  function cancelEdgeHover(): void {
    if (edgeHoverTimer) clearTimeout(edgeHoverTimer)
    edgeHoverTimer = null
  }

  function handleEdgeHoverEnter(): void {
    if (store.petWindowMode.mode !== 'edge' || edgeHoverTimer) return
    edgeHoverTimer = setTimeout(() => {
      edgeHoverTimer = null
      if (store.petWindowMode.mode === 'edge') backend()?.notifyPetHover()
    }, EDGE_HOVER_EXPAND_MS)
  }

  function scheduleReevaluate(): void {
    if (reevaluateFrame !== null || !lastPointer) return
    if (performance.now() - lastPointerAt > POINTER_FRESH_MS) return
    reevaluateFrame = requestAnimationFrame(() => {
      reevaluateFrame = null
      if (!lastPointer || store.petWindowMode.mode === 'edge') return
      evaluatePointer(lastPointer.x, lastPointer.y)
    })
  }

  // Mode changes make main reset mouse handling to "interactive".
  watch(() => store.petWindowMode.mode, () => {
    petMousePassthrough = false
    passthroughSentAt = 0
    scheduleReevaluate()
  })

  function startLayoutWatch(): void {
    const root = document.querySelector('.app-container')
    if (!root) return
    layoutObserver = new ResizeObserver(scheduleReevaluate)
    layoutObserver.observe(root)
    layoutMutationObserver = new MutationObserver(scheduleReevaluate)
    layoutMutationObserver.observe(root, { childList: true, subtree: true })
  }

  function stopLayoutWatch(): void {
    layoutObserver?.disconnect()
    layoutMutationObserver?.disconnect()
    layoutObserver = null
    layoutMutationObserver = null
    if (reevaluateFrame !== null) cancelAnimationFrame(reevaluateFrame)
    reevaluateFrame = null
    if (pointerFrame !== null) cancelAnimationFrame(pointerFrame)
    pointerFrame = null
  }

  function start(): void {
    window.addEventListener('mousemove', handlePetMouseMove, true)
    startLayoutWatch()
    document.documentElement.addEventListener('mouseenter', handleEdgeHoverEnter)
    document.documentElement.addEventListener('mouseleave', cancelEdgeHover)
  }

  function stop(): void {
    window.removeEventListener('mousemove', handlePetMouseMove, true)
    stopLayoutWatch()
    cancelEdgeHover()
    document.documentElement.removeEventListener('mouseenter', handleEdgeHoverEnter)
    document.documentElement.removeEventListener('mouseleave', cancelEdgeHover)
  }

  return { start, stop }
}
