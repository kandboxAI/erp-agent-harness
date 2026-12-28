// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SharedFilesControl, type SharedFileRow, type SharedFilesSyncState } from '../src/client/SharedFilesDialog.tsx'
import { zh } from '../src/client/locales.ts'
import { makeTranslate } from '../../../test-support/client-runtime/src/translate.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mockSyncFetch(handler: (action: string, files?: readonly string[]) => SharedFilesSyncState | Response | Promise<Response>) {
  const calls: Array<{ action: string; files?: readonly string[] }> = []
  const actions: string[] = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.endsWith('/collaboration-file-sync')) throw new Error(`Unexpected url: ${url}`)
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { action: string; files?: string[] }
    actions.push(body.action)
    calls.push({ action: body.action, ...(body.files === undefined ? {} : { files: body.files }) })
    const result = await handler(body.action, body.files)
    if (result instanceof Response) return result
    return Response.json({ code: 0, data: result })
  })
  vi.stubGlobal('fetch', fetcher)
  return { actions, calls, fetcher }
}

it('shows auto-sync, pending count, paused, and error states on the trigger button', async () => {
  mockSyncFetch(() => ({ enabled: true, rows: [] }))
  const view = render(<SharedFilesControl sessionId="s-auto" t={makeTranslate(zh)} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: /共享文件.*自动同步/ }).textContent).toContain('自动同步') })
  view.unmount()

  mockSyncFetch(() => ({
    enabled: true,
    rows: [
      { name: 'a.docx', status: '待审核', version: 1, localExists: true, size: 1024 },
      { name: 'b.docx', status: '已同步', version: 2, localExists: true, size: 2048 },
    ],
  }))
  const pendingView = render(<SharedFilesControl sessionId="s-pending" t={makeTranslate(zh)} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: /1 待处理/ })).toBeTruthy() })
  pendingView.unmount()

  mockSyncFetch(() => ({ enabled: false, rows: [] }))
  const pausedView = render(<SharedFilesControl sessionId="s-paused" t={makeTranslate(zh)} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: /已暂停/ })).toBeTruthy() })
  pausedView.unmount()

  mockSyncFetch(() => Response.json({ code: 503 }, { status: 503 }))
  render(<SharedFilesControl sessionId="s-error" t={makeTranslate(zh)} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: /连接失败/ })).toBeTruthy() })
})

it('opens files via the view button and filename click, disables missing files, and reveals local paths', async () => {
  const cwd = 'C:\\Users\\demo\\DSH\\Collaboration\\base'
  const onOpenFile = vi.fn()
  const onOpenLocalPath = vi.fn(async () => true)
  const onBaseResolved = vi.fn()
  mockSyncFetch(() => ({
    enabled: true,
    baseId: 'base-123',
    cwd,
    rows: [
      { name: '方案.docx', status: '已同步', version: 1, documentId: 'd1', localExists: true, size: 15_360 },
      { name: '已缺失.docx', status: '本地文件不存在', localExists: false },
    ],
  }))

  render(
    <SharedFilesControl
      sessionId="s1"
      t={makeTranslate(zh)}
      onOpenFile={onOpenFile}
      onOpenLocalPath={onOpenLocalPath}
      canOpenLocalPath
      onBaseResolved={onBaseResolved}
    />,
  )

  const trigger = await screen.findByRole('button', { name: /共享文件/ })
  await waitFor(() => { expect(onBaseResolved).toHaveBeenCalledWith('base-123') })
  fireEvent.click(trigger)

  const dialog = await screen.findByRole('dialog', { name: '共享文件' })
  const missingViewButton = within(dialog).getByRole<HTMLButtonElement>('button', { name: '查看 已缺失.docx' })
  expect(missingViewButton.disabled).toBe(true)
  expect(within(dialog).queryByRole('button', { name: '定位 已缺失.docx' })).toBeNull()

  fireEvent.click(within(dialog).getByRole('button', { name: '打开目录' }))
  expect(onOpenLocalPath).toHaveBeenCalledWith(cwd, 'open')

  fireEvent.click(within(dialog).getByRole('button', { name: '定位 方案.docx' }))
  expect(onOpenLocalPath).toHaveBeenCalledWith(`${cwd}\\方案.docx`, 'reveal')

  fireEvent.click(within(dialog).getByRole('button', { name: '查看 方案.docx' }))
  expect(onOpenFile).toHaveBeenCalledWith('方案.docx')
  expect(screen.queryByRole('dialog', { name: '共享文件' })).toBeNull()

  fireEvent.click(trigger)
  const reopened = await screen.findByRole('dialog', { name: '共享文件' })
  fireEvent.click(within(reopened).getByRole('button', { name: /^方案\.docx/ }))
  expect(onOpenFile).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('dialog', { name: '共享文件' })).toBeNull()
})

