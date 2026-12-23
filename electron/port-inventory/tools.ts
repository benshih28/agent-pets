import type { CaptureContext } from './types.ts'

export class PortInventoryUnavailableError extends Error {
  readonly code: 'port_inventory_unavailable'

  constructor() {
    super('Local port inventory is unavailable')
    this.name = 'PortInventoryUnavailableError'
    this.code = 'port_inventory_unavailable'
  }
}

export function unavailable(): PortInventoryUnavailableError {
  return new PortInventoryUnavailableError()
}

export async function runTool(context: CaptureContext, file: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<{ stdout: string; exitCode: number }> {
  try {
    return await context.run(file, args, env ? { env } : {})
  } catch {
    throw unavailable()
  }
}

export async function runRequired(context: CaptureContext, file: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await runTool(context, file, args, env)
  if (result.exitCode !== 0) throw unavailable()
  return result.stdout
}

export async function runOptional(context: CaptureContext, file: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    return await runRequired(context, file, args, env)
  } catch {
    return null
  }
}

export function strictParse<T>(parse: (stdout: string) => T, stdout: string): T {
  try {
    return parse(stdout)
  } catch {
    throw unavailable()
  }
}
