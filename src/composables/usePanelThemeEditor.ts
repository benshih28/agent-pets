import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import type { PanelThemeMode } from '#shared/types/panel-theme.ts'
import {
  USER_PANEL_THEME_NAME_MAX,
  USER_PANEL_THEME_OWNER,
  type UserPanelThemeDefinition,
  type UserPanelThemePetStatusKey,
} from '#shared/types/panel-theme-user.ts'
import type { PluginPanelThemeColorKey } from '#shared/types/plugin.ts'
import { builtinPanelThemeProperties } from '#shared/panel-theme/panel-themes.ts'
import { parsePanelThemeColor } from '#shared/panel-theme/color.ts'
import { backend } from '#src/backend.ts'
import { refreshUserPanelThemes, userPanelThemes, useUserThemeActions, type PanelThemeEditorRequest } from '#src/composables/useMyPanelThemes.ts'
import { panelThemeState, refreshPanelThemeState } from '#src/composables/usePanelTheme.ts'
import { usePanelThemeActions } from '#src/composables/usePanelThemeActions.ts'
import { usePanelThemeValidation } from '#src/composables/usePanelThemeValidation.ts'
import { resolvedTheme } from '#src/composables/useTheme.ts'
import { locale, t } from '#src/i18n.ts'
import {
  applyFix,
  canSave,
  colorToHex,
  commitChange,
  createDraft,
  definitionFromCatalog,
  definitionKey,
  isDirty,
  issuesByPath,
  markSaved,
  parseColorInput,
  resetDraft,
  undoChange,
  hasUnsavedChanges,
  type EditorDraft,
} from '#src/utils/panel-theme-editor.ts'
import { isPanelThemeAssetUrl } from '#src/utils/panel-theme-css.ts'
import { extractDominantColors, paletteFromSeed, sampleSize, seedFromClusters } from '#src/utils/panel-theme-palette.ts'
import { te } from '#src/utils/theme-editor-i18n.ts'

const NEUTRAL_SEED = { r: 128, g: 128, b: 128, a: 1 }

