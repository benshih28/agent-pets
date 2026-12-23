/** 可安全 JSON 序列化的值：有限數字、純物件與陣列、無循環、深度與寬度有上限。 */
export function isJsonValue(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || depth > 32 || seen.has(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false
  seen.add(value)
  const values = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)
  const valid = values.length <= 50_000 && values.every(child => isJsonValue(child, depth + 1, seen))
  seen.delete(value)
  return valid
}
