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
  /** 執行檔也有其他用途時，只有標題（argv[0]）以此結尾才適用。 */
  titleSuffix?: string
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
  // Lima（colima 的底層）用常駐的 ssh 轉發，結束它會中斷所有容器；標題由 OpenSSH 寫成控制 socket 的路徑，檔名由 Lima 固定。
  ssh: { via: 'container', titleSuffix: '/ssh.sock [mux]' },
  // rootless 的 Docker 與 Podman：轉發程序屬於使用者自己，結束它會中斷其他容器的連線。
  rootlesskit: { via: 'container', protected: true },
  rootlessport: { via: 'container', protected: true },
  'docker-proxy': { via: 'container', protected: true },
  slirp4netns: { via: 'container', protected: true },
  pasta: { via: 'container', protected: true },
  'pasta.avx2': { via: 'container', protected: true },
  passt: { via: 'container', protected: true },
  'passt.avx2': { via: 'container', protected: true },
  gvproxy: { via: 'container', protected: true },
  vpnkit: { via: 'container', protected: true },
  conmon: { via: 'container', protected: true },
  containerd: { via: 'container', protected: true },
  'orbstack helper': { via: 'container', protected: true },
  'host-switch': { via: 'container', protected: true },
  // 虛擬機本身：結束它等於拔掉整台機器的電源。
  vboxheadless: { protected: true },
  virtualboxvm: { protected: true },
  'vmware-vmx': { protected: true },
  // 使用者層級的 systemd 會替還沒啟動的服務先開好連接埠。
  systemd: { protected: true },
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

export function localPortProcessInfo(name: string, port: number, title: string | null = null): { via: LocalPortVia | null; knownService: string | null } {
  const rule = REGISTRY_LOOKUP.get(registryKey(name))
  if (!rule || (rule.titleSuffix !== undefined && !title?.endsWith(rule.titleSuffix))) return { via: null, knownService: null }
  const serviceApplies = rule.ports === undefined || rule.ports.includes(port)
  return { via: rule.via ?? null, knownService: serviceApplies ? rule.knownService ?? null : null }
}

/** 只比對名稱：名稱被冒用只會讓程序變成不能結束，不會變成能結束，所以不需要路徑或簽章。 */
export function isProtectedProcessName(name: string): boolean {
  const key = registryKey(name)
  return REGISTRY_LOOKUP.get(key)?.protected === true || LOCAL_PORT_PROTECTED_PREFIXES.some(prefix => key.startsWith(prefix))
}
