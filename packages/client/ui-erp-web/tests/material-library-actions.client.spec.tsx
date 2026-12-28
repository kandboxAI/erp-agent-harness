// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { MaterialLibrary } from '../src/client/MaterialLibrary.tsx'
import { SharedCollaborationSection } from '../src/client/SharedCollaborationSection.tsx'
import { SharedChatParticipants } from '../src/client/SharedChatParticipants.tsx'
import { SharedChatAccess } from '../src/client/SharedChatAccess.tsx'
import { zh } from '../src/client/locales.ts'
import { makeTranslate } from '../../../test-support/client-runtime/src/translate.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function decodeMaterialRequest(init?: RequestInit): Record<string, unknown> {
  const headers = new Headers(init?.headers)
  const encoded = headers.get('x-erp-material-meta')
  if (init?.body instanceof File || encoded !== null) {
    expect(headers.get('content-type')).toBe('application/octet-stream')
    expect(init?.body).toBeInstanceOf(File)
    expect(encoded).not.toBeNull()
    const base64 = encoded!.replaceAll('-', '+').replaceAll('_', '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0))
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
    expect(decoded).not.toHaveProperty('content_base64')
    return decoded
  }
  return JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
}

it('replaces the original local chat with authorized shared history after an account switch', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { kind: 'local' } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { kind: 'shared', id: 'shared1' } }))
    .mockResolvedValueOnce(Response.json({ code: 403 }, { status: 403 }))
  vi.stubGlobal('fetch', fetcher)
  let changeAccount!: () => void
  const openShared = vi.fn()
  render(<SharedChatAccess sessionId={'local1' as never} t={makeTranslate(zh)} openShared={openShared}
    onAccountChange={(listener) => { changeAccount = listener; return () => {} }}>
    <div>原生本机聊天</div>
  </SharedChatAccess>)
  await screen.findByText('原生本机聊天')
  act(() => changeAccount())
  expect(screen.queryByText('原生本机聊天')).toBeNull()
  await waitFor(() => expect(openShared).toHaveBeenCalledWith(expect.objectContaining({ id: 'shared1' })))
  act(() => changeAccount())
  await screen.findByRole('alert')
  expect(screen.queryByText('原生本机聊天')).toBeNull()
})

it('shows the creator and other participants in the shared chat title bar', async () => {
  const fetcher = vi.fn(async () => Response.json({ participants: [
    { id: 'creator', name: '成员甲', avatarUrl: 'https://erp.example.com/member-a.png' },
    { id: 'member', name: '李同学' },
  ] }))
  vi.stubGlobal('fetch', fetcher)
  render(<SharedChatParticipants sessionId={'chat1' as never} t={makeTranslate(zh)} />)
  const group = await screen.findByRole('group', { name: '会话参与者' })
  expect(within(group).getByText('成员甲')).toBeTruthy()
  expect(group.querySelector('img')?.getAttribute('src')).toContain('/member-a.png')
  expect(within(group).getByText('李同学')).toBeTruthy()
  expect(within(group).getByText('李同')).toBeTruthy()
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('collaboration-author'),
    expect.objectContaining({ body: '{"session_id":"chat1","include_participants":true}' }))
})

it('starts a native shared chat from the library row without opening its files first', async () => {
  const id = '0190f4c0-0000-7000-8000-000000000019'
  const name = '项目共享知识库'
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/bases')) return Response.json({ code: 0, data: [{ id, knowledge_base_name: name }] })
    if (url.endsWith('/local')) return Response.json({ code: 0, data: [] })
    if (url.endsWith('/shared')) return Response.json({ code: 0, data: { folders: [], documents: { items: [], total: 0 } } })
    return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
  }))
  const useResource = vi.fn(() => ({ status: 'loading' as const, value: undefined, failure: undefined }))
  const startSharedSession = vi.fn(async (_id: string) => {})
  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()}
    startSharedSession={startSharedSession}
    t={makeTranslate(zh)} useResource={useResource} renderFactorySlot={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: '开始共享会话 · ' + name }))
  expect(startSharedSession).toHaveBeenCalledExactlyOnceWith(id)
  expect(screen.getByRole('button', { name }).getAttribute('aria-expanded')).toBe('false')
})

it('renders only knowledge libraries that have shared conversations as collapsible folders', async () => {
  const activeBaseId = '0190f4c0-0000-7000-8000-000000000008'
  const emptyBaseId = '0190f4c0-0000-7000-8000-000000000009'
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/bases')) {
      return Response.json({
        code: 0,
        data: [
          { id: activeBaseId, knowledge_base_name: '行政共享库', has_collaboration_chats: true },
          { id: emptyBaseId, knowledge_base_name: '空知识库', has_collaboration_chats: false },
        ],
      })
    }
    if (url.endsWith('/collaboration-sessions')) {
      const payload = decodeMaterialRequest(init) as { base_id?: string }
      expect(payload.base_id).toBe(activeBaseId)
      return Response.json({
        code: 0,
        data: { items: [{ id: 'chat-a', title: '查一下工单处理进度', knowledge_base_id: activeBaseId }], more: false },
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetcher)
  const openShared = vi.fn()
  const startSharedSession = vi.fn(async (_id: string) => {})
  const sessionsState = { ids: [], byId: {}, phase: 'ready' as const, projectionsBySession: {} }
  const useSessions = <T,>(selector: (state: typeof sessionsState) => T): T => selector(sessionsState)
  const props = {
    t: makeTranslate(zh),
    useSessions,
    openShared,
    startSharedSession,
  } satisfies ComponentProps<typeof SharedCollaborationSection>

  render(<SharedCollaborationSection {...props} />)
  const folder = await screen.findByRole('button', { name: '行政共享库' })
  expect(screen.queryByRole('button', { name: '空知识库' })).toBeNull()
  // Libraries with shared conversations expand by default so chats are immediately visible.
  const chatButton = await screen.findByRole('button', { name: '查一下工单处理进度' })
  fireEvent.click(chatButton)
  expect(openShared).toHaveBeenCalledWith({
    id: 'chat-a',
    title: '查一下工单处理进度',
    knowledge_base_id: activeBaseId,
    knowledge_base_name: '行政共享库',
  })

  // Clicking the folder header still collapses it on demand.
  fireEvent.click(folder)
  expect(screen.queryByRole('button', { name: '查一下工单处理进度' })).toBeNull()
  fireEvent.click(folder)
  expect(await screen.findByRole('button', { name: '查一下工单处理进度' })).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: '开始共享会话 · 行政共享库' }))
  await waitFor(() => expect(startSharedSession).toHaveBeenCalledExactlyOnceWith(activeBaseId))
})