it('hides desktop open and reveal buttons when canOpenLocalPath is false', async () => {
  mockSyncFetch(() => ({
    enabled: true,
    cwd: '/tmp/workspace',
    rows: [{ name: 'plan.pdf', status: '已同步', version: 1, documentId: 'd1', localExists: true, size: 512 }],
  }))
  render(
    <SharedFilesControl
      sessionId="s-web"
      t={makeTranslate(zh)}
      onOpenFile={vi.fn()}
      onOpenLocalPath={vi.fn(async () => true)}
      canOpenLocalPath={false}
    />,
  )
  fireEvent.click(await screen.findByRole('button', { name: /共享文件/ }))
  const dialog = await screen.findByRole('dialog', { name: '共享文件' })
  expect(within(dialog).queryByRole('button', { name: '打开目录' })).toBeNull()
  expect(within(dialog).queryByRole('button', { name: '定位 plan.pdf' })).toBeNull()
})

it('sorts by priority, paginates 65 files at 30 per page, searches across all pages, and filters by status', async () => {
  const rows: SharedFileRow[] = []
  for (let i = 1; i <= 61; i += 1) {
    rows.push({ name: `文档-${i}.docx`, status: '已同步', version: 1, documentId: `d-${i}`, localExists: true, size: 1024 })
  }
  rows.push(
    { name: '待审-b.docx', status: '待审核', version: 2, documentId: 'd-rev', localExists: true, size: 2048 },
    { name: '冲突-a.docx', status: '版本冲突，保留双方版本', version: 3, documentId: 'd-con', localExists: true, size: 3072 },
    { name: '失败-c.docx', status: '同步失败，请检查权限、大小或文件占用', documentId: 'd-err', localExists: true, size: 4096 },
    { name: '只读-d.docx', status: '只读，保留本地修改', version: 1, documentId: 'd-ro', localExists: true, size: 512 },
  )
  mockSyncFetch(() => ({ enabled: true, cwd: '/workspace', rows }))

  render(<SharedFilesControl sessionId="s-many" t={makeTranslate(zh)} onOpenFile={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /4 待处理/ }))
  const dialog = await screen.findByRole('dialog', { name: '共享文件' })

  const itemsPage1 = within(dialog).getAllByRole('listitem')
  expect(itemsPage1).toHaveLength(30)
  expect(itemsPage1[0]?.textContent).toContain('冲突-a.docx')
  expect(itemsPage1[1]?.textContent).toContain('失败-c.docx')
  expect(itemsPage1[2]?.textContent).toContain('待审-b.docx')
  expect(itemsPage1[3]?.textContent).toContain('只读-d.docx')
  expect(itemsPage1[4]?.textContent).toContain('文档-1.docx')
  expect(itemsPage1[5]?.textContent).toContain('文档-2.docx')
  expect(within(dialog).getByText('第 1–30 项，共 65 项')).toBeTruthy()
  expect(within(dialog).queryByText(/检测到版本或同名冲突/)).toBeNull()

  fireEvent.click(within(dialog).getByRole('button', { name: '下一页' }))
  expect(within(dialog).getByText('第 31–60 项，共 65 项')).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: '下一页' }))
  expect(within(dialog).getByText('第 61–65 项，共 65 项')).toBeTruthy()
  expect(within(dialog).getAllByRole('listitem')).toHaveLength(5)

  const search = within(dialog).getByRole('searchbox', { name: '搜索文件名…' })
  fireEvent.change(search, { target: { value: '文档-59' } })
  await waitFor(() => { expect(within(dialog).getAllByRole('listitem')).toHaveLength(1) })
  expect(within(dialog).getByText('文档-59.docx')).toBeTruthy()
  expect(within(dialog).getByText('匹配 1 / 65 个文件')).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: '清除搜索' }))
  await waitFor(() => { expect(within(dialog).getAllByRole('listitem')).toHaveLength(30) })
  expect(within(dialog).getByText('第 1–30 项，共 65 项')).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('tab', { name: '待处理 (4)' }))
  expect(within(dialog).getAllByRole('listitem')).toHaveLength(4)

  fireEvent.click(within(dialog).getByRole('tab', { name: '已同步 (61)' }))
  expect(within(dialog).getAllByRole('listitem')).toHaveLength(30)

  fireEvent.change(search, { target: { value: '不存在的文件名' } })
  await waitFor(() => { expect(within(dialog).getByText('没有符合筛选条件的文件')).toBeTruthy() })
  fireEvent.click(within(dialog).getByRole('button', { name: '清除筛选' }))
  await waitFor(() => { expect(within(dialog).getAllByRole('listitem')).toHaveLength(30) })
  expect(within(dialog).getByText('第 1–30 项，共 65 项')).toBeTruthy()
})

