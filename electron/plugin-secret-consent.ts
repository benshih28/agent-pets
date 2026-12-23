import * as path from 'node:path'
import { isReplaceableFile, readJsonOrNull, writeJsonAtomic } from './storage/json-file.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export const PLUGIN_SECRET_CONSENT_FILENAME = 'plugin-secret-consent.json'

export class PluginSecretConsentStore {
  private readonly filePath: string

  constructor(userDataDirectory: string) {
    if (!path.isAbsolute(userDataDirectory)) throw new TypeError('Plugin secret consent requires an absolute userData directory')
    this.filePath = path.join(userDataDirectory, PLUGIN_SECRET_CONSENT_FILENAME)
  }

  hasAccepted(): boolean {
    const value = readJsonOrNull(this.filePath, 1_024)
    return isRecord(value) && value.accepted === true
  }

  accept(): void {
    if (!isReplaceableFile(this.filePath)) throw Object.assign(new Error('unsafe_file'), { code: 'unsafe_file' })
    writeJsonAtomic(this.filePath, { accepted: true })
  }
}
