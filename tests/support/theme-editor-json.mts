import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

// theme-editor-i18n 由 Vite 打包時不寫 import attribute，Node 需要在這裡補成模組。
registerHooks({
  load(url, context, nextLoad) {
    if (!url.includes('/locales/themeEditor/')) return nextLoad(url, context)
    return { format: 'module', source: `export default ${readFileSync(fileURLToPath(url), 'utf8')}`, shortCircuit: true }
  },
})
