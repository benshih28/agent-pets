/** 帶穩定錯誤碼的錯誤；分類一律看 `code`，不比對訊息文字。 */
export class CodedError<Code extends string = string> extends Error {
  readonly code: Code

  constructor(code: Code, message: string = code) {
    super(message)
    this.code = code
  }
}
