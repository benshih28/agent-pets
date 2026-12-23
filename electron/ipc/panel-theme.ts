import type { PanelThemeMode } from '#shared/types/panel-theme.ts'
import { isPanelThemeMode } from '#shared/types/panel-theme.ts'
import { emptyPanelThemeState } from '#shared/panel-theme/panel-themes.ts'
import { isPanelThemeRef, isPanelThemeUserImageOptions } from '../panel-theme-store.ts'
import { prepareUserImage, type UserImageReadError } from '../panel-theme-images.ts'
import type { PanelThemeRuntime } from '../main/panel-theme-runtime.ts'
import { pluginPanelErrorCode } from '../plugin-panel-validation.ts'
import { pickFailure, type PathPicker } from './path-picker.ts'
import type { IpcGroupHandlers } from './register.ts'
import { asRecord } from '#shared/utils/value-guards.ts'

export interface PanelThemeIpcDependencies {
  themes(): Pick<PanelThemeRuntime,
    'getState' | 'getPetStatus' | 'setPanelAppearance' | 'availableMode' | 'setSlot' | 'setUserImage' | 'clearUserImage' | 'setUserImageOptions'> | null
  paths: PathPicker
  translate(key: 'design.panelTheme.image.dialogTitle' | 'design.panelTheme.image.fileFilter'): string
  readUserImage(filePath: string): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: UserImageReadError }>
}

function readPanelAppearance(value: unknown): { mode: PanelThemeMode; forcedColors: boolean } | null {
  const record = asRecord(value)
  if (!record) return null
  if (Object.keys(record).length !== 2 || !isPanelThemeMode(record.mode) || typeof record.forcedColors !== 'boolean') return null
  return { mode: record.mode, forcedColors: record.forcedColors }
}

export function createPanelThemeIpc(deps: PanelThemeIpcDependencies): IpcGroupHandlers<'panelTheme'> {
  const stateResult = () => ({ ok: true as const, value: deps.themes()?.getState() ?? emptyPanelThemeState() })

  return {
    getPanelThemeState: () => stateResult(),

    // 只有設定面板 main frame 能回報。
    setPanelThemeAppearance: (_context, payload) => {
      const appearance = readPanelAppearance(payload)
      if (appearance) deps.themes()?.setPanelAppearance(appearance)
    },

    getPetStatusTheme: () => deps.themes()?.getPetStatus() ?? { light: null, dark: null },

    setPanelThemeSlot: (_context, mode, ref) => {
      const themes = deps.themes()
      if (!themes) return { ok: false, error: 'plugin_service_unavailable' }
      if (!isPanelThemeMode(mode) || (ref !== null && !isPanelThemeRef(ref))) return { ok: false, error: 'invalid_request' }
      if (ref !== null && !themes.availableMode(ref, mode)) return { ok: false, error: 'theme_unavailable' }
      try {
        themes.setSlot(mode, ref)
      } catch (error) {
        return { ok: false, error: pluginPanelErrorCode(error) }
      }
      return stateResult()
    },

    importPanelThemeUserImage: async (_context, ref, mode) => {
      const themes = deps.themes()
      if (!themes) return { ok: false, error: 'plugin_service_unavailable' }
      if (!isPanelThemeRef(ref) || !isPanelThemeMode(mode)) return { ok: false, error: 'invalid_request' }
      const resolved = themes.availableMode(ref, mode)
      if (!resolved) return { ok: false, error: 'theme_unavailable' }
      if (!resolved.userImage) return { ok: false, error: 'image_not_allowed' }
      const picked = await deps.paths.open({
        title: deps.translate('design.panelTheme.image.dialogTitle'),
        filters: [{ name: deps.translate('design.panelTheme.image.fileFilter'), extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
        properties: ['openFile'],
      })
      if (picked.status !== 'picked') return pickFailure(picked.status, 'dialog_unavailable')
      const read = await deps.readUserImage(picked.path)
      if (!read.ok) return { ok: false, error: read.error }
      const prepared = prepareUserImage(read.bytes)
      if (!prepared.ok) return { ok: false, error: prepared.error, ...(prepared.reason ? { reason: prepared.reason } : {}) }
      const error = themes.setUserImage(ref, mode, prepared)
      return error ? { ok: false, error } : stateResult()
    },

    clearPanelThemeUserImage: (_context, ref, mode) => {
      const themes = deps.themes()
      if (!themes) return { ok: false, error: 'plugin_service_unavailable' }
      if (!isPanelThemeRef(ref) || !isPanelThemeMode(mode)) return { ok: false, error: 'invalid_request' }
      if (!themes.availableMode(ref, mode)) return { ok: false, error: 'theme_unavailable' }
      try {
        themes.clearUserImage(ref, mode)
      } catch (error) {
        return { ok: false, error: pluginPanelErrorCode(error) }
      }
      return stateResult()
    },

    setPanelThemeUserImageOptions: (_context, ref, mode, options) => {
      const themes = deps.themes()
      if (!themes) return { ok: false, error: 'plugin_service_unavailable' }
      if (!isPanelThemeRef(ref) || !isPanelThemeMode(mode)) return { ok: false, error: 'invalid_request' }
      const resolved = themes.availableMode(ref, mode)
      if (!resolved) return { ok: false, error: 'theme_unavailable' }
      if (!resolved.userImage) return { ok: false, error: 'image_not_allowed' }
      // 只拒絕、不夾限：低於計算出的最小值的 dim 一律無效。
      if (!isPanelThemeUserImageOptions(options, resolved.userImage.minDim)) return { ok: false, error: 'invalid_request' }
      try {
        if (!themes.setUserImageOptions(ref, mode, options)) return { ok: false, error: 'invalid_request' }
      } catch (error) {
        return { ok: false, error: pluginPanelErrorCode(error) }
      }
      return stateResult()
    },
  }
}
