import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ExternalSessionSource,
  SessionEventLikeEntry,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'
import { sharedNativeSessions } from '../src/client/shared-native-session.ts'

const CHAT_ID = '01a250ec-b9bc-76df-925c-d0f228071c41'
const LOCAL_ID = 'session-0f2bac4d-be4e-4146-a82f-54f31eba9332' as SessionId
const CMD_USER = '8ed5c032-b555-01f3-52d3-41c7f5138600'
const CMD_ASSISTANT = 'ddcad3e9-b584-38d3-7414-ae760495ba9d'

const COMPLETED_TURN_EVENTS: SessionEvent[] = [
  { type: 'turn/start', seq: SessionSeq(4), time: 1000, data: { turn: 1 } },
  { type: 'step/start', seq: SessionSeq(6), time: 1001, data: { turn: 1, step: 1 } },
  {
    type: 'user/message', seq: SessionSeq(8), time: 1002, surfaceOp: 'append',
    data: { role: 'user', id: 'u1' as MessageId, source: { kind: 'user' }, content: [{ type: 'text', text: '帮我写个笑话100字（doc文档）' }] },
  },
  {
    type: 'deliverables/presented', seq: SessionSeq(63), time: 1003,
    data: { turn: 1, callId: 'c1' as ToolCallId, files: [{ path: 'C:/DSH/Collaboration/base/笑话100字.docx' }] },
  },
  {
    type: 'assistant/message', seq: SessionSeq(68), time: 1004, surfaceOp: 'append',
    data: {
      turn: 1, step: 1, stream: [],
      message: {
        role: 'assistant', id: 'a1' as MessageId, source: { kind: 'model', provider: 'test', model: 'test' },
        content: [{ type: 'text', text: '笑话已经写好' }],
      },
    },
  },
  { type: 'step/end', seq: SessionSeq(69), time: 1005, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: SessionSeq(85), time: 1006, data: { turn: 1, reason: { kind: 'completed' } } },
]

const ERP_USER_ROW = {
  id: 'm1',
  event_no: 1,
  event_key: 'message',
  root_message_id: null,
  command_no: CMD_USER,
  role: 'user',
  content: '帮我写个笑话100字（doc文档）',
  author_snapshot: '管理员',
  avatar_url: null,
  created_at: '2026-12-07T14:33:56Z',
}

