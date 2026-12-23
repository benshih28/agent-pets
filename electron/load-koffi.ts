import { createRequire } from 'node:module'
import { join } from 'node:path'

/** 打包後是 CommonJS（有 __filename），測試直接執行原始碼時沒有；koffi 只在用到時才載入。 */
export function loadKoffi(): typeof import('koffi') {
  return createRequire(typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json'))('koffi') as typeof import('koffi')
}
