const POLL_SECONDS = 30
const MAX_LISTED = 4
const MAX_NAME = 32
const BODY_LIMIT = 240
const QUIET_CODES = new Set(['rate_limited', 'port_inventory_unavailable', 'disabled'])

const codeOf = error => (error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error')
const keyOf = entry => `${entry.pid}:${entry.port}`
const label = entry => `${(entry.processName ?? 'unknown').slice(0, MAX_NAME)} :${entry.port}`

// 兩次輪詢的差集：把上一輪的 key 放進雜湊集合，目前清單逐筆查表，O(n)。
function appeared(entries, previous) {
  return entries.filter(entry => entry.ownedByCurrentUser && entry.pid !== null && !previous.has(keyOf(entry)))
}

export default {
  async activate(api) {
    let previous = null

    const poll = async () => {
      let snapshot
      try {
        snapshot = await api.ports.list()
      } catch (error) {
        if (!QUIET_CODES.has(codeOf(error))) api.log.warn(`ports.list failed: ${codeOf(error)}`)
        return
      }
      const known = previous
      previous = new Set(snapshot.entries.filter(entry => entry.pid !== null).map(keyOf))
      if (known === null) return
      const fresh = appeared(snapshot.entries, known)
      if (fresh.length === 0) return
      const shown = fresh.slice(0, MAX_LISTED).map(label).join(', ')
      const more = fresh.length > MAX_LISTED ? ` +${fresh.length - MAX_LISTED}` : ''
      try {
        await api.feed.notify({
          title: 'New local server',
          body: `${shown}${more}`.slice(0, BODY_LIMIT),
          dedupeKey: `ports-${snapshot.capturedAt}`,
        })
      } catch (error) {
        if (!QUIET_CODES.has(codeOf(error)) && codeOf(error) !== 'queue_full') api.log.warn(`feed.notify failed: ${codeOf(error)}`)
      }
    }

    api.schedule.every(POLL_SECONDS, poll)
    await poll()
  },
}
