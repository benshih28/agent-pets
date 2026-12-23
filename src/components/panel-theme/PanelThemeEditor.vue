<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { locale, t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import { te, type ThemeEditorKey } from '#src/utils/theme-editor-i18n.ts'
import Button from '#src/components/ui/Button.vue'
import ConfirmDialog from '#src/components/ui/ConfirmDialog.vue'
import Dialog from '#src/components/ui/Dialog.vue'
import Input from '#src/components/ui/Input.vue'
import SegmentedControl from '#src/components/ui/SegmentedControl.vue'
import Select from '#src/components/ui/Select.vue'
import ToggleRow from '#src/components/ui/ToggleRow.vue'
import PanelThemeColorField, { type ColorFieldIssue } from '#src/components/panel-theme/PanelThemeColorField.vue'
import PanelThemeEditorPreview from '#src/components/panel-theme/PanelThemeEditorPreview.vue'
import PanelThemeEditorBackground from '#src/components/panel-theme/PanelThemeEditorBackground.vue'
import PanelThemeEditorShape from '#src/components/panel-theme/PanelThemeEditorShape.vue'
import { userPanelThemes, type PanelThemeEditorRequest } from '#src/composables/useMyPanelThemes.ts'
import { panelThemeMedia, panelThemeState } from '#src/composables/usePanelTheme.ts'
import { usePanelThemeEditor } from '#src/composables/usePanelThemeEditor.ts'
import { fixFor, isDirty, previewEntry } from '#src/utils/panel-theme-editor.ts'
import { describeIssue } from '#src/utils/panel-theme-issue-text.ts'
import { PANEL_THEME_MODES, type PanelThemeMode } from '#shared/types/panel-theme.ts'
import {
  USER_PANEL_THEME_COLOR_GROUPS,
  USER_PANEL_THEME_COLOR_KEYS,
  USER_PANEL_THEME_NAME_MAX,
  USER_PANEL_THEME_OWNER,
  USER_PANEL_THEME_PET_STATUS_KEYS,
} from '#shared/types/panel-theme-user.ts'
import { PANEL_THEME_MODE_SHORT_KEYS, PANEL_THEME_MODE_NAME_KEYS } from '#src/utils/panel-theme-labels.ts'

const props = defineProps<{ request: PanelThemeEditorRequest }>()
const emit = defineEmits<{ close: [] }>()

const GROUP_LABEL: Record<string, ThemeEditorKey> = {
  text: 'themeEditor.group.text',
  surfaces: 'themeEditor.group.surfaces',
  accent: 'themeEditor.group.accent',
  borders: 'themeEditor.group.borders',
  status: 'themeEditor.group.status',
  effects: 'themeEditor.group.effects',
}

const {
  busy, draft, name, mode, confirmingDiscard, seed, startChoice,
  change, nameValid, validation, validationCurrent, validationFailed, scheduleValidation, saveEnabled, modeIssues,
  applySuggested, modeDefinition, setColor, setPetColor, togglePetStatus, generateFromSeed,
  savedEntry, currentImageUrl, generateFromImage, save, apply, applyEnabled, chooseImage, exportTheme,
  undo, reset, requestClose, discard, errorText, liveStatus,
} = usePanelThemeEditor(props.request, () => emit('close'))

const summary = computed(() => {
  if (validationFailed.value) return te('themeEditor.checkFailed')
  if (!validationCurrent.value || !validation.value) return te('themeEditor.checking')
  if (validation.value.schemaError) return te('themeEditor.schemaError', { path: validation.value.schemaError.path })
  if (validation.value.valid) return te('themeEditor.allPass')
  return PANEL_THEME_MODES
    .map(candidate => ({ candidate, count: validation.value!.issues.filter(issue => issue.mode === candidate).length }))
    .filter(row => row.count > 0)
    .map(row => te('themeEditor.issueSummary', { count: row.count, mode: t(PANEL_THEME_MODE_NAME_KEYS[row.candidate]) }))
    .join(' · ')
})

function keyLabel(key: string): string {
  return te(`themeEditor.key.${key}` as ThemeEditorKey)
}

function knownKeyLabel(key: string): string | null {
  if ((USER_PANEL_THEME_COLOR_KEYS as readonly string[]).includes(key)) return keyLabel(key)
  return null
}

const translateIssue = (key: string, params?: Record<string, string | number>) => te(key as ThemeEditorKey, params)

function fieldIssues(path: string, label: string): ColorFieldIssue[] {
  return (modeIssues.value.get(path) ?? []).map(issue => {
    const fix = fixFor(issue, validation.value)
    return {
      text: describeIssue(issue, knownKeyLabel, translateIssue),
      fix: fix ? { ...fix, label: te('themeEditor.useSuggestedLabel', { value: String(fix.value), key: label }) } : null,
    }
  })
}

const startOptions = computed(() => {
  const options = [
    { value: 'blank', label: te('themeEditor.startBlank') },
    { value: 'builtin', label: te('themeEditor.startBuiltin') },
  ]
  for (const entry of panelThemeState.value?.themes ?? []) {
    if (entry.ref.pluginId === USER_PANEL_THEME_OWNER) continue
    options.push({ value: `plugin:${entry.ref.pluginId}/${entry.ref.themeId}`, label: te('themeEditor.startPlugin', { theme: entry.displayName[locale.value], plugin: entry.pluginName[locale.value] }) })
  }
  for (const record of userPanelThemes.value) {
    if (record.id === draft.value.id) continue
    options.push({ value: `mine:${record.id}`, label: t('design.themeEditor.ownedLabel', { name: record.name }) })
  }
  return options
})

const APPLY_BUTTONS: ReadonlyArray<{ id: string; label: TranslationKey; modes: readonly PanelThemeMode[] }> = [
  { id: 'light', label: 'design.panelTheme.useLight', modes: ['light'] },
  { id: 'dark', label: 'design.panelTheme.useDark', modes: ['dark'] },
  { id: 'both', label: 'design.panelTheme.useForBoth', modes: PANEL_THEME_MODES },
]

const modeOptions = computed(() => PANEL_THEME_MODES.map(value => ({ value, label: t(PANEL_THEME_MODE_SHORT_KEYS[value]) })))
const previewCatalogEntry = computed(() => previewEntry(draft.value.definition, name.value, savedEntry.value))
const previews = computed(() => PANEL_THEME_MODES.map(value => ({
  mode: value,
  label: te('themeEditor.previewLabel', { mode: t(PANEL_THEME_MODE_NAME_KEYS[value]) }),
})))
const previewOpen = ref(true)
const previewsRef = ref<HTMLElement | null>(null)
const stickyHeight = ref(0)
const editorStyle = computed(() => ({ '--editor-sticky-height': `${stickyHeight.value}px` }))
let previewsObserver: ResizeObserver | null = null

function measureSticky(): void {
  const element = previewsRef.value
  stickyHeight.value = element && previewOpen.value && getComputedStyle(element).position === 'sticky' ? Math.ceil(element.getBoundingClientRect().height) : 0
}

watch(previewOpen, measureSticky, { flush: 'post' })

onMounted(() => {
  previewsObserver = new ResizeObserver(measureSticky)
  if (previewsRef.value) previewsObserver.observe(previewsRef.value)
})

onBeforeUnmount(() => {
  previewsObserver?.disconnect()
})
</script>

<template>
  <Dialog :open="true" :title="te('themeEditor.title')" size="full" show-close :dismiss-on-scrim="false" initial-focus="[data-editor-name] input" @close="requestClose">
    <div class="editor" :style="editorStyle" data-testid="panel-theme-editor">
      <div class="editor-top">
        <div class="editor-name" data-editor-name>
          <Input v-model="name" :label="t('design.themeEditor.nameLabel')" :error="nameValid ? '' : t('design.themeEditor.invalidName')" :maxlength="USER_PANEL_THEME_NAME_MAX" data-testid="editor-name" />
        </div>
        <label class="editor-field">
          <span class="editor-field-label">{{ te('themeEditor.startFrom') }}</span>
          <Select v-model="startChoice" :aria-label="te('themeEditor.startFrom')" data-testid="editor-start">
            <option value="" disabled>{{ te('themeEditor.startFrom') }}</option>
            <option v-for="option in startOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </Select>
          <span class="editor-help">{{ te('themeEditor.startHelp') }}</span>
        </label>
      </div>

      <section v-show="previewOpen" id="editor-previews" ref="previewsRef" class="editor-previews" :aria-label="te('themeEditor.preview')" data-testid="editor-previews">
        <PanelThemeEditorPreview v-for="preview in previews" :key="preview.mode" :entry="previewCatalogEntry" :mode="preview.mode" :label="preview.label" :forced-colors="panelThemeMedia.forcedColors" />
      </section>

      <div class="editor-mode">
        <div class="editor-mode-actions">
          <SegmentedControl :model-value="mode" :options="modeOptions" semantics="radio" :ariaLabel="te('themeEditor.modeLabel')" id-prefix="editor-mode-" @update:model-value="value => { mode = value as PanelThemeMode }" />
          <Button size="sm" variant="ghost" aria-controls="editor-previews" :aria-expanded="previewOpen" data-testid="editor-preview-toggle" @click="previewOpen = !previewOpen">{{ te(previewOpen ? 'themeEditor.previewHide' : 'themeEditor.previewShow') }}</Button>
        </div>
        <div class="editor-summary-row">
          <p class="editor-summary" :class="{ ok: !validationFailed && validationCurrent && validation?.valid }" role="status" data-testid="editor-summary">{{ summary }}</p>
          <Button v-if="validationFailed" size="sm" variant="secondary" data-testid="editor-validate-retry" @click="scheduleValidation">{{ te('themeEditor.checkRetry') }}</Button>
        </div>
      </div>

      <section class="editor-section" aria-labelledby="editor-generate-title">
        <h3 id="editor-generate-title" class="editor-section-title">{{ te('themeEditor.generateTitle') }}</h3>
        <p class="editor-help">{{ te('themeEditor.generateHelp') }}</p>
        <div class="editor-generate">
          <!-- raw-control: 原生色彩選擇器，系統色盤只能由 input type=color 開啟，ui/ 沒有對應元件 -->
          <input v-model="seed" class="editor-seed" type="color" :aria-label="te('themeEditor.seedLabel')" data-testid="editor-seed" />
          <Button size="sm" variant="secondary" :disabled="busy" data-testid="editor-generate-seed" @click="generateFromSeed">{{ te('themeEditor.generateFromSeed') }}</Button>
          <Button size="sm" variant="secondary" :disabled="busy || !currentImageUrl" data-testid="editor-generate-image" @click="generateFromImage">{{ te('themeEditor.generateFromImage') }}</Button>
        </div>
        <p v-if="!currentImageUrl" class="editor-help">{{ te('themeEditor.generateNeedsImage') }}</p>
      </section>

      <section class="editor-section" aria-labelledby="editor-colours-title">
        <h3 id="editor-colours-title" class="editor-section-title">{{ te('themeEditor.colours') }}</h3>
        <fieldset v-for="group in USER_PANEL_THEME_COLOR_GROUPS" :key="group.id" class="editor-group">
          <legend class="editor-group-title">{{ te(GROUP_LABEL[group.id]!) }}</legend>
          <PanelThemeColorField
            v-for="key in group.keys"
            :key="`${mode}-${key}`"
            :label="keyLabel(key)"
            :usage="te(`themeEditor.usage.${key}` as ThemeEditorKey)"
            :value="modeDefinition.colors[key]"
            :issues="fieldIssues(`colors.${key}`, keyLabel(key))"
            :test-id="key"
            @update="value => setColor(key, value)"
            @fix="applySuggested"
          />
        </fieldset>
        <fieldset class="editor-group">
          <legend class="editor-group-title">{{ te('themeEditor.group.petStatus') }}</legend>
          <ToggleRow :model-value="modeDefinition.petStatus !== null" :label="te('themeEditor.petStatusToggle')" :help="te('themeEditor.petStatusHelp')" @update:model-value="togglePetStatus" />
          <template v-if="modeDefinition.petStatus">
            <PanelThemeColorField
              v-for="key in USER_PANEL_THEME_PET_STATUS_KEYS"
              :key="`${mode}-pet-${key}`"
              :label="te(`themeEditor.petKey.${key}` as ThemeEditorKey)"
              :usage="te(`themeEditor.petUsage.${key}` as ThemeEditorKey)"
              :value="modeDefinition.petStatus[key]"
              :issues="fieldIssues(`petStatus.${key}`, te(`themeEditor.petKey.${key}` as ThemeEditorKey))"
              :test-id="`pet-${key}`"
              @update="value => setPetColor(key, value)"
              @fix="applySuggested"
            />
          </template>
        </fieldset>
      </section>

      <PanelThemeEditorBackground
        :mode="mode"
        :definition="modeDefinition"
        :issues="fieldIssues('userImage.overlay.opacity', te('themeEditor.defaultDim'))"
        :min-dim="validationCurrent ? validation?.minDim[mode] ?? null : null"
        :saved-entry="savedEntry"
        :busy="busy"
        @change="next => change(definition => { definition.modes[mode] = next })"
        @fix="applySuggested"
        @choose-image="chooseImage"
      />

      <PanelThemeEditorShape :definition="draft.definition" @change="next => change(definition => { definition.typography = next.typography; definition.shape = next.shape })" />

      <p class="editor-live" role="status" data-testid="editor-status">{{ liveStatus }}</p>
      <p v-if="errorText" class="editor-error" role="alert">{{ errorText }}</p>
    </div>

    <template #footer>
      <div class="editor-footer">
        <div class="editor-footer-row">
          <Button size="sm" variant="ghost" :disabled="draft.undo.length === 0" data-testid="editor-undo" @click="undo">{{ te('themeEditor.undo') }}</Button>
          <Button size="sm" variant="ghost" data-testid="editor-reset" @click="reset">{{ te('themeEditor.reset') }}</Button>
          <Button v-if="draft.id" size="sm" variant="ghost" :disabled="busy || isDirty(draft)" data-testid="editor-export" @click="exportTheme">{{ t('design.themeEditor.export') }}</Button>
          <span class="editor-footer-spacer" />
          <Button size="sm" variant="primary" :disabled="!saveEnabled || !isDirty(draft)" data-testid="editor-save" @click="save">{{ t('design.themeEditor.save') }}</Button>
        </div>
        <div class="editor-footer-row" role="group" :aria-label="te('themeEditor.applyMenu')">
          <Button v-for="button in APPLY_BUTTONS" :key="button.id" size="sm" variant="secondary" :disabled="!applyEnabled" :data-testid="`editor-apply-${button.id}`" @click="apply(button.modes)">{{ t(button.label) }}</Button>
        </div>
      </div>
    </template>

    <template #overlay>
      <ConfirmDialog
        :open="confirmingDiscard"
        tone="danger"
        focus-cancel
        :title="te('themeEditor.discardTitle')"
        :message="te('themeEditor.discardBody')"
        :confirm-label="te('themeEditor.discard')"
        :cancel-label="te('themeEditor.keepEditing')"
        @confirm="discard"
        @cancel="confirmingDiscard = false"
      />
    </template>
  </Dialog>
</template>

<style scoped src="#src/components/panel-theme/PanelThemeEditorSections.css"></style>
<style scoped src="#src/components/panel-theme/PanelThemeEditor.css"></style>