it('omits sync guide descriptions and dispatches pause, resume, and refresh actions', async () => {
  const { actions } = mockSyncFetch((action) => {
    if (action === 'pause') return { enabled: false, rows: [] }
    return {
      enabled: true,
      rows: [{ name: '计划.docx', status: '已同步', version: 1, documentId: 'd1', localExists: true, size: 100 }],
    }
  })

  render(<SharedFilesControl sessionId="s-actions" t={makeTranslate(zh)} onOpenFile={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /共享文件/ }))
  const dialog = await screen.findByRole('dialog', { name: '共享文件' })

  expect(within(dialog).queryByRole('button', { name: '同步说明' })).toBeNull()
  expect(within(dialog).queryByText(/自动监听本地修改/)).toBeNull()
  expect(within(dialog).queryByText(/切换账号或重启后默认恢复/)).toBeNull()
  expect(within(dialog).queryByText(/本地删除不会删除云端文件/)).toBeNull()

  fireEvent.click(within(dialog).getByRole('button', { name: '立即刷新' }))
  await waitFor(() => { expect(actions).toContain('refresh') })

  fireEvent.click(within(dialog).getByRole('button', { name: '暂停同步' }))
  await waitFor(() => { expect(actions).toContain('pause') })
  expect(within(dialog).getByText('自动同步已暂停，恢复后可查看并同步共享文件。')).toBeTruthy()

  fireEvent.click(within(dialog).getAllByRole('button', { name: '恢复同步' })[0]!)
  await waitFor(() => { expect(actions).toContain('enable') })
})

