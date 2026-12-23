import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

/** 模擬檔案被占用或沒有權限：`matches` 符合的路徑在 `run` 期間呼叫 `name` 會失敗。 */
export async function withFsFailure<T>(
  name: 'lstatSync' | 'openSync' | 'readdirSync' | 'renameSync' | 'rmSync' | 'mkdirSync' | 'writeFileSync',
  matches: (target: string) => boolean,
  run: () => T | Promise<T>,
  code = 'EBUSY',
): Promise<T> {
  const original = fs[name] as (...args: unknown[]) => unknown
  const failing = (...args: unknown[]) => {
    if (matches(String(args[0]))) throw Object.assign(new Error(`${code}: injected`), { code })
    return original(...args)
  }
  Object.assign(fs, { [name]: failing })
  syncBuiltinESMExports()
  try {
    return await run()
  } finally {
    Object.assign(fs, { [name]: original })
    syncBuiltinESMExports()
  }
}
