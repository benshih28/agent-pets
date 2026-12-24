import { nextTick, onBeforeUnmount, watch, type Ref } from 'vue'

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

// null: the browser's default movement already stays inside.
export function nextTrapIndex(count: number, activeIndex: number, shift: boolean): number | null {
  if (count <= 0) return null
  if (activeIndex < 0) return shift ? count - 1 : 0
  if (shift && activeIndex === 0) return count - 1
  if (!shift && activeIndex === count - 1) return 0
  return null
}

export interface DialogA11yOptions {
  open: Ref<boolean>
  container: Ref<HTMLElement | null>
  /** 包住 container 的整層遮罩。 */
  scope: Ref<HTMLElement | null>
  onClose: () => void
  initialFocus?: () => string | undefined
}

/** 焦點路徑上的一層；index 是它當時在父元素裡的位置。 */
interface FocusStep {
  el: HTMLElement
  index: number
}

const DISABLED_GRACE_MS = 1_000
const MULTI_CLICK_MS = 500
const MULTI_CLICK_PX = 4

interface OpenDialog {
  scope: HTMLElement
  container: HTMLElement
  options: DialogA11yOptions
  /** 開啟前的焦點和它的各層父元素：原元素不在了，就退到最近還在的一層。 */
  restore: FocusStep[]
}

// 依開啟順序排列，只有最後一個可用。inert、按鍵、疊放順序與焦點都由它算出，對話框之間不必互相知道。
const stack: OpenDialog[] = []
let inerted: HTMLElement[] = []
/** 最後拿到焦點的元素和它的各層父元素；使用者自己移開焦點後就是空的。 */
let focused: FocusStep[] = []
let graceTimer: ReturnType<typeof setTimeout> | undefined
let press: { at: number; x: number; y: number; repeated: boolean; layer: OpenDialog | undefined } | undefined
let tracking = false

export function hasOpenDialog(): boolean {
  return stack.length > 0
}

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter(el => !el.hidden && el.getAttribute('aria-hidden') !== 'true')
}

function takesFocus(el: HTMLElement): boolean {
  el.focus()
  if (document.activeElement !== el) return false
  noteFocus()
  return true
}

/** 關閉對話框可能讓視窗縮小，瀏覽器就從 1 重新計數，所以也用螢幕座標與時間判斷。 */
function continuesClicks(event: MouseEvent): boolean {
  if (event.detail > 1 || !press) return event.detail > 1
  return event.timeStamp - press.at < MULTI_CLICK_MS
    && Math.abs(event.screenX - press.x) <= MULTI_CLICK_PX && Math.abs(event.screenY - press.y) <= MULTI_CLICK_PX
}

// 同一串連點只屬於它開始時的那一層：第一下開或關了對話框，第二下就不算，不管有沒有淡出動畫。
function keepClicksOnOneLayer(event: MouseEvent): void {
  if (event.type === 'mousedown') {
    const repeated = continuesClicks(event)
    press = { at: event.timeStamp, x: event.screenX, y: event.screenY, repeated, layer: repeated && press ? press.layer : stack.at(-1) }
  }
  // detail 是 0 的 click 來自鍵盤或程式。
  if (event.detail > 0 && press?.repeated && press.layer !== stack.at(-1)) {
    event.preventDefault()
    event.stopPropagation()
  }
}

function track(): void {
  if (tracking) return
  tracking = true
  window.addEventListener('mousedown', keepClicksOnOneLayer, true)
  window.addEventListener('click', keepClicksOnOneLayer, true)
  document.addEventListener('focusin', noteFocus)
  document.addEventListener('focusout', () => queueMicrotask(forgetReleasedFocus))
  new MutationObserver(() => recoverFocus()).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] })
}

function pathOf(element: HTMLElement): FocusStep[] {
  const path: FocusStep[] = []
  for (let el: HTMLElement | null = element; el && el !== document.body; el = el.parentElement) {
    path.push({ el, index: Array.prototype.indexOf.call(el.parentElement?.children ?? [], el) })
  }
  return path
}

// 沒有焦點的視窗不會發出 focusin，所以開關對話框時也要自己讀一次。
function noteFocus(): void {
  if (!focusIsLost()) focused = pathOf(document.activeElement as HTMLElement)
}

const focusIsLost = () => !document.activeElement || document.activeElement === document.body

function forgetReleasedFocus(): void {
  const last = focused[0]?.el
  if (focusIsLost() && last?.isConnected && !last.matches(':disabled')) focused = []
}

