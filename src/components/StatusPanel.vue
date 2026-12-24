<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import { usePanelHostRequests } from '#src/composables/usePanelHostRequests.ts'
import { hasOpenDialog } from '#src/composables/useDialogA11y.ts'
import { useProgressionLabels } from '#src/composables/useProgressionLabels.ts'
import Button from '#src/components/ui/Button.vue'
import Icon from '#src/components/ui/Icon.vue'
import { DIALOG_HOST_KEY } from '#src/components/ui/dialog-host.ts'
import ActionMenu, { type ActionMenuItem } from '#src/components/ui/ActionMenu.vue'
import { type ThemePreference, nextThemePreference, setThemePreference, themePreference } from '#src/composables/useTheme.ts'
import SegmentedControl from '#src/components/ui/SegmentedControl.vue'
import InlinePermissionCard from '#src/components/ui/InlinePermissionCard.vue'
import PermissionOutcomeNotice from '#src/components/permission/PermissionOutcomeNotice.vue'
import PetAnimation from '#src/components/PetAnimation.vue'
import PanelThemeBackdrop from '#src/components/PanelThemeBackdrop.vue'
import { usePanelTheme } from '#src/composables/usePanelTheme.ts'
import ServerHealthBanner from '#src/components/status-panel/ServerHealthBanner.vue'
import StatusPanelHistory from '#src/components/status-panel/StatusPanelHistory.vue'
import StatusPanelSessions from '#src/components/status-panel/StatusPanelSessions.vue'
import StatusPanelUsage from '#src/components/status-panel/StatusPanelUsage.vue'
import PluginTabContent from '#src/components/status-panel/PluginTabContent.vue'
import { usePluginTabs } from '#src/composables/usePluginTabs.ts'
import { isBuiltInDashboardTab, pluginIdOfTab, resolveDashboardTab } from '#src/utils/plugin-tabs.ts'
import { requestPluginDetail, type PluginDetailRequestSection } from '#src/utils/plugin-detail-request.ts'
import { panelThemeTargetRequest } from '#src/utils/settings-navigation.ts'
import { closePanelThemeEditor, panelThemeEditorRequest } from '#src/composables/useMyPanelThemes.ts'
import { countByBucket } from '#src/utils/session-view.ts'
import { SETTINGS_GROUPS, type SettingsGroupId } from '#src/utils/settingsRegistry.ts'
import { STORAGE_KEYS } from '#src/utils/storage-keys.ts'
import { readStored, writeStored } from '#src/utils/local-storage.ts'

const store = useAgentStore()
const panelRoot = ref<HTMLElement | null>(null)
const dialogHost = ref<HTMLElement | null>(null)
provide(DIALOG_HOST_KEY, dialogHost)
const { backdrop: panelThemeBackdrop } = usePanelTheme()
const settingsShortcut = /Mac/i.test(navigator.platform) ? '\u2318,' : 'Ctrl+,'

const THEME_LABEL_KEY = {
  light: 'design.theme.light',
  dark: 'design.theme.dark',
  system: 'design.theme.system',
} as const satisfies Record<ThemePreference, TranslationKey>
const THEME_ICON = {
  light: 'sun',
  dark: 'moon',
  system: 'theme-auto',
} as const satisfies Record<ThemePreference, string>
const themeLabel = (preference: ThemePreference) => t(THEME_LABEL_KEY[preference])

const headerMenuItems = computed(() => [
  { id: 'dnd', icon: 'bell-off', label: t('dnd'), role: 'menuitemcheckbox', checked: store.dndEnabled, state: store.dndEnabled ? t('panel.stateOn') : t('panel.stateOff') },
  { id: 'pin', icon: 'pin', label: t('panel.menuKeepOpen'), role: 'menuitemcheckbox', checked: store.panelPinned, state: store.panelPinned ? t('panel.stateOn') : t('panel.stateOff') },
  {
    id: 'theme',
    icon: THEME_ICON[themePreference.value],
    label: t('design.theme.menuLabel'),
    state: t('design.theme.cycle', { current: themeLabel(themePreference.value), next: themeLabel(nextThemePreference(themePreference.value)) }),
  },
] as const satisfies readonly ActionMenuItem[])
type HeaderMenuId = (typeof headerMenuItems.value)[number]['id']

