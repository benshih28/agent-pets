/** e2e 腳本在啟動前設好的替身資料；正式執行時一律是 null。存在但格式不對時，呼叫端要當成失敗，不可退回連網。 */
export function e2eFixtures<Fixtures extends object>(): Partial<Fixtures> | null {
  if (!Object.hasOwn(globalThis, '__agentPetsE2E')) return null
  const value = (globalThis as { __agentPetsE2E?: unknown }).__agentPetsE2E
  return value !== null && typeof value === 'object' ? value as Partial<Fixtures> : {}
}
