import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { backend } from '#src/backend.ts'
import { resolvedTheme } from '#src/composables/useTheme.ts'
import { isPanelThemeFit, isPanelThemePosition, type PanelThemeCatalogEntry, type PanelThemeFit, type PanelThemeMode, type PanelThemePosition, type PanelThemeState } from '#shared/types/panel-theme.ts'
import { PANEL_THEME_OVERLAY_CEILING, PANEL_THEME_OVERLAY_FLOOR } from '#shared/panel-theme/panel-themes.ts'
import {
  activePanelTheme,
  isPanelThemeAssetUrl,
  isPanelThemeFontAlias,
  isPanelThemePropertyValue,
  panelThemeTargetProperties,
  type PanelThemeMediaFlags,
} from '#src/utils/panel-theme-css.ts'
import { createRootStyleApplier } from '#src/utils/root-style-applier.ts'

export interface PanelThemeBackdropView {
  url: string
  fit: PanelThemeFit
  position: PanelThemePosition
  opacity: number
  blur: number
  overlayColor: string
  overlayOpacity: number
}

const FONT_LOAD_TIMEOUT_MS = 1500

export const panelThemeState = shallowRef<PanelThemeState | null>(null)
export const anyPanelThemeSlotSet = computed(() => Boolean(panelThemeState.value?.slots.light.ref || panelThemeState.value?.slots.dark.ref))

export function setPanelThemeState(next: PanelThemeState | null): void {
  panelThemeState.value = next
}

let refreshInFlight: Promise<void> | null = null

export function refreshPanelThemeState(): Promise<void> {
  refreshInFlight ??= (async () => {
    try {
      const result = await backend()?.getPanelThemeState()
      if (result?.ok) panelThemeState.value = result.value
    } catch {
      // 即時廣播（onPanelThemeChanged）之後仍會更新狀態。
    } finally {
      refreshInFlight = null
    }
  })()
  return refreshInFlight
}

function mediaQuery(query: string): MediaQueryList | null {
  return typeof matchMedia === 'function' ? matchMedia(query) : null
}

export const panelThemeMedia = ref<PanelThemeMediaFlags & { reducedTransparency: boolean }>({
  forcedColors: false,
  highContrast: false,
  reducedTransparency: false,
})