/** 焦點交給原本的元素；它被移除了就交給補上它位置的那一項，再不行就往外一層找。 */
function focusNearest(waitForDisabled = true): boolean {
  const top = stack.at(-1)
  let removedAt = -1
  for (const { el, index } of focused) {
    const usable = el.isConnected && (!top || top.container.contains(el))
    if (usable) {
      const neighbours = removedAt < 0 ? [] : [el.children[removedAt], el.children[removedAt - 1]].filter(node => node instanceof HTMLElement)
      if (takesFocus(el) || [...neighbours, el].some(node => focusables(node).some(takesFocus))) return true
      // 多半只是忙碌：先等它恢復，不要馬上把焦點移到隔壁的按鈕上。
      if (waitForDisabled && (el.matches(':disabled') || el.querySelector(':disabled'))) {
        graceTimer ??= setTimeout(() => { graceTimer = undefined; recoverFocus(false) }, DISABLED_GRACE_MS)
        return false
      }
    }
    removedAt = el.isConnected ? -1 : index
  }
  return false
}

// 有焦點的元素被移除或停用時，瀏覽器會把焦點丟到 body。
function recoverFocus(waitForDisabled = true): void {
  if (focused.length && focusIsLost()) focusNearest(waitForDisabled)
}

function sync(): void {
  for (const el of inerted) el.removeAttribute('inert')
  inerted = []
  stack.forEach((dialog, index) => { dialog.scope.style.zIndex = `calc(var(--z-modal) + ${index})` })
  // 從最上層的遮罩往上，每一層的旁支都停用。
  for (let node = stack.at(-1)?.scope; node?.parentElement && node !== document.body; node = node.parentElement) {
    for (const sibling of Array.from(node.parentElement.children) as HTMLElement[]) {
      if (sibling === node || sibling.hasAttribute('inert')) continue
      sibling.setAttribute('inert', '')
      inerted.push(sibling)
    }
  }
}

// 不用捕獲階段：對話框裡的提示、選單與搜尋欄要能先用掉自己的 Esc。
function onKeydown(event: KeyboardEvent): void {
  const top = stack.at(-1)
  if (!top || event.defaultPrevented || event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    top.options.onClose()
    return
  }
  if (event.key !== 'Tab') return
  const items = focusables(top.container)
  if (!items.length) {
    event.preventDefault()
    top.container.focus()
    return
  }
  const target = nextTrapIndex(items.length, items.indexOf(document.activeElement as HTMLElement), event.shiftKey)
  if (target !== null) {
    event.preventDefault()
    items[target].focus()
  }
}

function focusInside({ container, options }: OpenDialog): void {
  const selector = options.initialFocus?.()
  const preferred = selector ? container.querySelector<HTMLElement>(selector) : null
  // 首選的按鈕可能還停用著，focus() 不會有作用，就換下一個。
  if (preferred && takesFocus(preferred)) return
  if (!focusables(container).some(takesFocus)) container.focus()
}

function openDialog(dialog: OpenDialog): void {
  if (!stack.length) window.addEventListener('keydown', onKeydown)
  stack.push(dialog)
  sync()
  focusInside(dialog)
}

function closeDialog(dialog: OpenDialog): void {
  const wasTop = stack.at(-1) === dialog
  stack.splice(stack.indexOf(dialog), 1)
  // 從這個對話框裡開的，改還原到開它之前的位置，關閉的先後就不影響結果。
  for (const other of stack) if (dialog.scope.contains(other.restore[0]?.el ?? null)) other.restore = dialog.restore
  sync()
  // 淡出期間還在畫面上，但已經不能再按。
  dialog.scope.setAttribute('inert', '')
  const top = stack.at(-1)
  if (!top) window.removeEventListener('keydown', onKeydown)
  if (!wasTop) return
  focused = dialog.restore
  if (!focusNearest() && top) focusInside(top)
}

export function useDialogA11y(options: DialogA11yOptions) {
  track()
  let current: OpenDialog | null = null
  let request = 0

  async function activate() {
    const mine = ++request
    noteFocus()
    const restore = focused
    await nextTick()
    const container = options.container.value
    const scope = options.scope.value
    if (mine !== request || !container || !scope) return
    current = { scope, container, options, restore }
    openDialog(current)
  }

  function deactivate() {
    request += 1
    if (current) closeDialog(current)
    current = null
  }

  watch(options.open, (open, was) => {
    if (open && !was) void activate()
    else if (!open && was) deactivate()
  }, { immediate: true, flush: 'post' })

  onBeforeUnmount(deactivate)
}
