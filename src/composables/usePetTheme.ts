import { onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { backend } from '#src/backend.ts'
import { resolvedPetTheme } from '#src/composables/useTheme.ts'
import type { PetThemeState } from '#shared/types/panel-theme.ts'
import { followBackend } from '#src/utils/async-refresh.ts'
import { petThemeTargetProperties } from '#src/utils/panel-theme-css.ts'
import { createRootStyleApplier } from '#src/utils/root-style-applier.ts'

export function usePetTheme() {
  const state = shallowRef<PetThemeState | null>(null)
  const flags = shallowRef({ forcedColors: false, highContrast: false })
  const styles = createRootStyleApplier()
  let unsubscribe: (() => void) | null = null
  const queries = typeof matchMedia === 'function'
    ? { forced: matchMedia('(forced-colors: active)'), contrast: matchMedia('(prefers-contrast: more)') }
    : null
  const readMedia = () => {
    flags.value = { forcedColors: queries?.forced.matches === true, highContrast: queries?.contrast.matches === true }
  }

  function apply(): void {
    const next = petThemeTargetProperties(state.value, resolvedPetTheme.value, flags.value)
    styles.schedule(next, element => {
      if ([...next.keys()].some(name => name.startsWith('--pet-status-'))) element.dataset.petStatusTheme = 'plugin'
      else delete element.dataset.petStatusTheme
    })
  }

  watch([state, resolvedPetTheme, flags], apply)

  onMounted(() => {
    readMedia()
    queries?.forced.addEventListener('change', readMedia)
    queries?.contrast.addEventListener('change', readMedia)
    unsubscribe = followBackend<PetThemeState | null>({
      subscribe: apply => backend()?.onPetStatusThemeChanged(apply),
      load: () => backend()?.getPetStatusTheme(),
      apply: next => { state.value = next },
    })
  })

  onBeforeUnmount(() => {
    unsubscribe?.()
    queries?.forced.removeEventListener('change', readMedia)
    queries?.contrast.removeEventListener('change', readMedia)
    styles.cancel()
  })
}
