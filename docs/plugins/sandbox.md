# Sandbox and execution environment

Plugin background code runs in a restricted Web Worker created by the host. It receives a frozen `api.*` object and Host API responses. It has no Node.js, shell, `process`, Electron, environment variables, or access to another plugin's APIs or data. Plugin modules can only load from that plugin's installed package.

These Web APIs are removed or unavailable in the Worker:

- `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`: use `api.net.fetch` and declare HTTPS hosts in the manifest.
- `indexedDB`, `caches`, `BroadcastChannel`: use `api.storage` for the plugin's own JSON data.
- Nested `Worker` and `SharedWorker`: use `api.schedule.every` for background work.
- Native Worker cross-thread `postMessage`: use the supplied `api.*` methods; plugins have no message channel to each other.

Network isolation is also enforced below the API level. The Worker's host page and every plugin panel page run in sessions whose proxy points at an address that cannot be reached, with loopback included (`<-loopback>`), and WebRTC is limited to proxied transport. So even channels that never pass through request filtering, such as WebRTC STUN/TURN or WebTransport, cannot leave the machine. A proxy does not cover DNS lookups, which could carry data inside a host name (`dns-prefetch`, TURN servers, ICE candidates), so every plugin page also carries a connection allowlist that names only itself; Chromium's network process refuses the lookup. A page that uses WebRTC anyway may be closed. Plugin files are served over the `agent-pets://` scheme and `api.net.fetch` runs in a separate host session, so neither is affected.

Every Worker is created from a `data:` URL, so each one has its own opaque origin: Web Locks, OPFS and other origin-scoped storage are unavailable and cannot be shared between plugins (the Worker refuses to start if its origin is not opaque). Plugin sessions route all traffic to a loopback port owned by the host that closes every connection.

The Host proxies network traffic through Electron `net.request`. It accepts HTTPS without URL credentials and only an empty or standard 443 port. It resolves every hostname and rejects any non-public IPv4/IPv6 address. Each redirect (up to three) is a new request that repeats URL, grant, and DNS checks. Plugin requests neither send nor store cookies; use an `authorization` header and a declared secret for authenticated APIs. A plugin Worker receives a heartbeat every 10 seconds; 30 seconds without a pong terminates it and starts recovery. Three consecutive crashes disable the plugin and add a notification-center message. See [limits](limits.md) for data, size, and rate bounds.
