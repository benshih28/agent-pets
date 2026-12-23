import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { FOCUSABLE_SELECTOR, nextTrapIndex } from '../src/composables/useDialogA11y.ts'

test('Tab wraps from the last control to the first, Shift+Tab the reverse', () => {
  assert.equal(nextTrapIndex(3, 2, false), 0)
  assert.equal(nextTrapIndex(3, 0, true), 2)
})

test('Tab inside the dialog is left to the browser', () => {
  assert.equal(nextTrapIndex(3, 1, false), null)
  assert.equal(nextTrapIndex(3, 1, true), null)
})

test('focus that escaped the dialog is pulled back in', () => {
  assert.equal(nextTrapIndex(3, -1, false), 0)
  assert.equal(nextTrapIndex(3, -1, true), 2)
})

test('an empty dialog has nothing to trap', () => {
  assert.equal(nextTrapIndex(0, -1, false), null)
})

test('focusable selector covers inputs, selects, links and tabindex but not disabled/-1', () => {
  for (const part of ['button:not([disabled])', 'select:not([disabled])', 'textarea:not([disabled])', 'a[href]', 'summary', '[tabindex]:not([tabindex="-1"])']) {
    assert.ok(FOCUSABLE_SELECTOR.includes(part), part)
  }
})

// 遮罩範圍：Dialog 掛到面板的專用掛載點，不受所在卡片（position: relative）或捲動區裁切。

test('the dialog host is an element of its own with no Vue children, and every dialog teleports its scrim there', () => {
  const read = (name: string) => readFileSync(new URL(`../src/components/${name}`, import.meta.url), 'utf8')
  for (const [file, scrim] of [['ui/Dialog.vue', 'scopeRef'], ['plugin-panel/PluginInstallSheet.vue', 'scrimRef']]) {
    assert.match(read(file), new RegExp(`<Teleport v-bind="teleport">\\s*<Transition name="\\w+">\\s*<div v-if="open[^"]*" ref="${scrim}"`), file)
  }
  // 掛進 Vue 會增減子節點的元素，切換頁面時 insertBefore 會拿到已移除的節點，整個面板變空白。
  const panel = read('StatusPanel.vue')
  const host = /provide\(DIALOG_HOST_KEY, (\w+)\)/.exec(panel)?.[1]
  assert.ok(host)
  assert.match(panel, new RegExp(`<div ref="${host}" class="dialog-host" />\\s*</div>\\s*</template>`))
  // 換頁只發生在這一層裡面，對話框停用的是這一層本身。
  assert.match(panel, /<div class="panel-content">[\s\S]*<\/div>\s*<slot \/>\s*<div ref="/)
  assert.match(read('StatusPanel.css'), /\.panel-content,\n\.dialog-host \{\s*display: contents;/)
})


test('Dialog keeps the header and footer outside the scrolling body', () => {
  const dialog = readFileSync(new URL('../src/components/ui/Dialog.vue', import.meta.url), 'utf8')
  const template = dialog.slice(dialog.indexOf('<template>'), dialog.indexOf('<style'))
  const head = template.indexOf('<header class="head">')
  const bodyOpen = template.indexOf('<div v-if="description || $slots.default" class="body">')
  const bodyClose = template.indexOf('</div>', template.indexOf('<slot />'))
  const footer = template.indexOf('<footer')
  assert.ok(head >= 0 && head < bodyOpen && bodyOpen < template.indexOf('<slot />') && template.indexOf('<slot />') < bodyClose && bodyClose < footer)
  assert.ok(template.indexOf('class="description"') > bodyOpen && template.indexOf('class="description"') < bodyClose)
  assert.match(dialog, /\.dialog \{[^}]*overflow: hidden;/)
  assert.match(dialog, /\.body \{[^}]*min-height: 0;[^}]*overflow-y: auto;/)
  assert.match(dialog, /\.size-full > \.body \{\s*overflow: hidden;/)
})
