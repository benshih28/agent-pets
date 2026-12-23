import { ref } from 'vue'
import { backend } from '#src/backend.ts'
import { t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import { setPanelThemeState } from '#src/composables/usePanelTheme.ts'
import type { PanelThemeIpcResult, PanelThemeMode, PanelThemeRef, PanelThemeUserImageOptions } from '#shared/types/panel-theme.ts'

const ERROR_KEY: Record<string, TranslationKey> = {
  image_invalid: 'design.panelTheme.error.imageInvalid',
  image_too_large: 'design.panelTheme.error.imageTooLarge',
  image_not_allowed: 'design.panelTheme.error.imageNotAllowed',
  theme_unavailable: 'design.panelTheme.error.themeUnavailable',
}

export function panelThemeErrorText(result: Extract<PanelThemeIpcResult, { ok: false }>): string {
  if (result.reason === 'animated') return t('design.panelTheme.error.imageAnimated')
  return t(ERROR_KEY[result.error] ?? 'design.panelTheme.error.writeFailed')
}

export function usePanelThemeActions() {
  const busy = ref(false)
  const status = ref('')
  const error = ref('')

  async function run(task: () => Promise<PanelThemeIpcResult | undefined>, success = ''): Promise<boolean> {
    if (busy.value) return false
    busy.value = true
    try {
      const result = await task()
      if (!result) return false
      if (result.ok) {
        setPanelThemeState(result.value)
        status.value = success
        error.value = ''
        return true
      }
      if (!result.cancelled) error.value = panelThemeErrorText(result)
      return false
    } catch {
      error.value = t('design.panelTheme.error.writeFailed')
      return false
    } finally {
      busy.value = false
    }
  }

  function applyTheme(ref: PanelThemeRef, modes: readonly PanelThemeMode[]): Promise<boolean> {
    return run(async () => {
      let last: PanelThemeIpcResult | undefined
      for (const mode of modes) {
        last = await backend()?.setPanelThemeSlot(mode, ref)
        if (!last?.ok) return last
      }
      return last
    }, t('design.panelTheme.applied'))
  }

  function restoreBuiltIn(): Promise<boolean> {
    return run(async () => {
      const light = await backend()?.setPanelThemeSlot('light', null)
      if (!light?.ok) return light
      return backend()?.setPanelThemeSlot('dark', null)
    }, t('design.panelTheme.restored'))
  }

  const importImage = (ref: PanelThemeRef, mode: PanelThemeMode) => run(
    () => backend()?.importPanelThemeUserImage(ref, mode) ?? Promise.resolve(undefined),
    t('design.panelTheme.image.imported'),
  )
  const clearImage = (ref: PanelThemeRef, mode: PanelThemeMode) => run(
    () => backend()?.clearPanelThemeUserImage(ref, mode) ?? Promise.resolve(undefined),
    t('design.panelTheme.image.removed'),
  )
  const setImageOptions = (ref: PanelThemeRef, mode: PanelThemeMode, options: PanelThemeUserImageOptions) => run(
    () => backend()?.setPanelThemeUserImageOptions(ref, mode, options) ?? Promise.resolve(undefined),
  )

  return { busy, status, error, applyTheme, restoreBuiltIn, importImage, clearImage, setImageOptions }
}
