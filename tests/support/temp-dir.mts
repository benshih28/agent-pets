import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { TestContext } from 'node:test'

// Windows 的防毒或索引服務會短暫鎖住剛建立的檔案，rmSync 因而拋 EPERM／EBUSY；靠 Node 內建的線性退避重試吸收（最多約 1.1 秒）。
export const TEMP_TREE_REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: 20 } as const

export function removeTempTree(target: string): void {
  fs.rmSync(target, TEMP_TREE_REMOVE_OPTIONS)
}

export async function removeTempTreeAsync(target: string): Promise<void> {
  await fs.promises.rm(target, TEMP_TREE_REMOVE_OPTIONS)
}

export function tempDirectory(t: Pick<TestContext, 'after'>, prefix = 'agent-pets-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  // after hook 依註冊順序執行；在 hook 裡才註冊刪除，它就一定排在測試關閉資料庫、監聽的 hook 之後（Windows 刪不掉開著的檔案）。
  t.after(() => { t.after(() => removeTempTree(directory)) })
  return directory
}
