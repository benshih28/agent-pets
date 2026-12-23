import { loadKoffi } from './load-koffi.ts'
import { isExternalFullscreenWindow, type WindowsFullscreenWindowSnapshot } from './windows-fullscreen-rule.ts'
import { createWin32Binding, emptyRect, isNullPointer, sameNativePointer, type NativeMonitorInfo, type Win32Binding } from './windows-fullscreen-win32.ts'

export interface WindowsFullscreenState {
  petDisplayFullscreen: boolean
  panelDisplayFullscreen: boolean
}

export interface WindowsFullscreenTargets {
  pet: bigint | null
  panel: bigint | null
}

export interface WindowsFullscreenDetector {
  readonly available: boolean
  setTargetWindows(targets: WindowsFullscreenTargets): void
  start(): boolean
  stop(): void
  refresh(): void
}

const EMPTY_STATE: WindowsFullscreenState = {
  petDisplayFullscreen: false,
  panelDisplayFullscreen: false,
}

const MONITOR_DEFAULTTONEAREST = 2
const GWL_STYLE = -16
const DWMWA_EXTENDED_FRAME_BOUNDS = 9
const DWMWA_CLOAKED = 14
const EVENT_SYSTEM_FOREGROUND = 0x0003
const EVENT_SYSTEM_MOVESIZEEND = 0x000b
const EVENT_SYSTEM_MINIMIZESTART = 0x0016
const EVENT_SYSTEM_MINIMIZEEND = 0x0017
const EVENT_OBJECT_DESTROY = 0x8001
const EVENT_OBJECT_SHOW = 0x8002
const EVENT_OBJECT_HIDE = 0x8003
const EVENT_OBJECT_LOCATIONCHANGE = 0x800b
const OBJID_WINDOW = 0
const CHILDID_SELF = 0
const WINEVENT_OUTOFCONTEXT = 0

const NATIVE_EVENTS = [
  EVENT_SYSTEM_FOREGROUND,
  EVENT_SYSTEM_MOVESIZEEND,
  EVENT_SYSTEM_MINIMIZESTART,
  EVENT_SYSTEM_MINIMIZEEND,
  EVENT_OBJECT_DESTROY,
  EVENT_OBJECT_SHOW,
  EVENT_OBJECT_HIDE,
  EVENT_OBJECT_LOCATIONCHANGE,
]

class UnavailableWindowsFullscreenDetector implements WindowsFullscreenDetector {
  readonly available = false

  setTargetWindows(_targets: WindowsFullscreenTargets): void {}

  start(): boolean {
    return false
  }

  stop(): void {}

  refresh(): void {}
}

class NativeWindowsFullscreenDetector implements WindowsFullscreenDetector {
  private readonly binding: Win32Binding
  private readonly onStateChange: (state: WindowsFullscreenState) => void
  private nativeAvailable = true
  private running = false
  private hooks: unknown[] = []
  private callbackHandle: bigint | null = null
  private refreshHandle: ReturnType<typeof setTimeout> | null = null
  private targets: WindowsFullscreenTargets = { pet: null, panel: null }
  private lastState = EMPTY_STATE

  constructor(
    binding: Win32Binding,
    onStateChange: (state: WindowsFullscreenState) => void,
  ) {
    this.binding = binding
    this.onStateChange = onStateChange
  }

  get available(): boolean {
    return this.nativeAvailable
  }

  setTargetWindows(targets: WindowsFullscreenTargets): void {
    this.targets = {
      pet: targets.pet,
      panel: targets.panel,
    }
    if (this.running) this.queueRefresh()
  }

  start(): boolean {
    if (!this.nativeAvailable) return false
    if (this.running) return true

    try {
      const callback = this.binding.koffi.register(
        this.nativeEventCallback,
        this.binding.eventCallbackPointerType,
      )
      this.callbackHandle = callback
      for (const eventId of NATIVE_EVENTS) {
        const hook = this.binding.api.setWinEventHook(
          eventId,
          eventId,
          null,
          callback,
          0,
          0,
          WINEVENT_OUTOFCONTEXT,
        )
        if (isNullPointer(hook)) throw new Error(`SetWinEventHook failed for event ${eventId}`)
        this.hooks.push(hook)
      }
      this.running = true
      this.refresh()
      return true
    } catch (error) {
      console.error('Windows fullscreen detector failed to start', error)
      this.cleanupNativeHooks()
      this.nativeAvailable = false
      return false
    }
  }

  stop(): void {
    if (this.refreshHandle) clearTimeout(this.refreshHandle)
    this.refreshHandle = null
    this.cleanupNativeHooks()
    this.running = false
    this.lastState = EMPTY_STATE
  }

  refresh(): void {
    if (!this.running) return
    try {
      this.emitState(this.evaluate())
    } catch (error) {
      console.error('Windows fullscreen detector failed during evaluation', error)
      this.stop()
      this.nativeAvailable = false
      // A native failure must restore any windows hidden by the previous state.
      this.onStateChange(EMPTY_STATE)
    }
  }

