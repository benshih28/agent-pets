import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '')
const files = [
  '../src/components/DesktopPet.css',
  '../src/components/desktop-pet/PetStatusLine.css',
  '../src/components/desktop-pet/PetEdgePeekHandle.css',
  '../src/components/DesktopPetBubbles.css',
  '../src/components/PetAnimation.css',
]

test('pet stylesheets use design tokens instead of bare hex or rgba', () => {
  for (const file of files) {
    const css = stripComments(read(file))
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${file} has a bare hex colour`)
    assert.doesNotMatch(css, /rgba?\(/, `${file} has a bare rgb()/rgba() colour`)
  }
})

test('pet scoped styles and App scrollbars carry no bare colour either', () => {
  const app = read('../src/App.vue')
  const style = stripComments(app.slice(app.indexOf('<style>')))
  assert.doesNotMatch(style, /rgba?\(/)
  const animation = read('../src/components/PetAnimation.vue')
  assert.doesNotMatch(animation, /rgba\(/)
})

test('no pet text is smaller than the 11px token floor', () => {
  for (const file of files) {
    for (const match of stripComments(read(file)).matchAll(/font(?:-size)?:[^;]*?\b(\d+(?:\.\d+)?)px/g)) {
      const size = Number(match[1])
      if (/font:\s*\d{3}\s+\d/.test(match[0]) && size < 11) assert.fail(`${file}: ${match[0]}`)
      if (/font-size/.test(match[0]) && !/max\(|min\(|calc\(/.test(match[0])) {
        assert.ok(size >= 11, `${file}: ${match[0]} is below 11px`)
      }
    }
  }
})

test('the quota tooltip does not nest a backdrop-filter inside the glass status line', () => {
  const css = stripComments(read('../src/components/desktop-pet/PetStatusLine.css'))
  const tooltip = css.slice(css.indexOf('.quota-tooltip {'), css.indexOf('.quota-tooltip-row {'))
  assert.doesNotMatch(tooltip, /backdrop-filter/)
})

test('the pet permission bubble never grows past the reserved headroom, so the source and risk badge stay on screen', async () => {
  const { QUOTA_TOOLTIP_HEADROOM_H } = await import('#shared/utils/pet-window-size.ts')
  const { PET_WINDOW_HEADROOM_PX } = await import('../electron/pet-drag.ts')
  assert.equal(PET_WINDOW_HEADROOM_PX, QUOTA_TOOLTIP_HEADROOM_H)
  assert.match(readFileSync('electron/main/panel-geometry.ts', 'utf8'), /petHeadroom: QUOTA_TOOLTIP_HEADROOM_H,/)
  assert.match(readFileSync('shared/styles/tokens.css', 'utf8'), new RegExp(`--pet-bubble-headroom: ${QUOTA_TOOLTIP_HEADROOM_H}px;`))
  const bubble = readFileSync('src/components/permission/PermissionBubble.css', 'utf8')
  assert.match(bubble, /\.permission-request \{[^}]*max-height: calc\(var\(--pet-bubble-headroom\) - 4px\);[^}]*flex-direction: column;/)
  assert.match(bubble, /\.permission-request > \* \{\n {2}flex: none;\n\}/)
  assert.match(bubble, /\.permission-request > \.permission-request-body \{[^}]*min-height: calc\(var\(--font-sm\) \* var\(--leading-normal\) \+ var\(--space-2\)\);[^}]*overflow-y: auto;/)
})

test('in the pet permission bubble the command comes first in the only region that shrinks', () => {
  const bubble = readFileSync('src/components/permission/PermissionBubble.vue', 'utf8')
  const body = bubble.slice(bubble.indexOf('<div class="permission-request-body">'), bubble.indexOf('class="permission-request-error"'))
  assert.match(body, /^<div class="permission-request-body">\s*<PermissionDetails [^>]*\/>/)
  const hints = (text: string) => text.split('class="permission-request-hint').length - 1
  assert.ok(hints(body) > 0)
  assert.equal(hints(body), hints(bubble), 'a hint outside the scrolling body takes the room of the command')
  const details = readFileSync('src/components/permission/PermissionDetails.vue', 'utf8')
  assert.doesNotMatch(details, /line-clamp|max-height|overflow: hidden/, 'text cut off without a scrollbar can be allowed unread')
  assert.ok(details.indexOf('class="permission-details-code"') < details.indexOf('class="permission-details-summary"'))
})

test('the open permission queue replaces the request, and the request cannot be allowed behind it', () => {
  const bubble = readFileSync('src/components/permission/PermissionBubble.vue', 'utf8')
  assert.match(bubble, /<PermissionQueueOverview v-if="queueShown" :now="now" \/>\s*<template v-else>/)
  assert.match(bubble, /if \(decision === 'allow_once' && queueShown\.value\) return/)
})

test('state dots stay visible under forced colors (the shape still carries the state)', () => {
  assert.match(readFileSync('src/components/desktop-pet/PetStatusLine.css', 'utf8'), /@media \(forced-colors: active\) \{\n {2}\.line-dot \{\n {4}background: CanvasText !important;/)
  assert.match(readFileSync('src/components/StatusPanel.css', 'utf8'), /@media \(forced-colors: active\) \{\n {2}\.status-panel :deep\(\.session-status-dot\) \{\n {4}background: CanvasText;/)
})
