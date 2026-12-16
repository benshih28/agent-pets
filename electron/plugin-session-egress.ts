import { createServer } from 'node:net'

export interface PluginNoEgressProxy {
  readonly mode: 'fixed_servers'
  readonly proxyRules: string
  readonly proxyBypassRules: '<-loopback>'
}

// WebRTC 的 STUN/TURN 與 WebTransport 不經過 webRequest：關掉非 proxy 的 UDP，再把其餘連線導向宿主自己持有的接收端；<-loopback> 取消 loopback 直連例外。
// 插件只透過 agent-pets:// 自訂協定載入檔案，這條路不走 proxy，所以不受影響。
export const PLUGIN_WEBRTC_IP_HANDLING_POLICY = 'disable_non_proxied_udp'

let sink: Promise<PluginNoEgressProxy> | null = null

// 不變量：proxy 指向的 port 由本程序持有到結束，只接受連線就立刻關掉；沒有其他程式能在同一個 port 提供 proxy 服務，與「某個固定 port 連不上」的假設無關。
export function pluginNoEgressProxy(): Promise<PluginNoEgressProxy> {
  sink ??= new Promise<PluginNoEgressProxy>((resolve, reject) => {
    const server = createServer(socket => socket.destroy())
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('no-egress sink has no port'))
      server.removeListener('error', reject)
      server.on('error', () => {})
      server.unref()
      resolve({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${address.port}`, proxyBypassRules: '<-loopback>' })
    })
  })
  sink.catch(() => { sink = null })
  return sink
}
