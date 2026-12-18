// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SharedFilePreview } from '../src/client/SharedFilePreview.tsx'
import { MaterialFileDialog } from '../src/client/MaterialFileDialog.tsx'
import { zh } from '../src/client/locales.ts'
import { makeTranslate } from '../../../test-support/client-runtime/src/translate.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('opens the authorized library PDF for a unique exact name and reports a missing upload separately', async () => {
  const fileName = '方案.docx'
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes('preview-pdf')) return new Response('pdf', { headers: { 'content-type': 'application/pdf' } })
    return Response.json({ code: 0, data: {
      items: [{ document_name: fileName, id: 'doc', published_version_no: 1 }], total: 1,
    } })
  })
  vi.stubGlobal('fetch', fetcher)
  const props = { baseId: 'base', onAccountChange: undefined, t: makeTranslate(zh), renderFactorySlot: vi.fn() }
  const view = render(<SharedFilePreview {...props} fileName={fileName} />)
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
    '/api/erp/material-library/preview-pdf?document_id=doc', expect.anything()))
  view.rerender(<SharedFilePreview {...props} fileName="其他方案.docx" />)
  await screen.findByText(zh.sharedFileMissing)
})

it('creates a document with live preview and saves its editable source', async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ code: 0, data: {} }))
  const saved = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  render(<MaterialFileDialog renderFactorySlot={vi.fn()} t={makeTranslate(zh)} close={vi.fn()} saved={saved}
    selection={{ kind: 'new', folderId: undefined, baseId: undefined }} />)

  expect(screen.getByRole('dialog', { name: '新建文档' })).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: '文件名称' }), { target: { value: '会议纪要' } })
  const source = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '正文' })
  fireEvent.change(source, { target: { value: '今日安排' } })
  source.setSelectionRange(0, source.value.length)
  fireEvent.click(screen.getByRole('button', { name: '加粗' }))
  await screen.findByText('今日安排', { selector: 'strong' })
  expect(source.value).toBe('**今日安排**')

  fireEvent.click(screen.getByRole('button', { name: '预览' }))
  expect(screen.queryByRole('textbox', { name: '正文' })).toBeNull()
  fireEvent.submit(screen.getByRole('button', { name: '保存' }).closest('[role="dialog"]')!.querySelector('form')!)
  await waitFor(() => expect(saved).toHaveBeenCalledWith({}, '会议纪要.md', false))
  const [url, init] = fetcher.mock.calls[0]!
  expect(url).toBe('/api/erp/material-library/write-markdown')
  expect(JSON.parse(init.body as string)).toEqual({ file_name: '会议纪要.md', content: '**今日安排**' })
})


it.each(['personal', 'shared', 'preview'] as const)('loads the correct view for an existing %s document', async (mode) => {
  const fetcher = vi.fn(async (_url: string) => Response.json({ code: 0, data: mode === 'shared'
    ? { content: '修订正文', source_hash_snapshot: 'hash', change_reason: '' }
    : { text: '原始正文' } }))
  vi.stubGlobal('fetch', fetcher)
  render(<MaterialFileDialog renderFactorySlot={vi.fn()} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
    selection={mode === 'shared'
      ? { kind: 'shared', id: 'file', name: '待审文档', status: '草稿', markdown: true,
        canRead: false, canEdit: true, openForEdit: true }
      : { kind: 'personal', id: 'file', name: '会议纪要.md', mediaType: 'text/markdown',
        download: vi.fn(), openForEdit: mode === 'personal' }} />)

  if (mode === 'preview') {
    await screen.findByText('原始正文')
    expect(screen.queryByRole('textbox', { name: '正文' })).toBeNull()
  } else {
    const editor = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '正文' })
    expect(editor.value).toBe(mode === 'shared' ? '修订正文' : '原始正文')
  }
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/erp/material-library/' + (mode === 'shared' ? 'edit-shared-markdown' : 'preview-file'),
  ])
})

it.each(['pdf', 'doc', 'docx', 'ppt', 'pptx'])(
  'loads the converted PDF preview slot for personal .%s files',
  async (extension) => {
    const pdf = new TextEncoder().encode('%PDF-1.7\npreview')
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(pdf, { headers: { 'content-type': 'application/pdf' } }))
    const renderFactorySlot = vi.fn((..._args: unknown[]) => null)
    vi.stubGlobal('fetch', fetcher)
    render(<MaterialFileDialog renderFactorySlot={renderFactorySlot} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
      selection={{ kind: 'personal', id: '0190f4c0-0000-7000-8000-000000000001',
        name: '资料.' + extension, mediaType: 'application/octet-stream', download: vi.fn() }} />)

    await waitFor(() => expect(renderFactorySlot).toHaveBeenCalled())
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      '/api/erp/material-library/preview-pdf?file_id=0190f4c0-0000-7000-8000-000000000001',
    )
    expect(renderFactorySlot).toHaveBeenCalledWith(
      'document.preview.pdf',
      { bytes: expect.any(Uint8Array) },
      expect.objectContaining({ fallback: expect.anything() }),
    )
  },
)

