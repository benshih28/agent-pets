// Shows the fullest quota window as a badge while any window is at 80% or more.
export default {
  activate(api) {
    const refresh = async () => {
      try {
        const { providers } = await api.quota.get()
        const used = Math.max(0, ...providers.flatMap(provider => provider.windows.map(item => item.usedPercent)))
        await api.badge.set(used >= 80 ? { text: `${Math.round(used)}%`, tone: 'warning' } : null)
      } catch (error) {
        await api.log.info({ code: error?.code ?? 'unknown' })
      }
    }
    // Subscribe first, then read, so no change is missed in between.
    api.quota.onChange(refresh)
    void refresh()
  },
}
