import fs from 'node:fs'
import { loadKoffi } from '../load-koffi.ts'
import type { PidfdApi } from './types.ts'

// x64 與 arm64 的系統呼叫編號相同；其他架構不猜，直接不用。
const SYS_PIDFD_SEND_SIGNAL = 424
const SYS_PIDFD_OPEN = 434
const SUPPORTED_ARCHITECTURES: ReadonlySet<string> = new Set(['x64', 'arm64'])

function createPidfdApi(): PidfdApi | null {
  if (process.platform !== 'linux' || !SUPPORTED_ARCHITECTURES.has(process.arch)) return null
  try {
    const koffi = loadKoffi()
    // null 取目前程序已載入的符號，不必猜 libc 的檔名（glibc 與 musl 不同）。
    // glibc 的 syscall() 一律讀呼叫號加 6 個引數（x64 第 7 個在堆疊上）；少宣告會讀過 koffi 堆疊頂端而偶發 segfault。
    const syscall = koffi.load(null).func('long syscall(long number, long a, long b, long c, long d, long e, long f)')
    const call = (number: number, a: number, b: number) => {
      const result = Number(syscall(number, a, b, 0, 0, 0, 0))
      return result < 0 ? -koffi.errno() : result
    }
    return {
      open: pid => call(SYS_PIDFD_OPEN, pid, 0),
      // 第 3、4 個引數（siginfo、flags）都是 0。
      send: (fd, signal) => call(SYS_PIDFD_SEND_SIGNAL, fd, signal),
      close: fd => fs.closeSync(fd),
    }
  } catch (error) {
    console.error('Linux pidfd support failed to load', error)
    return null
  }
}

let cachedApi: PidfdApi | null | undefined

export function loadPidfdApi(): PidfdApi | null {
  if (cachedApi === undefined) cachedApi = createPidfdApi()
  return cachedApi
}
