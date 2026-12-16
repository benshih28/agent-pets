import { deepFreeze } from './freeze.ts'

export type LocalPortBind = 'loopback' | 'all' | 'other'
export type LocalPortVia = 'wsl' | 'container'
export type LocalPortPlatformSupport = 'stable' | 'experimental'

export interface PortInventoryEntry {
  port: number
  bind: LocalPortBind
  processName: string | null
  pid: number | null
  ownedByCurrentUser: boolean
  via: LocalPortVia | null
  startedAt: number | null
  knownService: string | null
  /** 只給宿主：該 pid 在此 port 有 IPv4 socket；只在 pid 已綁定的項目設定，不會交給插件。 */
  ipv4?: boolean
  /** 只給宿主（結束確認框）：已淨化的完整執行檔路徑；不會交給插件。 */
  executablePath?: string | null
}

export interface PortInventorySnapshot {
  entries: PortInventoryEntry[]
  truncated: boolean
  capturedAt: number
  platformSupport: LocalPortPlatformSupport
}

export interface LocalPortEntry {
  /** 不透明 token，用來指定要開啟哪個項目；對其他插件與過期後都無效。 */
  id: string
  port: number
  bind: LocalPortBind
  processName: string | null
  pid: number | null
  ownedByCurrentUser: boolean
  via: LocalPortVia | null
  startedAt: number | null
  knownService: string | null
}

export interface LocalPortSnapshot {
  entries: LocalPortEntry[]
  truncated: boolean
  capturedAt: number
  platformSupport: LocalPortPlatformSupport
}

export interface LocalPortProcessRule {
  via?: LocalPortVia
  knownService?: string
  ports?: readonly number[]
  /** 為 true 時 terminate 一律拒絕（process_protected）。 */
  protected?: true
}

export const LOCAL_PORT_PROCESS_REGISTRY: Readonly<Record<string, LocalPortProcessRule>> = deepFreeze({
  'wslrelay.exe': { via: 'wsl', protected: true },
  'wslhost.exe': { via: 'wsl', protected: true },
  'wslservice.exe': { protected: true },
  vmmem: { protected: true },
  vmmemwsl: { protected: true },
  'com.docker.backend': { via: 'container', protected: true },
  'com.docker.vpnkit': { via: 'container', protected: true },
  'docker desktop': { via: 'container', protected: true },
  orbstack: { via: 'container', protected: true },
  limactl: { via: 'container', protected: true },
  controlcenter: { knownService: 'airplay-receiver', ports: [5000, 7000], protected: true },
  rapportd: { protected: true },
  sharingd: { protected: true },
})

export const LOCAL_PORT_PROTECTED_PREFIXES: readonly string[] = deepFreeze(['qemu-system-'])

// Windows 的程序名稱帶 .exe（Docker Desktop.exe），登錄表的鍵不一定帶，所以兩邊都先去掉副檔名再比對。
function registryKey(name: string): string {
  return name.toLowerCase().replace(/\.exe$/, '')
}

const REGISTRY_LOOKUP: ReadonlyMap<string, LocalPortProcessRule> = new Map(
  Object.entries(LOCAL_PORT_PROCESS_REGISTRY).map(([name, rule]) => [registryKey(name), rule]),
)

export function localPortProcessInfo(name: string, port: number): { via: LocalPortVia | null; knownService: string | null } {
  const rule = REGISTRY_LOOKUP.get(registryKey(name))
  if (!rule) return { via: null, knownService: null }
  const serviceApplies = rule.ports === undefined || rule.ports.includes(port)
  return { via: rule.via ?? null, knownService: serviceApplies ? rule.knownService ?? null : null }
}

/** 只比對名稱：名稱被冒用只會讓程序變成不能結束，不會變成能結束，所以不需要路徑或簽章。 */
export function isProtectedProcessName(name: string): boolean {
  const key = registryKey(name)
  return REGISTRY_LOOKUP.get(key)?.protected === true || LOCAL_PORT_PROTECTED_PREFIXES.some(prefix => key.startsWith(prefix))
}
