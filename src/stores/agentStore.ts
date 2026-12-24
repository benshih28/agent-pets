import { defineStore } from 'pinia'
import { reactive, ref } from 'vue'
import type { AgentSession } from '#shared/types/agent.ts'
import { AGENT_FAMILY_REGISTRY, isAgentFamilyKey } from '#shared/types/agent.ts'
import type { PetWindowMode, PetWindowModeState } from '#shared/types/pet-window.ts'
import { normalizePetWindowModeState } from '#shared/types/pet-window.ts'
import type { PresentationStatusUpdate } from '#shared/types/presentation.ts'
import { backend } from '#src/backend.ts'
import { DEFAULT_PET_ID } from '#src/utils/storage-keys.ts'
import { useDesktopPreferences } from '#src/stores/agent/desktop-preferences.ts'
import { moodLabel, usePetMood } from '#src/stores/agent/mood.ts'
import { usePanelNavigation } from '#src/stores/agent/panel-navigation.ts'
import { usePermissionUi } from '#src/stores/agent/permission-ui.ts'
import { usePetDisplayPreferences } from '#src/stores/agent/pet-display-preferences.ts'
import { usePets } from '#src/stores/agent/pets.ts'
import { usePluginFeed } from '#src/stores/agent/plugin-feed.ts'
import { usePresentationQueue } from '#src/stores/agent/presentation.ts'
import { useProgression } from '#src/stores/agent/progression.ts'
import { useProjectPets } from '#src/stores/agent/project-pets.ts'
import { QUOTA_REFRESH_MS, QUOTA_SETTLE_DELAY_MS, QUOTA_SETTLE_MIN_INTERVAL_MS, useQuota } from '#src/stores/agent/quota.ts'
import { useSessionViews } from '#src/stores/agent/session-views.ts'
import { useSessions } from '#src/stores/agent/sessions.ts'
import { useSoundCues } from '#src/stores/agent/sound-cues.ts'
import { useToastQueue } from '#src/stores/agent/toast.ts'
import { useUnreadAlerts } from '#src/stores/agent/unread-alerts.ts'

export type { PetEntry } from '#src/stores/agent/pets.ts'

