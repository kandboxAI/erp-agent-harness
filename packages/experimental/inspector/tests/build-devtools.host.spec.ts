import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildDevtools } from '../scripts/build-devtools.ts'

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(),
  mkdtemp: vi.fn(),
  readdir: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
}))
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }))
vi.mock('../scripts/devtools/vite.ts', () => ({ buildFrontend: vi.fn() }))

const staging = 'devtools.build-test'
const denied = Object.assign(new Error('Directory is temporarily in use'), { code: 'EPERM' })

beforeEach(() => {
  vi.mocked(mkdtemp).mockResolvedValue(staging)
  vi.mocked(readdir).mockResolvedValue([])
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

it('publishes the same completed DevTools directory after a transient Windows rename failure', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  vi.mocked(rename).mockRejectedValueOnce(denied).mockResolvedValueOnce(undefined)

  await expect(buildDevtools()).resolves.toEqual({ files: 0, bytes: 0 })

  const [first, second] = vi.mocked(rename).mock.calls
  expect(first).toEqual(second)
  expect(basename(String(first?.[1]))).toBe('devtools')
  expect(writeFile).toHaveBeenCalledTimes(1)
  expect(mkdir).toHaveBeenCalledTimes(1)
  expect(wait).toHaveBeenCalledTimes(1)
})

it.each([
  ['win32', 9],
  ['linux', 1],
] as const)('reports persistent rename failure on %s and cleans up staging', async (platform, attempts) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  vi.mocked(rename).mockRejectedValue(denied)

  await expect(buildDevtools()).rejects.toBe(denied)

  expect(rename).toHaveBeenCalledTimes(attempts)
  expect(wait).toHaveBeenCalledTimes(attempts - 1)
  expect(rm).toHaveBeenLastCalledWith(staging, expect.objectContaining({ recursive: true, force: true }))
})