const HEADER_MENU_ACTIONS = {
  dnd: () => store.setDndEnabled(!store.dndEnabled),
  pin: () => store.setPanelPinned(!store.panelPinned),
  theme: () => setThemePreference(nextThemePreference(themePreference.value)),
} satisfies Record<HeaderMenuId, () => void>

function onHeaderMenu(id: HeaderMenuId): void {
  HEADER_MENU_ACTIONS[id]()
}

type DashboardTab = string

const settingsGroup = ref<SettingsGroupId>(readStored(STORAGE_KEYS.settingsGroup))
const { requestedPluginViewId, pluginViewRequestNonce, pluginEventSourceStatuses } = usePanelHostRequests(() => { settingsGroup.value = 'plugins' })
const dashboardTab = ref<DashboardTab>('sessions')
const pluginTabs = usePluginTabs()
const visitedTabs = ref(new Set<DashboardTab>(['sessions']))
const nowTick = ref(Date.now())
let tickTimer: ReturnType<typeof setInterval> | null = null

const SettingsPage = defineAsyncComponent(() => import('#src/components/status-panel/SettingsPage.vue'))
const PanelThemeEditor = defineAsyncComponent(() => import('#src/components/panel-theme/PanelThemeEditor.vue'))

const settingsGroupLabel = computed(() => {
  const group = SETTINGS_GROUPS.find(item => item.id === settingsGroup.value)
  return group ? t(group.labelKey) : ''
})
const dashboardTabs = computed(() => [
  { value: 'sessions', label: t('sessions'), badge: attentionCount.value },
  { value: 'usage', label: t('tokenRemaining') },
  { value: 'history', label: t('history') },
  ...pluginTabs.tabs.value.map(tab => ({
    value: tab.value,
    label: tab.label,
    iconUrl: tab.iconUrl ?? undefined,
    icon: tab.iconUrl ? undefined : 'plugin',
    badgeText: tab.badgeText,
    truncate: true,
  })),
])
const activePluginTab = computed(() => pluginTabs.tabs.value.find(tab => tab.value === dashboardTab.value) ?? null)
const pluginTabIds = computed(() => pluginTabs.tabs.value.map(tab => tab.pluginId))
const activePetName = computed(() => store.pets.find(pet => pet.id === store.activePetId)?.displayName ?? t('appName'))
const { evolutionLabel } = useProgressionLabels()
const progressionTimedOut = ref(false)
let progressionTimeout: ReturnType<typeof setTimeout> | null = null
const sessionCounts = computed(() => countByBucket(store.sessionList))
const attentionCount = computed(() => sessionCounts.value.attention)
const panelPetSubtitle = computed(() => {
  const { running, attention } = sessionCounts.value
  if (running + attention > 0) return t('panel.subtitleActive', { running, attention })
  if (!store.progression) return progressionTimedOut.value ? t('panel.progressUnavailable') : t('petProgressLoading')
  return `${t('historyLevel', { level: store.progression.level })} · ${evolutionLabel(store.progression.evolutionStage)} · ${t('dayStreak', { days: store.progression.currentStreak })}`
})

// 只給以分鐘顯示的額度文字；權限倒數有自己的秒級時鐘。
const TICK_MS = 30_000

function syncTickTimer(): void {
  if (tickTimer) clearInterval(tickTimer)
  tickTimer = null
  if (document.hidden) return
  nowTick.value = Date.now()
  tickTimer = setInterval(() => { nowTick.value = Date.now() }, TICK_MS)
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return
  if ((event.metaKey || event.ctrlKey) && event.key === ',') {
    event.preventDefault()
    if (store.panelView !== 'settings') store.openSettings()
    return
  }
  if (event.key !== 'Escape' || hasOpenDialog()) return
  event.preventDefault()
  if (store.panelView === 'settings') store.backToSessions()
  else store.closePanel()
}

function openPetSettings(): void {
  settingsGroup.value = 'pets'
  store.openSettings()
}

function openPluginSettings(): void {
  settingsGroup.value = 'plugins'
  store.openSettings()
}

