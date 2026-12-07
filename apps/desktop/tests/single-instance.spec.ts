import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { configurePackagedErpPaths, resolveDesktopPaths } from '../src/paths.ts'
import { claimDesktopSingleInstance, type DesktopSingleInstanceApplication } from '../src/single-instance.ts'

describe('desktop single-instance ownership', () => {
  it('quits a second process without registering lifecycle work', () => {
    const quit = vi.fn()
    const on = vi.fn()
    const application = {
      requestSingleInstanceLock: () => false,
      quit,
      on,
    } satisfies DesktopSingleInstanceApplication

    expect(claimDesktopSingleInstance(application, vi.fn())).toBe(false)
    expect(quit).toHaveBeenCalledOnce()
    expect(on).not.toHaveBeenCalled()
  })

  it('routes a later launch to the primary process', () => {
    let secondInstance: (() => void) | undefined
    const focus = vi.fn()
    const application = {
      requestSingleInstanceLock: () => true,
      quit: vi.fn(),
      on: vi.fn((_event: 'second-instance', listener: () => void) => { secondInstance = listener }),
    } satisfies DesktopSingleInstanceApplication

    expect(claimDesktopSingleInstance(application, focus)).toBe(true)
    secondInstance?.()
    expect(focus).toHaveBeenCalledOnce()
  })
})

describe('packaged ERP Desktop paths', () => {
  it('uses separate Electron and Harness data for each app ID across versions', async () => {
    const appData = await mkdtemp(join(tmpdir(), 'dsh-erp-startup-'))
    try {
      const start = (appId: string, version: string) => {
        const documents = join(appData, 'Documents')
        const application = { isPackaged: true, getPath: (name: string) => name === 'documents' ? documents : appData, setPath: vi.fn() }
        const environment: NodeJS.ProcessEnv = { DSH_HOME: join(appData, 'shared-home') }
        const logs = configurePackagedErpPaths(application, {
          dshDesktopAppId: appId, erpApiUrl: 'https://erp.example.com', version,
        }, environment)
        const root = join(appData, 'ai-native-erp', `app-${appId}`)
        const electron = join(root, 'electron')
        expect(application.setPath.mock.calls).toEqual([['userData', electron], ['sessionData', electron]])
        expect(environment.DSH_HOME).toBe(join(root, 'dsh'))
        expect(environment.DSH_DESKTOP_DEFAULT_WORKSPACE).toBe(join(documents, 'ai-native-erp', `app-${appId}`, 'default-workspace'))
        expect(environment.DSH_DESKTOP_PREVIOUS_DEFAULT_WORKSPACE).toBe(join(documents, 'deepseek-harness', 'default-workspace'))
        expect(logs).toBe(join(electron, 'logs'))
        return { ...resolveDesktopPaths(environment.DSH_HOME), workspace: environment.DSH_DESKTOP_DEFAULT_WORKSPACE }
      }
      const mes = start('org.example.mes', '1.0.0')
      const inventory = start('org.example.inventory', '1.0.0')
      expect(inventory.profile).not.toBe(mes.profile)
      expect(inventory.lock).not.toBe(mes.lock)
      expect(inventory.workspace).not.toBe(mes.workspace)
      expect(start('org.example.mes', '2.0.0')).toEqual(mes)
    } finally {
      await rm(appData, { recursive: true, force: true })
    }
  })

  it('preserves the launcher paths in development and standalone Desktop', () => {
    const application = { isPackaged: false, getPath: vi.fn(), setPath: vi.fn() }
    const environment = { DSH_HOME: 'custom-home' }
    const identity = { dshDesktopAppId: 'org.example.mes' }
    expect(configurePackagedErpPaths(application, { ...identity, erpApiUrl: 'https://erp.example.com' }, environment)).toBeUndefined()
    expect(configurePackagedErpPaths({ ...application, isPackaged: true }, identity, environment)).toBeUndefined()
    expect(application.getPath).not.toHaveBeenCalled()
    expect(application.setPath).not.toHaveBeenCalled()
    expect(environment.DSH_HOME).toBe('custom-home')
  })

  it('rejects a packaged ERP identity that cannot name an app data directory', () => {
    const application = { isPackaged: true, getPath: vi.fn(), setPath: vi.fn() }
    const environment = { DSH_HOME: 'custom-home' }
    const manifest = { dshDesktopAppId: '../shared', erpApiUrl: 'https://erp.example.com' }
    expect(() => configurePackagedErpPaths(application, manifest, environment)).toThrow(/valid dshDesktopAppId/u)
    expect(application.getPath).not.toHaveBeenCalled()
    expect(application.setPath).not.toHaveBeenCalled()
    expect(environment.DSH_HOME).toBe('custom-home')
  })
})
