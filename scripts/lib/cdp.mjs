// Chrome DevTools Protocol 的最小用戶端；主程序的 --inspect 與 renderer 的 --remote-debugging-port 共用。
export const CDP_TIMEOUT_MS = 5_000

const timeoutError = message => Object.assign(new Error(message), { timedOut: true })

export async function listTargets(port, timeoutMs = CDP_TIMEOUT_MS) {
  return (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })).json()
}

export class CdpClient {
  static connect(url, timeoutMs = CDP_TIMEOUT_MS) {
    const ws = new WebSocket(url)
    return new Promise((done, reject) => {
      // 先 reject 再 close：close() 會同步觸發 error 事件，蓋掉逾時原因。
      const fail = error => { clearTimeout(timer); reject(error); ws.close() }
      const timer = setTimeout(() => fail(timeoutError(`inspector request timed out after ${timeoutMs} ms`)), timeoutMs)
      ws.addEventListener('open', () => { clearTimeout(timer); done(new CdpClient(ws)) }, { once: true })
      ws.addEventListener('error', () => fail(new Error('inspector socket error')), { once: true })
      ws.addEventListener('close', () => fail(new Error('inspector socket closed before opening')), { once: true })
    })
  }

  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.handlers = new Map()
    ws.addEventListener('message', event => {
      const data = JSON.parse(String(event.data))
      if (data.id === undefined) {
        for (const handler of this.handlers.get(data.method) ?? []) handler(data.params)
        return
      }
      const entry = this.pending.get(data.id)
      if (!entry) return
      if (data.error) entry.reject(new Error(JSON.stringify(data.error)))
      else entry.resolve(data.result)
    })
    ws.addEventListener('close', () => {
      for (const entry of [...this.pending.values()]) entry.reject(Object.assign(new Error('inspector socket closed'), { closed: true }))
    })
  }

  on(method, handler) {
    this.handlers.set(method, [...(this.handlers.get(method) ?? []), handler])
  }

  send(method, params = {}, timeoutMs = CDP_TIMEOUT_MS) {
    const id = this.nextId++
    return new Promise((done, reject) => {
      const settle = (finish, value) => {
        clearTimeout(timer)
        this.pending.delete(id)
        finish(value)
      }
      const timer = setTimeout(() => settle(reject, timeoutError(`inspector request timed out after ${timeoutMs} ms`)), timeoutMs)
      this.pending.set(id, { resolve: value => settle(done, value), reject: error => settle(reject, error) })
      // 已關閉的 socket 不會再發 close 事件，send 也只會默默丟掉訊息。
      if (this.ws.readyState !== WebSocket.OPEN) settle(reject, Object.assign(new Error('inspector socket closed'), { closed: true }))
      else this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression, timeoutMs) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (exceptionDetails) throw new Error(`evaluate failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
    return result?.value
  }

  close() { try { this.ws.close() } catch {} }
}

export async function connectTarget(port, filter, timeoutMs) {
  const target = (await listTargets(port, timeoutMs)).find(filter)
  if (!target) throw new Error('inspector target not ready')
  return CdpClient.connect(target.webSocketDebuggerUrl, timeoutMs)
}

export async function evaluateIn(port, filter, expression, timeoutMs) {
  const client = await connectTarget(port, filter, timeoutMs)
  try { return await client.evaluate(expression, timeoutMs) } finally { client.close() }
}