/** 自訂面板主題編輯器的狀態：草稿、驗證、由圖片／種子色產生、儲存、套用與匯出。 */
export function usePanelThemeEditor(request: PanelThemeEditorRequest, onClose: () => void) {
  const themeActions = usePanelThemeActions()
  const userActions = useUserThemeActions()
  const busy = computed(() => themeActions.busy.value || userActions.busy.value || generating.value)

  function initialDraft(): EditorDraft {
    const record = request.id ? userPanelThemes.value.find(theme => theme.id === request.id) : undefined
    if (record) return createDraft(record.id, record.name, record.definition)
    const from = request.from
    const entry = from ? panelThemeState.value?.themes.find(theme => theme.ref.pluginId === from.pluginId && theme.ref.themeId === from.themeId) : undefined
    if (entry) return createDraft(null, entry.displayName[locale.value].slice(0, USER_PANEL_THEME_NAME_MAX), definitionFromCatalog({ builtin: builtinPalettes() }, entry))
    return createDraft(null, te('themeEditor.defaultName'), definitionFromCatalog({ builtin: builtinPalettes() }, null))
  }

  function builtinPalettes() {
    return panelThemeState.value?.builtin ?? { light: builtinPanelThemeProperties('light'), dark: builtinPanelThemeProperties('dark') }
  }

  const draft = shallowRef<EditorDraft>(initialDraft())
  const name = computed({
    get: () => draft.value.name,
    set: value => { draft.value = { ...draft.value, name: value } },
  })
  const mode = ref<PanelThemeMode>(resolvedTheme.value)
  const status = ref('')
  const generating = ref(false)
  const confirmingDiscard = ref(false)
  const accentOf = (value: EditorDraft) => colorToHex(value.definition.modes.light.colors.accent)
  const seed = ref(accentOf(draft.value))
  const startChoice = ref('')

  function change(mutate: (definition: UserPanelThemeDefinition) => void): void {
    const next = structuredClone(draft.value.definition)
    mutate(next)
    draft.value = commitChange(draft.value, next)
  }

  const currentKey = computed(() => definitionKey(draft.value.definition))
  const nameValid = computed(() => {
    const length = name.value.trim().length
    return length > 0 && length <= USER_PANEL_THEME_NAME_MAX
  })

  const { validation, validationCurrent, validationFailed, scheduleValidation } = usePanelThemeValidation(() => currentKey.value, () => draft.value.definition)
  const saveEnabled = computed(() => canSave({ validationCurrent: validationCurrent.value, validation: validation.value, busy: busy.value, nameValid: nameValid.value }))
  const modeIssues = computed(() => issuesByPath(validationCurrent.value ? validation.value : null, mode.value))

  function applySuggested(path: string, value: string | number): void {
    draft.value = commitChange(draft.value, applyFix(draft.value.definition, mode.value, path, value))
  }

  const modeDefinition = computed(() => draft.value.definition.modes[mode.value])

  function setColor(key: PluginPanelThemeColorKey, value: string): void {
    change(definition => { definition.modes[mode.value].colors[key] = value })
  }

  function setPetColor(key: UserPanelThemePetStatusKey, value: string): void {
    change(definition => {
      const status = definition.modes[mode.value].petStatus
      if (status) status[key] = value
    })
  }

  function togglePetStatus(enabled: boolean): void {
    change(definition => {
      const target = definition.modes[mode.value]
      if (!enabled) {
        target.petStatus = null
        return
      }
      const colors = target.colors
      const surface = parsePanelThemeColor(colors.surface)
      const text = parsePanelThemeColor(colors.text)
      const translucent = (value: typeof surface, alpha: number) => (value.ok ? `rgb(${value.color.r} ${value.color.g} ${value.color.b} / ${alpha})` : colors.surface)
      target.petStatus = {
        background: translucent(surface, 0.92),
        text: colors.text,
        textMuted: colors.textSecondary,
        border: translucent(text, 0.18),
        quotaFill: colors.sageDeep,
        quotaTrack: translucent(text, 0.18),
        quotaWarn: colors.warnText,
      }
    })
  }

  const START_HANDLERS: Record<string, (rest: string) => UserPanelThemeDefinition | null> = {
    blank: () => paletteFromSeed(NEUTRAL_SEED, draft.value.definition).definition,
    builtin: () => definitionFromCatalog({ builtin: builtinPalettes() }, null),
    plugin: rest => {
      const entry = panelThemeState.value?.themes.find(theme => `${theme.ref.pluginId}/${theme.ref.themeId}` === rest)
      return entry && panelThemeState.value ? definitionFromCatalog(panelThemeState.value, entry) : null
    },
    mine: rest => structuredClone(userPanelThemes.value.find(record => record.id === rest)?.definition ?? null),
  }

  function startFrom(choice: string): void {
    const separator = choice.indexOf(':')
    const kind = separator < 0 ? choice : choice.slice(0, separator)
    const next = START_HANDLERS[kind]?.(separator < 0 ? '' : choice.slice(separator + 1))
    if (next) draft.value = commitChange(draft.value, next)
    startChoice.value = ''
  }

  watch(startChoice, choice => { if (choice) startFrom(choice) })

  function generateFromSeed(): void {
    const color = parseColorInput(seed.value)
    const parsed = color ? parsePanelThemeColor(color) : null
    if (!parsed?.ok) return
    draft.value = commitChange(draft.value, paletteFromSeed(parsed.color, draft.value.definition).definition)
    status.value = te('themeEditor.generated')
  }

  const savedEntry = computed(() => (draft.value.id
    ? panelThemeState.value?.themes.find(theme => theme.ref.pluginId === USER_PANEL_THEME_OWNER && theme.ref.themeId === draft.value.id) ?? null
    : null))
  const currentImageUrl = computed(() => savedEntry.value?.modes[mode.value]?.userImage?.current?.url ?? null)

  /** 主機只對面板來源回 CORS，所以以 crossOrigin 載入。 */
  async function readImagePixels(url: string): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
    if (!isPanelThemeAssetUrl(url)) return null
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.decoding = 'async'
    image.src = url
    await image.decode()
    const size = sampleSize(image.naturalWidth, image.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = size.width
    canvas.height = size.height
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return null
    context.drawImage(image, 0, 0, size.width, size.height)
    return { data: context.getImageData(0, 0, size.width, size.height).data, width: size.width, height: size.height }
  }

  async function generateFromImage(): Promise<void> {
    const url = currentImageUrl.value
    if (!url || generating.value) return
    generating.value = true
    try {
      const pixels = await readImagePixels(url)
      const picked = pixels ? seedFromClusters(extractDominantColors(pixels.data, pixels.width, pixels.height)) : null
      if (!picked) {
        status.value = te('themeEditor.generateFailed')
        return
      }
      draft.value = commitChange(draft.value, paletteFromSeed(picked.seed, draft.value.definition, { neutralHue: picked.neutralHue }).definition)
      status.value = te('themeEditor.generated')
    } catch {
      status.value = te('themeEditor.generateFailed')
    } finally {
      generating.value = false
    }
  }

  async function save(): Promise<string | null> {
    if (!saveEnabled.value) {
      status.value = te('themeEditor.fixFirst')
      return null
    }
    // IPC 往返期間輸入框沒停用：完成後只移動基準，使用者之後的修改仍算未儲存（markSaved）。
    const typedName = name.value
    const saved = { name: typedName.trim(), definition: structuredClone(draft.value.definition) }
    const id = draft.value.id
    // 名稱與內容在同一個 IPC 寫入，避免只改了名稱、內容卻存失敗。
    const result = id === null
      ? await userActions.run(() => backend()?.createUserPanelTheme(saved.name, saved.definition), t('design.themeEditor.saved'))
      : await userActions.run(() => backend()?.updateUserPanelTheme(id, saved.definition, saved.name !== draft.value.baseline.name ? saved.name : undefined), t('design.themeEditor.saved'))
    if (!result?.ok) return null
    const savedId = result.value.id ?? id
    if (!savedId) return null
    draft.value = markSaved(draft.value, savedId, saved)
    if (name.value === typedName) name.value = saved.name
    status.value = t('design.themeEditor.saved')
    return savedId
  }

  async function ensureSaved(): Promise<string | null> {
    if (draft.value.id && !isDirty(draft.value)) return draft.value.id
    return save()
  }

  async function apply(modes: readonly PanelThemeMode[]): Promise<void> {
    const id = await ensureSaved()
    if (id) await themeActions.applyTheme({ pluginId: USER_PANEL_THEME_OWNER, themeId: id }, modes)
  }

  const applyEnabled = computed(() => !busy.value && (saveEnabled.value || (draft.value.id !== null && !isDirty(draft.value))))

  async function chooseImage(): Promise<void> {
    status.value = te('themeEditor.imageSaveFirst')
    const id = await ensureSaved()
    if (id && await themeActions.importImage({ pluginId: USER_PANEL_THEME_OWNER, themeId: id }, mode.value)) status.value = ''
  }

  function exportTheme(): void {
    const id = draft.value.id
    if (id && !isDirty(draft.value)) void userActions.run(() => backend()?.exportUserPanelTheme(id), t('design.themeEditor.exported'))
  }

  function undo(): void {
    draft.value = undoChange(draft.value)
  }

  function reset(): void {
    draft.value = resetDraft(draft.value)
    name.value = draft.value.baseline.name
  }

  function requestClose(): void {
    if (hasUnsavedChanges(draft.value)) confirmingDiscard.value = true
    else onClose()
  }

  function discard(): void {
    confirmingDiscard.value = false
    onClose()
  }

  const errorText = computed(() => userActions.error.value || themeActions.error.value)
  const liveStatus = computed(() => status.value || themeActions.status.value || userActions.status.value)

  onMounted(async () => {
    await Promise.all([refreshUserPanelThemes(), refreshPanelThemeState()])
    if (request.id && draft.value.id !== request.id) {
      draft.value = initialDraft()
      seed.value = accentOf(draft.value)
    }
  })

  return {
    busy, draft, name, mode, confirmingDiscard, seed, startChoice,
    change, nameValid, validation, validationCurrent, validationFailed, scheduleValidation, saveEnabled, modeIssues,
    applySuggested, modeDefinition, setColor, setPetColor, togglePetStatus, generateFromSeed,
    savedEntry, currentImageUrl, generateFromImage, save, apply, applyEnabled, chooseImage, exportTheme,
    undo, reset, requestClose, discard, errorText, liveStatus,
  }
}
