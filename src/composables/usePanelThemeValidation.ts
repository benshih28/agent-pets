import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import type { PanelThemeValidateIpcResult, PanelThemeValidation, UserPanelThemeDefinition } from '#shared/types/panel-theme-user.ts'
import { backend } from '#src/backend.ts'

export const VALIDATE_DEBOUNCE_MS = 150

/** 草稿內容變動後延遲驗證；`contentKey` 代表內容，回應過期就丟掉。 */
export function usePanelThemeValidation(contentKey: () => string, definition: () => UserPanelThemeDefinition) {
  const validation = shallowRef<PanelThemeValidation | null>(null)
  const validatedKey = ref('')
  const validationFailed = ref(false)
  let validateTimer: ReturnType<typeof setTimeout> | undefined
  /** 回應回來時序號不是最新的就丟掉：較舊草稿的回應可能比新的晚到。 */
  let validateSeq = 0

  async function runValidation(seq: number): Promise<void> {
    const key = contentKey()
    let result: PanelThemeValidateIpcResult | undefined
    try {
      result = await backend()?.validatePanelTheme(structuredClone(definition()))
    } catch {
      result = undefined
    }
    if (seq !== validateSeq || key !== contentKey()) return
    if (!result?.ok) {
      validationFailed.value = true
      return
    }
    validation.value = result.value
    validatedKey.value = key
  }

  function scheduleValidation(): void {
    clearTimeout(validateTimer)
    validateSeq += 1
    validationFailed.value = false
    const seq = validateSeq
    validateTimer = setTimeout(() => { void runValidation(seq) }, VALIDATE_DEBOUNCE_MS)
  }

  watch(contentKey, scheduleValidation, { immediate: true })

  const validationCurrent = computed(() => validatedKey.value === contentKey())

  onBeforeUnmount(() => {
    clearTimeout(validateTimer)
    // 讓卸載後才回來的驗證回應被丟掉。
    validateSeq += 1
  })

  return { validation, validationCurrent, validationFailed, scheduleValidation }
}
