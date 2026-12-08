import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { createMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { collaborationWorkspacePath, registerCollaborationSync } from '../src/collaboration-sync.ts'
import { ErpDesktopTools } from '../src/erp-desktop-tools.ts'

it('syncs the bound native chat and excludes context, thinking and private chats', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-erp-collaboration-'))
  vi.stubEnv('DSH_HOME', root)
  const baseId = '0190f4c0-0000-7000-8000-000000000001'
  const id = 'shared-local' as SessionId
  const privateId = 'private-local' as SessionId
  const routes = new Map<string, ConnectionFetchRoute>()
  const events: unknown[] = []
  const turnStart = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
  const prompt = { type: 'user/message', seq: 1, time: 2, data: {
    source: { kind: 'user' }, content: [{ type: 'text', text: '讲解一下这份资料' }],
  } }
  const intermediateAssistant = { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 1, message: {
    content: [{ type: 'text', text: '先检索一下请假表' }, { type: 'tool-call', id: 'tc1', name: 'search', input: {} }],
  } } }
  const assistant: SessionEvent<'assistant/message'> = {
    type: 'assistant/message', seq: SessionSeq(4), time: 4, surfaceOp: 'append',
    data: { turn: 1, step: 2, stream: [], message: createMessage({
      role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' },
      content: [{ type: 'reasoning', text: '思考内容' }, { type: 'text', text: '这是资料摘要' }],
    }) },
  }
  const turnEnd = { type: 'turn/end', seq: 5, time: 5, data: { turn: 1, reason: { kind: 'completed' } } }
  class Connection extends Service {
    fetch = { register: (route: ConnectionFetchRoute) => {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    } }
    constructor(ctx: Context) { super(ctx, 'connection') }
  }
  class SessionQuery extends Service {
    constructor(ctx: Context) { super(ctx, 'sessionQuery') }
    async readSession(sessionId: SessionId) {
      return {
        session: { cwd: join(homedir(), 'DSH', 'Collaboration', baseId, '共享资料') },
        events: sessionId === id ? [...events] : [prompt],
      }
    }
  }
  const remote = { id: baseId, tenant_id: 'tenant', owner_auth_user_id: 'owner' }
  const forwarded: { path: string; body: Record<string, unknown> }[] = []
  const cancel = vi.fn()
  const send = vi.fn()
  class Agents extends Service {
    constructor(ctx: Context) { super(ctx, 'agents') }
    get(sessionId: SessionId) { return sessionId === id ? { id, cancel, send } : undefined }
  }
  let authorizedOwner = true
  let authorizedReader = true
  const bridge = new ErpDesktopTools('https://erp.example.com', (message) => {
    const row = message as { requestId: string; path: string; body: string }
    forwarded.push({ path: row.path, body: JSON.parse(row.body) })
    const denied = row.path.endsWith('/collaboration-author') && !authorizedOwner
      || (row.path.endsWith('/collaboration-events') || row.path.endsWith('/collaboration-join')
        || row.path.endsWith('/collaboration-export')) && !authorizedReader
    const parsedBody = JSON.parse(row.body) as { format?: string; include_content?: boolean }
    queueMicrotask(() => bridge.accept({
      type: 'erp-tool-result', requestId: row.requestId, status: denied ? 403 : 200,
      body: JSON.stringify({ code: 0, data: row.path.endsWith('/collaboration-author')
        ? { name: '测试成员', avatar_url: '/avatar.png',
          participants: [{ id: 'author', name: '测试成员', avatar_url: '/avatar.png' }] }
        : row.path.endsWith('/collaboration-export')
          ? parsedBody.include_content === false
            ? { filename: '流程优化-20261203.zip' }
            : parsedBody.format === 'markdown'
              ? { markdown: '# 流程优化\n\n**测试成员** · 2026-12-03 15:26:00\n\n讲解一下这份资料\n', filename: '流程优化-20261203.md' }
              : { archive: 'UEsDBA==', filename: '流程优化-20261203.zip' }
          : row.path.endsWith('/collaboration-events') ? [{ event_no: 1, author_snapshot: '测试成员', content: '共享问题' }]
            : { ...remote, base_id: baseId, name: '共享资料' } }),
    }))
  })
  const ctx = new Context()
  try {
    await ctx.plugin(Connection)
    await ctx.plugin(SessionQuery)
    await ctx.plugin(Agents)
    registerCollaborationSync(ctx, bridge, '/material')
    await vi.waitFor(() => expect(routes.has('/material/collaboration-bind')).toBe(true))
    const bind = (session_id: SessionId) => routes.get('/material/collaboration-bind')!.fetch(new Request(
      'https://dsh.local/material/collaboration-bind', { method: 'POST', body: JSON.stringify({ base_id: baseId, session_id }) },
    ))
    expect((await bind(privateId)).status).toBe(409)
    expect((await bind(id)).status).toBe(200)
    events.push(turnStart, prompt, { type: 'user/message', seq: 2, time: 2, data: {
      source: { kind: 'erp-shared-context' }, content: [{ type: 'text', text: '共享上下文注入' }],
    } }, intermediateAssistant, assistant, turnEnd)
    const session = { id } as Session
    ctx.emit('session/event', session, assistant)
    await vi.waitFor(() => expect(forwarded).toHaveLength(3))
    expect(forwarded.map(item => [item.path.split('-').at(-1), item.body.author, item.body.content])).toEqual([
      ['create', undefined, undefined], ['sync', 'user', '讲解一下这份资料'], ['sync', 'assistant', '这是资料摘要'],
    ])
    const titleEvent = {
      type: 'session/title',
      seq: 6,
      time: 6,
      data: { title: '资料摘要讲解', messageSeqs: [1], source: { kind: 'provider', provider: 'session-title-first-prompt-llm' } },
    }
    events.push(titleEvent)
    ctx.emit('session/event', session, titleEvent as SessionEvent)
    await vi.waitFor(() => { expect(forwarded.some(item => item.path.endsWith('/collaboration-title'))).toBe(true) })
    expect(forwarded.find(item => item.path.endsWith('/collaboration-title'))?.body).toMatchObject({
      session_id: remote.id,
      owner_auth_user_id: remote.owner_auth_user_id,
      tenant_id: remote.tenant_id,
      title: '资料摘要讲解',
      source_kind: 'provider',
    })

    // Shared collaboration sessions receive their owning knowledge base context in system-prompt/assemble; private sessions do not.
    const emptyAssembly = { sections: [], contexts: [], tools: [], variables: {} }
    const sharedPrompt = await ctx.waterfall(
      'system-prompt/assemble',
      emptyAssembly,
      { agent: { id, session: { header: { cwd: join(homedir(), 'DSH', 'Collaboration', baseId, '共享资料') } } } } as never,
      async () => emptyAssembly,
    )
    expect(sharedPrompt.sections).toHaveLength(1)
    expect(sharedPrompt.sections[0]).toMatchObject({
      name: 'erp:collaboration-library',
      interpolate: false,
    })
    expect(sharedPrompt.sections[0]?.text).toContain('共享资料')
    expect(sharedPrompt.sections[0]?.text).toContain(baseId)
    expect(sharedPrompt.sections[0]?.text).toContain('erp_knowledge_search')

    const privatePrompt = await ctx.waterfall(
      'system-prompt/assemble',
      emptyAssembly,
      { agent: { id: privateId, session: { header: { cwd: join(homedir(), 'DSH', 'Private') } } } } as never,
      async () => emptyAssembly,
    )
    expect(privatePrompt.sections).toEqual([])

    // Verify intermediate tool-call assistant monologue was skipped and local overlay exposes full turn without erp-shared-context.
    const overlayResp = await routes.get('/material/collaboration-local-overlay')!.fetch(new Request(
      'https://dsh.local/material/collaboration-local-overlay',
      { method: 'POST', body: JSON.stringify({ session_id: baseId }) },
    ))
    const overlayData = (await overlayResp.json() as {
      data: { localId: string | null; commandToTurn: Record<string, number>; turns: Record<string, SessionEvent[]> }
    }).data
    expect(overlayData.localId).toBe(id)
    expect(Object.values(overlayData.commandToTurn)).toEqual([1, 1])
    expect(overlayData.turns['1']?.map(event => event.seq)).toEqual([0, 1, 3, 4, 5])
    expect(forwarded[2]!.body).toMatchObject({ tenant_id: remote.tenant_id, owner_auth_user_id: remote.owner_auth_user_id })
    const author = (session_id: SessionId) => routes.get('/material/collaboration-author')!.fetch(new Request(
      'https://dsh.local/material/collaboration-author',
      { method: 'POST', body: JSON.stringify({ session_id, include_participants: true }) },
    ))
    expect((await author(privateId)).status).toBe(404)
    expect(await (await author(id)).json()).toEqual({
      name: '测试成员', avatarUrl: 'https://erp.example.com/avatar.png',
      participants: [{ id: 'author', name: '测试成员', avatarUrl: 'https://erp.example.com/avatar.png' }],
    })
    const open = (session_id: SessionId) => routes.get('/material/collaboration-open')!.fetch(new Request(
      'https://dsh.local/material/collaboration-open', { method: 'POST', body: JSON.stringify({ session_id }) },
    ))
    expect((await (await open(id)).json()).data).toEqual({ kind: 'local' })
    const executable = await routes.get('/material/collaboration-execution')!.fetch(new Request(
      'https://dsh.local/material/collaboration-execution', { method: 'POST', body: JSON.stringify({ session_id: baseId }) },
    ))
    expect((await executable.json()).data).toEqual({ localId: id })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'erp-shared-context' } }), 'next-turn', false)
    bridge.invalidateAuth()
    expect(cancel).toHaveBeenCalledWith({ kind: 'user' })
    const exportResponse = (method: string, extra = '') => routes.get('/material/collaboration-export')!.fetch(new Request(
      'https://dsh.local/material/collaboration-export?sessionId=' + baseId + extra, { method },
    ))
    const exportHead = await exportResponse('HEAD')
    expect(exportHead.status).toBe(200)
    expect(exportHead.headers.get('content-disposition')).toContain("filename*=UTF-8''" + encodeURIComponent('流程优化-20261203.zip'))
    const exportZip = await exportResponse('GET')
    expect([...new Uint8Array(await exportZip.arrayBuffer())]).toEqual([80, 75, 3, 4])
    const exportMd = await exportResponse('GET', '&format=markdown')
    expect(exportMd.status).toBe(200)
    expect(exportMd.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await exportMd.text()).toContain('# 流程优化')
    expect((await exportResponse('GET', '&format=pdf')).status).toBe(422)

    // Locally bound collaboration sessions route exports through ERP; private sessions fall through.
    const fallbackNext = vi.fn(async () => new Response('local-export', { status: 200 }))
    const privateResolved = await ctx.waterfall(
      'session-log-export/resolve',
      { format: 'markdown', sessionId: privateId, request: new Request('https://dsh.local/api/session.markdown') },
      fallbackNext,
    )
    expect(await privateResolved.text()).toBe('local-export')
    expect(fallbackNext).toHaveBeenCalledOnce()

    const boundMd = await ctx.waterfall(
      'session-log-export/resolve',
      { format: 'markdown', sessionId: id, request: new Request('https://dsh.local/api/session.markdown') },
      fallbackNext,
    )
    expect(boundMd.status).toBe(200)
    expect(await boundMd.text()).toContain('# 流程优化')
    const boundZipHead = await ctx.waterfall(
      'session-log-export/resolve',
      { format: 'zip', sessionId: id, request: new Request('https://dsh.local/api/session.export', { method: 'HEAD' }) },
      fallbackNext,
    )
    expect(boundZipHead.status).toBe(200)
    expect(boundZipHead.headers.get('content-disposition')).toContain("filename*=UTF-8''" + encodeURIComponent('流程优化-20261203.zip'))

    authorizedOwner = false
    expect((await (await open(id)).json()).data).toEqual({ kind: 'shared', id: remote.id })

    // Switching to another authorized account resolves the shared workspace root without a local execution binding.
    const externalSharedId = ('erp-shared-' + remote.id) as SessionId
    const target = (session_id: string) => routes.get('/material/collaboration-target')!.fetch(new Request(
      'https://dsh.local/material/collaboration-target', { method: 'POST', body: JSON.stringify({ session_id }) },
    ))
    expect((await (await target(id)).json()).data).toEqual({ baseId, baseName: '共享资料' })
    expect((await (await target(externalSharedId)).json()).data).toEqual({ baseId, baseName: '共享资料' })
    expect((await (await target(privateId)).json()).data).toEqual({ baseId: null })
    const scopeFallback = vi.fn(async () => undefined)
    expect(await ctx.waterfall('workspace-files/resolve-scope', externalSharedId, scopeFallback)).toEqual({
      sessionId: externalSharedId,
      workspaceRoot: collaborationWorkspacePath(baseId, '共享资料'),
    })
    expect(scopeFallback).not.toHaveBeenCalled()

    authorizedReader = false
    bridge.invalidateAuth()
    expect(await ctx.waterfall('workspace-files/resolve-scope', externalSharedId, scopeFallback)).toBeUndefined()
    expect(scopeFallback).toHaveBeenCalledOnce()
    expect((await exportResponse('HEAD')).status).toBe(403)
    expect((await ctx.waterfall(
      'session-log-export/resolve',
      { format: 'zip', sessionId: id, request: new Request('https://dsh.local/api/session.export') },
      fallbackNext,
    )).status).toBe(403)
    expect((await open(id)).status).toBe(403)
    expect((await (await open(privateId)).json()).data).toEqual({ kind: 'local' })
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})

