import type { TranslationKey } from '#shared/i18n.ts'
import type { PanelThemeFit, PanelThemeMode, PanelThemePosition } from '#shared/types/panel-theme.ts'

export const PANEL_THEME_MODE_NAME_KEYS = {
  light: 'design.panelTheme.modeLight', dark: 'design.panelTheme.modeDark',
} as const satisfies Record<PanelThemeMode, TranslationKey>

export const PANEL_THEME_MODE_SHORT_KEYS = {
  light: 'design.panelTheme.modeShortLight', dark: 'design.panelTheme.modeShortDark',
} as const satisfies Record<PanelThemeMode, TranslationKey>

export const PANEL_THEME_SLOT_KEYS = {
  light: 'design.panelTheme.lightSlot', dark: 'design.panelTheme.darkSlot',
} as const satisfies Record<PanelThemeMode, TranslationKey>

export const PANEL_THEME_FIT_KEYS = {
  cover: 'design.panelTheme.image.fitCover', contain: 'design.panelTheme.image.fitContain', tile: 'design.panelTheme.image.fitTile',
} as const satisfies Record<PanelThemeFit, TranslationKey>

export const PANEL_THEME_POSITION_KEYS = {
  center: 'design.panelTheme.image.positionCenter', top: 'design.panelTheme.image.positionTop', bottom: 'design.panelTheme.image.positionBottom',
  left: 'design.panelTheme.image.positionLeft', right: 'design.panelTheme.image.positionRight',
  'top-left': 'design.panelTheme.image.positionTopLeft', 'top-right': 'design.panelTheme.image.positionTopRight',
  'bottom-left': 'design.panelTheme.image.positionBottomLeft', 'bottom-right': 'design.panelTheme.image.positionBottomRight',
} as const satisfies Record<PanelThemePosition, TranslationKey>
