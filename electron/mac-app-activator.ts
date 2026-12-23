import { execFile } from 'node:child_process'
import { isValidBundleId } from './host-app.ts'

const OPEN_TIMEOUT_MS = 5_000
const OPEN_EXECUTABLE = '/usr/bin/open'

export type ExecFileLike = (
  file: string,
  args: ReadonlyArray<string>,
  options: { timeout: number; shell: false },
  callback: (error: Error | null) => void,
) => unknown

// No Apple Event is sent, so no Automation or Accessibility permission (and no system prompt) is needed.
export function activateMacBundle(bundleId: string, run: ExecFileLike = execFile as unknown as ExecFileLike): Promise<void> {
  if (!isValidBundleId(bundleId)) return Promise.reject(new Error('invalid bundle id'))
  return new Promise((resolve, reject) => {
    run(OPEN_EXECUTABLE, ['-b', bundleId], { timeout: OPEN_TIMEOUT_MS, shell: false }, error => {
      if (error) reject(error)
      else resolve()
    })
  })
}
