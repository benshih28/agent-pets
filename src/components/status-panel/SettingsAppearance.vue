<script setup lang="ts">
import { computed } from 'vue'
import { backend } from '#src/backend.ts'
import { t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import SegmentedControl from '#src/components/ui/SegmentedControl.vue'
import Button from '#src/components/ui/Button.vue'
import Card from '#src/components/ui/Card.vue'
import Select from '#src/components/ui/Select.vue'
import ToggleRow from '#src/components/ui/ToggleRow.vue'
import SettingsPanelTheme from '#src/components/status-panel/SettingsPanelTheme.vue'
import MyPanelThemes from '#src/components/panel-theme/MyPanelThemes.vue'
import { type PetThemePreference, PET_THEME_PREFERENCES, THEME_PREFERENCES, petThemePreference, setPetThemePreference, setThemePreference, themePreference } from '#src/composables/useTheme.ts'

const store = useAgentStore()
const resetPanelSize = () => backend()?.resetPanelSize()
const PET_LABEL: Record<PetThemePreference, TranslationKey> = { light: 'design.theme.petLight', follow: 'design.theme.petFollow', dark: 'design.theme.petDark' }
const petLabel = (option: PetThemePreference) => t(PET_LABEL[option])
const SCALES = [
  { value: 0.6, label: 'panel.sizeSmall' }, { value: 0.8, label: 'panel.sizeMedium' }, { value: 1.0, label: 'panel.sizeLarge' },
  { value: 1.2, label: 'panel.sizeXLarge' }, { value: 1.5, label: 'panel.sizeXXLarge' },
] as const
const scaleOptions = computed(() => SCALES.map(scale => ({
  value: String(scale.value),
  label: t(scale.label),
  title: `${Math.round(scale.value * 100)}%`,
})))
const scaleModel = computed({
  get: () => String(SCALES.reduce((best, scale) => Math.abs(scale.value - store.petScale) < Math.abs(best.value - store.petScale) ? scale : best).value),
  set: value => store.setScale(Number(value)),
})
</script>

<template>
  <Card :title="t('design.theme.title')">
    <p class="theme-help">{{ t('design.theme.help') }}</p>
    <div class="theme-row">
      <span class="theme-row-label">{{ t('design.theme.panelRow') }}</span>
      <Select :model-value="themePreference" :aria-label="t('design.theme.panelRow')" @update:model-value="setThemePreference($event)">
        <option v-for="option in THEME_PREFERENCES" :key="option" :value="option">{{ t(`design.theme.${option}`) }}</option>
      </Select>
    </div>
    <div class="theme-row">
      <span class="theme-row-label">{{ t('design.theme.petRow') }}</span>
      <Select :model-value="petThemePreference" :aria-label="t('design.theme.petRow')" @update:model-value="setPetThemePreference($event)">
        <option v-for="option in PET_THEME_PREFERENCES" :key="option" :value="option">{{ petLabel(option) }}</option>
      </Select>
    </div>
  </Card>

  <SettingsPanelTheme />

  <Card :title="t('design.themeEditor.myThemes')" data-testid="appearance-my-themes">
    <MyPanelThemes />
  </Card>

  <Card :title="t('petSize')">
    <SegmentedControl v-model="scaleModel" :options="scaleOptions" :ariaLabel="t('petSize')" semantics="radio" id-prefix="pet-size-" size="sm" fill />
    <p class="section-copy">{{ t('panel.sizeHelp', { percent: Math.round(store.petScale * 100) }) }}</p>
  </Card>

  <Card :title="t('petReactions')">
    <ToggleRow :model-value="store.reactionsEnabled" :label="t('bounceShake')" :help="t('animateStatus')" @update:model-value="store.setReactionsEnabled($event)" />
    <ToggleRow :model-value="store.bubbleEnabled" :label="t('statusBubble')" :help="t('showCompletionError')" @update:model-value="store.setBubbleEnabled($event)" />
    <ToggleRow :model-value="store.ambientEnabled" :label="t('pet.ambientMotion')" :help="t('pet.ambientMotionHelp')" @update:model-value="store.setAmbientEnabled($event)" />
    <ToggleRow :model-value="store.activityBubbleEnabled" :label="t('pet.activityBubble')" :help="t('pet.activityBubbleHelp')" @update:model-value="store.setActivityBubbleEnabled($event)" />
    <div class="theme-row">
      <span class="theme-row-label">{{ t('panel.sizeReset') }}</span>
      <Button size="sm" @click="resetPanelSize">{{ t('panel.sizeResetAction') }}</Button>
    </div>
    <p class="theme-help">{{ t('panel.sizeResetHelp') }}</p>
  </Card>
</template>

<style scoped>
.theme-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-top: var(--space-2);
}

.theme-row-label {
  color: var(--text-primary);
  font-size: var(--font-sm);
}

.theme-help {
  margin: 0 0 var(--space-2);
  color: var(--text-muted);
  font-size: var(--font-xs);
  line-height: var(--leading-relaxed);
}
</style>
