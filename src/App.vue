<script setup lang="ts">
import { defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { backend } from '#src/backend.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import DesktopPet from '#src/components/DesktopPet.vue'
import GrowthCelebration from '#src/components/growth/GrowthCelebration.vue'
import ToastHost from '#src/components/ui/ToastHost.vue'
import type { SoundCue } from '#shared/types/sound.ts'
import { playCue, setSoundVolume } from '#src/utils/sound.ts'
import { shouldPlayCue } from '#src/utils/sound-policy.ts'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { AchievementSnapshot, AchievementUnlock } from '#shared/types/achievement.ts'
import { setLocale as applyLocale } from '#src/i18n.ts'
import { STORAGE_KEYS } from '#src/utils/storage-keys.ts'
import { listenStorageSync, syncOn } from '#src/utils/local-storage.ts'
import { followBackend } from '#src/utils/async-refresh.ts'
import { usePetPassthrough } from '#src/composables/usePetPassthrough.ts'
import { useRecurringWork } from '#src/composables/useRecurringWork.ts'
import { PET_CELL_WIDTH } from '#shared/types/pet-atlas.ts'

const StatusPanel = defineAsyncComponent(() => import('#src/components/StatusPanel.vue'))
const SetupWizard = defineAsyncComponent(() => import('#src/components/SetupWizard.vue'))
const ProjectMcpPanel = defineAsyncComponent(() => import('#src/components/ProjectMcpPanel.vue'))

const store = useAgentStore()
const isPanelWindow = window.location.hash === '#panel'

const onboardingFirstRun = ref(false)

function closeWizard() {
  onboardingFirstRun.value = false
  store.closeSetupWizard()
}

async function maybeStartOnboarding(): Promise<boolean> {
  const api = backend()
  if (!api) return false
  try {
    const state = await api.getOnboardingState()
    if (!state || state.completedAt !== undefined || state.skippedAt !== undefined) return false
    const status = await api.checkIntegration()
    if (status?.adapters.some(adapter => adapter.installable && adapter.installed)) {
      void api.updateOnboardingState('completed')
      return false
    }
    return true
  } catch {
    return false
  }
}

const cleanups: Array<() => void> = []
function track(dispose: (() => void) | null | undefined): void {
  if (dispose) cleanups.push(dispose)
}
const recurringWork = useRecurringWork(isPanelWindow)
const passthrough = usePetPassthrough()

// 寵物、大小、心情與語言只在新值非空時才更新（key 被移除時不動）。
function listenPreferenceSync(): () => void {
  return listenStorageSync([
    syncOn(STORAGE_KEYS.petScale, (scale, raw) => { if (raw) store.petScale = scale }),
    syncOn(STORAGE_KEYS.petId, (petId, raw) => {
      if (!raw) return
      void store.loadPets().then(() => {
        store.selectedPet = petId
        void store.setProgressionPet(petId)
      })
    }),
    syncOn(STORAGE_KEYS.familyPetIds, map => store.syncFamilyPetIds(map)),
    syncOn(STORAGE_KEYS.multiPet, enabled => { store.multiPetEnabled = enabled }),
    syncOn(STORAGE_KEYS.reactions, enabled => { store.reactionsEnabled = enabled }),
    syncOn(STORAGE_KEYS.bubble, enabled => { store.bubbleEnabled = enabled }),
    syncOn(STORAGE_KEYS.ambient, enabled => { store.ambientEnabled = enabled }),
    syncOn(STORAGE_KEYS.activityBubble, enabled => { store.activityBubbleEnabled = enabled }),
    syncOn(STORAGE_KEYS.mood, (mood, raw) => { if (raw) store.mood = mood }),
    syncOn(STORAGE_KEYS.moodVisuals, enabled => { store.moodVisualsEnabled = enabled }),
    syncOn(STORAGE_KEYS.locale, (locale, raw) => { if (raw) applyLocale(locale) }),
  ])
}

function soundGate() {
  return {
    soundEnabled: store.soundEnabled,
    dndEnabled: store.dndEnabled,
    soundOnPermission: store.soundOnPermission,
    soundOnError: store.soundOnError,
    soundOnSuccess: store.soundOnSuccess,
    petVisible: document.visibilityState === 'visible',
  }
}

watch(() => store.soundVolume, setSoundVolume, { immediate: true })

// Both windows process every event; only the pet window plays audio or it would sound twice.
function playCueIfAllowed(cue: SoundCue): void {
  if (!isPanelWindow && store.desktopPreferencesReady && shouldPlayCue(cue, soundGate())) {
    playCue(cue)
  }
}

onMounted(() => {
  cleanups.push(store.onCue(playCueIfAllowed))
  document.documentElement.style.setProperty('--pet-scale', String(store.petScale))
  document.documentElement.style.setProperty('--pet-w', store.scaledW + 'px')
  document.documentElement.style.setProperty('--pet-cell-w', `${PET_CELL_WIDTH}px`)

  const electronAPI = backend()
  track(electronAPI?.onAgentStatusEvent((event) => { store.handleEvent(event) }))
  void electronAPI?.getSessionSnapshot()
    .then((entries: unknown) => { store.restoreSessionSnapshot(entries) })
    .catch(() => {})
  track(electronAPI?.onPresentationIntent((intent: unknown) => { store.handlePresentationIntent(intent) }))
  track(electronAPI?.onPluginFeedItem((item: unknown) => { store.handlePluginFeedItem(item) }))
  track(followBackend<unknown>({
    subscribe: apply => electronAPI?.onPluginFeedUnreadCount(apply),
    load: () => electronAPI?.getPluginFeedUnreadCount(),
    apply: count => store.setPluginFeedUnreadCount(count),
  }))
  track(electronAPI?.onPluginSkinsChanged((removedPetIds: unknown) => { void store.handlePluginSkinsChanged(removedPetIds) }))
  if (electronAPI) {
    void maybeStartOnboarding().then((needed) => {
      if (!needed) return
      if (isPanelWindow) {
        onboardingFirstRun.value = true
        store.openSetupWizard()
      } else {
        window.setTimeout(() => backend()?.openPanel(), 1500)
      }
    })
  }
  if (isPanelWindow) {
    track(electronAPI?.onPanelOpened((options: { restore: boolean }) => { store.handlePanelOpened(options) }))
    track(electronAPI?.onPanelOpenSettings(() => { store.openSettings() }))
  }
  track(electronAPI?.onDesktopPreferencesUpdated((preferences: DesktopPreferences) => { store.applyDesktopPreferences(preferences) }))
  track(electronAPI?.onPetWindowModeUpdated((state: unknown) => { store.setPetWindowModeState(state) }))
  track(electronAPI?.onProgressionUpdated((snapshot: unknown) => { store.setProgressionSnapshot(snapshot) }))
  track(electronAPI?.onProgressionAwarded((event: unknown) => { store.handleProgressionAwarded(event) }))
  track(electronAPI?.onAchievementsUpdated((snapshot: AchievementSnapshot) => { store.setAchievementsSnapshot(snapshot) }))
  track(electronAPI?.onAchievementUnlocked((unlock: AchievementUnlock) => { store.handleAchievementUnlocked(unlock) }))
  track(electronAPI?.onPermissionRequestsUpdated((requests: unknown) => { store.setPermissionRequests(requests) }))
  void store.initializePermissionRequests()
  void store.initializeDesktopPreferences()
  void store.initializePetWindowMode()
  void store.initializeProgression()
  void store.initializeAchievements()
  track(electronAPI?.onQuotaUsageUpdated((usage: unknown) => { store.setQuotaUsage(usage) }))
  if (!isPanelWindow && electronAPI) {
    passthrough.start()
    cleanups.push(passthrough.stop)
  }

  track(listenPreferenceSync())

  recurringWork.start()
})

watch(() => store.petScale, (v) => {
  document.documentElement.style.setProperty('--pet-scale', String(v))
})

// Only the pet renderer publishes (the panel must not become a second source of truth);
// the getter returns a fresh object per heartbeat, so compare a content signature before IPC.
if (!isPanelWindow) {
  watch([() => store.scaledW, () => store.scaledH], ([width, height]) => {
    backend()?.resizeWindow(width, height)
  }, { immediate: true })
  let lastPresentationKey = ''
  watch(
    () => {
      const snapshot = store.getPresentationStatus()
      return { snapshot, key: JSON.stringify(snapshot) }
    },
    ({ snapshot, key }) => {
      if (key === lastPresentationKey) return
      lastPresentationKey = key
      backend()?.publishPresentationStatus(snapshot)
    },
    { immediate: true },
  )
}

watch(() => store.scaledW, (w) => {
  document.documentElement.style.setProperty('--pet-w', w + 'px')
})

onUnmounted(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  recurringWork.stop()
})
</script>

