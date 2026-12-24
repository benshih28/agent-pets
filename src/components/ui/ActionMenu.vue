<script setup lang="ts" generic="Id extends string = string">
import { nextTick, ref, useId } from 'vue'
import Button from '#src/components/ui/Button.vue'
import Icon from '#src/components/ui/Icon.vue'

// Not a native menu: a native menu blurs the window, which the main process reads as "hide the panel".
export interface ActionMenuItem<Id extends string = string> {
  id: Id
  label: string
  disabled?: boolean
  danger?: boolean
  icon?: string
  state?: string
  shortcut?: string
  role?: 'menuitem' | 'menuitemcheckbox' | 'menuitemradio'
  checked?: boolean
}

withDefaults(defineProps<{
  items: readonly ActionMenuItem<Id>[]
  ariaLabel?: string
  variant?: 'primary' | 'secondary' | 'ghost'
  size?: 'sm' | 'md'
  iconOnly?: boolean
  disabled?: boolean
  align?: 'start' | 'end'
}>(), {
  variant: 'ghost',
  size: 'sm',
  iconOnly: false,
  disabled: false,
  align: 'end',
})

const emit = defineEmits<{ select: [id: Id] }>()

const open = ref(false)
const root = ref<HTMLElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const menuId = `action-menu-${useId()}`

function menuButtons(): HTMLButtonElement[] {
  return Array.from(root.value?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])
}

function close(restoreFocus = false): void {
  if (!open.value) return
  open.value = false
  if (restoreFocus) root.value?.querySelector<HTMLElement>('[aria-haspopup]')?.focus()
}

async function toggle(): Promise<void> {
  if (open.value) {
    close()
    return
  }
  open.value = true
  await nextTick()
  menu.value?.showPopover()
  menuButtons()[0]?.focus()
}

// 選單只在焦點還在裡面時開著：點別處、按 Tab、跳出對話框、面板被隱藏，都會讓焦點離開。
function onFocusout(event: FocusEvent): void {
  if (!root.value?.contains(event.relatedTarget as Node | null)) close()
}

function onKeydown(event: KeyboardEvent): void {
  if (!open.value) {
    if (event.key === 'ArrowDown' && (event.target as HTMLElement).closest('[aria-haspopup]')) {
      event.preventDefault()
      void toggle()
    }
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close(true)
    return
  }
  const buttons = menuButtons()
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const step = event.key === 'ArrowDown' ? 1 : -1
    buttons[(index + step + buttons.length) % buttons.length]?.focus()
  } else if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault()
    buttons[event.key === 'Home' ? 0 : buttons.length - 1]?.focus()
  }
}

function pick(id: Id): void {
  close(true)
  emit('select', id)
}
</script>

<template>
  <div ref="root" class="action-menu" @keydown="onKeydown" @focusout="onFocusout">
    <Button
      :variant="variant"
      :size="size"
      :icon-only="iconOnly"
      :disabled="disabled"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-controls="open ? menuId : undefined"
      :aria-label="ariaLabel"
      @click="toggle"
    >
      <slot />
    </Button>
    <div v-if="open" :id="menuId" ref="menu" popover="manual" class="menu" :class="`align-${align}`" role="menu" :aria-label="ariaLabel">
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        :role="item.role ?? 'menuitem'"
        tabindex="-1"
        :aria-checked="item.role && item.role !== 'menuitem' ? !!item.checked : undefined"
        class="menu-item"
        :class="{ danger: item.danger }"
        :disabled="item.disabled"
        @click="pick(item.id)"
      >
        <Icon v-if="item.icon" class="menu-item-icon" :name="item.icon" :size="16" />
        <span class="menu-item-label">{{ item.label }}</span>
        <span v-if="item.state" class="menu-item-state">{{ item.state }}</span>
        <span v-if="item.shortcut" class="menu-item-shortcut">{{ item.shortcut }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.action-menu {
  display: inline-flex;
  anchor-name: --action-menu;
  anchor-scope: --action-menu;
}

.menu {
  /* 在最上層由瀏覽器依實際空間選方向：不會被捲動區裁切，也不會超出視窗。 */
  position: fixed;
  inset: auto;
  position-anchor: --action-menu;
  position-try-fallbacks: flip-inline, flip-block, flip-block flip-inline;
  display: flex;
  min-width: 180px;
  flex-direction: column;
  margin: var(--space-1) 0;
  padding: var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--surface-overlay);
  box-shadow: var(--shadow-panel);
}

.align-end {
  position-area: bottom span-left;
}

.align-start {
  position-area: bottom span-right;
}

.menu-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 32px;
  padding: 0 var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: var(--font-sm);
  text-align: left;
  cursor: pointer;
}

.menu-item:hover:not(:disabled),
.menu-item:focus-visible {
  background: var(--surface-raised-hover);
}

.menu-item:focus-visible {
  outline: var(--focus-ring-width) solid var(--focus-ring-color);
  outline-offset: calc(var(--focus-ring-offset) * -1);
}

.menu-item-icon {
  flex: 0 0 auto;
  color: var(--text-secondary);
}

.menu-item-label {
  flex: 1 1 auto;
  white-space: nowrap;
}

.menu-item-state,
.menu-item-shortcut {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-size: var(--font-xs);
  white-space: nowrap;
}

.menu-item.danger {
  color: var(--text-danger);
}

.menu-item:disabled {
  cursor: default;
  opacity: 0.55;
}
</style>
