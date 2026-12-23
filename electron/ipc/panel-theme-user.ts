import { USER_PANEL_THEME_MAX_BYTES, isUserPanelThemeId, type PanelThemeValidation } from '#shared/types/panel-theme-user.ts'
import type { IpcErrorCode } from '#shared/types/ipc.ts'
import { UserPanelThemeStoreError, type UserPanelThemeStoreErrorCode } from '../panel-theme-user-store.ts'
import type { UserPanelThemes } from '../main/panel-theme-runtime.ts'
import { parseUserPanelThemeExport, USER_PANEL_THEME_NAME_INPUT_MAX, userPanelThemeExport } from '#shared/panel-theme/user-theme.ts'
import { pickFailure, type PathPicker } from './path-picker.ts'
import type { IpcGroupHandlers } from './register.ts'

// 每個頻道都只接受設定面板的 main frame；payload 有大小上限並在主程序嚴格解析，寫入前一律經過與插件主題相同的驗證器。

export interface UserPanelThemeRuntime {
  readonly users: UserPanelThemes
  validate(definition: unknown): PanelThemeValidation
}

export interface UserPanelThemeIpcDependencies {
  themes(): UserPanelThemeRuntime | null
  paths: PathPicker
  translate(key: 'design.themeEditor.importDialogTitle' | 'design.themeEditor.exportDialogTitle' | 'design.themeEditor.fileFilter'): string
  readImportFile(filePath: string): { ok: true; value: unknown } | { ok: false }
  writeExportFile(filePath: string, contents: string): void
}

const STORE_ERRORS: Record<UserPanelThemeStoreErrorCode, IpcErrorCode> = {
  limit_reached: 'theme_limit_reached',
  not_found: 'theme_not_found',
  invalid_definition: 'invalid_panel_theme',
  invalid_name: 'invalid_request',
  too_large: 'invalid_request',
  unsafe_directory: 'preferences_unsafe',
}

function withinLimit(value: unknown): boolean {
  try {
    const encoded = JSON.stringify(value)
    return typeof encoded === 'string' && Buffer.byteLength(encoded, 'utf8') <= USER_PANEL_THEME_MAX_BYTES
  } catch {
    return false
  }
}

function isNameArgument(value: unknown): value is string {
  return typeof value === 'string' && value.length <= USER_PANEL_THEME_NAME_INPUT_MAX
}

/** Windows 保留的裝置名稱（不分大小寫；`CON.json` 這種帶副檔名的也算）。 */
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i
const EXPORT_NAME_MAX_CODE_POINTS = 40

export function exportFileName(name: string): string {
  const words = name.normalize('NFKC').replace(/[^\p{L}\p{N}\p{M}_-]+/gu, ' ').trim().replace(/\s+/g, '-')
  const stem = [...words].slice(0, EXPORT_NAME_MAX_CODE_POINTS).join('').replace(/^[-_]+|[-_]+$/g, '')
  return `${stem && !WINDOWS_RESERVED_NAME.test(stem) ? stem : 'theme'}.agent-pets-theme.json`
}

function failure(error: unknown) {
  if (error instanceof UserPanelThemeStoreError) {
    return { ok: false as const, error: STORE_ERRORS[error.code], ...(error.validation ? { validation: error.validation } : {}) }
  }
  return { ok: false as const, error: 'write_failed' as const }
}

