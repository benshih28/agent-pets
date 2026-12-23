import { describeError, type CrashGuardOptions } from './crash-guard.ts'
import type { NamedStep } from './lifecycle.ts'

interface StartupStepReport { name: string; ok: boolean; startMs: number; durationMs: number }

/** 依序執行啟動步驟並記下結果與耗時；只有標為 critical 的步驟失敗才中止。 */
export function createStartupRunner(log: CrashGuardOptions['log']) {
  const reports: StartupStepReport[] = []

  async function runStep({ name, run, critical }: NamedStep): Promise<void> {
    const startMs = performance.now()
    let ok = false
    try {
      await run()
      ok = true
    } catch (error) {
      const { message, stack } = describeError(error)
      log('error', `startup step "${name}" failed: ${message}`, stack)
      if (critical) throw error
    } finally {
      const durationMs = performance.now() - startMs
      performance.mark(`agent-pets:startup:${name}`)
      reports.push({ name, ok, startMs: Math.round(startMs), durationMs: Math.round(durationMs * 10) / 10 })
    }
  }

  return {
    log,
    run: async (steps: readonly NamedStep[]): Promise<void> => {
      for (const step of steps) await runStep(step)
    },
    report: (): readonly StartupStepReport[] => reports,
  }
}