  private readonly nativeEventCallback = (
    _hook: unknown,
    eventId: number,
    _windowHandle: unknown,
    objectId: number,
    childId: number,
    _threadId: number,
    _timestamp: number,
  ): void => {
    if (!this.running) return
    if (eventId >= 0x8000 && (objectId !== OBJID_WINDOW || childId !== CHILDID_SELF)) return
    this.queueRefresh()
  }

  private queueRefresh(): void {
    if (this.refreshHandle) return
    this.refreshHandle = setTimeout(() => {
      this.refreshHandle = null
      this.refresh()
    }, 50)
  }

  private evaluate(): WindowsFullscreenState {
    const fullscreenMonitor = this.inspectFullscreenMonitor()
    if (isNullPointer(fullscreenMonitor)) return EMPTY_STATE

    return {
      petDisplayFullscreen: this.targetIsOnMonitor(this.targets.pet, fullscreenMonitor),
      panelDisplayFullscreen: this.targetIsOnMonitor(this.targets.panel, fullscreenMonitor),
    }
  }

  private inspectFullscreenMonitor(): unknown | null {
    const windowHandle = this.binding.api.getForegroundWindow()
    if (isNullPointer(windowHandle)) return null

    const processId = [0]
    if (this.binding.api.getWindowThreadProcessId(windowHandle, processId) === 0) return null
    if (processId[0] === process.pid) return null
    if (!this.binding.api.isWindowVisible(windowHandle)
      || this.binding.api.isIconic(windowHandle)) return null

    const cloaked = [0]
    if (this.binding.api.dwmGetWindowCloakedAttribute(
      windowHandle,
      DWMWA_CLOAKED,
      cloaked,
      Uint32Array.BYTES_PER_ELEMENT,
    ) !== 0 || cloaked[0] !== 0) return null

    const monitorHandle = this.binding.api.monitorFromWindow(
      windowHandle,
      MONITOR_DEFAULTTONEAREST,
    )
    if (isNullPointer(monitorHandle)) return null

    const monitorInfo: NativeMonitorInfo = {
      cbSize: this.binding.monitorInfoSize,
      rcMonitor: emptyRect(),
      rcWork: emptyRect(),
      dwFlags: 0,
    }
    if (!this.binding.api.getMonitorInfo(monitorHandle, monitorInfo)) return null

    const frameBounds = emptyRect()
    if (this.binding.api.dwmGetWindowFrameAttribute(
      windowHandle,
      DWMWA_EXTENDED_FRAME_BOUNDS,
      frameBounds,
      this.binding.rectSize,
    ) !== 0) return null

    const snapshot: WindowsFullscreenWindowSnapshot = {
      processId: processId[0],
      ownProcessId: process.pid,
      visible: true,
      minimized: false,
      cloaked: false,
      frameBounds,
      monitorBounds: monitorInfo.rcMonitor,
      style: this.binding.api.getWindowLong(windowHandle, GWL_STYLE),
    }
    return isExternalFullscreenWindow(snapshot) ? monitorHandle : null
  }

  private targetIsOnMonitor(
    target: bigint | null,
    fullscreenMonitor: unknown,
  ): boolean {
    if (!target) return false
    const targetMonitor = this.binding.api.monitorFromWindow(target, MONITOR_DEFAULTTONEAREST)
    return sameNativePointer(targetMonitor, fullscreenMonitor)
  }

  private emitState(nextState: WindowsFullscreenState): void {
    if (nextState.petDisplayFullscreen === this.lastState.petDisplayFullscreen
      && nextState.panelDisplayFullscreen === this.lastState.panelDisplayFullscreen) return
    this.lastState = nextState
    try {
      this.onStateChange(nextState)
    } catch (error) {
      console.error('Windows fullscreen visibility update failed', error)
    }
  }

  private cleanupNativeHooks(): void {
    for (const hook of this.hooks) {
      try {
        this.binding.api.unhookWinEvent(hook)
      } catch (error) {
        console.error('Failed to remove Windows fullscreen event hook', error)
      }
    }
    this.hooks = []
    if (this.callbackHandle !== null) {
      try {
        this.binding.koffi.unregister(this.callbackHandle)
      } catch (error) {
        console.error('Failed to release Windows fullscreen callback', error)
      }
      this.callbackHandle = null
    }
  }
}

export function createWindowsFullscreenDetector(
  onStateChange: (state: WindowsFullscreenState) => void,
  platform: NodeJS.Platform = process.platform,
): WindowsFullscreenDetector {
  if (platform !== 'win32') return new UnavailableWindowsFullscreenDetector()
  try {
    const koffi = loadKoffi()
    return new NativeWindowsFullscreenDetector(createWin32Binding(koffi), onStateChange)
  } catch (error) {
    console.error('Windows fullscreen detector is unavailable', error)
    return new UnavailableWindowsFullscreenDetector()
  }
}
