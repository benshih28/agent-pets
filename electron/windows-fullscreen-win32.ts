import type { TypeObject } from 'koffi'
import type { WindowsRect } from './windows-fullscreen-rule.ts'

// koffi 的 Win32 宣告；型別名稱全域唯一，整個行程只能宣告一次。

type KoffiModule = typeof import('koffi')

interface Win32Api {
  getForegroundWindow: () => unknown
  isWindowVisible: (windowHandle: unknown) => boolean
  isIconic: (windowHandle: unknown) => boolean
  getWindowThreadProcessId: (windowHandle: unknown, processId: number[]) => number
  getWindowLong: (windowHandle: unknown, index: number) => number
  monitorFromWindow: (windowHandle: unknown, flags: number) => unknown
  getMonitorInfo: (monitorHandle: unknown, info: NativeMonitorInfo) => boolean
  dwmGetWindowFrameAttribute: (
    windowHandle: unknown,
    attribute: number,
    output: WindowsRect,
    outputSize: number,
  ) => number
  dwmGetWindowCloakedAttribute: (
    windowHandle: unknown,
    attribute: number,
    output: number[],
    outputSize: number,
  ) => number
  setWinEventHook: (
    eventMin: number,
    eventMax: number,
    moduleHandle: unknown,
    callback: unknown,
    processId: number,
    threadId: number,
    flags: number,
  ) => unknown
  unhookWinEvent: (hook: unknown) => boolean
}

export interface NativeMonitorInfo {
  cbSize: number
  rcMonitor: WindowsRect
  rcWork: WindowsRect
  dwFlags: number
}

export interface Win32Binding {
  api: Win32Api
  koffi: KoffiModule
  eventCallbackPointerType: TypeObject
  rectSize: number
  monitorInfoSize: number
}

export function isNullPointer(value: unknown): boolean {
  return value === null || value === undefined || value === 0n
}

export function sameNativePointer(left: unknown, right: unknown): boolean {
  return !isNullPointer(left) && !isNullPointer(right) && left === right
}

// Electron exposes an HWND as a little-endian byte buffer while Koffi uses BigInt pointers; convert here so the
// detector never passes the address of Electron's buffer to a Win32 API.
export function nativeWindowHandleToPointer(handle: Uint8Array | null): bigint | null {
  if (!handle || handle.byteLength === 0) return null
  const length = Math.min(handle.byteLength, 8)
  let pointer = 0n
  for (let index = 0; index < length; index += 1) {
    pointer |= BigInt(handle[index] ?? 0) << BigInt(index * 8)
  }
  return pointer === 0n ? null : pointer
}

export function emptyRect(): WindowsRect {
  return { left: 0, top: 0, right: 0, bottom: 0 }
}

export function createWin32Binding(koffi: KoffiModule): Win32Binding {
  const user32 = koffi.load('user32.dll')
  const dwmapi = koffi.load('dwmapi.dll')
  const rectType = koffi.struct('AgentPetsFullscreenRect', {
    left: 'long',
    top: 'long',
    right: 'long',
    bottom: 'long',
  })
  const monitorInfoType = koffi.struct('AgentPetsFullscreenMonitorInfo', {
    cbSize: 'uint32_t',
    rcMonitor: rectType,
    rcWork: rectType,
    dwFlags: 'uint32_t',
  })
  const eventCallbackType = koffi.proto(
    'void __stdcall AgentPetsWinEventProc(void *hook, uint32_t event, void *hwnd, int32_t objectId, int32_t childId, uint32_t threadId, uint32_t time)',
  )

  // Win32 BOOL 是 4-byte int，不是 1-byte bool：宣告 int 再以 !== 0 判斷，避免讀到未定義的高位元組。
  const isWindowVisible = user32.func('int IsWindowVisible(void *hwnd)')
  const isIconic = user32.func('int IsIconic(void *hwnd)')
  const getMonitorInfo = user32.func('int GetMonitorInfoW(void *monitor, _Inout_ AgentPetsFullscreenMonitorInfo *info)')
  const unhookWinEvent = user32.func('int UnhookWinEvent(void *hook)')

  return {
    koffi,
    eventCallbackPointerType: koffi.pointer(eventCallbackType),
    rectSize: koffi.sizeof(rectType),
    monitorInfoSize: koffi.sizeof(monitorInfoType),
    api: {
      getForegroundWindow: user32.func('void *GetForegroundWindow()') as Win32Api['getForegroundWindow'],
      isWindowVisible: windowHandle => isWindowVisible(windowHandle) !== 0,
      isIconic: windowHandle => isIconic(windowHandle) !== 0,
      getWindowThreadProcessId: user32.func(
        'uint32_t GetWindowThreadProcessId(void *hwnd, _Out_ uint32_t *processId)',
      ) as Win32Api['getWindowThreadProcessId'],
      getWindowLong: user32.func(
        'long GetWindowLongW(void *hwnd, int index)',
      ) as Win32Api['getWindowLong'],
      monitorFromWindow: user32.func(
        'void *MonitorFromWindow(void *hwnd, uint32_t flags)',
      ) as Win32Api['monitorFromWindow'],
      getMonitorInfo: (monitorHandle, info) => getMonitorInfo(monitorHandle, info) !== 0,
      dwmGetWindowFrameAttribute: dwmapi.func(
        'long DwmGetWindowAttribute(void *hwnd, uint32_t attribute, _Out_ AgentPetsFullscreenRect *value, uint32_t size)',
      ) as Win32Api['dwmGetWindowFrameAttribute'],
      dwmGetWindowCloakedAttribute: dwmapi.func(
        'long DwmGetWindowAttribute(void *hwnd, uint32_t attribute, _Out_ uint32_t *value, uint32_t size)',
      ) as Win32Api['dwmGetWindowCloakedAttribute'],
      setWinEventHook: user32.func(
        'void *SetWinEventHook(uint32_t eventMin, uint32_t eventMax, void *module, AgentPetsWinEventProc *callback, uint32_t processId, uint32_t threadId, uint32_t flags)',
      ) as Win32Api['setWinEventHook'],
      unhookWinEvent: hook => unhookWinEvent(hook) !== 0,
    },
  }
}