export function createUserPanelThemeIpc(deps: UserPanelThemeIpcDependencies): IpcGroupHandlers<'userPanelTheme'> {
  const jsonFilter = () => [{ name: deps.translate('design.themeEditor.fileFilter'), extensions: ['json'] }]
  const listResult = (runtime: UserPanelThemeRuntime, id?: string) => ({
    ok: true as const,
    value: { themes: runtime.users.list(), ...(id ? { id } : {}) },
  })

  const mutate = (run: (runtime: UserPanelThemeRuntime) => string | undefined) => {
    const runtime = deps.themes()
    if (!runtime) return { ok: false as const, error: 'plugin_service_unavailable' as const }
    try {
      return listResult(runtime, run(runtime))
    } catch (error) {
      return failure(error)
    }
  }

  return {
    validatePanelTheme: (_context, definition, ...rest: unknown[]) => {
      const runtime = deps.themes()
      if (!runtime) return { ok: false, error: 'plugin_service_unavailable' }
      if (rest.length > 0 || !withinLimit(definition)) return { ok: false, error: 'invalid_request' }
      return { ok: true, value: runtime.validate(definition) }
    },

    listUserPanelThemes: (_context, ...rest: unknown[]) => {
      const runtime = deps.themes()
      if (!runtime) return { ok: false, error: 'plugin_service_unavailable' }
      if (rest.length > 0) return { ok: false, error: 'invalid_request' }
      return listResult(runtime)
    },

    createUserPanelTheme: (_context, name, definition, ...rest: unknown[]) => {
      if (rest.length > 0 || !isNameArgument(name) || !withinLimit(definition)) return { ok: false, error: 'invalid_request' }
      return mutate(runtime => runtime.users.create(name, definition).id)
    },

    // `name` 與定義一次原子寫入，「儲存」不會只改到一半。
    updateUserPanelTheme: (_context, id, definition, ...rest: unknown[]) => {
      const [name, ...extra] = rest
      if (extra.length > 0 || !isUserPanelThemeId(id) || (name !== undefined && !isNameArgument(name)) || !withinLimit(definition)) return { ok: false, error: 'invalid_request' }
      return mutate(runtime => runtime.users.update(id, definition, name).id)
    },

    renameUserPanelTheme: (_context, id, name, ...rest: unknown[]) => {
      if (rest.length > 0 || !isUserPanelThemeId(id) || !isNameArgument(name)) return { ok: false, error: 'invalid_request' }
      return mutate(runtime => runtime.users.rename(id, name).id)
    },

    duplicateUserPanelTheme: (_context, id, name, ...rest: unknown[]) => {
      if (rest.length > 0 || !isUserPanelThemeId(id) || !isNameArgument(name)) return { ok: false, error: 'invalid_request' }
      return mutate(runtime => runtime.users.duplicate(id, name).id)
    },

    deleteUserPanelTheme: (_context, id, ...rest: unknown[]) => {
      if (rest.length > 0 || !isUserPanelThemeId(id)) return { ok: false, error: 'invalid_request' }
      return mutate(runtime => {
        if (!runtime.users.delete(id)) throw new UserPanelThemeStoreError('not_found')
        return undefined
      })
    },

    exportUserPanelTheme: async (_context, id, ...rest: unknown[]) => {
      const runtime = deps.themes()
      if (!runtime) return { ok: false, error: 'plugin_service_unavailable' }
      if (rest.length > 0 || !isUserPanelThemeId(id)) return { ok: false, error: 'invalid_request' }
      const record = runtime.users.get(id)
      if (!record) return { ok: false, error: 'theme_not_found' }
      const picked = await deps.paths.save({
        title: deps.translate('design.themeEditor.exportDialogTitle'),
        defaultPath: exportFileName(record.name),
        filters: jsonFilter(),
      })
      if (picked.status !== 'picked') return pickFailure(picked.status, 'dialog_unavailable')
      try {
        deps.writeExportFile(picked.path, `${JSON.stringify(userPanelThemeExport(record), null, 2)}\n`)
      } catch {
        return { ok: false, error: 'write_failed' }
      }
      return listResult(runtime, id)
    },

    importUserPanelTheme: async (_context, ...rest: unknown[]) => {
      if (!deps.themes()) return { ok: false, error: 'plugin_service_unavailable' }
      if (rest.length > 0) return { ok: false, error: 'invalid_request' }
      const picked = await deps.paths.open({
        title: deps.translate('design.themeEditor.importDialogTitle'),
        filters: jsonFilter(),
        properties: ['openFile'],
      })
      if (picked.status !== 'picked') return pickFailure(picked.status, 'dialog_unavailable')
      const read = deps.readImportFile(picked.path)
      if (!read.ok) return { ok: false, error: 'theme_import_invalid' }
      const parsed = parseUserPanelThemeExport(read.value)
      if (!parsed.ok) return { ok: false, error: 'theme_import_invalid' }
      return mutate(runtime => runtime.users.create(parsed.value.name, parsed.value.definition).id)
    },
  }
}