it('falls back to filtering libraries by collaboration sessions when has_collaboration_chats is omitted', async () => {
  const activeBaseId = '0190f4c0-0000-7000-8000-000000000011'
  const emptyBaseId = '0190f4c0-0000-7000-8000-000000000012'
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/bases')) {
      return Response.json({
        code: 0,
        data: [
          { id: activeBaseId, knowledge_base_name: '流程手册库' },
          { id: emptyBaseId, knowledge_base_name: '未开聊知识库' },
        ],
      })
    }
    if (url.endsWith('/collaboration-sessions')) {
      const payload = decodeMaterialRequest(init) as { base_id?: string }
      if (payload.base_id === undefined) {
        return Response.json({
          code: 0,
          data: { items: [{ id: 'chat-1', title: '季度方案讨论', knowledge_base_name: '流程手册库' }], more: false },
        })
      }
      return Response.json({
        code: 0,
        data: { items: [{ id: 'chat-1', title: '季度方案讨论' }], more: false },
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetcher)
  const sessionsState = { ids: [], byId: {}, phase: 'ready' as const, projectionsBySession: {} }
  const useSessions = <T,>(selector: (state: typeof sessionsState) => T): T => selector(sessionsState)
  const props = {
    t: makeTranslate(zh),
    useSessions,
    openShared: vi.fn(),
    startSharedSession: vi.fn(async () => {}),
  } satisfies ComponentProps<typeof SharedCollaborationSection>

  render(<SharedCollaborationSection {...props} />)
  await screen.findByRole('button', { name: '流程手册库' })
  expect(screen.queryByRole('button', { name: '未开聊知识库' })).toBeNull()
})

it('opens the preview action in the embedded PDF viewer and returns to the list', async () => {
  const file = {
    id: '0190f4c0-0000-7000-8000-000000000001',
    file_name: '操作手册.pdf',
    saved_at: '2026-12-02T10:00:00Z',
    content_type: 'application/pdf',
  }
  const pdf = new TextEncoder().encode('%PDF-1.7\npreview')
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/bases') || url.endsWith('/local')) return Response.json({ code: 0, data: [] })
    if (url.endsWith('/mine')) return Response.json({ code: 0, data: { folders: [], files: [file], total: 1 } })
    if (url.startsWith('/api/erp/material-library/preview-pdf?')) {
      return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  const renderFactorySlot = vi.fn((..._args: unknown[]) => null)
  vi.stubGlobal('fetch', fetcher)
  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={renderFactorySlot} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  await screen.findByRole('table')
  fireEvent.click(screen.getByRole('button', { name: '预览' }))
  expect(await screen.findByRole('heading', { name: '操作手册.pdf' })).toBeTruthy()
  await waitFor(() => expect(renderFactorySlot).toHaveBeenCalledWith(
    'document.preview.pdf',
    { bytes: expect.any(Uint8Array) },
    expect.objectContaining({ fallback: expect.anything() }),
  ))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('table')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }))
  expect(await screen.findByRole('table')).toBeTruthy()
})

it('opens a personal file from its name in the embedded preview instead of a modal', async () => {
  const file = {
    id: '0190f4c0-0000-7000-8000-000000000001',
    file_name: '说明.docx',
    saved_at: '2026-12-02T10:00:00Z',
    content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  }
  const pdf = new TextEncoder().encode('%PDF-1.7\npreview')
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/bases') || url.endsWith('/local')) return Response.json({ code: 0, data: [] })
    if (url.endsWith('/mine')) return Response.json({ code: 0, data: { folders: [], files: [file], total: 1 } })
    if (url.startsWith('/api/erp/material-library/preview-pdf?')) {
      return new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  const renderFactorySlot = vi.fn((..._args: unknown[]) => null)
  vi.stubGlobal('fetch', fetcher)
  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={renderFactorySlot} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  const table = await screen.findByRole('table')
  fireEvent.click(await within(table).findByRole('button', { name: file.file_name }))

  expect(await screen.findByRole('heading', { name: file.file_name })).toBeTruthy()
  await waitFor(() => expect(renderFactorySlot).toHaveBeenCalledWith(
    'document.preview.pdf',
    { bytes: expect.any(Uint8Array) },
    expect.objectContaining({ fallback: expect.anything() }),
  ))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('table')).toBeNull()
})

it('opens editable personal Markdown files directly in the embedded editor', async () => {
  const file = {
    id: '0190f4c0-0000-7000-8000-000000000002',
    file_name: '说明.md',
    saved_at: '2026-12-02T10:00:00Z',
    content_type: 'text/markdown',
  }
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/bases') || url.endsWith('/local')) return Response.json({ code: 0, data: [] })
    if (url.endsWith('/mine')) return Response.json({ code: 0, data: { folders: [], files: [file], total: 1 } })
    if (url.endsWith('/preview-file')) return Response.json({ code: 0, data: { text: '# 可编辑正文' } })
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetcher)
  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  const table = await screen.findByRole('table')
  fireEvent.click(await within(table).findByRole('button', { name: file.file_name }))

  expect(await screen.findByRole('textbox', { name: '正文' })).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('table')).toBeNull()
})

it('deletes a personal library file from the ellipsis menu after confirmation', async () => {
  const file = {
    id: '0190f4c0-0000-7000-8000-000000000001',
    file_name: '操作手册.pdf',
    saved_at: '2026-12-02T10:00:00Z',
    content_type: 'application/pdf',
  }
  let deleted = false
  const fetcher = vi.fn(async (url: string) => {
    const action = url.split('/').at(-1)
    if (action === 'bases' || action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: {
      folders: [], files: deleted ? [] : [file], total: deleted ? 0 : 1,
    } })
    if (action === 'delete') {
      deleted = true
      return Response.json({ code: 0, data: { id: file.id, deleted: true } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetcher)
  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  const table = await screen.findByRole('table')
  await within(table).findByRole('button', { name: '操作手册.pdf' })
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
  expect(await screen.findByRole('menuitem', { name: '下载原件' })).toBeTruthy()
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除文件' }))

  expect(screen.getByRole('dialog', { name: '删除知识库文件' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '删除文件' }))

  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
    '/api/erp/material-library/delete',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ file_id: file.id }) }),
  ))
  await waitFor(() => expect(screen.queryByRole('button', { name: '操作手册.pdf' })).toBeNull())
  expect(screen.getByRole('status').textContent).toContain('已删除文件')
})

