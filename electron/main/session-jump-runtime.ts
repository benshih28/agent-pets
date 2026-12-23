import * as fs from 'node:fs'
import { clipboard, shell } from 'electron'
import { activateMacBundle } from '../mac-app-activator.ts'
import { SessionJumpService } from '../session-jump.ts'
import { activateWindowsApp } from '../windows-window-activator.ts'
import type { DesktopPreferences } from '#shared/types/desktop.ts'

export function createSessionJumpService(getPreferences: () => DesktopPreferences): SessionJumpService {
  return new SessionJumpService({
    platform: process.platform,
    getPreferences,
    activateBundle: bundleId => activateMacBundle(bundleId),
    activateWindowsApp: executables => activateWindowsApp(executables),
    // Reveal only (Finder / Explorer selects the folder); never shell.openPath, which can launch apps.
    revealDirectory: directory => shell.showItemInFolder(directory),
    writeClipboard: text => clipboard.writeText(text),
    realpath: target => fs.promises.realpath(target),
    stat: target => fs.promises.stat(target),
    exists: async target => {
      try {
        await fs.promises.lstat(target)
        return true
      } catch {
        return false
      }
    },
  })
}