const ERP_ASSISTANT_ROW = {
  id: 'm2',
  event_no: 2,
  event_key: 'message',
  root_message_id: null,
  command_no: CMD_ASSISTANT,
  role: 'assistant',
  content: '笑话已经写好',
  author_snapshot: 'AI 助手',
  avatar_url: null,
  created_at: '2026-12-07T14:34:37Z',
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function createHarness() {
  let registeredSource: ExternalSessionSource | undefined
  let running = false
  let openState: 'cold' | 'loading' | 'open' | 'error' = 'open'
  let entries: SessionEventLikeEntry[] = []
  const sessionListeners = new Set<() => void>()
  const eventListeners = new Set<() => void>()
  const modelListeners = new Set<() => void>()
  const listListeners = new Set<() => void>()
  const effects: (() => void)[] = []

  const localRef = {
    sessionId: LOCAL_ID,
    release: vi.fn(),
    binding: {
      session: {
        getSnapshot: () => ({ running, openState }),
        subscribe: (listener: () => void) => {
          sessionListeners.add(listener)
          return () => { sessionListeners.delete(listener) }
        },
        projections: {
          faceOf: () => ({
            getSnapshot: () => ({ lastUsed: null, next: null }),
            subscribe: (listener: () => void) => {
              modelListeners.add(listener)
              return () => { modelListeners.delete(listener) }
            },
          }),
        },
        cancel: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      },
      eventSource: {
        getSnapshot: () => ({ entries }),
        subscribe: (listener: () => void) => {
          eventListeners.add(listener)
          return () => { eventListeners.delete(listener) }
        },
      },
    },
  } as never

  const ctx = {
    effect: (fn: () => (() => void) | undefined) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    sessions: {
      externalTurnSeqStride: 10_000,
      registerExternal: (_id: SessionId, source: ExternalSessionSource) => {
        registeredSource = source
        return () => { registeredSource = undefined }
      },
      updateExternalTitle: vi.fn(),
      reloadExternal: vi.fn(async () => undefined),
      retain: vi.fn(() => localRef),
      list: {
        getSnapshot: () => ({ byId: {} }),
        subscribe: (listener: () => void) => {
          listListeners.add(listener)
          return () => { listListeners.delete(listener) }
        },
      },
    },
    uiWorkspace: {
      openSession: vi.fn(),
    },
  } as never

  const shared = sharedNativeSessions(ctx)
  const sessionId = shared.open({ id: CHAT_ID, title: '编写百字笑话文档' }, LOCAL_ID)

  return {
    sessionId,
    shared,
    source: () => {
      if (registeredSource === undefined) throw new Error('external source not registered')
      return registeredSource
    },
    setLocalState(next: { running?: boolean; openState?: 'cold' | 'loading' | 'open' | 'error'; entries?: SessionEventLikeEntry[] }) {
      if (next.running !== undefined) running = next.running
      if (next.openState !== undefined) openState = next.openState
      if (next.entries !== undefined) entries = next.entries
      for (const listener of sessionListeners) listener()
      for (const listener of eventListeners) listener()
    },
    dispose() {
      for (const fn of effects) fn()
    },
  }
}

describe('sharedNativeSessions local overlay races', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('refreshes stale active overlay when turn/end arrives mid-poll instead of falling back to plain text', async () => {
    const harness = createHarness()
    try {
      harness.setLocalState({
        running: true,
        entries: [
          { type: 'event', event: COMPLETED_TURN_EVENTS[0]! },
          { type: 'event', event: COMPLETED_TURN_EVENTS[2]! },
        ],
      })

      let releaseEvents: (() => void) | undefined
      let overlayCalls = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = requestUrl(input)
        if (url.endsWith('/collaboration-events')) {
          await new Promise<void>((resolve) => { releaseEvents = resolve })
          return jsonResponse([ERP_USER_ROW, ERP_ASSISTANT_ROW])
        }
        if (url.endsWith('/collaboration-local-overlay')) {
          overlayCalls += 1
          if (overlayCalls === 1) {
            return jsonResponse({
              localId: LOCAL_ID,
              title: '编写百字笑话文档',
              commandToTurn: { [CMD_USER]: 1, [CMD_ASSISTANT]: 1 },
              turns: {},
              activeCommandNos: [CMD_USER, CMD_ASSISTANT],
            })
          }
          return jsonResponse({
            localId: LOCAL_ID,
            title: '编写百字笑话文档',
            commandToTurn: { [CMD_USER]: 1, [CMD_ASSISTANT]: 1 },
            turns: { 1: COMPLETED_TURN_EVENTS },
            activeCommandNos: [],
          })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const controller = new AbortController()
      const pendingRead = harness.source().read({ after: 0 }, controller.signal)
      await vi.waitFor(() => { expect(releaseEvents).toBeDefined() })

      // Turn finishes on the local WebSocket stream while the poll's first overlay read saw activeTurn=1.
      harness.setLocalState({
        running: false,
        entries: COMPLETED_TURN_EVENTS.map(event => ({ type: 'event' as const, event })),
      })
      releaseEvents?.()

      const result = await pendingRead
      expect(overlayCalls).toBe(2)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.tailIndex).toBe(2)
        expect(result.value.messages).toHaveLength(1)
        expect(result.value.messages[0]?.localEvents).toEqual(COMPLETED_TURN_EVENTS)
      }
    } finally {
      harness.dispose()
    }
  })

  it('defers active commands while local stream already has turn/end until Host overlay persists the completed turn', async () => {
    const harness = createHarness()
    try {
      harness.setLocalState({
        running: false,
        entries: COMPLETED_TURN_EVENTS.map(event => ({ type: 'event' as const, event })),
      })

      let overlayReady = false
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = requestUrl(input)
        if (url.endsWith('/collaboration-events')) {
          return jsonResponse([ERP_USER_ROW, ERP_ASSISTANT_ROW])
        }
        if (url.endsWith('/collaboration-local-overlay')) {
          return jsonResponse(overlayReady ? {
            localId: LOCAL_ID,
            title: '编写百字笑话文档',
            commandToTurn: { [CMD_USER]: 1, [CMD_ASSISTANT]: 1 },
            turns: { 1: COMPLETED_TURN_EVENTS },
            activeCommandNos: [],
          } : {
            localId: LOCAL_ID,
            title: '编写百字笑话文档',
            commandToTurn: { [CMD_USER]: 1, [CMD_ASSISTANT]: 1 },
            turns: {},
            activeCommandNos: [CMD_USER, CMD_ASSISTANT],
          })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const first = await harness.source().read({ after: 0 }, new AbortController().signal)
      expect(first.ok).toBe(true)
      if (first.ok) {
        expect(first.value.messages).toEqual([])
        expect(first.value.tailIndex).toBeUndefined()
      }

      overlayReady = true
      const second = await harness.source().read({ after: 0 }, new AbortController().signal)
      expect(second.ok).toBe(true)
      if (second.ok) {
        expect(second.value.tailIndex).toBe(2)
        expect(second.value.messages).toHaveLength(1)
        expect(second.value.messages[0]?.localEvents).toEqual(COMPLETED_TURN_EVENTS)
      }
    } finally {
      harness.dispose()
    }
  })

  it('does not duplicate a local turn when user and assistant ERP rows arrive in separate incremental polls', async () => {
    const harness = createHarness()
    try {
      let eventsCall = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = requestUrl(input)
        if (url.endsWith('/collaboration-events')) {
          eventsCall += 1
          return jsonResponse(eventsCall === 1 ? [ERP_USER_ROW] : [ERP_ASSISTANT_ROW])
        }
        if (url.endsWith('/collaboration-local-overlay')) {
          return jsonResponse({
            localId: LOCAL_ID,
            title: '编写百字笑话文档',
            commandToTurn: { [CMD_USER]: 1, [CMD_ASSISTANT]: 1 },
            turns: { 1: COMPLETED_TURN_EVENTS },
            activeCommandNos: [],
          })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const first = await harness.source().read({ after: 0 }, new AbortController().signal)
      expect(first.ok).toBe(true)
      if (first.ok) {
        expect(first.value.tailIndex).toBe(1)
        expect(first.value.messages).toHaveLength(1)
        expect(first.value.messages[0]?.localEvents).toEqual(COMPLETED_TURN_EVENTS)
      }

      const second = await harness.source().read({ after: 1 }, new AbortController().signal)
      expect(second.ok).toBe(true)
      if (second.ok) {
        expect(second.value.tailIndex).toBe(2)
        expect(second.value.messages).toEqual([])
      }
      expect(harness.shared.author(harness.sessionId, 0, 'user')).toEqual({ name: '管理员', avatarUrl: undefined })
      expect(harness.shared.author(harness.sessionId, 0, 'assistant')).toEqual({ name: 'AI 助手', avatarUrl: undefined })
    } finally {
      harness.dispose()
    }
  })

  it('upgrades previously plain-committed rows in place once a later poll recovers the local overlay', async () => {
    const harness = createHarness()
    try {
      let poll = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = requestUrl(input)
        if (url.endsWith('/collaboration-events')) {
          poll += 1
          return jsonResponse(poll === 1 ? [ERP_USER_ROW, ERP_ASSISTANT_ROW] : [])
        }
        if (url.endsWith('/collaboration-local-overlay')) {
          if (poll === 1) return new Response(null, { status: 502 })
          return jsonResponse({
            localId: LOCAL_ID,
            title: '编写百字笑话文档',
            commandToTurn: { [CMD_USER]: 1, [CMD_ASSISTANT]: 1 },
            turns: { 1: COMPLETED_TURN_EVENTS },
            activeCommandNos: [],
          })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const first = await harness.source().read({ after: 0 }, new AbortController().signal)
      expect(first.ok).toBe(true)
      if (first.ok) {
        expect(first.value.tailIndex).toBe(2)
        expect(first.value.messages.map(m => m.localEvents)).toEqual([undefined, undefined])
      }

      const second = await harness.source().read({ after: 2 }, new AbortController().signal)
      expect(second.ok).toBe(true)
      if (second.ok) {
        expect(second.value.removedIndexes).toEqual([2])
        expect(second.value.messages).toHaveLength(1)
        expect(second.value.messages[0]?.index).toBe(1)
        expect(second.value.messages[0]?.localEvents).toEqual(COMPLETED_TURN_EVENTS)
      }
    } finally {
      harness.dispose()
    }
  })

  it('surfaces server read-only project error message when sending fails with 403', async () => {
    let registeredSource: ExternalSessionSource | undefined
    const ctx = {
      effect: () => undefined,
      sessions: {
        externalTurnSeqStride: 10_000,
        registerExternal: (_id: SessionId, source: ExternalSessionSource) => {
          registeredSource = source
          return () => { registeredSource = undefined }
        },
        updateExternalTitle: vi.fn(),
        reloadExternal: vi.fn(async () => undefined),
        retain: vi.fn(),
        list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => undefined },
      },
      uiWorkspace: { openSession: vi.fn() },
    } as never
    const shared = sharedNativeSessions(ctx)
    shared.open({ id: CHAT_ID, title: '只读项目会话' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 403, message: '当前项目为只读状态，仅可查看历史对话' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const result = await registeredSource!.send(
      [{ type: 'text', text: '测试发送' }],
      'cmd-1' as Parameters<ExternalSessionSource['send']>[1],
      new AbortController().signal,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.message).toBe('当前项目为只读状态，仅可查看历史对话')
    }
  })

  it('re-verifies collaboration-execution on send even when localRef is already attached', async () => {
    const harness = createHarness()
    try {
      const calls: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = requestUrl(input)
        calls.push(url)
        if (url.endsWith('/collaboration-execution')) {
          return new Response(JSON.stringify({ code: 403, message: '当前项目为只读状态，仅可查看历史对话' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const blocked = await harness.source().send(
        [{ type: 'text', text: '我觉得会议沟通细化很好，帮我合并到原方案中' }],
        'cmd-2' as Parameters<ExternalSessionSource['send']>[1],
        new AbortController().signal,
      )
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatch(/\/collaboration-execution$/u)
      expect(blocked.ok).toBe(false)
      if (!blocked.ok) {
        expect(blocked.error.message).toBe('当前项目为只读状态，仅可查看历史对话')
      }
    } finally {
      harness.dispose()
    }
  })

  it('opens newly created empty shared sessions immediately without blocking on initial remote history', async () => {
    let registeredSource: ExternalSessionSource | undefined
    const ctx = {
      effect: () => undefined,
      sessions: {
        externalTurnSeqStride: 10_000,
        registerExternal: (_id: SessionId, source: ExternalSessionSource) => {
          registeredSource = source
          return () => { registeredSource = undefined }
        },
        updateExternalTitle: vi.fn(),
        reloadExternal: vi.fn(async () => undefined),
        retain: vi.fn(() => ({
          sessionId: LOCAL_ID,
          release: vi.fn(),
          binding: {
            session: {
              getSnapshot: () => ({ running: false, openState: 'open' }),
              subscribe: () => () => undefined,
              projections: {
                faceOf: () => ({
                  getSnapshot: () => ({ lastUsed: null, next: null }),
                  subscribe: () => () => undefined,
                }),
              },
              cancel: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
              prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
            },
            eventSource: {
              getSnapshot: () => ({ entries: [] }),
              subscribe: () => () => undefined,
            },
          },
        })),
        list: {
          getSnapshot: () => ({ byId: {} }),
          subscribe: () => () => undefined,
        },
      },
      uiWorkspace: { openSession: vi.fn() },
    } as never

    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = requestUrl(input)
      if (url.endsWith('/collaboration-events')) return jsonResponse([])
      if (url.endsWith('/collaboration-local-overlay')) {
        return jsonResponse({ localId: null, title: null, commandToTurn: {}, turns: {}, activeCommandNos: [] })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const shared = sharedNativeSessions(ctx)
    shared.open({ id: CHAT_ID, title: '共享会话 201baff8' }, LOCAL_ID, {
      initialEmpty: true,
      cwd: 'C:\\Users\\demo\\DSH\\Collaboration\\base-1\\共享资料库',
    })
    expect(registeredSource?.initialBlank).toBe(true)
    expect(registeredSource?.cwd).toBe('C:\\Users\\demo\\DSH\\Collaboration\\base-1\\共享资料库')

    const initial = await registeredSource!.read({}, new AbortController().signal)
    expect(initial).toEqual({ ok: true, value: { messages: [], hasMore: false, tailIndex: 0 } })
    expect(fetcher).not.toHaveBeenCalled()

    // Account invalidation forces a real ERP read on the next full reload.
    shared.invalidate()
    const reloaded = await registeredSource!.read({}, new AbortController().signal)
    expect(reloaded.ok).toBe(true)
    expect(fetcher).toHaveBeenCalled()
  })
})