function readMedia(): void {
  panelThemeMedia.value = {
    forcedColors: mediaQuery('(forced-colors: active)')?.matches === true,
    highContrast: mediaQuery('(prefers-contrast: more)')?.matches === true,
    reducedTransparency: mediaQuery('(prefers-reduced-transparency: reduce)')?.matches === true
      || (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-gpu-safe')),
  }
}

// 主程序建構的值在 renderer 端重新驗證。
export function validBackdrop(view: PanelThemeBackdropView | null): PanelThemeBackdropView | null {
  if (!view || !isPanelThemeAssetUrl(view.url) || !isPanelThemePropertyValue('--organic-bg', view.overlayColor)) return null
  if (!isPanelThemeFit(view.fit) || !isPanelThemePosition(view.position)) return null
  const inRange = (value: number, min: number, max: number) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
  if (!inRange(view.opacity, 0.2, 1) || !inRange(view.overlayOpacity, PANEL_THEME_OVERLAY_FLOOR, PANEL_THEME_OVERLAY_CEILING) || !Number.isInteger(view.blur) || !inRange(view.blur, 0, 24)) return null
  return view
}

/** 使用者自己的圖優先，否則用主題的背景圖；網址不合格就退到下一個來源。 */
function backdropOf(modeState: PanelThemeCatalogEntry['modes'][PanelThemeMode]): PanelThemeBackdropView | null {
  const user = modeState?.userImage?.current
  if (user && isPanelThemeAssetUrl(user.url)) {
    return { url: user.url, fit: user.fit, position: user.position, opacity: 1, blur: user.blur, overlayColor: modeState!.userImage!.overlayColor, overlayOpacity: user.dim }
  }
  const background = modeState?.background
  if (background?.type !== 'image' || !isPanelThemeAssetUrl(background.url)) return null
  return {
    url: background.url,
    fit: background.fit,
    position: background.position,
    opacity: background.opacity,
    blur: background.blur,
    overlayColor: background.overlay.color,
    overlayOpacity: background.overlay.opacity,
  }
}

export function panelThemePreviewBackdrop(entry: PanelThemeCatalogEntry | null, mode: PanelThemeMode, forcedColors: boolean): PanelThemeBackdropView | null {
  return forcedColors ? null : validBackdrop(backdropOf(entry?.modes[mode]))
}

function logRejected(names: string[]): void {
  if (names.length === 0) return
  try {
    backend()?.reportRendererError({ message: `panel theme values rejected: ${names.slice(0, 8).join(', ')}`, kind: 'error' })
  } catch {}
}

export function usePanelTheme() {
  const styles = createRootStyleApplier()
  const loadedFaces = new Map<string, FontFace>()
  let generation = 0
  let unsubscribe: (() => void) | null = null
  const queries: Array<[MediaQueryList, () => void]> = []

  const mode = computed<PanelThemeMode>(() => resolvedTheme.value)
  const entry = computed(() => activePanelTheme(panelThemeState.value, mode.value))

  const backdrop = computed<PanelThemeBackdropView | null>(() =>
    panelThemeMedia.value.forcedColors || panelThemeMedia.value.reducedTransparency
      ? null
      : validBackdrop(backdropOf(entry.value?.modes[mode.value])))

  async function syncFonts(): Promise<void> {
    if (typeof FontFace === 'undefined' || typeof document === 'undefined') return
    const wanted = new Map<string, { alias: string; url: string; weight: number; style: string }>()
    if (!panelThemeMedia.value.forcedColors) {
      for (const slotMode of ['light', 'dark'] as const) {
        for (const face of activePanelTheme(panelThemeState.value, slotMode)?.shared.fonts ?? []) {
          if (!isPanelThemeFontAlias(face.alias) || !isPanelThemeAssetUrl(face.url)) continue
          wanted.set(`${face.alias}|${face.weight}|${face.style}|${face.url}`, face)
        }
      }
    }
    for (const [key, face] of loadedFaces) {
      if (wanted.has(key)) continue
      document.fonts.delete(face)
      loadedFaces.delete(key)
    }
    const loads: Array<Promise<unknown>> = []
    for (const [key, face] of wanted) {
      if (loadedFaces.has(key)) continue
      const fontFace = new FontFace(face.alias, `url("${face.url}")`, { weight: String(face.weight), style: face.style, display: 'swap' })
      loadedFaces.set(key, fontFace)
      document.fonts.add(fontFace)
      loads.push(fontFace.load())
    }
    if (loads.length === 0) return
    await Promise.race([
      Promise.allSettled(loads),
      new Promise(resolve => setTimeout(resolve, FONT_LOAD_TIMEOUT_MS)),
    ])
  }

  async function apply(): Promise<void> {
    const current = ++generation
    await syncFonts()
    if (current !== generation) return
    const plan = panelThemeTargetProperties(entry.value, mode.value, panelThemeMedia.value)
    logRejected(plan.rejected)
    styles.schedule(plan.properties, element => {
      if (plan.properties.size > 0) element.dataset.panelTheme = 'plugin'
      else delete element.dataset.panelTheme
    }, () => current !== generation)
  }

  watch([panelThemeState, mode, panelThemeMedia], () => { void apply() }, { deep: false })

  watch(
    [mode, () => panelThemeMedia.value.forcedColors],
    ([currentMode, forcedColors]) => {
      try { backend()?.setPanelThemeAppearance({ mode: currentMode, forcedColors }) } catch {}
    },
    { immediate: true },
  )

  onMounted(() => {
    readMedia()
    for (const query of ['(forced-colors: active)', '(prefers-contrast: more)', '(prefers-reduced-transparency: reduce)']) {
      const list = mediaQuery(query)
      if (!list) continue
      list.addEventListener('change', readMedia)
      queries.push([list, readMedia])
    }
    unsubscribe = backend()?.onPanelThemeChanged(state => setPanelThemeState(state)) ?? null
    void refreshPanelThemeState()
  })

  onBeforeUnmount(() => {
    unsubscribe?.()
    for (const [list, listener] of queries) list.removeEventListener('change', listener)
    styles.cancel()
    styles.clear()
    delete document.documentElement.dataset.panelTheme
    for (const face of loadedFaces.values()) document.fonts.delete(face)
    loadedFaces.clear()
  })

  return { backdrop, entry, mode }
}
