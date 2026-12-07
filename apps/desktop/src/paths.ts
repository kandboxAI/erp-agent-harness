/** Filesystem ownership for the Electron-managed desktop installation. */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { App } from 'electron'

/**
 * Set up a packaged ERP application's storage and default workspace before claiming its lock.
 * @param application - Electron application before readiness or any profile access.
 * @param manifest - Parsed application manifest. The ERP API field identifies a packaged ERP app.
 * @param environment - Process environment inherited by the Desktop Host.
 * @returns The suite's log directory, or undefined for development and standalone Desktop.
 * @throws If the packaged ERP identity is invalid or its storage cannot be created or assigned.
 */
export function configurePackagedErpPaths(
  application: Pick<App, 'getPath' | 'isPackaged' | 'setPath'>, manifest: object, environment: NodeJS.ProcessEnv,
): string | undefined {
  if (!application.isPackaged || !('erpApiUrl' in manifest)) return undefined
  const appId = 'dshDesktopAppId' in manifest ? manifest.dshDesktopAppId : undefined
  if (typeof appId !== 'string' || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u.test(appId)) {
    throw new Error('desktop ERP: package requires a valid dshDesktopAppId')
  }
  const identity = `app-${appId.toLowerCase()}`
  const root = join(application.getPath('appData'), 'ai-native-erp', identity)
  const documents = application.getPath('documents')
  const userData = join(root, 'electron')
  const harnessHome = join(root, 'dsh')
  for (const directory of [userData, harnessHome]) mkdirSync(directory, { recursive: true, mode: 0o700 })
  application.setPath('userData', userData)
  application.setPath('sessionData', userData)
  environment.DSH_HOME = harnessHome
  environment.DSH_DESKTOP_DEFAULT_WORKSPACE = join(documents, 'ai-native-erp', identity, 'default-workspace')
  environment.DSH_DESKTOP_PREVIOUS_DEFAULT_WORKSPACE = join(documents, 'deepseek-harness', 'default-workspace')
  return join(userData, 'logs')
}

/** Stable desktop installation paths under the selected Harness home. */
export interface DesktopPaths {
  readonly profile: string
  readonly lock: string
}

/**
 * Resolve every Electron-owned path without changing the shared data roots.
 * @param dshHome - Harness home, including the suite-specific home for packaged ERP.
 * @returns immutable desktop path set.
 */
export function resolveDesktopPaths(dshHome: string = resolveDshHome()): DesktopPaths {
  return {
    profile: join(dshHome, 'profiles', 'desktop'),
    lock: join(dshHome, 'profiles', 'desktop', 'lock'),
  }
}
