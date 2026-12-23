import { computed, inject, type InjectionKey, type Ref } from 'vue'

// 掛載點必須是沒有其他 Vue 子節點的專用元素：Vue 以相鄰節點當插入位置，混進遮罩的節點會讓切換頁面時插入失敗。
// 掛在面板內而非 `body`：視窗是透明的，body 的遮罩會畫到圓角外。
export const DIALOG_HOST_KEY: InjectionKey<Readonly<Ref<HTMLElement | null>>> = Symbol('dialog-host')

/** 給 `<Teleport v-bind>`；沒有掛載點時留在原處。 */
export function useDialogTeleport() {
  const host = inject(DIALOG_HOST_KEY, null)
  return computed(() => ({ to: host?.value ?? 'body', disabled: !host?.value }))
}
