import type { AppUpdateCheckResponse, AppUpdateState } from '#shared/types/app-update.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface AppUpdateIpcDependencies {
  getState(): AppUpdateState
  setEnabled(enabled: boolean): AppUpdateState
  checkNow(): Promise<AppUpdateCheckResponse>
  openRelease(): Promise<boolean>
}

// 只允許設定面板呼叫；沒有任何 URL 參數，網址都由主程序決定。
export function createAppUpdateIpc(deps: AppUpdateIpcDependencies): IpcGroupHandlers<'appUpdate'> {
  return {
    getAppUpdateState: () => deps.getState(),

    setAppUpdateEnabled: (_context, enabled) => {
        if (typeof enabled !== 'boolean') return deps.getState()
        return deps.setEnabled(enabled)
      },

    checkAppUpdate: () => deps.checkNow(),

    openAppUpdateRelease: () => deps.openRelease(),
  }
}
