<script setup lang="ts">
import { computed, ref } from 'vue'
import { backend } from '#src/backend.ts'
import { locale, t } from '#src/i18n.ts'
import { PLUGIN_ERROR_COPY } from '#src/composables/plugin/panel-deps.ts'
import { usePluginTabView } from '#src/composables/usePluginTabView.ts'
import { useToast } from '#src/composables/useToast.ts'
import Button from '#src/components/ui/Button.vue'
import EmptyState from '#src/components/ui/EmptyState.vue'
import Icon from '#src/components/ui/Icon.vue'
import Skeleton from '#src/components/ui/Skeleton.vue'
import Spinner from '#src/components/ui/Spinner.vue'
import PluginThemeTab from '#src/components/status-panel/PluginThemeTab.vue'
import MyPanelThemes from '#src/components/panel-theme/MyPanelThemes.vue'
import { formatDateTime } from '#src/utils/intl-format.ts'
import type { PluginDashboardTab } from '#src/composables/usePluginTabs.ts'
import type { PluginNotificationRecord } from '#shared/types/plugin.ts'

const props = defineProps<{
  tab: PluginDashboardTab
  active: boolean
  feed: PluginNotificationRecord[]
  loading: boolean
}>()
const emit = defineEmits<{ openSettings: [pluginId: string]; openDetail: [pluginId: string]; openThemes: [pluginId: string] }>()

const toast = useToast()

const hasPanelView = computed(() => props.tab.sections.panelView)
const pluginTitle = computed(() => props.tab.plugin.manifest?.contributes.panelView?.title[locale.value] || props.tab.label)
const pluginSubtitle = computed(() => `${props.tab.label} · ${t('pluginVersion', { version: props.tab.plugin.currentVersion })}`)
const commands = computed(() => props.tab.plugin.manifest?.contributes.commands ?? [])
const recentFeed = computed(() => [...props.feed].sort((a, b) => b.item.createdAt - a.item.createdAt).slice(0, 8))

const {
  frame, content, viewError, openView,
} = usePluginTabView(() => ({ pluginId: props.tab.pluginId, active: props.active, hasPanelView: hasPanelView.value }))
const invoking = ref('')

// 分頁只對這些碼顯示專屬文案，其餘一律顯示通用失敗訊息。
const TAB_ERROR_CODES: readonly (keyof typeof PLUGIN_ERROR_COPY)[] = [
  'disabled', 'host_unavailable', 'not_permitted', 'rate_limited', 'panel_unavailable', 'panel_load_failed',
  'panel_crashed', 'panel_closed', 'plugin_service_unavailable', 'plugin_not_found', 'invalid_request',
]

function localizedError(code: string): string {
  const known = TAB_ERROR_CODES.find(item => item === code)
  return t(known ? PLUGIN_ERROR_COPY[known] : 'pluginActionFailed')
}

async function runCommand(commandId: string, title: string): Promise<void> {
  if (invoking.value) return
  invoking.value = commandId
  try {
    const result = await backend()?.invokePluginCommand(props.tab.pluginId, commandId)
    if (result?.ok) toast.push({ tone: 'success', message: t('plugins.commandSentNamed', { command: title, name: props.tab.label }) })
    else toast.push({ tone: 'danger', message: localizedError(result && !result.ok ? result.error : 'plugin_service_unavailable') })
  } catch {
    toast.push({ tone: 'danger', message: localizedError('plugin_service_unavailable') })
  } finally {
    invoking.value = ''
  }
}
</script>

