/** 允許呼叫頻道的視窗；`app` 表示寵物與面板視窗都可以。 */
export type IpcSender = 'pet' | 'panel' | 'app'

type AnyFunction = (...args: never[]) => unknown
/** API 參數轉成線上參數；回傳 null 表示不送出。 */
type Encode<F extends AnyFunction, Wire extends unknown[]> = (...args: Parameters<F>) => Wire | null

export interface InvokeChannel<F extends AnyFunction = AnyFunction, Wire extends unknown[] = Parameters<F>> {
  readonly kind: 'invoke'
  readonly channel: string
  readonly sender: IpcSender
  readonly encode?: Encode<F, Wire>
}

export interface SendChannel<F extends AnyFunction = AnyFunction, Wire extends unknown[] = Parameters<F>> {
  readonly kind: 'send'
  readonly channel: string
  readonly sender: IpcSender
  readonly encode?: Encode<F, Wire>
}

export interface EventChannel<Wire extends unknown[] = never[], Api extends unknown[] = Wire> {
  readonly kind: 'event'
  readonly channel: string
  /** 線上 payload 可能來自較舊或異常的狀態，所以以 unknown 收下再決定要不要回呼。 */
  readonly dispatch?: (callback: (...args: Api) => void, ...payload: unknown[]) => void
  /** 只存在於型別：綁定主程序 emit 的 payload。 */
  readonly wire?: (...payload: Wire) => void
}

export function invoke<F extends AnyFunction>(channel: string, sender: IpcSender): InvokeChannel<F>
/** 線上參數與 API 參數不同時要寫明 Wire，handler 的參數個數才會跟著正確。 */
export function invoke<F extends AnyFunction, Wire extends unknown[]>(channel: string, sender: IpcSender, encode: Encode<F, Wire>): InvokeChannel<F, Wire>
export function invoke<F extends AnyFunction>(channel: string, sender: IpcSender, encode?: Encode<F, Parameters<F>>): InvokeChannel<F> {
  return { kind: 'invoke', channel, sender, encode }
}

export function send<F extends AnyFunction>(channel: string, sender: IpcSender): SendChannel<F>
/** 線上參數與 API 參數不同時要寫明 Wire，handler 的參數個數才會跟著正確。 */
export function send<F extends AnyFunction, Wire extends unknown[]>(channel: string, sender: IpcSender, encode: Encode<F, Wire>): SendChannel<F, Wire>
export function send<F extends AnyFunction>(channel: string, sender: IpcSender, encode?: Encode<F, Parameters<F>>): SendChannel<F> {
  return { kind: 'send', channel, sender, encode }
}

export function event<Wire extends unknown[], Api extends unknown[] = Wire>(
  channel: string,
  dispatch?: EventChannel<Wire, Api>['dispatch'],
): EventChannel<Wire, Api> {
  return { kind: 'event', channel, dispatch }
}

/** renderer 端看到的函式。 */
export type RendererMember<C> =
  C extends InvokeChannel<infer F, infer _Wire> ? (...args: Parameters<F>) => Promise<ReturnType<F>>
    : C extends SendChannel<infer F, infer _Wire> ? (...args: Parameters<F>) => void
      : C extends EventChannel<infer _Wire, infer Api> ? (callback: (...args: Api) => void) => () => void
        : never

type Unvalidated<Args extends readonly unknown[]> = { [K in keyof Args]: unknown }

/** 主程序端的 handler：參數一律 unknown，未驗證就使用會編譯失敗。 */
export type MainHandler<C, Context> =
  C extends InvokeChannel<infer F, infer Wire> ? (context: Context, ...args: Unvalidated<Wire>) => ReturnType<F> | Promise<ReturnType<F>>
    : C extends SendChannel<infer _F, infer Wire> ? (context: Context, ...args: Unvalidated<Wire>) => void
      : never
