import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import test from 'node:test'

import { CdpClient } from '../scripts/lib/cdp.mjs'

async function listen(t: test.TestContext, onConnection: (socket: Socket) => void): Promise<string> {
  const sockets: Socket[] = []
  const server: Server = createServer(socket => {
    sockets.push(socket)
    socket.on('error', () => {})
    onConnection(socket)
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return `ws://127.0.0.1:${(server.address() as { port: number }).port}/`
}

function frame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value))
  assert.ok(payload.length < 126)
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
}

// 只回握手與文字訊息框；reply 收到的是「第幾個請求」，不解用戶端的遮罩內容。
const inspector = (t: test.TestContext, reply: (socket: Socket, request: number) => void) => listen(t, socket => {
  let upgraded = false
  let requests = 0
  socket.on('data', data => {
    if (upgraded) return reply(socket, ++requests)
    const key = /sec-websocket-key: (\S+)/i.exec(String(data))![1]
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    upgraded = true
  })
})

test('connecting to an inspector that never answers the handshake times out', async t => {
  const url = await listen(t, () => {})
  await assert.rejects(CdpClient.connect(url, 200), { message: 'inspector request timed out after 200 ms', timedOut: true })
})

test('evaluate returns the value and reports exceptions', async t => {
  const url = await inspector(t, (socket, id) => socket.write(frame(id === 1
    ? { id, result: { result: { value: 42 } } }
    : { id, result: { exceptionDetails: { text: 'Uncaught' } } })))
  const client = await CdpClient.connect(url)
  t.after(() => client.close())

  assert.equal(await client.evaluate('1'), 42)
  await assert.rejects(client.evaluate('2'), { message: 'evaluate failed: Uncaught' })
})

test('a request without a response times out, and one on a closed socket says so', async t => {
  const url = await inspector(t, (socket, request) => { if (request === 2) socket.destroy() })
  const client = await CdpClient.connect(url)
  t.after(() => client.close())

  await assert.rejects(client.evaluate('1', 200), { timedOut: true })
  await assert.rejects(client.evaluate('2'), { closed: true })
  await assert.rejects(client.evaluate('3'), { closed: true })
})