function selectDashboardTab(tab: DashboardTab): void {
  dashboardTab.value = tab
  if (isBuiltInDashboardTab(tab)) visitedTabs.value.add(tab)
  writeStored(STORAGE_KEYS.dashboardTab, tab)
  if (tab === 'sessions' || tab === 'usage') void store.refreshQuota()
}

function openPluginTabSettings(pluginId: string, section: PluginDetailRequestSection = 'settings'): void {
  requestPluginDetail(pluginId, section)
  openPluginSettings()
}

watch(panelThemeTargetRequest, request => {
  if (!request) return
  const tab = pluginTabs.tabs.value.find(candidate => candidate.pluginId === request.pluginId && candidate.sections.panelThemes)
  if (!tab) {
    openPluginTabSettings(request.pluginId, 'themes')
    return
  }
  if (store.panelView === 'settings') store.backToSessions()
  selectDashboardTab(tab.value)
})

let restoredTab = false
watch(() => [pluginTabs.loading.value, pluginTabIds.value.join('|')] as const, () => {
  if (pluginTabs.loading.value) return
  if (!restoredTab) {
    restoredTab = true
    const stored = readStored(STORAGE_KEYS.dashboardTab)
    if (stored && stored !== dashboardTab.value) {
      const resolved = resolveDashboardTab(stored, pluginTabIds.value)
      if (resolved !== dashboardTab.value) selectDashboardTab(resolved)
    }
    return
  }
  if (pluginIdOfTab(dashboardTab.value) !== null) {
    const resolved = resolveDashboardTab(dashboardTab.value, pluginTabIds.value)
    if (resolved !== dashboardTab.value) selectDashboardTab(resolved)
  }
}, { immediate: true })

watch(() => [store.panelView, store.panelOpenCount] as const, ([view]) => {
  if (view === 'sessions') void pluginTabs.refresh()
})

watch(() => [store.panelOpenCount, store.panelView], async () => {
  await nextTick()
  if (hasOpenDialog()) return
  const target = store.panelView === 'settings'
    ? panelRoot.value?.querySelector<HTMLElement>('.panel-header button')
    : document.getElementById(`tab-${dashboardTab.value}`)
  target?.focus({ preventScroll: true })
})

watch(settingsGroup, group => {
  writeStored(STORAGE_KEYS.settingsGroup, group)
})

onMounted(() => {
  void import('#src/components/status-panel/SettingsPage.vue').catch(() => {})
  progressionTimeout = setTimeout(() => { progressionTimedOut.value = true }, 8000)
  document.addEventListener('visibilitychange', syncTickTimer)
  window.addEventListener('keydown', onGlobalKeydown)
  syncTickTimer()
  store.loadPets()
  void store.refreshProjectPets()
  void store.refreshQuota()
})

onUnmounted(() => {
  document.removeEventListener('visibilitychange', syncTickTimer)
  window.removeEventListener('keydown', onGlobalKeydown)
  if (progressionTimeout) clearTimeout(progressionTimeout)
  if (tickTimer) clearInterval(tickTimer)
})
</script>

