/** Knowledge picker references, message serialization, and reversible registrations. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { CommandContribution } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { registerKnowledgeReferences } from '../src/client/knowledge.ts'
import { NS, zh, en } from '../src/client/locales.ts'

afterEach(() => { vi.unstubAllGlobals() })

it('inserts only the picked knowledge base and releases both registrations on disposal', async () => {
  const ctx = new Context()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  locale.register(NS, { zh, en })
  let source: InputTriggerSource | undefined
  let command: CommandContribution | undefined
  const toggleSource = vi.fn()
  let draftRev = 0
  ctx.on('slash/input-insert-text', () => { draftRev += 1; return true })
  ctx.provide('inputTriggers', { registerSource(value: InputTriggerSource) {
    source = value
    return () => { source = undefined }
  }, sessionOf: () => ({ toggleSource }) })
  ctx.provide('commandUi', { register(value: CommandContribution) {
    command = value
    return () => { command = undefined }
  } })
  ctx.provide('sessions', { binding: () => ({}), scope: () => ctx, isExternal: () => false })
  ctx.provide('conversation', { input: { for: () => ({ state: { getSnapshot: () => ({ draftRev }) } }) } })
  const baseId = '01900000-0000-7000-8000-000000000001'
  vi.stubGlobal('__DSH_KNOWLEDGE_BASES_PATH__', '/api/erp/knowledge-bases')
  vi.stubGlobal('location', { origin: 'http://localhost:19387' })
  const fetch = vi.fn((_url: URL, _init?: RequestInit) => Promise.resolve(Response.json({ bases: [
    { knowledge_base_id: baseId, knowledge_base_name: '员工制度' },
  ] })))
  vi.stubGlobal('fetch', fetch)
  const fiber = ctx.plugin({ apply: (scope: Context) => { registerKnowledgeReferences(scope) } })
  try {
    await fiber.await()
    expect(command?.label?.()).toBe('知识库')
    const registered = source!
    const session = { sessionId: 'session-knowledge' as SessionId }
    if (command?.ui.kind !== 'action') throw new Error('Knowledge command must be an action')
    command.ui.run(session)
    expect(toggleSource).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(toggleSource).toHaveBeenCalledWith('knowledge', expect.objectContaining({ span: { start: 0, end: 4, draftRev: 1 } }))
    const request = { query: 'kb:员工', quoted: false, position: 'inline' as const, drilled: false, signal: new AbortController().signal }
    const rows = await registered.candidates(session, request)
    const url = fetch.mock.calls[0]?.[0]
    expect(url?.searchParams.get('sessionId')).toBe('session-knowledge')
    expect(url?.searchParams.get('query')).toBe('员工')
    const selected = registered.onPick({ candidate: rows[0]!, session, position: 'inline', via: 'menu', action: 'pick',
      span: { start: 0, end: 6, draftRev: 1 } })
    const namedRef = `@[员工制度](knowledge-base:${baseId})`
    expect(selected).toEqual({
      insert: { source: 'knowledge', ref: namedRef, label: '员工制度', appearance: 'knowledge', clipboardText: namedRef },
    })
    await expect(registered.codec?.serialize(namedRef, request.signal)).resolves.toBe(namedRef)
    expect(registered.onPick({ candidate: { ...rows[0]!, value: JSON.stringify({ knowledge_base_id: baseId, knowledge_base_name: '制度] \\内审' }) }, session, position: 'inline', via: 'menu', action: 'pick',
      span: { start: 0, end: 6, draftRev: 1 } })).toMatchObject({ insert: { ref: `@[制度\\] \\\\内审](knowledge-base:${baseId})` } })
    expect(await registered.candidates(session, { ...request, query: 'dir/file.md' })).toEqual([])
    expect(await registered.candidates(session, { ...request, query: '员工', drilled: true })).toEqual([])
    expect(await registered.candidates(session, { ...request, query: '员工', quoted: true })).toEqual([])
    expect(fetch).toHaveBeenCalledOnce()
    // Plain @ queries also return matching knowledge bases, while swallowing fetch errors so @file/@session stays usable.
    const plainRows = await registered.candidates(session, { ...request, query: '员工' })
    expect(plainRows.map(row => row.name)).toEqual(['员工制度'])
    fetch.mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 403 })))
    expect(await registered.candidates(session, { ...request, query: '未登录' })).toEqual([])
    fetch.mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 403 })))
    await expect(registered.candidates(session, request)).rejects.toThrow('读取权限')
    await fiber.dispose()
    expect(source).toBeUndefined()
    expect(command).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('does not offer knowledge bases without an authenticated Host provider', async () => {
  const ctx = new Context()
  try {
    registerKnowledgeReferences(ctx)
    await ctx.fiber.await()
    expect(ctx.get('commandUi')).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('picks personal base and shared/personal documents in @kb: and filters personal items in shared sessions', async () => {
  const ctx = new Context()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  locale.register(NS, { zh, en })
  let source: InputTriggerSource | undefined
  ctx.provide('inputTriggers', { registerSource(value: InputTriggerSource) {
    source = value
    return () => { source = undefined }
  }, sessionOf: () => ({ toggleSource: vi.fn() }) })
  ctx.provide('commandUi', { register: () => () => {} })
  ctx.provide('sessions', {
    binding: () => ({}),
    scope: () => ctx,
    isExternal: (id: SessionId) => id === ('shared-session' as SessionId),
  })
  ctx.provide('conversation', { input: { for: () => ({ state: { getSnapshot: () => ({ draftRev: 0 }) } }) } })
  const sharedDocId = '01900000-0000-7000-8000-000000000011'
  const personalFileId = '01900000-0000-7000-8000-000000000012'
  vi.stubGlobal('__DSH_KNOWLEDGE_BASES_PATH__', '/api/erp/knowledge-bases')
  vi.stubGlobal('location', { origin: 'http://localhost:19387' })
  const fetch = vi.fn((_url: URL, _init?: RequestInit) => Promise.resolve(Response.json({
    bases: [{ scope: 'personal', knowledge_base_id: 'personal', knowledge_base_name: '我的知识库' }],
    documents: [
      { scope: 'shared', document_id: sharedDocId, document_name: '制度手册.docx', knowledge_base_name: '教务制度' },
      { scope: 'personal', document_id: personalFileId, document_name: '教案[草稿].md', knowledge_base_name: '我的知识库' },
    ],
  })))
  vi.stubGlobal('fetch', fetch)
  const fiber = ctx.plugin({ apply: (scope: Context) => { registerKnowledgeReferences(scope) } })
  try {
    await fiber.await()
    const registered = source!
    const request = { query: 'kb:教', quoted: false, position: 'inline' as const, drilled: false, signal: new AbortController().signal }
    const rows = await registered.candidates({ sessionId: 'local-session' as SessionId }, request)
    expect(fetch.mock.calls[0]?.[0]?.searchParams.get('includeDocs')).toBe('1')
    expect(fetch.mock.calls[0]?.[0]?.searchParams.get('includePersonal')).toBe('1')
    expect(rows.map(row => [row.section, row.name, row.description])).toEqual([
      ['知识库', '我的知识库', undefined],
      ['知识文档', '制度手册.docx', '教务制度'],
      ['知识文档', '教案[草稿].md', '我的知识库'],
    ])
    expect(registered.onPick({
      candidate: rows[0]!, session: { sessionId: 'local-session' as SessionId },
      position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 4, draftRev: 0 },
    })).toEqual({ insert: {
      source: 'knowledge', ref: '@[我的知识库](knowledge-base:personal)',
      label: '我的知识库', appearance: 'knowledge', clipboardText: '@[我的知识库](knowledge-base:personal)',
    } })
    expect(registered.onPick({
      candidate: rows[1]!, session: { sessionId: 'local-session' as SessionId },
      position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 4, draftRev: 0 },
    })).toEqual({ insert: {
      source: 'knowledge', ref: `@[制度手册.docx](knowledge-doc:shared:${sharedDocId})`,
      label: '制度手册.docx', appearance: 'knowledge', clipboardText: `@[制度手册.docx](knowledge-doc:shared:${sharedDocId})`,
    } })
    expect(registered.onPick({
      candidate: rows[2]!, session: { sessionId: 'local-session' as SessionId },
      position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 4, draftRev: 0 },
    })).toEqual({ insert: {
      source: 'knowledge', ref: `@[教案[草稿\\].md](knowledge-doc:personal:${personalFileId})`,
      label: '教案[草稿].md', appearance: 'knowledge', clipboardText: `@[教案[草稿\\].md](knowledge-doc:personal:${personalFileId})`,
    } })
    await registered.candidates({ sessionId: 'shared-session' as SessionId }, request)
    expect(fetch.mock.calls[1]?.[0]?.searchParams.get('includePersonal')).toBe('0')

    // 空查询拿到未截断全量列表后，后续输入关键字在本地过滤，不再重复请求后端。
    const beforeEmpty = fetch.mock.calls.length
    const emptyRequest = { query: 'kb:', quoted: false, position: 'inline' as const, drilled: false, signal: new AbortController().signal }
    const allRows = await registered.candidates({ sessionId: 'local-session' as SessionId }, emptyRequest)
    expect(allRows).toHaveLength(3)
    expect(fetch.mock.calls.length).toBe(beforeEmpty + 1)
    const filteredRows = await registered.candidates({ sessionId: 'local-session' as SessionId }, { ...emptyRequest, query: 'kb:制度' })
    expect(filteredRows.map(row => row.name)).toEqual(['制度手册.docx'])
    expect(fetch.mock.calls.length).toBe(beforeEmpty + 1)
  } finally {
    await ctx.fiber.dispose()
  }
})
