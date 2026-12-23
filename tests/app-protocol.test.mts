import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createAppProtocolHandler } from '../electron/main/app-protocol.ts'
import { contentTypeFor, readRegularFileWithin, safeJoin } from '../electron/regular-file.ts'
import { tempDirectory } from './support/temp-dir.mts'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)])
const TOKEN = 'a'.repeat(32)

function setup(t: TestContext) {
  const root = tempDirectory(t, 'app-protocol-')
  for (const folder of ['app', 'custom/fox', 'preview']) mkdirSync(join(root, folder), { recursive: true })
  writeFileSync(join(root, 'secret.txt'), 'secret')
  writeFileSync(join(root, 'app/index.html'), '<html>')
  writeFileSync(join(root, 'custom/fox/spritesheet.webp'), PNG)
  writeFileSync(join(root, 'preview/spritesheet.webp'), PNG)
  const forwarded: string[] = []
  const handle = createAppProtocolHandler({
    rendererRoot: join(root, 'app'),
    customPetsRoot: () => join(root, 'custom'),
    importPreviewDirectory: token => (token === TOKEN ? join(root, 'preview') : null),
    pluginRequest: async url => { forwarded.push(`plugin:${url}`); return new Response('p') },
    themeRequest: async (url, method) => { forwarded.push(`theme:${method}:${url}`); return new Response('t') },
  })
  return { root, forwarded, get: (url: string, method = 'GET') => handle({ url, method }) }
}

test('the app route serves only regular files inside the renderer root', async t => {
  const { get } = setup(t)
  const index = await get('agent-pets://app/')
  assert.equal(index.status, 200)
  assert.equal(await index.text(), '<html>')
  assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff')
  for (const url of ['agent-pets://app/missing.js', 'agent-pets://app/%2e%2e%2fsecret.txt', 'agent-pets://app/%E0%A4%A']) {
    assert.equal((await get(url)).status, 404, url)
  }
})

test('sprites are served by content type and import previews are never cached', async t => {
  const { get, root } = setup(t)
  const custom = await get('agent-pets://custom/fox/spritesheet.webp')
  assert.equal(custom.status, 200)
  assert.equal(custom.headers.get('content-type'), 'image/png')
  assert.equal(custom.headers.get('cache-control'), null)
  const preview = await get(`agent-pets://import-preview/${TOKEN}/spritesheet`)
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('cache-control'), 'no-store')
  writeFileSync(join(root, 'custom/fox/spritesheet.webp'), 'not an image')
  for (const url of [
    'agent-pets://custom/fox/spritesheet.webp',
    'agent-pets://custom/fox/pet.json',
    `agent-pets://import-preview/${'b'.repeat(32)}/spritesheet`,
    'agent-pets://import-preview/short/spritesheet',
  ]) assert.equal((await get(url)).status, 404, url)
})

test('plugin and theme routes are forwarded, unknown hosts and methods are refused', async t => {
  const { get, forwarded } = setup(t)
  await get('agent-pets://plugin/x')
  await get('agent-pets://panel-theme/y')
  assert.deepEqual(forwarded, ['plugin:agent-pets://plugin/x', 'theme:GET:agent-pets://panel-theme/y'])
  assert.equal((await get('agent-pets://app/', 'POST')).status, 405)
  assert.equal((await get('agent-pets://other/')).status, 404)
})

test('reading within a root refuses escapes, folders, symlinks and oversized files', async t => {
  const { root } = setup(t)
  const app = join(root, 'app')
  assert.equal(String(await readRegularFileWithin(app, 'index.html', 6)), '<html>')
  assert.equal(await readRegularFileWithin(app, 'index.html', 5), null)
  assert.equal(await readRegularFileWithin(app, '../secret.txt', 100), null)
  assert.equal(await readRegularFileWithin(root, 'app', 100), null)
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'secret.txt'), join(app, 'link.txt'))
    symlinkSync(root, join(app, 'up'))
    assert.equal(await readRegularFileWithin(app, 'link.txt', 100), null)
    assert.equal(await readRegularFileWithin(app, 'up/secret.txt', 100), null)
  }
  assert.equal(safeJoin(app, '..', 'app2'), null)
  assert.equal(safeJoin(app, '..data'), join(app, '..data'))
  assert.equal(contentTypeFor('A.WOFF2'), 'font/woff2')
  assert.equal(contentTypeFor('x.bin'), 'application/octet-stream')
})