it('shows local-only trigger count, banner, tab, single upload, and batch upload actions', async () => {
  let rows: SharedFileRow[] = [
    { name: '已同步.docx', status: '已同步', version: 1, documentId: 'd1', localExists: true, size: 1024 },
    { name: '航启中职.docx', status: '仅本地，未上传', localExists: true, localOnly: true, canUpload: true, size: 2048 },
    { name: '补充材料.docx', status: '仅本地，未上传', localExists: true, localOnly: true, canUpload: true, size: 4096 },
    { name: '空文件.txt', status: '仅本地，空文件不可上传', localExists: true, localOnly: true, canUpload: false, size: 0 },
  ]
  const { calls } = mockSyncFetch((action, files) => {
    if (action === 'upload' && files) {
      rows = rows.map(row => (files.includes(row.name)
        ? { name: row.name, status: '待审核', localExists: true, size: row.size }
        : row))
    }
    return { enabled: true, cwd: '/workspace', rows }
  })

  render(<SharedFilesControl sessionId="s-local" t={makeTranslate(zh)} onOpenFile={vi.fn()} />)
  const trigger = await screen.findByRole('button', { name: /3 未上传/ })
  expect(trigger.textContent).not.toContain('待处理')
  fireEvent.click(trigger)

  const dialog = await screen.findByRole('dialog', { name: '共享文件' })
  expect(within(dialog).getByText('发现 3 个本地新增文件，不会自动上传到共享知识库，确认后可一键上传。')).toBeTruthy()
  expect(within(dialog).getByRole('tab', { name: '仅本地 (3)' })).toBeTruthy()
  expect(within(dialog).getByRole('tab', { name: '待处理 (0)' })).toBeTruthy()
  expect(within(dialog).getByRole('tab', { name: '已同步 (1)' })).toBeTruthy()
  expect(within(dialog).queryByRole('button', { name: '上传 空文件.txt' })).toBeNull()
  expect(within(dialog).getByText('仅本地，空文件不可上传')).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('tab', { name: '仅本地 (3)' }))
  expect(within(dialog).getAllByRole('listitem')).toHaveLength(3)

  fireEvent.click(within(dialog).getByRole('button', { name: '上传 航启中职.docx' }))
  await waitFor(() => {
    expect(calls.some(call => call.action === 'upload' && call.files?.join(',') === '航启中职.docx')).toBe(true)
  })
  await waitFor(() => { expect(within(dialog).getByRole('tab', { name: '仅本地 (2)' })).toBeTruthy() })
  expect(within(dialog).getByRole('tab', { name: '待处理 (1)' })).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: '上传全部 (1)' }))
  await waitFor(() => {
    expect(calls.some(call => call.action === 'upload' && call.files?.join(',') === '补充材料.docx')).toBe(true)
  })
  await waitFor(() => { expect(within(dialog).getByRole('tab', { name: '仅本地 (1)' })).toBeTruthy() })
  expect(within(dialog).queryByRole('button', { name: /上传全部/ })).toBeNull()
})

it('classifies failed and conflicting local-only rows under attention while keeping retry upload', async () => {
  mockSyncFetch(() => ({
    enabled: true,
    cwd: '/workspace',
    rows: [
      { name: '无权限.docx', status: '无上传权限，请检查知识库权限', localExists: true, localOnly: true, canUpload: true, size: 1024 },
      { name: '同名冲突.docx', status: '同名或待处理版本，请手动处理', localExists: true, localOnly: true, canUpload: true, size: 2048 },
      { name: '只读文件.docx', status: '仅本地（当前会话只读）', localExists: true, localOnly: true, canUpload: false, size: 512 },
    ],
  }))

  render(<SharedFilesControl sessionId="s-local-err" t={makeTranslate(zh)} onOpenFile={vi.fn()} />)
  const trigger = await screen.findByRole('button', { name: /2 待处理/ })
  fireEvent.click(trigger)
  const dialog = await screen.findByRole('dialog', { name: '共享文件' })

  expect(within(dialog).getByRole('tab', { name: '待处理 (2)' })).toBeTruthy()
  expect(within(dialog).getByRole('tab', { name: '仅本地 (1)' })).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: '上传 无权限.docx' })).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: '上传 同名冲突.docx' })).toBeTruthy()
  expect(within(dialog).queryByRole('button', { name: '上传 只读文件.docx' })).toBeNull()
  expect(within(dialog).getByText('无上传权限，请检查知识库权限')).toBeTruthy()
  expect(within(dialog).getByText('同名或待处理版本，请手动处理')).toBeTruthy()
  expect(within(dialog).getByText('仅本地（当前会话只读）')).toBeTruthy()
})
