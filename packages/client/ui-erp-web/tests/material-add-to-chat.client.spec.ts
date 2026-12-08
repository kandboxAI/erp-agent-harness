import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReferenceInsert } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createMaterialAddToChat, type MaterialAddToChatDeps } from '../src/client/material-add-to-chat.ts'
import type { SharedSession } from '../src/client/shared-chat-resource.ts'

const BASE_A = '0190f4c0-0000-7000-8000-000000000001'
const BASE_B = '0190f4c0-0000-7000-8000-000000000002'
const DOC_ID = '0190f4c0-0000-7000-8000-000000000061'
const PERSONAL_ID = '0190f4c0-0000-7000-8000-000000000063'
const sid = (value: string) => value as SessionId

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function createHarness(options?: {
  lastMainSessionId?: SessionId
  externalBaseById?: Record<string, string>
  latestByBase?: Record<string, SessionId>
  archivedSessionIds?: SessionId[]
  catalogById?: Record<string, { readonly id: SessionId; readonly origin?: string; readonly updatedAt: number }>
  insertResult?: boolean
  deferScopeUntilMicrotask?: boolean
}) {
  const externalBaseById = new Map<string, string>(Object.entries(options?.externalBaseById ?? {}))
  const latestByBase = new Map<string, SessionId>(Object.entries(options?.latestByBase ?? {}))
  const openedSessions: SessionId[] = []
  const openedSharedChats: SharedSession[] = []
  const createdSharedBases: string[] = []
  const insertedBySession = new Map<SessionId, readonly ReferenceInsert[]>()
  const focusedSessions: SessionId[] = []
  const scopes = new Map<SessionId, { readonly id: SessionId }>()
  let controller = new AbortController()
  let scopeReady = !options?.deferScopeUntilMicrotask

  const openSession = vi.fn((id: SessionId) => {
    // Match real layout.selectPanel(null), which aborts the active navigation signal on commit.
    controller.abort(new DOMException('Navigation committed', 'AbortError'))
    openedSessions.push(id)
    if (!options?.deferScopeUntilMicrotask) {
      scopes.set(id, { id })
    } else {
      queueMicrotask(() => {
        scopeReady = true
        scopes.set(id, { id })
      })
    }
  })

  const shared: MaterialAddToChatDeps<{ readonly id: SessionId }>['shared'] = {
    remoteId: id => (externalBaseById.has(id) ? id.replace(/^erp-shared-/, '') : undefined),
    baseId: id => externalBaseById.get(id),
    latestForBase: baseId => latestByBase.get(baseId),
    open: (chat) => {
      const sessionId = sid('erp-shared-' + chat.id)
      openedSharedChats.push(chat)
      if (chat.knowledge_base_id) {
        externalBaseById.set(sessionId, chat.knowledge_base_id)
        latestByBase.set(chat.knowledge_base_id, sessionId)
      }
      openSession(sessionId)
      return sessionId
    },
  }

  const createAndOpenSharedSession = vi.fn(async (baseId: string) => {
    createdSharedBases.push(baseId)
    return shared.open({
      id: `created-for-${baseId}`,
      title: '共享会话',
      knowledge_base_id: baseId,
    })
  })

  const catalogById = options?.catalogById ?? {}
  const deps: MaterialAddToChatDeps<{ readonly id: SessionId }> = {
    sessions: {
      list: {
        getSnapshot: () => ({
          ids: Object.keys(catalogById) as SessionId[],
          byId: catalogById,
        }),
      },
      isExternal: id => externalBaseById.has(id),
      scope: id => (scopeReady ? scopes.get(id) : undefined),
      create: vi.fn(async () => sid('created-local')),
    },
    workspaces: {
      list: {
        getSnapshot: () => ({ archivedSessionIds: options?.archivedSessionIds ?? [] }),
      },
    },
    layout: {
      beginNavigation: () => {
        controller = new AbortController()
        return controller.signal
      },
    },
    uiWorkspace: { openSession },
    inputFor: actx => ({
      insertReferences: (references) => {
        if (options?.insertResult === false) return false
        insertedBySession.set(actx.id, references)
        return true
      },
      focus: () => { focusedSessions.push(actx.id) },
    }),
    shared,
    getLastMainSessionId: () => options?.lastMainSessionId,
    createAndOpenSharedSession,
    t: key => key,
  }

  return {
    addToChat: createMaterialAddToChat(deps),
    openedSessions,
    openedSharedChats,
    createdSharedBases,
    insertedBySession,
    focusedSessions,
    createAndOpenSharedSession,
    abortNavigation: () => { controller.abort(new DOMException('Aborted', 'AbortError')) },
  }
}