<template>
  <div
    :id="`panel-plugin:${tab.pluginId}`"
    class="plugin-tab"
    role="tabpanel"
    :aria-labelledby="`tab-plugin:${tab.pluginId}`"
  >
    <section v-if="hasPanelView" ref="frame" class="plugin-tab-frame" role="region" :aria-label="pluginTitle">
      <header class="plugin-tab-chrome">
        <img v-if="tab.iconUrl" class="plugin-tab-icon" :src="tab.iconUrl" alt="">
        <span v-else class="plugin-tab-icon" aria-hidden="true"><Icon name="plugin" :size="16" /></span>
        <div class="plugin-tab-title">
          <strong :title="pluginTitle">{{ pluginTitle }}</strong>
          <span :title="pluginSubtitle">{{ pluginSubtitle }}</span>
        </div>
        <Button v-if="tab.sections.panelThemes" variant="ghost" size="sm" @click="emit('openThemes', tab.pluginId)">{{ t('plugins.sectionPanelThemes') }}</Button>
        <Button variant="ghost" icon-only :aria-label="t('plugins.reloadPanel')" :title="t('plugins.reloadPanel')" @click="openView">
          <Icon name="refresh" :size="18" />
        </Button>
        <Button variant="ghost" icon-only :aria-label="t('plugins.dashTabDetails')" :title="t('plugins.dashTabDetails')" @click="emit('openDetail', tab.pluginId)">
          <Icon name="settings" :size="18" />
        </Button>
      </header>
      <div ref="content" class="plugin-tab-content" data-testid="plugin-tab-view-content">
        <EmptyState v-if="viewError" icon="warning" :title="t('plugins.panelFailedTitle', { name: tab.label })" :description="localizedError(viewError)" role="alert">
          <Button variant="primary" size="sm" @click="openView">{{ t('plugins.reloadPanel') }}</Button>
          <Button variant="ghost" size="sm" @click="emit('openDetail', tab.pluginId)">{{ t('plugins.dashTabDetails') }}</Button>
        </EmptyState>
        <div v-else class="plugin-tab-loading" role="status">
          <Spinner :size="20" />
          <span>{{ t('plugins.panelLoading', { name: tab.label }) }}</span>
        </div>
      </div>
    </section>

    <div v-else class="plugin-tab-summary" :aria-busy="loading ? 'true' : undefined">
      <header class="plugin-tab-chrome">
        <img v-if="tab.iconUrl" class="plugin-tab-icon" :src="tab.iconUrl" alt="">
        <span v-else class="plugin-tab-icon" aria-hidden="true"><Icon name="plugin" :size="16" /></span>
        <div class="plugin-tab-title">
          <strong :title="tab.label">{{ tab.label }}</strong>
          <span>{{ t('pluginVersion', { version: tab.plugin.currentVersion }) }}</span>
        </div>
        <Button v-if="tab.sections.settings" variant="ghost" size="sm" @click="emit('openSettings', tab.pluginId)">{{ t('plugins.dashTabSettings') }}</Button>
        <Button variant="ghost" size="sm" @click="emit('openDetail', tab.pluginId)">{{ t('plugins.dashTabDetails') }}</Button>
      </header>

      <PluginThemeTab v-if="tab.sections.panelThemes" :plugin-id="tab.pluginId">
        <template #after-list>
          <section class="plugin-tab-section" :aria-label="t('design.themeEditor.myThemes')" data-testid="plugin-tab-my-themes">
            <h2>{{ t('design.themeEditor.myThemes') }}</h2>
            <MyPanelThemes />
          </section>
        </template>
      </PluginThemeTab>

      <section v-if="tab.sections.commands" class="plugin-tab-section" :aria-label="t('pluginCommandsHeading')">
        <h2>{{ t('pluginCommandsHeading') }}</h2>
        <div class="plugin-tab-commands">
          <Button
            v-for="command in commands"
            :key="command.id"
            variant="secondary"
            size="sm"
            :loading="invoking === command.id"
            :disabled="Boolean(invoking) && invoking !== command.id"
            @click="runCommand(command.id, command.title[locale])"
          >{{ command.title[locale] }}</Button>
        </div>
      </section>

      <section v-if="tab.sections.feed" class="plugin-tab-section" :aria-label="t('pluginNotificationsHeading')">
        <h2>{{ t('pluginNotificationsHeading') }}</h2>
        <div v-if="loading" class="plugin-tab-skeleton"><Skeleton :lines="3" /></div>
        <EmptyState v-else-if="!recentFeed.length" compact icon="info" :title="t('plugins.dashTabFeedEmpty')" />
        <ul v-else class="plugin-tab-feed">
          <li v-for="record in recentFeed" :key="record.item.id" :class="{ unread: !record.read }">
            <strong>{{ record.item.title }}</strong>
            <p v-if="record.item.body">{{ record.item.body }}</p>
            <time :datetime="new Date(record.item.createdAt).toISOString()">{{ formatDateTime(record.item.createdAt) }}</time>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.plugin-tab {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  padding: 0 var(--space-3) var(--space-3);
}

.plugin-tab-frame,
.plugin-tab-summary {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
}

.plugin-tab-summary {
  overflow-y: auto;
}

.plugin-tab-chrome {
  display: flex;
  min-height: 48px;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.plugin-tab-icon {
  display: inline-flex;
  width: 20px;
  height: 20px;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  object-fit: cover;
}

.plugin-tab-title {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
}

.plugin-tab-title strong,
.plugin-tab-title span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plugin-tab-title strong {
  color: var(--text-primary);
  font-size: var(--font-sm);
}

.plugin-tab-title span {
  color: var(--text-muted);
  font-size: var(--font-xs);
}

.plugin-tab-content {
  display: flex;
  min-height: 0;
  flex: 1;
  align-items: center;
  justify-content: center;
}

.plugin-tab-loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text-muted);
  font-size: var(--font-sm);
}

.plugin-tab-section {
  padding: var(--space-3);
}

.plugin-tab-section h2 {
  margin: 0 0 var(--space-2);
  color: var(--text-secondary);
  font-size: var(--font-xs);
  font-weight: var(--weight-medium);
}

.plugin-tab-commands {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.plugin-tab-feed {
  display: flex;
  margin: 0;
  padding: 0;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
}

.plugin-tab-feed li {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
}

.plugin-tab-feed li.unread {
  border-color: var(--border-accent);
}

.plugin-tab-feed strong {
  color: var(--text-primary);
  font-size: var(--font-sm);
}

.plugin-tab-feed p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-xs);
  overflow-wrap: anywhere;
}

.plugin-tab-feed time {
  color: var(--text-muted);
  font-size: var(--font-xs);
}
</style>
