<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { locale, t } from '#src/i18n.ts'
import Button from '#src/components/ui/Button.vue'
import Card from '#src/components/ui/Card.vue'
import { panelThemeMedia, anyPanelThemeSlotSet, panelThemeState, refreshPanelThemeState } from '#src/composables/usePanelTheme.ts'
import { usePanelThemeActions } from '#src/composables/usePanelThemeActions.ts'
import { openPanelThemeSettings } from '#src/utils/settings-navigation.ts'
import { panelThemeSettingsTarget } from '#src/utils/panel-theme-css.ts'
import { openPanelThemeEditor } from '#src/composables/useMyPanelThemes.ts'
import { resolvedTheme } from '#src/composables/useTheme.ts'
import { USER_PANEL_THEME_OWNER } from '#shared/types/panel-theme-user.ts'
import { PANEL_THEME_MODES } from '#shared/types/panel-theme.ts'
import { PANEL_THEME_SLOT_KEYS } from '#src/utils/panel-theme-labels.ts'

const { busy, status, error, restoreBuiltIn } = usePanelThemeActions()

const rows = computed(() => PANEL_THEME_MODES.map(mode => {
  const slot = panelThemeState.value?.slots[mode]
  const entry = slot?.ref
    ? panelThemeState.value?.themes.find(theme => theme.ref.pluginId === slot.ref!.pluginId && theme.ref.themeId === slot.ref!.themeId)
    : undefined
  let text = t('design.panelTheme.builtIn')
  if (slot?.status === 'active' && entry) {
    text = entry.ref.pluginId === USER_PANEL_THEME_OWNER
      ? t('design.themeEditor.ownedLabel', { name: entry.displayName[locale.value] })
      : t('design.panelTheme.statusRow', { theme: entry.displayName[locale.value], plugin: entry.pluginName[locale.value] })
  } else if (slot?.status === 'unavailable') {
    text = slot.reason === 'plugins_off' ? t('design.panelTheme.unavailablePluginsOff')
      : slot.reason === 'plugin_disabled' ? t('design.panelTheme.unavailablePluginDisabled')
        : t('design.panelTheme.unavailableRemoved')
  }
  return { mode, text, ref: slot?.status === 'active' ? slot.ref : null }
}))
const openTarget = computed(() => panelThemeSettingsTarget(panelThemeState.value))

function customize(): void {
  const active = rows.value.find(row => row.mode === resolvedTheme.value)?.ref ?? null
  if (active?.pluginId === USER_PANEL_THEME_OWNER) openPanelThemeEditor(active.themeId)
  else openPanelThemeEditor(null, active ?? undefined)
}

onMounted(() => { void refreshPanelThemeState() })
</script>

<template>
  <Card :title="t('design.panelTheme.title')" data-testid="panel-theme-status">
    <p class="status-help">{{ t('design.panelTheme.statusHelp') }}</p>
    <p v-if="panelThemeMedia.forcedColors" class="status-help" role="status">{{ t('design.panelTheme.suspendedForcedColors') }}</p>
    <dl class="status-rows">
      <div v-for="row in rows" :key="row.mode" class="status-row">
        <dt>{{ t(PANEL_THEME_SLOT_KEYS[row.mode]) }}</dt>
        <dd :title="row.text" :data-testid="`panel-theme-status-${row.mode}`">{{ row.text }}</dd>
      </div>
    </dl>
    <div class="status-actions">
      <Button size="sm" variant="primary" data-testid="panel-theme-customize" @click="customize">{{ t('design.themeEditor.customize') }}</Button>
      <Button v-if="openTarget" size="sm" variant="secondary" data-testid="panel-theme-open-plugin" @click="openPanelThemeSettings(openTarget)">{{ t('design.panelTheme.openPluginSettings') }}</Button>
      <Button size="sm" variant="secondary" :disabled="busy || !anyPanelThemeSlotSet" data-testid="panel-theme-restore" @click="restoreBuiltIn">{{ t('design.panelTheme.restoreBuiltIn') }}</Button>
    </div>
    <p class="status-live" role="status">{{ status }}</p>
    <p v-if="error" class="status-error" role="alert">{{ error }}</p>
  </Card>
</template>

<style scoped>
.status-help {
  margin: 0 0 var(--space-2);
  color: var(--text-muted);
  font-size: var(--font-xs);
  line-height: var(--leading-relaxed);
}

.status-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
}

.status-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-3);
}

.status-row dt {
  flex: 0 0 auto;
  color: var(--text-primary);
  font-size: var(--font-sm);
}

.status-row dd {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--font-sm);
  text-align: right;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.status-live {
  margin: var(--space-1) 0 0;
  color: var(--text-muted);
  font-size: var(--font-xs);
}

.status-error {
  margin: var(--space-1) 0 0;
  color: var(--text-danger);
  font-size: var(--font-xs);
}
</style>