<template>
  <div ref="panelRoot" class="status-panel" @click.stop>
    <div class="panel-content">
      <PanelThemeBackdrop :backdrop="panelThemeBackdrop" />
      <div class="panel-header">
        <Button v-if="store.panelView === 'settings'" variant="ghost" icon-only :title="t('back')" :aria-label="t('back')" @click="store.backToSessions()">
          <Icon name="back" />
        </Button>
        <template v-if="store.panelView === 'sessions'">
          <!-- raw-control: 按鈕內容是寵物動畫頭像；Button 的 icon-only 尺寸與 hover 底色會蓋掉 sprite -->
          <button type="button" class="panel-pet-avatar" :title="t('panel.changePet')" :aria-label="t('panel.changePet')" @click="openPetSettings">
            <PetAnimation class="panel-pet-animation" aria-hidden="true" :state="store.currentState" :pet-id="store.activePetId" :since="store.currentStateSince" :mood="store.mood" />
          </button>
          <div class="panel-title-group">
            <span class="panel-title">{{ activePetName }}</span>
            <span class="panel-subtitle">{{ panelPetSubtitle }}</span>
          </div>
        </template>
        <h1 v-else class="panel-title settings-panel-title">
          {{ t('settings') }}<Icon class="breadcrumb-sep" name="chevron-right" :size="12" /><span class="breadcrumb-current">{{ settingsGroupLabel }}</span>
        </h1>
        <div class="header-right">
          <ActionMenu
            v-if="store.panelView === 'sessions'"
            class="header-more"
            :items="headerMenuItems"
            :aria-label="t('panel.more')"
            icon-only
            variant="ghost"
            @select="onHeaderMenu"
          >
            <span class="header-more-icon">
              <Icon name="more" :size="18" />
              <span v-if="store.dndEnabled" class="header-more-dot" role="img" :aria-label="t('panel.dndActive')" />
            </span>
          </ActionMenu>
          <Button v-if="store.panelView === 'sessions'" variant="ghost" icon-only :title="`${t('settings')} (${settingsShortcut})`" :aria-label="t('settings')" @click="store.openSettings()">
            <Icon name="settings" />
          </Button>
          <Button variant="ghost" icon-only :title="`${t('close')} (Esc)`" :aria-label="t('close')" @click="store.closePanel()">
            <Icon name="close" />
          </Button>
        </div>
      </div>

      <div v-if="store.panelView === 'sessions'" class="dashboard">
        <ServerHealthBanner />
        <InlinePermissionCard
          v-if="store.permissionRequest"
          class="panel-inline-permission"
          :request="store.permissionRequest"
          @decide="store.decidePermission(store.permissionRequest.requestId, $event)"
        />
        <PermissionOutcomeNotice v-else-if="store.permissionOutcome" />
        <div v-else-if="store.permissionNotice" class="inline-permission-notice" role="status">
          <Icon name="warning" :size="18" />
          <span><strong>{{ store.permissionNotice.title }}</strong><small>{{ store.permissionNotice.detail }}</small></span>
        </div>
        <div class="dashboard-nav">
          <SegmentedControl
            :model-value="dashboardTab"
            :options="dashboardTabs"
            :ariaLabel="t('dashboardSections')"
            id-prefix="tab-"
            panel-id-prefix="panel-"
            scrollable
            :scroll-prev-label="t('plugins.dashTabScrollPrev')"
            :scroll-next-label="t('plugins.dashTabScrollNext')"
            @update:model-value="selectDashboardTab($event as DashboardTab)"
          />
        </div>
        <StatusPanelSessions v-show="dashboardTab === 'sessions'" :now-tick="nowTick" :plugin-event-source-statuses="pluginEventSourceStatuses" @manage-plugins="openPluginSettings" />
        <StatusPanelUsage v-if="visitedTabs.has('usage')" v-show="dashboardTab === 'usage'" :active="dashboardTab === 'usage'" :now-tick="nowTick" />
        <StatusPanelHistory v-if="visitedTabs.has('history')" v-show="dashboardTab === 'history'" :active="dashboardTab === 'history'" />
        <PluginTabContent
          v-if="activePluginTab"
          :key="activePluginTab.pluginId"
          :tab="activePluginTab"
          :active="!store.showWizard && !store.showProjectMcpPanel"
          :feed="pluginTabs.feedFor(activePluginTab.pluginId)"
          :loading="pluginTabs.loading.value"
          @open-settings="openPluginTabSettings($event, 'settings')"
          @open-detail="openPluginTabSettings($event, 'overview')"
          @open-themes="openPluginTabSettings($event, 'themes')"
        />
      </div>

      <SettingsPage v-else v-model:group="settingsGroup" :requested-plugin-id="requestedPluginViewId" :requested-plugin-nonce="pluginViewRequestNonce" />
      <PanelThemeEditor v-if="panelThemeEditorRequest" :key="panelThemeEditorRequest.nonce" :request="panelThemeEditorRequest" @close="closePanelThemeEditor()" />
    </div>
    <slot />
    <div ref="dialogHost" class="dialog-host" />
  </div>
</template>

<style scoped src="#src/components/StatusPanel.css"></style>
