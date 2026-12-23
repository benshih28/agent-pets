/** Map 與 Set 依插入順序迭代，所以超過上限時最前面的就是最舊的；要以「最近使用」淘汰就先 delete 再 set。 */
export function evictOldest(entries: Map<unknown, unknown> | Set<unknown>, limit: number): void {
  for (const key of entries.keys()) {
    if (entries.size <= limit) return
    entries.delete(key)
  }
}