it.each([['personal', 'xls'], ['personal', 'xlsx'], ['shared', 'xlsx']] as const)(
  'loads the DSH spreadsheet preview for %s .%s files', async (kind, extension) => {
    const workbook = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
    const contentType = extension === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'application/vnd.ms-excel'
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(workbook, { headers: { 'content-type': contentType } }))
    const renderFactorySlot = vi.fn((..._args: unknown[]) => null)
    vi.stubGlobal('fetch', fetcher)
    render(<MaterialFileDialog renderFactorySlot={renderFactorySlot} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
      selection={kind === 'shared'
        ? { kind, id: '0190f4c0-0000-7000-8000-000000000001', name: '资料.' + extension,
          status: '已发布', markdown: false, canRead: true, canEdit: false }
        : { kind, id: '0190f4c0-0000-7000-8000-000000000001', name: '资料.' + extension,
          mediaType: contentType, download: vi.fn() }} />)

    await waitFor(() => expect(renderFactorySlot).toHaveBeenCalled())
    const idKey = kind === 'shared' ? 'document_id' : 'file_id'
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      `/api/erp/material-library/preview-excel?${idKey}=0190f4c0-0000-7000-8000-000000000001`,
    ])
    expect(renderFactorySlot).toHaveBeenCalledWith(
      'document.preview.excel',
      { bytes: expect.any(Uint8Array), fileName: '资料.' + extension },
      expect.objectContaining({ fallback: expect.anything() }),
    )
  })

it('renders the original published image for shared library image files', async () => {
  const docId = '0190f4c0-0000-7000-8000-000000000009'
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/shared-image-link')) {
      return Response.json({ code: 0, data: { document_id: docId, url: 'https://erp.example.com/files/product-sample.jpg' } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialFileDialog renderFactorySlot={vi.fn()} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
    selection={{
      kind: 'shared', id: docId, name: '产品外观样例.jpg',
      status: '已发布', markdown: false, canRead: true, canEdit: false,
    }} />)

  const img = await screen.findByRole<HTMLImageElement>('img', { name: '产品外观样例.jpg' })
  expect(img.src).toBe('https://erp.example.com/files/product-sample.jpg')
})

it('falls back to text chunks when a shared image has no ERP original attachment (404)', async () => {
  const docId = '0190f4c0-0000-7000-8000-000000000010'
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/shared-image-link')) {
      return Response.json({ code: 404, message: '暂无可预览的正式原件' }, { status: 404 })
    }
    if (url.endsWith('/read')) {
      return Response.json({ code: 0, data: { chunks: [{ content: '校园正门全景' }], total_chunks: 1, page_size: 8 } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialFileDialog renderFactorySlot={vi.fn()} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
    selection={{
      kind: 'shared', id: docId, name: '产品外观样例.jpg',
      status: '已发布', markdown: false, canRead: true, canEdit: false,
    }} />)

  expect(await screen.findByText('校园正门全景')).toBeTruthy()
})

it('loads the DSH PDF preview for shared Word and PDF documents via document_id', async () => {
  const docId = '0190f4c0-0000-7000-8000-000000000011'
  const pdf = new TextEncoder().encode('%PDF-1.7\nshared-word')
  const fetcher = vi.fn(async (_url: string) => new Response(pdf, { headers: { 'content-type': 'application/pdf' } }))
  const renderFactorySlot = vi.fn((..._args: unknown[]) => null)
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialFileDialog renderFactorySlot={renderFactorySlot} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
    selection={{
      kind: 'shared', id: docId, name: '作业指导书计划.docx',
      status: '已发布', markdown: false, canRead: true, canEdit: false,
    }} />)

  await waitFor(() => expect(renderFactorySlot).toHaveBeenCalled())
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    `/api/erp/material-library/preview-pdf?document_id=${docId}`,
  ])
  expect(renderFactorySlot).toHaveBeenCalledWith(
    'document.preview.pdf',
    { bytes: expect.any(Uint8Array) },
    expect.objectContaining({ fallback: expect.anything() }),
  )
})

it('falls back to text chunks when shared Word PDF preview returns 404 or 503', async () => {
  const docId = '0190f4c0-0000-7000-8000-000000000012'
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes('/preview-pdf?')) return new Response(null, { status: 503 })
    if (url.endsWith('/read')) {
      return Response.json({ code: 0, data: { chunks: [{ content: '降级文本正文' }], total_chunks: 1, page_size: 8 } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialFileDialog renderFactorySlot={vi.fn()} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
    selection={{
      kind: 'shared', id: docId, name: '作业指导书计划.docx',
      status: '已发布', markdown: false, canRead: true, canEdit: false,
    }} />)

  expect(await screen.findByText('降级文本正文')).toBeTruthy()
})
it.each([['pdf', 502, zh.libraryDownloadToView], ['xlsx', 413, zh.libraryPreviewTooLarge]] as const)(
  'keeps the original download available when a .%s preview fails',
  async (extension, status, message) => {
    vi.stubGlobal('fetch', async () => new Response(null, { status }))
    const download = vi.fn()
    const viewer = vi.fn()
    render(<MaterialFileDialog renderFactorySlot={viewer} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
      selection={{ kind: 'personal', id: 'file', name: '资料.' + extension, mediaType: 'application/octet-stream', download }} />)

    expect((await screen.findByRole('alert')).textContent).toBe(message)
    expect(viewer).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh.libraryDownload }))
    expect(download).toHaveBeenCalledOnce()
  },
)

it('aborts the pending preview when the file view unmounts', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const signal = init.signal
    if (!signal) throw new Error('Missing preview lifetime')
    started.resolve(signal)
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
    })
  })
  const { unmount } = render(<MaterialFileDialog renderFactorySlot={vi.fn()} t={makeTranslate(zh)} close={vi.fn()} saved={vi.fn()}
    selection={{ kind: 'personal', id: 'file', name: '资料.pdf', mediaType: 'application/pdf', download: vi.fn() }} />)
  const signal = await started.promise
  expect(signal.aborted).toBe(false)
  unmount()
  expect(signal.aborted).toBe(true)
})
