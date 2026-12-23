export default {
  async activate(api) {
    // The app remembers a dedupeKey for a while, so a second start answers `duplicate`.
    await api.feed.notify({
      title: 'Hello from a plugin',
      body: 'This bubble came from the local plugin sandbox.',
      priority: 'normal',
      ttlMs: 6000,
      dedupeKey: 'hello-feed-welcome',
    }).catch(error => {
      if (error?.code !== 'duplicate') throw error
    })
  },
}
