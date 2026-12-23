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

interface OpenDialog {
  scope: HTMLElement
  container: HTMLElement
  options: DialogA11yOptions
  /** 開啟前的焦點和它的各層父元素：原元素不在了，就退到最近還在的一層。 */
  restore: HTMLElement[]
}

// 依開啟順序排列，只有最後一個可用。inert、按鍵、疊放順序與焦點都由它算出，對話框之間不必互相知道。
const stack: OpenDialog[] = []
let inerted: HTMLElement[] = []
let lastFocused: HTMLElement | null = null
let pressedOn: OpenDialog | undefined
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
  return document.activeElement === el
}

// 同一串連點只屬於它開始時的那一層：第一下開或關了對話框，第二下就不算，不管有沒有淡出動畫。
function keepClicksOnOneLayer(event: MouseEvent): void {
  if (event.detail <= 1) pressedOn = stack.at(-1)
  else if (pressedOn !== stack.at(-1)) {
    event.preventDefault()
    event.stopPropagation()
  }
}

function track(): void {
  if (tracking) return
  tracking = true
  window.addEventListener('mousedown', keepClicksOnOneLayer, true)
  window.addEventListener('click', keepClicksOnOneLayer, true)
  document.addEventListener('focusin', event => { lastFocused = event.target as HTMLElement })
}

/** 觸發按鈕可能一按就因忙碌而停用，焦點早已掉回 body，所以要看最後一次的焦點。 */
function focusPath(): HTMLElement[] {
  const active = document.activeElement
  const path: HTMLElement[] = []
  for (let el = active && active !== document.body ? active as HTMLElement : lastFocused; el && el !== document.body; el = el.parentElement) path.push(el)
  return [...path, document.body]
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
  for (const other of stack) if (dialog.scope.contains(other.restore[0])) other.restore = dialog.restore
  sync()
  // 淡出期間還在畫面上，但已經不能再按。
  dialog.scope.setAttribute('inert', '')
  const top = stack.at(-1)
  if (!top) window.removeEventListener('keydown', onKeydown)
  if (!wasTop) return
  const restored = dialog.restore.some(el => el.isConnected && (!top || top.container.contains(el)) && (takesFocus(el) || focusables(el).some(takesFocus)))
  if (!restored && top) focusInside(top)
}

export function useDialogA11y(options: DialogA11yOptions) {
  track()
  let current: OpenDialog | null = null
  let request = 0

  async function activate() {
    const mine = ++request
    const restore = focusPath()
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