describe('createMaterialAddToChat', () => {
  it('reuses the active shared session when it already belongs to the same knowledge base', async () => {
    const activeShared = sid('erp-shared-chat-a')
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)

    const harness = createHarness({
      lastMainSessionId: activeShared,
      externalBaseById: { [activeShared]: BASE_A },
    })

    await harness.addToChat([{ kind: 'shared', baseId: BASE_A, id: DOC_ID, name: '考核办法.docx' }])

    expect(fetcher).not.toHaveBeenCalled()
    expect(harness.openedSessions).toEqual([activeShared])
    expect(harness.createdSharedBases).toEqual([])
    expect(harness.insertedBySession.get(activeShared)).toEqual([{
      source: 'knowledge',
      ref: `@[考核办法.docx](knowledge-doc:shared:${DOC_ID})`,
      label: '考核办法.docx',
      appearance: 'knowledge',
      clipboardText: `@[考核办法.docx](knowledge-doc:shared:${DOC_ID})`,
    }])
  })

  it('opens the latest existing shared session of the target knowledge base instead of reusing a local or other-base session', async () => {
    const otherBaseShared = sid('erp-shared-chat-b')
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/erp/material-library/collaboration-sessions')
      expect(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')).toEqual({ base_id: BASE_A })
      return Response.json({
        code: 0,
        data: {
          items: [{ id: 'chat-a-latest', title: '项目讨论', knowledge_base_id: BASE_A }],
          more: false,
        },
      })
    })
    vi.stubGlobal('fetch', fetcher)

    const harness = createHarness({
      lastMainSessionId: otherBaseShared,
      externalBaseById: { [otherBaseShared]: BASE_B },
    })

    await harness.addToChat([{ kind: 'shared', baseId: BASE_A, id: DOC_ID, name: '考核办法.docx' }])

    const targetId = sid('erp-shared-chat-a-latest')
    expect(harness.openedSharedChats).toEqual([{ id: 'chat-a-latest', title: '项目讨论', knowledge_base_id: BASE_A }])
    expect(harness.openedSessions).toEqual([targetId])
    expect(harness.createdSharedBases).toEqual([])
    expect(harness.insertedBySession.get(targetId)?.[0]?.ref).toBe(`@[考核办法.docx](knowledge-doc:shared:${DOC_ID})`)
  })

  it('reuses a cached empty shared session for the target knowledge base when remote history is empty', async () => {
    const cachedEmpty = sid('erp-shared-empty-a')
    const fetcher = vi.fn(async () => Response.json({ code: 0, data: { items: [], more: false } }))
    vi.stubGlobal('fetch', fetcher)

    const harness = createHarness({
      lastMainSessionId: sid('local-chat'),
      externalBaseById: { [cachedEmpty]: BASE_A },
      latestByBase: { [BASE_A]: cachedEmpty },
      catalogById: { 'local-chat': { id: sid('local-chat'), updatedAt: 100 } },
    })

    await harness.addToChat([{ kind: 'shared', baseId: BASE_A, id: DOC_ID, name: '考核办法.docx' }])

    expect(harness.openedSessions).toEqual([cachedEmpty])
    expect(harness.createdSharedBases).toEqual([])
    expect(harness.insertedBySession.get(cachedEmpty)?.[0]?.ref).toBe(`@[考核办法.docx](knowledge-doc:shared:${DOC_ID})`)
  })

  it('creates and opens a new shared session for the target knowledge base when none exists', async () => {
    const fetcher = vi.fn(async () => Response.json({ code: 0, data: { items: [], more: false } }))
    vi.stubGlobal('fetch', fetcher)

    const harness = createHarness({
      lastMainSessionId: sid('local-chat'),
      catalogById: { 'local-chat': { id: sid('local-chat'), updatedAt: 100 } },
    })

    await harness.addToChat([{ kind: 'shared', baseId: BASE_A, id: DOC_ID, name: '考核[新版].docx' }])

    const createdId = sid(`erp-shared-created-for-${BASE_A}`)
    expect(harness.createdSharedBases).toEqual([BASE_A])
    expect(harness.openedSessions).toEqual([createdId])
    expect(harness.insertedBySession.get(createdId)?.[0]?.ref).toBe(`@[考核[新版\\].docx](knowledge-doc:shared:${DOC_ID})`)
  })

  it('blocks personal library files when the active target session is shared and routes personal files to local sessions otherwise', async () => {
    const sharedSession = sid('erp-shared-chat-a')
    const blockedHarness = createHarness({
      lastMainSessionId: sharedSession,
      externalBaseById: { [sharedSession]: BASE_A },
    })
    await expect(
      blockedHarness.addToChat([{ kind: 'personal', id: PERSONAL_ID, name: '个人工作方案.md' }]),
    ).rejects.toThrow('libraryPersonalInSharedChatBlocked')

    const localSession = sid('local-chat')
    const localHarness = createHarness({
      lastMainSessionId: localSession,
      catalogById: { [localSession]: { id: localSession, updatedAt: 200 } },
    })
    await localHarness.addToChat([{ kind: 'personal', id: PERSONAL_ID, name: '个人工作方案.md' }])
    expect(localHarness.openedSessions).toEqual([localSession])
    expect(localHarness.insertedBySession.get(localSession)?.[0]?.ref)
      .toBe(`@[个人工作方案.md](knowledge-doc:personal:${PERSONAL_ID})`)
  })

  it('aborts without opening or inserting when navigation is superseded mid-flight', async () => {
    let resolveFetch!: (response: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal('fetch', fetcher)

    const harness = createHarness({
      lastMainSessionId: sid('local-chat'),
      catalogById: { 'local-chat': { id: sid('local-chat'), updatedAt: 100 } },
    })

    const pending = harness.addToChat([{ kind: 'shared', baseId: BASE_A, id: DOC_ID, name: '考核办法.docx' }])
    await Promise.resolve()
    harness.abortNavigation()
    resolveFetch(Response.json({ code: 0, data: { items: [{ id: 'chat-a', title: '讨论' }], more: false } }))

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(harness.openedSessions).toEqual([])
    expect(harness.insertedBySession.size).toBe(0)
  })
})
