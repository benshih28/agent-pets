// 這個函式會被序列化後在頁面的 main world 執行（contextBridge.executeInMainWorld），
// 所以必須完全自給自足：不能引用模組層級的值，也不能依賴編譯器注入的輔助函式。
export function installPluginPanelApi(rawApi: unknown, codes: readonly string[], target: object = globalThis): void {
  const known = new Set<string>(codes)
  const rethrow = (error: unknown): never => {
    const message = error !== null && typeof error === 'object' ? (error as { message?: unknown }).message : undefined
    if (typeof message === 'string' && known.has(message)) throw Object.assign(new Error(message), { code: message })
    throw error
  }
  const wrap = (value: unknown): unknown => {
    if (typeof value === 'function') {
      const fn = value as (...args: unknown[]) => unknown
      return (...args: unknown[]): unknown => {
        let result: unknown
        try { result = fn(...args) } catch (error) { return rethrow(error) }
        return result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function'
          ? (result as PromiseLike<unknown>).then(resolved => resolved, rethrow)
          : result
      }
    }
    if (value !== null && typeof value === 'object') {
      const copy: Record<string, unknown> = {}
      for (const key of Object.keys(value)) copy[key] = wrap((value as Record<string, unknown>)[key])
      return Object.freeze(copy)
    }
    return value
  }
  Object.defineProperty(target, 'agentPetsPlugin', { value: wrap(rawApi), enumerable: true })
}
