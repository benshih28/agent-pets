<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { locale, t } from '#src/i18n.ts'
import Button from '#src/components/ui/Button.vue'
import PanelThemeCard from '#src/components/panel-theme/PanelThemeCard.vue'
import { panelThemeMedia, anyPanelThemeSlotSet, panelThemeState, refreshPanelThemeState } from '#src/composables/usePanelTheme.ts'
import { usePanelThemeActions } from '#src/composables/usePanelThemeActions.ts'
import { useElementVisible } from '#src/composables/useElementVisible.ts'

// 每個模式只有一個插槽，所以在這裡套用會取代原本啟用的主題。
const props = defineProps<{ pluginId: string; pluginEnabled: boolean }>()
const { busy, status, error, applyTheme, restoreBuiltIn } = usePanelThemeActions()

const root = ref<HTMLElement | null>(null)
const visible = useElementVisible(root)

const themes = computed(() => (panelThemeState.value?.themes ?? []).filter(entry => entry.ref.pluginId === props.pluginId))

onMounted(() => { void refreshPanelThemeState() })
</script>

<template>
  <section ref="root" class="plugin-panel-themes" data-testid="plugin-panel-themes">
    <p class="themes-help">{{ t('design.panelTheme.help') }}</p>
    <p v-if="panelThemeMedia.forcedColors" class="themes-note" role="status">{{ t('design.panelTheme.suspendedForcedColors') }}</p>
    <p v-if="!pluginEnabled || themes.length === 0" class="themes-note" role="status">{{ t('design.panelTheme.pluginOff') }}</p>

    <PanelThemeCard
      v-for="entry in themes"
      :key="entry.ref.themeId"
      :entry="entry"
      :title="entry.displayName[locale]"
      :visible="visible"
      :busy="busy"
      @apply="modes => applyTheme(entry.ref, modes)"
    />

    <div class="themes-footer">
      <Button size="sm" variant="secondary" :disabled="busy || !anyPanelThemeSlotSet" data-testid="panel-theme-restore" @click="restoreBuiltIn">{{ t('design.panelTheme.restoreBuiltIn') }}</Button>
    </div>
    <p class="themes-live" role="status">{{ status }}</p>
    <p v-if="error" class="themes-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.plugin-panel-themes {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.themes-help,
.themes-note {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--font-xs);
  line-height: var(--leading-relaxed);
}

.themes-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
}

.themes-live {
  min-height: 1em;
  margin: 0;
  color: var(--text-muted);
  font-size: var(--font-xs);
}

.themes-error {
  margin: 0;
  color: var(--text-danger);
  font-size: var(--font-xs);
}
</style>
