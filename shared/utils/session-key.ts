/** 一個工作階段在記憶體裡的唯一識別；agent 只保證自己的 session id 不重複。 */
export function agentSessionKey({ source, sessionId }: { source: string; sessionId: string }): string {
  return `${source}:${sessionId}`
}