it('revises an existing shared document instead of creating a duplicate when uploading from MaterialLibrary', async () => {
  const baseId = '0190f4c0-0000-7000-8000-000000000021'
  const docId = '0190f4c0-0000-7000-8000-000000000022'
  const file = {
    id: '0190f4c0-0000-7000-8000-000000000023',
    file_name: '作业指导书计划.docx',
    saved_at: '2026-12-02T10:00:00Z',
    content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  }
  const calls: Array<{ action: string; body: Record<string, unknown> }> = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const action = url.split('/').at(-1) ?? ''
    const body = decodeMaterialRequest(init)
    calls.push({ action, body })
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [{ id: baseId, knowledge_base_name: '资料·操作手册', can_contribute: true, is_review_exempt: true }],
      })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [file], total: 1 } })
    if (action === 'shared') return Response.json({ code: 0, data: { folders: [], documents: { items: [], total: 0 } } })
    if (action === 'match-documents') {
      return Response.json({
        code: 0,
        data: {
          items: [{
            file_name: file.file_name,
            matches: [{
              document_id: docId,
              document_name: file.file_name,
              folder_id: null,
              folder_path: '',
              document_type: 'file',
              current_version_no: 1,
              version_status_code: 'published',
              publish_status_code: 'complete',
              base_source_hash_snapshot: 'a'.repeat(64),
              can_revise: true,
              conflict_reason: null,
            }],
          }],
        },
      })
    }
    if (action === 'revise') {
      return Response.json({ code: 0, data: { id: docId, document_name: file.file_name, version_status_code: 'approved', publish_status_code: 'queued' } })
    }
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  const table = await screen.findByRole('table')
  await within(table).findByRole('button', { name: file.file_name })
  fireEvent.click(within(table).getByRole('button', { name: '更多操作' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '上传到共享知识库' }))

  const dialog = await screen.findByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: '上传到共享知识库' }))

  await waitFor(() => expect(calls.some(entry => entry.action === 'revise')).toBe(true))
  expect(calls.some(entry => entry.action === 'contribute')).toBe(false)
  const reviseCall = calls.find(entry => entry.action === 'revise')
  expect(reviseCall?.body).toEqual({
    file_id: file.id,
    base_id: baseId,
    document_id: docId,
    base_source_hash_snapshot: 'a'.repeat(64),
  })
})

it('blocks duplicate upload from MaterialLibrary when a matching shared document is currently publishing', async () => {
  const baseId = '0190f4c0-0000-7000-8000-000000000031'
  const docId = '0190f4c0-0000-7000-8000-000000000032'
  const file = {
    id: '0190f4c0-0000-7000-8000-000000000033',
    file_name: '作业指导书计划.docx',
    saved_at: '2026-12-02T10:00:00Z',
    content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  }
  const calls: string[] = []
  const fetcher = vi.fn(async (url: string) => {
    const action = url.split('/').at(-1) ?? ''
    calls.push(action)
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [{ id: baseId, knowledge_base_name: '项目·资料迁移', can_contribute: true, is_review_exempt: true }],
      })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [file], total: 1 } })
    if (action === 'shared') return Response.json({ code: 0, data: { folders: [], documents: { items: [], total: 0 } } })
    if (action === 'match-documents') {
      return Response.json({
        code: 0,
        data: {
          items: [{
            file_name: file.file_name,
            matches: [{
              document_id: docId,
              document_name: file.file_name,
              folder_id: null,
              folder_path: '',
              document_type: 'file',
              current_version_no: 3,
              version_status_code: 'approved',
              publish_status_code: 'indexing',
              base_source_hash_snapshot: '',
              can_revise: false,
              conflict_reason: '上一版本正在自动发布中，请稍后刷新状态',
            }],
          }],
        },
      })
    }
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  const table = await screen.findByRole('table')
  await within(table).findByRole('button', { name: file.file_name })
  fireEvent.click(within(table).getByRole('button', { name: '更多操作' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '上传到共享知识库' }))

  const dialog = await screen.findByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: '上传到共享知识库' }))

  await waitFor(() => expect(within(dialog).getByRole('status').textContent).toContain('上一版本正在自动发布中'))
  expect(calls).not.toContain('contribute')
  expect(calls).not.toContain('revise')
})

it('shows latest updater avatar and name in shared libraries and supports deleting deletable documents', async () => {
  const baseId = '0190f4c0-0000-7000-8000-000000000041'
  const deletableId = '0190f4c0-0000-7000-8000-000000000042'
  const lockedId = '0190f4c0-0000-7000-8000-000000000043'
  let deleted = false
  const fetcher = vi.fn(async (url: string) => {
    const action = url.split('/').at(-1) ?? ''
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [{ id: baseId, knowledge_base_name: '资料·操作手册', can_contribute: true, is_review_exempt: true }],
      })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
    if (action === 'shared') {
      const items = [
        ...deleted ? [] : [{
          id: deletableId,
          document_name: '作业指导书计划.docx',
          updated_at: '2026-12-04T06:16:00Z',
          document_type: 'file',
          can_read: true,
          can_edit: false,
          version_status_code: 'approved',
          publish_status_code: 'indexing',
          latest_version_no: 3,
          published_version_no: 2,
          is_active: true,
          updated_by_name: '李倩',
          updated_by_avatar_url: 'https://erp.example.com/avatars/liqian.png',
          can_delete: true,
          delete_unavailable_reason: '',
        }],
        {
          id: lockedId,
          document_name: '管理员模板.docx',
          updated_at: '2026-12-04T05:39:42Z',
          document_type: 'file',
          can_read: true,
          can_edit: false,
          version_status_code: 'published',
          publish_status_code: 'complete',
          latest_version_no: 1,
          published_version_no: 1,
          is_active: true,
          updated_by_name: '管理员',
          updated_by_avatar_url: null,
          can_delete: false,
          delete_unavailable_reason: '文档不在你的删除范围内',
        },
      ]
      return Response.json({ code: 0, data: { folders: [], documents: { items, total: items.length } } })
    }
    if (action === 'delete-shared') {
      deleted = true
      return Response.json({ code: 0, data: { id: deletableId, deleted: true } })
    }
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '资料·操作手册' }))
  const table = await screen.findByRole('table')
  expect(within(table).getByRole('columnheader', { name: '版本' })).toBeTruthy()
  expect(within(table).getByRole('columnheader', { name: '状态' })).toBeTruthy()
  expect(within(table).getByRole('columnheader', { name: '更新人' })).toBeTruthy()
  expect(await within(table).findByText('v3')).toBeTruthy()
  expect(within(table).getByText('发布中')).toBeTruthy()
  expect(within(table).getByText('v1')).toBeTruthy()
  expect(within(table).getByText('已发布')).toBeTruthy()
  expect(within(table).getByText('李倩')).toBeTruthy()
  expect(table.querySelector('img')?.getAttribute('src')).toBe('https://erp.example.com/avatars/liqian.png')
  expect(within(table).getByText('管理员')).toBeTruthy()

  const deleteButtons = within(table).getAllByRole<HTMLButtonElement>('button', { name: '删除文件' })
  expect(deleteButtons).toHaveLength(2)
  expect(deleteButtons[0]?.disabled).toBe(false)
  expect(deleteButtons[1]?.disabled).toBe(true)
  expect(deleteButtons[1]?.title).toBe('文档不在你的删除范围内')

  fireEvent.click(deleteButtons[0]!)
  const dialog = await screen.findByRole('dialog', { name: '删除知识库文件' })
  expect(dialog.textContent).toContain('共享文档')
  fireEvent.click(within(dialog).getByRole('button', { name: '删除文件' }))

  await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
    '/api/erp/material-library/delete-shared',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ document_id: deletableId }) }),
  ))
  await waitFor(() => expect(within(table).queryByRole('button', { name: '作业指导书计划.docx' })).toBeNull())
  expect(screen.getByRole('status').textContent).toContain('已删除文件：作业指导书计划.docx')
})