// 模組之間的依賴以參數注入，晚建立的以函式延後解析（只在呼叫時才讀）。
export const useAgentStore = defineStore('agent', () => {
  // 不能是 shallowRef／不能換成別的結構：sessions 模組與 computed 都直接讀寫這個 reactive Map。
  const sessionsByKey = reactive(new Map<string, AgentSession>())

  const soundCues = useSoundCues()
  const toastQueue = useToastQueue()
  const { showToast } = toastQueue
  const pluginFeed = usePluginFeed()
  const petMood = usePetMood()
  const { mood } = petMood
  const displayPreferences = usePetDisplayPreferences()
  const panelNavigation = usePanelNavigation()

  const pets = usePets({
    onPetSelected: (petId) => { void progressionModule.setProgressionPet(petId) },
    refreshProjectPets: () => projectPetModule.refreshProjectPets(),
    routedPetId: () => views.highestPrioritySession.value?.routedPetId,
  })
  const progressionModule = useProgression(pets.selectedPet)
  const projectPetModule = useProjectPets()
  const quota = useQuota()
  const unreadAlerts = useUnreadAlerts({
    sessionByKey: (key) => sessionsByKey.get(key),
    showToast,
    emitCue: soundCues.emitCue,
    completionMarkersEnabled: () => prefs.completionMarkersEnabled.value,
  })
  const prefs = useDesktopPreferences({
    reactionsEnabled: displayPreferences.reactionsEnabled,
    bubbleEnabled: displayPreferences.bubbleEnabled,
    ambientEnabled: displayPreferences.ambientEnabled,
    activityBubbleEnabled: displayPreferences.activityBubbleEnabled,
    clearUnreadResults: () => unreadAlerts.clearUnreadResults(),
    clearPresentation: () => presentation.clearPresentation(),
    clearMcpPresentation: () => presentation.clearMcpPresentation(),
  })
  const views = useSessionViews({
    sessionsByKey,
    selectedPet: pets.selectedPet,
    petsById: pets.petsById,
    multiPetEnabled: displayPreferences.multiPetEnabled,
    petScale: displayPreferences.petScale,
    getPetForFamily: pets.getPetForFamily,
  })
  const presentation = usePresentationQueue({
    ready: () => prefs.desktopPreferencesReady.value,
    mcpEnabled: () => prefs.presentationMcpEnabled.value,
    dnd: () => prefs.dndEnabled.value,
    currentState: () => views.currentState.value,
    visiblePetIds: () => [views.activePetId.value, ...views.familyLines.value.map(line => line.petId)],
  })
  const sessionModule = useSessions({
    sessionsByKey,
    petMood,
    showToast,
    unreadAlerts,
    clearPresentation: () => presentation.clearPresentation(),
    emitCue: soundCues.emitCue,
    markQuotaStale: () => { quota.quotaStaleSignal.value += 1 },
    hasPendingPermission: () => permissionUi.permissionRequests.value.length > 0,
  })
  const permissionUi = usePermissionUi(sessionModule.settleWaitingPermission, soundCues.emitCue)

  const isDragging = ref(false)
  const petWindowMode = ref<PetWindowModeState>({ mode: 'normal' })

  function setPetWindowModeState(value: unknown): void {
    petWindowMode.value = normalizePetWindowModeState(value)
  }

  async function setPetMode(mode: PetWindowMode): Promise<void> {
    try {
      const state = await backend()?.setPetWindowMode(mode)
      if (state) setPetWindowModeState(state)
    } catch {
      // Main remains authoritative; the next mode broadcast restores state.
    }
  }

  async function initializePetWindowMode(): Promise<void> {
    try {
      const state = await backend()?.initializePetWindowMode()
      if (state) setPetWindowModeState(state)
    } catch {
      petWindowMode.value = { mode: 'normal' }
    }
  }

  function getPresentationStatus(): PresentationStatusUpdate {
    const { familyLines } = views
    const lines = familyLines.value.length > 0
      ? familyLines.value
      : [{ key: '', petId: views.activePetId.value, state: views.currentState.value }]
    const activePets = lines.slice(0, 16).map(line => ({
      petId: line.petId,
      name: pets.petsById.value.get(line.petId)?.displayName ?? line.petId,
      agentFamily: isAgentFamilyKey(line.key) ? AGENT_FAMILY_REGISTRY[line.key].adapterId : null,
      mood: moodLabel(mood.value),
      level: progressionModule.progression.value?.level ?? 1,
      visibleState: line.state,
    }))
    return {
      activePets,
      dnd: prefs.dndEnabled.value,
      enabled: prefs.presentationMcpEnabled.value,
    }
  }

  return {
    ...displayPreferences,
    ...panelNavigation,
    ...pluginFeed,
    ...permissionUi,
    ...prefs,
    ...progressionModule,
    ...projectPetModule,
    ...quota,
    toast: toastQueue.toast,
    toastRemainingMs: toastQueue.toastRemainingMs,
    toastPaused: toastQueue.toastPaused,
    pauseToast: toastQueue.pauseToast,
    resumeToast: toastQueue.resumeToast,
    dismissToast: toastQueue.dismissToast,
    mood,
    moodVisualsEnabled: petMood.moodVisualsEnabled,
    resetMood: petMood.resetMood,
    setMoodVisualsEnabled: petMood.setMoodVisualsEnabled,
    patPet: petMood.patPet,
    presentationSay: presentation.presentationSay,
    presentationReaction: presentation.presentationReaction,
    handlePresentationIntent: presentation.handlePresentationIntent,
    selectedPet: pets.selectedPet,
    pets: pets.pets,
    visiblePets: pets.visiblePets,
    familyPetIds: pets.familyPetIds,
    petsLoaded: pets.petsLoaded,
    setPet: pets.setPet,
    setFamilyPet: pets.setFamilyPet,
    syncFamilyPetIds: pets.syncFamilyPetIds,
    loadPets: pets.loadPets,
    renamePet: pets.renamePet,
    removePet: pets.removePet,
    handlePluginSkinsChanged: pets.handlePluginSkinsChanged,
    unreadResults: unreadAlerts.unreadResults,
    markPetInteraction: unreadAlerts.markPetInteraction,
    clearUnreadResults: unreadAlerts.clearUnreadResults,
    onCue: soundCues.onCue,
    sessions: views.sessions,
    sessionList: views.sessionList,
    activeSessions: views.activeSessions,
    hasQuotaCapableSessions: views.hasQuotaCapableSessions,
    hasSuccessSessions: views.hasSuccessSessions,
    familyLines: views.familyLines,
    isMultiPet: views.isMultiPet,
    scaledW: views.scaledW,
    scaledH: views.scaledH,
    highestPrioritySession: views.highestPrioritySession,
    currentStateSince: views.currentStateSince,
    currentState: views.currentState,
    activePetId: views.activePetId,
    activityText: views.activityText,
    permissionNotice: views.permissionNotice,
    dismissPermissionNotice: views.dismissPermissionNotice,
    handleEvent: sessionModule.handleEvent,
    cleanupStale: sessionModule.cleanupStale,
    restoreSessionSnapshot: sessionModule.restoreSessionSnapshot,
    removeSession: sessionModule.removeSession,
    clearOfflineSessions: sessionModule.clearOfflineSessions,
    sessionByKey: sessionModule.sessionByKey,
    runSessionJump: sessionModule.runSessionJump,
    isDragging,
    petWindowMode,
    setPetWindowModeState,
    setPetMode,
    initializePetWindowMode,
    getPresentationStatus,
    quotaRefreshMs: QUOTA_REFRESH_MS,
    quotaSettleDelayMs: QUOTA_SETTLE_DELAY_MS,
    quotaSettleMinIntervalMs: QUOTA_SETTLE_MIN_INTERVAL_MS,
    defaultPetId: DEFAULT_PET_ID,
  }
})
