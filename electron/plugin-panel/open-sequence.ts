// 面板開啟握手的序號：openToken 只能遞增，generation 讓關閉之前發出的開啟作廢。
export class PluginPanelOpenSequence {
  private lastOpenToken = 0
  private generation = 0

  canAccept(openToken: number): boolean {
    return Number.isSafeInteger(openToken) && openToken > this.lastOpenToken
  }

  accept(openToken: number): void {
    this.lastOpenToken = openToken
  }

  /** 帶舊 openToken 的關閉要求不能作廢較新的開啟。 */
  invalidate(openToken?: number): void {
    if (openToken === undefined || openToken === this.lastOpenToken) this.generation += 1
  }

  /** 回傳的函式在之後有任何作廢時回傳 false。 */
  snapshot(): () => boolean {
    const generation = this.generation
    return () => generation === this.generation
  }
}
