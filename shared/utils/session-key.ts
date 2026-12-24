/** 一個工作階段在記憶體裡的唯一識別；agent 只保證自己的 session id 不重複。 */
export function agentSessionKey({ source, sessionId }: { source: string; sessionId: string }): string {
  return `${source}:${sessionId}`
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * 一個 session 的紀錄要不要再用專案區分，依序列出可能的範圍；新紀錄用第一個。
 * UUID 本身就不會重複，換了資料夾仍是同一個 session；`main` 這類名稱可能在不同專案重用，所以保留專案。
 * 1.15.3 以前一律帶專案，已經存在的那一筆排在後面，找得到就沿用。
 */
export function sessionScopes(sessionId: string, project: string, unscoped: string): readonly string[] {
  return UUID.test(sessionId) && project !== unscoped ? [unscoped, project] : [project]
}

/** 第一個已經有紀錄的鍵；都沒有就用新格式的鍵。 */
export function storedKey(keys: readonly string[], exists: (key: string) => boolean): string {
  return keys.find(exists) ?? keys[0]!
}