it('shows version and status columns in personal knowledge library view', async () => {
  const files = [
    {
      id: '0190f4c0-0000-7000-8000-000000000051',
      file_name: '项目笔记.md',
      saved_at: '2026-12-04T06:00:00Z',
      content_type: 'text/markdown',
      version_no: 2,
      status_code: 'ready',
    },
    {
      id: '0190f4c0-0000-7000-8000-000000000052',
      file_name: '校园图.jpg',
      saved_at: '2026-12-04T06:05:00Z',
      content_type: 'image/jpeg',
      version_no: 1,
      status_code: 'indexing',
    },
  ]
  const fetcher = vi.fn(async (url: string) => {
    const action = url.split('/').at(-1) ?? ''
    if (action === 'bases' || action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files, total: 2 } })
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  const table = await screen.findByRole('table')
  expect(within(table).getByRole('columnheader', { name: '版本' })).toBeTruthy()
  expect(within(table).getByRole('columnheader', { name: '状态' })).toBeTruthy()
  expect(await within(table).findByText('v2')).toBeTruthy()
  expect(within(table).getByText('已发布')).toBeTruthy()
  expect(within(table).getByText('v1')).toBeTruthy()
  expect(within(table).getByText('发布中')).toBeTruthy()
})

it('automatically polls publishing shared documents until they become published', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const baseId = '0190f4c0-0000-7000-8000-000000000061'
    const docId = '0190f4c0-0000-7000-8000-000000000062'
    let sharedCalls = 0
    const fetcher = vi.fn(async (url: string) => {
      const action = url.split('/').at(-1) ?? ''
      if (action === 'bases') {
        return Response.json({
          code: 0,
          data: [{ id: baseId, knowledge_base_name: '资料·操作手册', can_contribute: true, is_review_exempt: true }],
        })
      }
      if (action === 'local') return Response.json({ code: 0, data: [] })
      if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
      if (action === 'shared') {
        sharedCalls += 1
        const published = sharedCalls >= 2
        return Response.json({
          code: 0,
          data: {
            folders: [],
            documents: {
              total: 1,
              items: [{
                id: docId,
                document_name: '操作流程导览.pptx',
                updated_at: '2026-12-07T04:00:00Z',
                document_type: 'file',
                can_read: true,
                can_edit: false,
                version_status_code: published ? 'published' : 'approved',
                publish_status_code: published ? 'complete' : 'indexing',
                latest_version_no: 1,
                published_version_no: published ? 1 : null,
                is_active: true,
                updated_by_name: '成员甲',
                updated_by_avatar_url: null,
              }],
            },
          },
        })
      }
      throw new Error(`Unexpected action: ${action}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
      useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: '资料·操作手册' }))
    const table = await screen.findByRole('table')
    expect(await within(table).findByText('发布中')).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100)
    })
    expect(await within(table).findByText('已发布')).toBeTruthy()
    const callsAfterPublished = sharedCalls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000)
    })
    expect(sharedCalls).toBe(callsAfterPublished)
  } finally {
    vi.useRealTimers()
  }
})

function onceDelivery<T>(item: T): () => T | undefined {
  let pending: T | undefined = item
  return () => {
    const current = pending
    pending = undefined
    return current
  }
}

it('defaults the upload destination to the owning collaboration library when opened from a shared chat delivery', async () => {
  const referenceBaseId = '0190f4c0-0000-7000-8000-000000000071'
  const otherBaseId = '0190f4c0-0000-7000-8000-000000000072'
  const sharedSessionId = 'erp-shared-0190f4c0-0000-7000-8000-000000000099'
  const targetRequests: Array<Record<string, unknown>> = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const action = url.split('/').at(-1) ?? ''
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [
          { id: otherBaseId, knowledge_base_name: '运营共享库', can_contribute: true, is_review_exempt: false },
          { id: referenceBaseId, knowledge_base_name: '资料·操作手册', can_contribute: true, is_review_exempt: true },
        ],
      })
    }
    if (action === 'collaboration-target') {
      targetRequests.push(decodeMaterialRequest(init))
      return Response.json({ code: 0, data: { baseId: referenceBaseId, baseName: '资料·操作手册' } })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
    if (action === 'shared') return Response.json({ code: 0, data: { folders: [], documents: { items: [], total: 0 } } })
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  const takeDelivery = onceDelivery({
    sessionId: 'local-exec-1',
    seq: 12,
    index: 0,
    name: '作业指导书计划.docx',
    sourceSessionId: sharedSessionId,
  })

  render(<MaterialLibrary takeDelivery={takeDelivery} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  const dialog = await screen.findByRole('dialog', { name: '存入知识库' })
  const select = within(dialog).getByRole<HTMLSelectElement>('combobox', { name: '目标知识库' })
  await waitFor(() => { expect(select.value).toBe(referenceBaseId) })
  expect(targetRequests).toEqual([{ session_id: sharedSessionId }])
})

it('keeps personal library as default when a delivery comes from a non-collaboration session or non-contributable base', async () => {
  const readonlyBaseId = '0190f4c0-0000-7000-8000-000000000073'
  const fetcher = vi.fn(async (url: string) => {
    const action = url.split('/').at(-1) ?? ''
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [
          { id: readonlyBaseId, knowledge_base_name: '资料·操作手册', can_contribute: false, is_review_exempt: true },
        ],
      })
    }
    if (action === 'collaboration-target') {
      return Response.json({ code: 0, data: { baseId: readonlyBaseId, baseName: '资料·操作手册' } })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  const takeDelivery = onceDelivery({
    sessionId: 'local-exec-2',
    seq: 8,
    index: 0,
    name: '作业方案.docx',
  })

  render(<MaterialLibrary takeDelivery={takeDelivery} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  const dialog = await screen.findByRole('dialog', { name: '存入知识库' })
  await waitFor(() => {
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/collaboration-target'))).toBe(true)
  })
  const select = within(dialog).getByRole<HTMLSelectElement>('combobox', { name: '目标知识库' })
  expect(select.value).toBe('mine')
})

it('defaults to personal library when opened from an ordinary local session even when shared bases are contributable', async () => {
  const sharedBaseId = '0190f4c0-0000-7000-8000-000000000074'
  const fetcher = vi.fn(async (url: string) => {
    const action = url.split('/').at(-1) ?? ''
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [
          { id: sharedBaseId, knowledge_base_name: '资料·操作手册', can_contribute: true, is_review_exempt: true },
        ],
      })
    }
    if (action === 'collaboration-target') {
      return Response.json({ code: 0, data: { baseId: null } })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  const takeDelivery = onceDelivery({
    sessionId: 'local-private-1',
    seq: 4,
    index: 0,
    name: '个人作业方案.docx',
    sourceSessionId: 'local-private-1',
  })

  render(<MaterialLibrary takeDelivery={takeDelivery} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  const dialog = await screen.findByRole('dialog', { name: '存入知识库' })
  await waitFor(() => {
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/collaboration-target'))).toBe(true)
  })
  const select = within(dialog).getByRole<HTMLSelectElement>('combobox', { name: '目标知识库' })
  expect(select.value).toBe('mine')
})

it('adds local deliveries, personal files, and readable shared documents to chat with status guards', async () => {
  const baseId = '0190f4c0-0000-7000-8000-000000000060'
  const sharedPublishedId = '0190f4c0-0000-7000-8000-000000000061'
  const sharedDraftId = '0190f4c0-0000-7000-8000-000000000062'
  const personalReadyId = '0190f4c0-0000-7000-8000-000000000063'
  const personalIndexingId = '0190f4c0-0000-7000-8000-000000000064'
  const deliveryA = { sessionId: 's1', seq: 3, index: 0, name: '检查清单.xlsx', time: 1700000000000, sessionTitle: '迎检材料撰写' }
  const deliveryB = { sessionId: 's1', seq: 3, index: 1, name: '队伍情况.docx', time: 1700000001000, sessionTitle: '迎检材料撰写' }

  const fetcher = vi.fn(async (url: string) => {
    const action = url.split('/').at(-1) ?? ''
    if (action === 'bases') return Response.json({ code: 0, data: [{ id: baseId, knowledge_base_name: '运营制度', can_contribute: true, is_review_exempt: true }] })
    if (action === 'local') return Response.json({ code: 0, data: [deliveryA, deliveryB] })
    if (action === 'mine') {
      return Response.json({
        code: 0,
        data: {
          folders: [],
          total: 2,
          files: [
            { id: personalReadyId, file_name: '项目总结.md', saved_at: '2026-12-04T06:00:00Z', content_type: 'text/markdown', version_no: 1, status_code: 'ready' },
            { id: personalIndexingId, file_name: '解析中.pdf', saved_at: '2026-12-04T06:05:00Z', content_type: 'application/pdf', version_no: 1, status_code: 'indexing' },
          ],
        },
      })
    }
    if (action === 'shared') {
      return Response.json({
        code: 0,
        data: {
          folders: [],
          documents: {
            total: 2,
            items: [
              { id: sharedPublishedId, document_name: '考核办法.docx', can_read: true, published_version_no: 1, version_status_code: 'published', is_active: true },
              { id: sharedDraftId, document_name: '草稿方案.md', can_read: false, published_version_no: null, version_status_code: 'draft', is_active: true },
            ],
          },
        },
      })
    }
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  const addToChat = vi.fn(async () => {})
  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} addToChat={addToChat}
    t={makeTranslate(zh)} useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  // 本地产物：单行添加 + 批量勾选添加
  fireEvent.click(await screen.findByRole('button', { name: '本地产物' }))
  const localTable = await screen.findByRole('table')
  const localAddButtons = within(localTable).getAllByRole<HTMLButtonElement>('button', { name: '添加到对话' })
  expect(localAddButtons).toHaveLength(2)
  fireEvent.click(localAddButtons[0]!)
  await waitFor(() => expect(addToChat).toHaveBeenCalledWith([{ kind: 'local', delivery: deliveryA, name: '检查清单.xlsx' }]))

  fireEvent.click(within(localTable).getByRole('checkbox', { name: '选择 检查清单.xlsx' }))
  fireEvent.click(within(localTable).getByRole('checkbox', { name: '选择 队伍情况.docx' }))
  fireEvent.click(screen.getByRole('button', { name: '添加所选到对话' }))
  await waitFor(() => expect(addToChat).toHaveBeenLastCalledWith([
    { kind: 'local', delivery: deliveryA, name: '检查清单.xlsx' },
    { kind: 'local', delivery: deliveryB, name: '队伍情况.docx' },
  ]))
  await waitFor(() => expect(screen.queryByRole('button', { name: '添加所选到对话' })).toBeNull())

  // 我的知识库：ready 可添加，indexing 禁用
  fireEvent.click(screen.getByRole('button', { name: '我的知识库' }))
  const mineTable = await screen.findByRole('table')
  await within(mineTable).findByText('项目总结.md')
  const mineAddButtons = within(mineTable).getAllByRole<HTMLButtonElement>('button', { name: '添加到对话' })
  expect(mineAddButtons).toHaveLength(2)
  expect(mineAddButtons[0]?.disabled).toBe(false)
  expect(mineAddButtons[1]?.disabled).toBe(true)
  fireEvent.click(mineAddButtons[0]!)
  await waitFor(() => expect(addToChat).toHaveBeenLastCalledWith([{ kind: 'personal', id: personalReadyId, name: '项目总结.md' }]))

  // 共享知识库：已发布可读可添加，草稿禁用
  fireEvent.click(screen.getByRole('button', { name: '运营制度' }))
  const sharedTable = await screen.findByRole('table')
  await within(sharedTable).findByText('考核办法.docx')
  const sharedAddButtons = within(sharedTable).getAllByRole<HTMLButtonElement>('button', { name: '添加到对话' })
  expect(sharedAddButtons).toHaveLength(2)
  expect(sharedAddButtons[0]?.disabled).toBe(false)
  expect(sharedAddButtons[1]?.disabled).toBe(true)
  fireEvent.click(sharedAddButtons[0]!)
  await waitFor(() => expect(addToChat).toHaveBeenLastCalledWith([{ kind: 'shared', baseId, id: sharedPublishedId, name: '考核办法.docx' }]))
})

it('detects duplicate personal files on import and supports overwriting or saving as new', async () => {
  const existingId = '0190f4c0-0000-7000-8000-000000000081'
  const calls: Array<{ action: string; body: Record<string, unknown> }> = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const action = url.split('/').at(-1) ?? ''
    const body = decodeMaterialRequest(init)
    calls.push({ action, body })
    if (action === 'bases' || action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') {
      return Response.json({
        code: 0,
        data: {
          folders: [],
          total: 1,
          files: [{ id: existingId, file_name: '作业方案.docx', saved_at: '2026-12-07T08:00:00Z', content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', version_no: 2, status_code: 'ready' }],
        },
      })
    }
    if (action === 'match-personal') {
      return Response.json({
        code: 0,
        data: {
          items: [{
            file_name: '作业方案.docx',
            matches: [{
              file_id: existingId,
              file_name: '作业方案.docx',
              folder_id: null,
              folder_path: '',
              current_version_no: 2,
              status_code: 'ready',
              can_replace: true,
              conflict_reason: null,
            }],
          }],
        },
      })
    }
    if (action === 'replace-personal') {
      return Response.json({ code: 0, data: { id: '0190f4c0-0000-7000-8000-000000000082', file_name: '作业方案.docx', version_no: 3, status_code: 'indexing' } })
    }
    if (action === 'save') {
      return Response.json({ code: 0, data: { id: '0190f4c0-0000-7000-8000-000000000083', file_name: '作业方案.docx', version_no: 1, status_code: 'indexing' } })
    }
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  await screen.findByRole('table')

  const importInput = screen.getByLabelText('导入文件')
  const file = new File(['v3-content'], '作业方案.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
  fireEvent.change(importInput, { target: { files: [file] } })

  const dialog = await screen.findByRole('dialog', { name: '存入知识库' })
  const modeSelect = await within(dialog).findByRole<HTMLSelectElement>('combobox', { name: '上传方式' })
  expect(modeSelect.value).toBe(existingId)
  expect(within(modeSelect).getByRole('option', { name: '更新为 v3' })).toBeTruthy()
  expect(within(modeSelect).getByRole('option', { name: '另存为新文件' })).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: '保存到我的知识库' }))
  await waitFor(() => expect(calls.some(entry => entry.action === 'replace-personal')).toBe(true))
  expect(calls.some(entry => entry.action === 'save')).toBe(false)
  const replaceCall = calls.find(entry => entry.action === 'replace-personal')
  expect(replaceCall?.body).toMatchObject({ target_file_id: existingId, file_name: '作业方案.docx' })

  // 再次导入并手动切换为“另存为新文件”，走 save 而不覆盖。
  fireEvent.change(screen.getByLabelText('导入文件'), { target: { files: [file] } })
  const secondDialog = await screen.findByRole('dialog', { name: '存入知识库' })
  const secondMode = await within(secondDialog).findByRole<HTMLSelectElement>('combobox', { name: '上传方式' })
  fireEvent.change(secondMode, { target: { value: 'create' } })
  fireEvent.click(within(secondDialog).getByRole('button', { name: '保存到我的知识库' }))
  await waitFor(() => expect(calls.some(entry => entry.action === 'save')).toBe(true))
})

it('overwrites personal and shared rows directly via the inline overwrite dialog', async () => {
  const baseId = '0190f4c0-0000-7000-8000-000000000091'
  const personalReadyId = '0190f4c0-0000-7000-8000-000000000092'
  const personalIndexingId = '0190f4c0-0000-7000-8000-000000000093'
  const sharedRevisableId = '0190f4c0-0000-7000-8000-000000000094'
  const sharedBlockedId = '0190f4c0-0000-7000-8000-000000000095'
  const hash = 'f'.repeat(64)
  const calls: Array<{ action: string; body: Record<string, unknown> }> = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const action = url.split('/').at(-1) ?? ''
    const body = decodeMaterialRequest(init)
    calls.push({ action, body })
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [{ id: baseId, knowledge_base_name: '资料·操作手册', can_contribute: true, is_review_exempt: true }],
      })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') {
      return Response.json({
        code: 0,
        data: {
          folders: [],
          total: 2,
          files: [
            { id: personalReadyId, file_name: '个人作业方案.docx', saved_at: '2026-12-07T08:00:00Z', content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', version_no: 1, status_code: 'ready' },
            { id: personalIndexingId, file_name: '解析中.pdf', saved_at: '2026-12-07T08:05:00Z', content_type: 'application/pdf', version_no: 1, status_code: 'indexing' },
          ],
        },
      })
    }
    if (action === 'shared') {
      return Response.json({
        code: 0,
        data: {
          folders: [],
          documents: {
            total: 2,
            items: [
              {
                id: sharedRevisableId,
                document_name: '作业指导书.docx',
                updated_at: '2026-12-07T08:00:00Z',
                document_type: 'file',
                can_read: true,
                can_edit: false,
                can_replace: true,
                replace_unavailable_reason: '',
                base_source_hash_snapshot: hash,
                version_status_code: 'published',
                publish_status_code: 'complete',
                latest_version_no: 2,
                published_version_no: 2,
                is_active: true,
              },
              {
                id: sharedBlockedId,
                document_name: '审核中方案.docx',
                updated_at: '2026-12-07T08:05:00Z',
                document_type: 'file',
                can_read: true,
                can_edit: false,
                can_replace: false,
                replace_unavailable_reason: '上一版本正在审核中，请等待审核完成或撤回',
                base_source_hash_snapshot: '',
                version_status_code: 'review',
                publish_status_code: 'idle',
                latest_version_no: 1,
                published_version_no: null,
                is_active: true,
              },
            ],
          },
        },
      })
    }
    if (action === 'replace-personal') {
      return Response.json({ code: 0, data: { id: '0190f4c0-0000-7000-8000-000000000096', file_name: '个人作业方案_新版.docx', version_no: 2, status_code: 'indexing' } })
    }
    if (action === 'revise') {
      return Response.json({ code: 0, data: { id: sharedRevisableId, document_name: '作业指导书_修订.docx', version_status_code: 'approved', publish_status_code: 'queued' } })
    }
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  // 1. 个人知识库行内覆盖
  fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
  const mineTable = await screen.findByRole('table')
  const mineReplaceButtons = within(mineTable).getAllByRole<HTMLButtonElement>('button', { name: '上传覆盖' })
  expect(mineReplaceButtons).toHaveLength(2)
  expect(mineReplaceButtons[0]?.disabled).toBe(false)
  expect(mineReplaceButtons[1]?.disabled).toBe(true)

  fireEvent.click(mineReplaceButtons[0]!)
  const personalDialog = await screen.findByRole('dialog', { name: '上传覆盖' })
  expect(personalDialog.textContent).toContain('当前 v1，覆盖后更新为 v2')
  const personalReplacement = new File(['updated-personal'], '个人作业方案_新版.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  fireEvent.change(within(personalDialog).getByLabelText('选择覆盖文件'), { target: { files: [personalReplacement] } })
  fireEvent.click(within(personalDialog).getByRole('button', { name: '确认覆盖上传' }))

  await waitFor(() => expect(calls.some(entry => entry.action === 'replace-personal')).toBe(true))
  expect(calls.find(entry => entry.action === 'replace-personal')?.body).toMatchObject({
    target_file_id: personalReadyId,
    file_name: '个人作业方案_新版.docx',
  })

  // 2. 共享知识库行内覆盖
  fireEvent.click(screen.getByRole('button', { name: '资料·操作手册' }))
  const sharedTable = await screen.findByRole('table')
  const sharedReplaceButtons = within(sharedTable).getAllByRole<HTMLButtonElement>('button', { name: '上传覆盖' })
  expect(sharedReplaceButtons).toHaveLength(2)
  expect(sharedReplaceButtons[0]?.disabled).toBe(false)
  expect(sharedReplaceButtons[1]?.disabled).toBe(true)
  expect(sharedReplaceButtons[1]?.title).toBe('上一版本正在审核中，请等待审核完成或撤回')

  fireEvent.click(sharedReplaceButtons[0]!)
  const sharedDialog = await screen.findByRole('dialog', { name: '上传覆盖' })
  expect(sharedDialog.textContent).toContain('当前 v2，覆盖后更新为 v3')
  const sharedReplacement = new File(['updated-shared'], '作业指导书_修订.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  fireEvent.change(within(sharedDialog).getByLabelText('选择覆盖文件'), { target: { files: [sharedReplacement] } })
  fireEvent.click(within(sharedDialog).getByRole('button', { name: '确认覆盖上传' }))

  await waitFor(() => expect(calls.some(entry => entry.action === 'revise')).toBe(true))
  expect(calls.find(entry => entry.action === 'revise')?.body).toMatchObject({
    base_id: baseId,
    document_id: sharedRevisableId,
    base_source_hash_snapshot: hash,
    file_name: '作业指导书_修订.docx',
  })
})

it('defaults import destination to the current shared library and previews duplicate overwrite mode', async () => {
  const baseId = '0190f4c0-0000-7000-8000-000000000097'
  const docId = '0190f4c0-0000-7000-8000-000000000098'
  const calls: Array<{ action: string; body: Record<string, unknown> }> = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const action = url.split('/').at(-1) ?? ''
    const body = decodeMaterialRequest(init)
    calls.push({ action, body })
    if (action === 'bases') {
      return Response.json({
        code: 0,
        data: [{ id: baseId, knowledge_base_name: '资料·操作手册', can_contribute: true, is_review_exempt: true }],
      })
    }
    if (action === 'local') return Response.json({ code: 0, data: [] })
    if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
    if (action === 'shared') return Response.json({ code: 0, data: { folders: [], documents: { items: [], total: 0 } } })
    if (action === 'match-documents') {
      return Response.json({
        code: 0,
        data: {
          items: [{
            file_name: '项目进度表.xlsx',
            matches: [{
              document_id: docId,
              document_name: '项目进度表.xlsx',
              folder_id: null,
              folder_path: '',
              document_type: 'file',
              current_version_no: 1,
              version_status_code: 'published',
              publish_status_code: 'complete',
              base_source_hash_snapshot: 'c'.repeat(64),
              can_revise: true,
              conflict_reason: null,
            }],
          }],
        },
      })
    }
    if (action === 'revise') {
      return Response.json({ code: 0, data: { id: docId, document_name: '项目进度表.xlsx', version_status_code: 'approved', publish_status_code: 'queued' } })
    }
    throw new Error(`Unexpected action: ${action}`)
  })
  vi.stubGlobal('fetch', fetcher)

  render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
    useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: '资料·操作手册' }))
  await screen.findByRole('heading', { name: '资料·操作手册' })

  const file = new File(['xlsx-bytes'], '项目进度表.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  fireEvent.change(screen.getByLabelText('导入文件'), { target: { files: [file] } })

  const dialog = await screen.findByRole('dialog', { name: '存入知识库' })
  const destSelect = within(dialog).getByRole<HTMLSelectElement>('combobox', { name: '目标知识库' })
  expect(destSelect.value).toBe(baseId)
  const modeSelect = await within(dialog).findByRole<HTMLSelectElement>('combobox', { name: '上传方式' })
  expect(modeSelect.value).toBe(docId)

  fireEvent.click(within(dialog).getByRole('button', { name: '上传到共享知识库' }))
  await waitFor(() => expect(calls.some(entry => entry.action === 'revise')).toBe(true))
  expect(calls.find(entry => entry.action === 'revise')?.body).toMatchObject({
    base_id: baseId,
    document_id: docId,
    file_name: '项目进度表.xlsx',
  })
})

it('keeps personal row actions compact and downloads via the more-actions menu', async () => {
  const file = {
    id: '0190f4c0-0000-7000-8000-000000000101',
    file_name: '季度总结.docx',
    saved_at: '2026-12-07T10:19:31Z',
    content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    version_no: 2,
    status_code: 'ready',
  }
  const save = vi.fn(async () => ({ status: 'saved' }))
  const desktopWindow = window as Window & { dshDesktop?: { fileActions?: { save: typeof save } } }
  const previousDesktop = desktopWindow.dshDesktop
  desktopWindow.dshDesktop = { fileActions: { save } }
  try {
    const fetcher = vi.fn(async (url: string) => {
      const action = url.split('/').at(-1) ?? ''
      if (action === 'bases') {
        return Response.json({
          code: 0,
          data: [{ id: '0190f4c0-0000-7000-8000-000000000102', knowledge_base_name: '运营共享库', can_contribute: true, is_review_exempt: true }],
        })
      }
      if (action === 'local') return Response.json({ code: 0, data: [] })
      if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [file], total: 1 } })
      if (action === 'download') return Response.json({ code: 0, data: { url: 'https://files.example.com/term.docx' } })
      throw new Error(`Unexpected action: ${action}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} addToChat={vi.fn(async () => {})}
      t={makeTranslate(zh)} useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: '我的知识库' }))
    const table = await screen.findByRole('table')
    await within(table).findByRole('button', { name: file.file_name })

    expect(within(table).queryByRole('button', { name: '下载原件' })).toBeNull()
    expect(within(table).queryByRole('button', { name: '上传到共享知识库' })).toBeNull()
    const row = within(table).getAllByRole('row')[1]!
    const actionCell = within(row).getAllByRole('cell').at(-1)!
    expect(within(actionCell).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([
      '添加到对话',
      '预览',
      '上传覆盖',
      '更多操作',
    ])

    fireEvent.click(within(actionCell).getByRole('button', { name: '更多操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '下载原件' }))

    await waitFor(() => {
      expect(save).toHaveBeenCalledWith({
        url: 'https://files.example.com/term.docx',
        name: file.file_name,
        mediaType: file.content_type,
        mode: 'saveAs',
      })
    })
    expect(screen.getByRole('status').textContent).toContain('已下载 季度总结.docx')
  } finally {
    if (previousDesktop === undefined) {
      delete desktopWindow.dshDesktop
    } else {
      desktopWindow.dshDesktop = previousDesktop
    }
  }
})

it('updates the top publish notice when a revised shared document finishes publishing', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const baseId = '0190f4c0-0000-7000-8000-000000000111'
    const docId = '0190f4c0-0000-7000-8000-000000000112'
    let stage: 'v1' | 'v2-indexing' | 'v2-published' = 'v1'
    let sharedCallsAfterRevise = 0
    const fetcher = vi.fn(async (url: string) => {
      const action = url.split('/').at(-1) ?? ''
      if (action === 'bases') {
        return Response.json({
          code: 0,
          data: [{ id: baseId, knowledge_base_name: '项目·文件版本验证', can_contribute: true, is_review_exempt: true }],
        })
      }
      if (action === 'local') return Response.json({ code: 0, data: [] })
      if (action === 'mine') return Response.json({ code: 0, data: { folders: [], files: [], total: 0 } })
      if (action === 'revise') {
        stage = 'v2-indexing'
        sharedCallsAfterRevise = 0
        return Response.json({
          code: 0,
          data: {
            id: docId,
            document_name: '作业指导书计划.docx',
            version_no: 2,
            version_status_code: 'approved',
            publish_status_code: 'queued',
          },
        })
      }
      if (action === 'shared') {
        if (stage === 'v2-indexing') {
          sharedCallsAfterRevise += 1
          if (sharedCallsAfterRevise >= 2) stage = 'v2-published'
        }
        const doc = stage === 'v1'
          ? {
            id: docId,
            document_name: '作业指导书计划.docx',
            updated_at: '2026-12-08T03:00:00Z',
            document_type: 'file',
            can_read: true,
            can_edit: false,
            can_replace: true,
            base_source_hash_snapshot: 'b'.repeat(64),
            version_status_code: 'published',
            publish_status_code: 'complete',
            latest_version_no: 1,
            published_version_no: 1,
            is_active: true,
            updated_by_name: '管理员',
            updated_by_avatar_url: null,
          }
          : {
            id: docId,
            document_name: '作业指导书计划.docx',
            updated_at: '2026-12-08T03:24:44Z',
            document_type: 'file',
            can_read: true,
            can_edit: false,
            can_replace: stage === 'v2-published',
            base_source_hash_snapshot: 'c'.repeat(64),
            version_status_code: stage === 'v2-published' ? 'published' : 'approved',
            publish_status_code: stage === 'v2-published' ? 'complete' : 'indexing',
            latest_version_no: 2,
            published_version_no: stage === 'v2-published' ? 2 : 1,
            is_active: true,
            updated_by_name: '管理员',
            updated_by_avatar_url: null,
          }
        return Response.json({ code: 0, data: { folders: [], documents: { total: 1, items: [doc] } } })
      }
      throw new Error(`Unexpected action: ${action}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(<MaterialLibrary takeDelivery={vi.fn()} openSession={vi.fn()} t={makeTranslate(zh)}
      useResource={vi.fn()} renderFactorySlot={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: '项目·文件版本验证' }))
    const table = await screen.findByRole('table')
    await within(table).findByRole('button', { name: '作业指导书计划.docx' })

    fireEvent.click(within(table).getByRole('button', { name: '上传覆盖' }))
    const dialog = await screen.findByRole('dialog')
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement
    const nextFile = new File(['v2 content'], '作业指导书计划.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    fireEvent.change(fileInput, { target: { files: [nextFile] } })
    fireEvent.click(within(dialog).getByRole('button', { name: '确认覆盖上传' }))

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('作业指导书计划.docx · 更新为 v2 · 发布中')
    })
    expect(await within(await screen.findByRole('table')).findByText('发布中')).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100)
    })

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('作业指导书计划.docx · 更新为 v2 · 已发布')
    })
    expect(await within(await screen.findByRole('table')).findByText('已发布')).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})