it('exposes commandToTurn and activeCommandNos in local overlay before sync finishes saving', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-erp-collaboration-race-'))
  vi.stubEnv('DSH_HOME', root)
  const baseId = '0190f4c0-0000-7000-8000-000000000002'
  const id = 'shared-local-race' as SessionId
  const routes = new Map<string, ConnectionFetchRoute>()
  const events: unknown[] = []
  const turnStart = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
  const prompt = {
    type: 'user/message', seq: 1, time: 2, data: {
      source: { kind: 'user' }, content: [{ type: 'text', text: '写个笑话文档' }],
    },
  }
  const assistant: SessionEvent<'assistant/message'> = {
    type: 'assistant/message', seq: SessionSeq(2), time: 3, surfaceOp: 'append',
    data: {
      turn: 1, step: 1, stream: [], message: createMessage({
        role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' },
        content: [{ type: 'text', text: '已保存为笑话.docx' }],
      }),
    },
  }
  class Connection extends Service {
    fetch = { register: (route: ConnectionFetchRoute) => {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    } }
    constructor(ctx: Context) { super(ctx, 'connection') }
  }
  class SessionQuery extends Service {
    constructor(ctx: Context) { super(ctx, 'sessionQuery') }
    async readSession() {
      return {
        session: { cwd: join(homedir(), 'DSH', 'Collaboration', baseId, '岗位·质检员') },
        events: [...events],
      }
    }
  }
  const remote = { id: baseId, tenant_id: 'tenant', owner_auth_user_id: 'owner' }
  const syncedCommandNos: string[] = []
  const releaseSyncs: (() => void)[] = []
  const bridge = new ErpDesktopTools('https://erp.example.com', (message) => {
    const row = message as { requestId: string; path: string; body: string }
    const parsed = JSON.parse(row.body) as { command_no?: string }
    if (row.path.endsWith('/collaboration-sync')) {
      if (typeof parsed.command_no === 'string') syncedCommandNos.push(parsed.command_no)
      releaseSyncs.push(() => {
        bridge.accept({
          type: 'erp-tool-result', requestId: row.requestId, status: 200,
          body: JSON.stringify({ code: 0, data: { ok: true } }),
        })
      })
      return
    }
    queueMicrotask(() => {
      bridge.accept({
        type: 'erp-tool-result', requestId: row.requestId, status: 200,
        body: JSON.stringify({ code: 0, data: { ...remote, base_id: baseId, name: '岗位·质检员' } }),
      })
    })
  })
  const ctx = new Context()
  try {
    await ctx.plugin(Connection)
    await ctx.plugin(SessionQuery)
    registerCollaborationSync(ctx, bridge, '/material')
    await vi.waitFor(() => { expect(routes.has('/material/collaboration-bind')).toBe(true) })
    expect((await routes.get('/material/collaboration-bind')!.fetch(new Request(
      'https://dsh.local/material/collaboration-bind',
      { method: 'POST', body: JSON.stringify({ base_id: baseId, session_id: id }) },
    ))).status).toBe(200)

    // Turn 1 has started and emitted user + assistant messages, but has not emitted turn/end yet.
    events.push(turnStart, prompt, assistant)
    ctx.emit('session/event', { id } as Session, assistant)
    await vi.waitFor(() => { expect(syncedCommandNos).toHaveLength(1) })

    // While the first ERP sync call is still in flight (before save(updated) runs),
    // local overlay already maps both messages to active turn 1.
    const overlayResp = await routes.get('/material/collaboration-local-overlay')!.fetch(new Request(
      'https://dsh.local/material/collaboration-local-overlay',
      { method: 'POST', body: JSON.stringify({ session_id: baseId }) },
    ))
    const overlayData = (await overlayResp.json() as {
      data: { commandToTurn: Record<string, number>; turns: Record<string, SessionEvent[]>; activeCommandNos: string[] }
    }).data
    const firstCmd = syncedCommandNos[0] as string
    expect(overlayData.commandToTurn[firstCmd]).toBe(1)
    expect(overlayData.activeCommandNos).toContain(firstCmd)
    expect(Object.keys(overlayData.commandToTurn)).toHaveLength(2)
    expect(overlayData.activeCommandNos).toHaveLength(2)
    expect(overlayData.turns).toEqual({})

    // Release both in-flight sync responses so teardown exits cleanly.
    releaseSyncs.shift()?.()
    await vi.waitFor(() => { expect(syncedCommandNos).toHaveLength(2) })
    releaseSyncs.shift()?.()
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
