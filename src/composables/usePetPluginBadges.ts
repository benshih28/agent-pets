import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { backend } from '#src/backend.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { locale, t } from '#src/i18n.ts'
import type { PluginBadgeView } from '#shared/types/plugin.ts'
import { summarizePluginBadgesForPet } from '#shared/utils/plugin-badges.ts'
import { followBackend } from '#src/utils/async-refresh.ts'

export type PluginBadgeSummary = ReturnType<typeof summarizePluginBadgesForPet>

const NO_BADGES: PluginBadgeSummary = { badges: [], hiddenCount: 0 }

export function usePetPluginBadges(feedTargetPetId: () => string) {
  const store = useAgentStore()
  const badges = ref<PluginBadgeView[]>([])
  const documentVisible = ref(true)
  let stopFollowing: (() => void) | null = null

  const visible = computed(() => documentVisible.value && store.petWindowMode.mode === 'normal')

  function summaryFor(petId: string): PluginBadgeSummary {
    if (!visible.value) return NO_BADGES
    return summarizePluginBadgesForPet(badges.value, petId, feedTargetPetId())
  }

  function tooltip(badge: PluginBadgeView): string {
    return t('pluginBadgeTooltip', { plugin: badge.pluginName[locale.value], text: badge.text })
  }

  function onVisibilityChange(): void {
    documentVisible.value = document.visibilityState === 'visible'
  }

  onMounted(() => {
    documentVisible.value = document.visibilityState === 'visible'
    document.addEventListener('visibilitychange', onVisibilityChange)
    stopFollowing = followBackend({
      subscribe: apply => backend()?.onPluginBadgesChanged(apply),
      load: () => backend()?.getPluginBadges(),
      apply: next => { badges.value = next },
    })
  })

  onBeforeUnmount(() => {
    stopFollowing?.()
    document.removeEventListener('visibilitychange', onVisibilityChange)
  })

  return { visible, summaryFor, tooltip }
}