<template>
  <div class="app-container">
    <template v-if="isPanelWindow">
      <StatusPanel>
        <Transition name="wizard">
          <SetupWizard v-if="store.showWizard" :first-run="onboardingFirstRun" @close="closeWizard" />
        </Transition>
        <Transition name="wizard">
          <ProjectMcpPanel v-if="store.showProjectMcpPanel" @close="store.closeProjectMcpPanel()" />
        </Transition>
      </StatusPanel>
    </template>
    <template v-else>
      <DesktopPet />
      <GrowthCelebration />
    </template>
    <ToastHost />
  </div>
</template>

<style>
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

/* Avoid standard scrollbar properties: Chromium on Windows then falls back to the native track and arrow buttons. */
*::-webkit-scrollbar {
  width: 6px;
  height: 6px;
  background: transparent;
}

*::-webkit-scrollbar-track,
*::-webkit-scrollbar-corner {
  background: transparent;
}

*::-webkit-scrollbar-thumb {
  min-height: 28px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: var(--scrollbar-thumb);
  background-clip: padding-box;
}

*::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-thumb-hover);
  background-clip: padding-box;
}

*::-webkit-scrollbar-button {
  -webkit-appearance: none;
  display: none;
  width: 0;
  height: 0;
  background: transparent;
}

html, body, #app {
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
  user-select: none;
  -webkit-app-region: no-drag;
}

.app-container {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
}

.wizard-enter-active,
.wizard-leave-active {
  transition: all var(--transition-base);
}

.wizard-enter-from,
.wizard-leave-to {
  opacity: 0;
  transform: translateY(10px);
}
</style>
