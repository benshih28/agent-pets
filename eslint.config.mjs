import { fileURLToPath } from 'node:url'
import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'
import vueParser from 'vue-eslint-parser'

const root = fileURLToPath(new URL('.', import.meta.url))
const vueFiles = ['src/**/*.vue']
const tsFiles = ['shared/**/*.ts', 'src/**/*.ts', 'electron/**/*.ts', 'tests/**/*.mts', 'vite.config.mts']

const typeEscapeRestrictions = [
  { selector: 'TSAsExpression > TSNeverKeyword.typeAnnotation', message: '不要用 `as never` 跳過型別檢查：測試假物件用 tests/support 的 helper，刻意的非法輸入用 `invalid<T>()`。' },
  { selector: 'TSTypeAssertion > TSNeverKeyword.typeAnnotation', message: '不要用 `<never>` 跳過型別檢查。' },
]
const backendMessage = '畫面端只由 src/backend.ts 讀取 electronAPI，其他地方用 `backend()`。'
const backendRestrictions = [
  { selector: 'MemberExpression[property.name="electronAPI"]', message: backendMessage },
  { selector: 'MemberExpression[property.value="electronAPI"]', message: backendMessage },
  { selector: 'ObjectPattern > Property[key.name="electronAPI"]', message: backendMessage },
]

export default tseslint.config(
  { ignores: ['dist/**', 'dist-electron/**', 'release/**', 'node_modules/**', 'tests/fixtures/**', 'docs/plugins/examples/**', 'public/**', '.claude/**', '.playwright-mcp/**'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },

  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/essential'],

  {
    files: [...vueFiles, ...tsFiles],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
  },
  {
    files: vueFiles,
    languageOptions: {
      parser: vueParser,
      parserOptions: { parser: tseslint.parser, extraFileExtensions: ['.vue'] },
      globals: globals.browser,
    },
  },
  { files: ['src/**/*.ts'], languageOptions: { globals: globals.browser } },
  { files: ['electron/**/*.ts', 'tests/**/*.mts', 'vite.config.mts'], languageOptions: { globals: globals.node } },
  { files: ['*.mjs', 'scripts/**/*.mjs', 'integrations/**/*.mjs'], languageOptions: { globals: globals.node } },
  { files: ['port-manager/scripts/**/*.mjs'], languageOptions: { globals: globals.node } },
  { files: ['port-manager/plugin/ui/**/*.js'], languageOptions: { globals: globals.browser } },
  { files: ['port-manager/plugin/dist/**/*.js'], languageOptions: { globals: globals.worker } },

  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_', ignoreRestSiblings: true }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      // 這些字元類別就是要比對控制字元（清除終端機跳脫序列、拒絕控制字元的輸入驗證）。
      'no-control-regex': 'off',
      // `components/ui/*` 的單字元件名是刻意命名。
      'vue/multi-word-component-names': 'off',
      // `<Transition>` 以 key 切換子節點（v-else-if 在 Transition 本身），不是子節點上的 v-if/v-show。
      'vue/require-toggle-inside-transition': 'off',
      '@typescript-eslint/no-explicit-any': 'error',
      'no-restricted-syntax': ['error', ...typeEscapeRestrictions],
    },
  },

  // `*.vue` 模組宣告檔沿用 Vue 官方範本的 `{}`／`any`。
  {
    files: ['src/env.d.ts'],
    rules: { '@typescript-eslint/no-empty-object-type': 'off', '@typescript-eslint/no-explicit-any': 'off' },
  },

  {
    files: ['src/**/*.ts', 'src/**/*.vue'],
    ignores: ['src/backend.ts'],
    rules: { 'no-restricted-syntax': ['error', ...typeEscapeRestrictions, ...backendRestrictions] },
  },

  {
    files: ['electron/**/*.ts'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: root } },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
)
