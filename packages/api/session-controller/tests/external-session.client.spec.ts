import { expect, it, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { Session } from '../src/client/sessions/session.ts'
import {
  EXTERNAL_TURN_SEQ_STRIDE,
  type ExternalSessionLiveSnapshot,
  type ExternalSessionMessage,
  type ExternalSessionSource,
} from '../src/client/contract/sessions.ts'

it('uses the native history and sender for an external session, clearing history after revocation', async () => {
  vi.useFakeTimers()
  let allowed = true
  const read: ExternalSessionSource['read'] = async ({ after }) => allowed
    ? { ok: true, value: { hasMore: false, messages: after ? [
      { id: 'message2', index: 2, role: 'assistant', time: 20, text: '共享回答' },
    ] : [{ id: 'message1', index: 1, role: 'user', time: 10, text: '成员提问' }] } }
    : { ok: false, error: new RemoteError('gateway/bad-request', '无权访问', {}) }
  const send = vi.fn<ExternalSessionSource['send']>().mockResolvedValue({ ok: true, value: { accepted: true } })
  const session = new Session('external' as SessionId, {} as never, { external: { title: '共享', read, send } })
  try {
    await session.open()
    const contents = [{ type: 'text' as const, text: '文字回复' }]
    expect(await session.prompt(contents, 'queue')).toEqual({ ok: true, value: { accepted: true } })
    expect(send).toHaveBeenCalledWith(contents, expect.any(String), undefined)
    await vi.advanceTimersByTimeAsync(2500)
    expect(session.eventSource.getSnapshot().entries.map(entry => entry.event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'step/end', 'turn/end',
      'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    allowed = false
    await session.resync()
    expect(session.getSnapshot().openState).toBe('error')
    expect(session.eventSource.getSnapshot().entries).toEqual([])
  } finally {
    await session.dispose()
    vi.useRealTimers()
  }
})

it('retains accepted external submission echoes until polling observes matching user messages', async () => {
  vi.useFakeTimers()
  const published: ExternalSessionMessage[] = [
    { id: 'm1', index: 1, role: 'user', time: 10, text: '初始问题' },
  ]
  const read = vi.fn<ExternalSessionSource['read']>(async ({ after }) => ({
    ok: true,
    value: {
      hasMore: false,
      messages: after === undefined ? [...published] : published.filter(message => message.index > after),
    },
  }))
  const send = vi.fn<ExternalSessionSource['send']>().mockResolvedValue({ ok: true, value: { accepted: true } })
  const session = new Session('external-echo' as SessionId, {} as never, { external: { title: '共享', read, send } })
  try {
    await session.open()
    const retired: string[] = []
    const first = session.beginSubmission({
      mode: 'queue',
      text: '  继续查询  ',
      attachments: [],
      onRetire: (result) => { retired.push(`first:${result.reason}`) },
    })
    const second = session.beginSubmission({
      mode: 'queue',
      text: '继续查询',
      attachments: [],
      onRetire: (result) => { retired.push(`second:${result.reason}`) },
    })
    expect(await session.prompt([{ type: 'text', text: '继续查询' }], 'queue', undefined, first.requestId))
      .toEqual({ ok: true, value: { accepted: true } })
    expect(await session.prompt([{ type: 'text', text: '继续查询' }], 'queue', undefined, second.requestId))
      .toEqual({ ok: true, value: { accepted: true } })

    // Neither echo vanishes immediately after acceptance before ERP publishes them.
    await vi.advanceTimersByTimeAsync(100)
    expect(session.getSnapshot().pendingSubmissions.map(echo => echo.requestId)).toEqual([first.requestId, second.requestId])
    expect(retired).toEqual([])

    // Unrelated assistant and peer user messages leave both echoes visible.
    published.push(
      { id: 'm2', index: 2, role: 'assistant', time: 20, text: '上一轮回答' },
      { id: 'm3', index: 3, role: 'user', time: 30, text: '其他成员提问' },
    )
    await vi.advanceTimersByTimeAsync(500)
    expect(session.getSnapshot().pendingSubmissions.map(echo => echo.requestId)).toEqual([first.requestId, second.requestId])

    // Publishing both matching messages matches them one-by-one with rpcId and retires both echoes.
    published.push(
      { id: 'm4', index: 4, role: 'user', time: 40, text: '继续查询' },
      { id: 'm5', index: 5, role: 'user', time: 50, text: '继续查询' },
    )
    await vi.advanceTimersByTimeAsync(500)
    const userEvents = session.eventSource.getSnapshot().entries
      .flatMap(entry => entry.event.type === 'user/message' ? [entry.event.data.source] : [])
    expect(userEvents).toEqual([
      { kind: 'user' },
      { kind: 'user' },
      { kind: 'user', rpcId: first.requestId },
      { kind: 'user', rpcId: second.requestId },
    ])
    await vi.advanceTimersByTimeAsync(50)
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toEqual(['first:observed', 'second:observed'])
  } finally {
    await session.dispose()
    vi.useRealTimers()
  }
})

it('queues a follow-up external poll when prompted during an in-flight poll and clears echoes on revocation', async () => {
  vi.useFakeTimers()
  let allowed = true
  let holdPoll: (() => void) | undefined
  let readCount = 0
  const read = vi.fn<ExternalSessionSource['read']>(async ({ after }) => {
    readCount += 1
    if (readCount === 2) {
      await new Promise<void>((resolve) => { holdPoll = resolve })
      return { ok: true, value: { hasMore: false, messages: [] } }
    }
    if (!allowed) return { ok: false, error: new RemoteError('gateway/bad-request', '无权访问', {}) }
    return {
      ok: true,
      value: {
        hasMore: false,
        messages: after === undefined ? [{ id: 'm1', index: 1, role: 'user', time: 10, text: '初始' }] : [],
      },
    }
  })
  const send = vi.fn<ExternalSessionSource['send']>().mockResolvedValue({ ok: true, value: { accepted: true } })
  const session = new Session('external-queue' as SessionId, {} as never, { external: { title: '共享', read, send } })
  try {
    // Prompting before open does not fail even though no poll loop exists yet.
    expect(await session.prompt([{ type: 'text', text: '预发送' }], 'queue')).toEqual({ ok: true, value: { accepted: true } })
    await session.open()
    expect(readCount).toBe(1)

    const retired: string[] = []
    const first = session.beginSubmission({
      mode: 'queue',
      text: '第一条',
      attachments: [],
      onRetire: (result) => { retired.push(result.reason) },
    })
    await session.prompt([{ type: 'text', text: '第一条' }], 'queue', undefined, first.requestId)
    expect(readCount).toBe(2)

    // Prompt again while read #2 is still in flight; finishing read #2 triggers read #3 immediately.
    const second = session.beginSubmission({
      mode: 'queue',
      text: '第二条',
      attachments: [],
      onRetire: (result) => { retired.push(result.reason) },
    })
    await session.prompt([{ type: 'text', text: '第二条' }], 'queue', undefined, second.requestId)
    expect(readCount).toBe(2)
    allowed = false
    holdPoll?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(readCount).toBe(3)
    expect(session.getSnapshot().openState).toBe('error')
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toEqual(['failed', 'failed'])
  } finally {
    await session.dispose()
    vi.useRealTimers()
  }
})

it('overlays local historical turns and live local streaming with running state and cancel support', async () => {
  vi.useFakeTimers()
  const localTurnEvents: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(0), time: 10, data: { turn: 1 } },
    { type: 'step/start', seq: SessionSeq(1), time: 11, data: { turn: 1, step: 1 } },
    {
      type: 'user/message', seq: SessionSeq(2), time: 12, surfaceOp: 'append',
      data: { role: 'user', id: 'u1' as MessageId, source: { kind: 'user' }, content: [{ type: 'text', text: '查一下请假' }] },
    },
    {
      type: 'assistant/message', seq: SessionSeq(3), time: 13, surfaceOp: 'append',
      data: {
        turn: 1, step: 1, stream: [],
        message: {
          role: 'assistant', id: 'a1' as MessageId, source: { kind: 'model', provider: 'test', model: 'test' },
          content: [
            { type: 'reasoning', text: '先查请假接口' },
            { type: 'text', text: '共 4 条记录' },
          ],
        },
      },
    },
    { type: 'step/end', seq: SessionSeq(4), time: 14, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: SessionSeq(5), time: 15, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const read = vi.fn<ExternalSessionSource['read']>(async ({ after }) => ({
    ok: true,
    value: {
      hasMore: false,
      tailIndex: 2,
      messages: after === undefined ? [
        { id: 'm1', index: 1, time: 10, role: 'user', text: '查一下请假', localEvents: localTurnEvents },
      ] : [],
    },
  }))
  let pushLive: ((snapshot: ExternalSessionLiveSnapshot) => void) | undefined
  const cancel = vi.fn<NonNullable<ExternalSessionSource['cancel']>>().mockResolvedValue({ ok: true, value: { accepted: true } })
  const session = new Session('external-live' as SessionId, {} as never, {
    external: {
      title: '共享',
      read,
      send: async () => ({ ok: true, value: { accepted: true } }),
      cancel,
      subscribeLive(listener) {
        pushLive = listener
        listener({ running: false, tailEntries: [] })
        return () => { pushLive = undefined }
      },
    },
  })
  try {
    await session.open()
    expect(session.getSnapshot().running).toBe(false)
    expect(session.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3, 4, 5])

    // Live local turn mounts after committed tailIndex * EXTERNAL_TURN_SEQ_STRIDE and sets running=true.
    pushLive?.({
      running: true,
      tailEntries: [
        { type: 'event', event: { type: 'turn/start', seq: SessionSeq(10), time: 20, data: { turn: 2 } } },
        { type: 'event', event: { type: 'step/start', seq: SessionSeq(11), time: 21, data: { turn: 2, step: 1 } } },
      ],
    })
    expect(session.getSnapshot().running).toBe(true)
    const seqs = session.eventSource.getSnapshot().entries.map(entry => entry.event.seq)
    expect(seqs.slice(-2)).toEqual([2 * EXTERNAL_TURN_SEQ_STRIDE, 2 * EXTERNAL_TURN_SEQ_STRIDE + 1])

    expect(await session.cancel()).toEqual({ ok: true, value: { accepted: true } })
    expect(cancel).toHaveBeenCalledOnce()

    // Finishing the live run clears running and wakes polling immediately.
    const readsBefore = read.mock.calls.length
    pushLive?.({ running: false, tailEntries: [] })
    await vi.advanceTimersByTimeAsync(0)
    expect(session.getSnapshot().running).toBe(false)
    expect(read.mock.calls.length).toBeGreaterThan(readsBefore)
  } finally {
    await session.dispose()
    vi.useRealTimers()
  }
})

it('seeds an empty modelSelection projection for executable external sessions until a local overlay publishes one', async () => {
  vi.useFakeTimers()
  let pushLive: ((snapshot: ExternalSessionLiveSnapshot) => void) | undefined
  const session = new Session('external-model' as SessionId, {} as never, {
    external: {
      title: '共享',
      read: async () => ({ ok: true, value: { hasMore: false, messages: [] } }),
      send: async () => ({ ok: true, value: { accepted: true } }),
      ensureExecutionSession: async () => 'local-exec' as SessionId,
      subscribeLive(listener) {
        pushLive = listener
        listener({ running: false, tailEntries: [] })
        return () => { pushLive = undefined }
      },
    },
  })
  try {
    await session.open()
    expect(session.projections.get('modelSelection')).toEqual({ lastUsed: null, next: null })
    const selected = { lastUsed: null, next: { provider: 'hangqi-gateway', model: 'deepseek-flash' } }
    pushLive?.({ running: false, tailEntries: [], modelSelection: selected })
    expect(session.projections.get('modelSelection')).toEqual(selected)
  } finally {
    await session.dispose()
    vi.useRealTimers()
  }
})

it('upgrades previously plain external messages in place when a later poll provides localEvents and removedIndexes', async () => {
  vi.useFakeTimers()
  const localTurnEvents: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(4), time: 10, data: { turn: 1 } },
    { type: 'step/start', seq: SessionSeq(5), time: 11, data: { turn: 1, step: 1 } },
    {
      type: 'user/message', seq: SessionSeq(8), time: 12, surfaceOp: 'append',
      data: { role: 'user', id: 'u1' as MessageId, source: { kind: 'user' }, content: [{ type: 'text', text: '写个笑话文档' }] },
    },
    {
      type: 'deliverables/presented', seq: SessionSeq(63), time: 13,
      data: { turn: 1, callId: 'c1' as ToolCallId, files: [{ path: 'C:/tmp/笑话100字.docx' }] },
    },
    {
      type: 'assistant/message', seq: SessionSeq(68), time: 14, surfaceOp: 'append',
      data: {
        turn: 1, step: 1, stream: [],
        message: {
          role: 'assistant', id: 'a1' as MessageId, source: { kind: 'model', provider: 'test', model: 'test' },
          content: [{ type: 'text', text: '笑话已经写好' }],
        },
      },
    },
    { type: 'step/end', seq: SessionSeq(69), time: 15, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: SessionSeq(85), time: 16, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  let pollCount = 0
  const read = vi.fn<ExternalSessionSource['read']>(async ({ after }) => {
    pollCount += 1
    if (pollCount === 1) {
      return {
        ok: true,
        value: {
          hasMore: false,
          tailIndex: 2,
          messages: [
            { id: 'm1', index: 1, role: 'user', time: 10, text: '写个笑话文档' },
            { id: 'm2', index: 2, role: 'assistant', time: 14, text: '笑话已经写好' },
          ],
        },
      }
    }
    expect(after).toBe(2)
    return {
      ok: true,
      value: {
        hasMore: false,
        messages: [
          { id: 'm1', index: 1, role: 'user', time: 10, text: '写个笑话文档', localEvents: localTurnEvents },
        ],
        removedIndexes: [2],
      },
    }
  })
  const session = new Session('external-upgrade' as SessionId, {} as never, {
    external: {
      title: '共享',
      read,
      send: async () => ({ ok: true, value: { accepted: true } }),
    },
  })
  try {
    await session.open()
    expect(session.eventSource.getSnapshot().entries.some(entry => entry.event.type === 'deliverables/presented')).toBe(false)

    await vi.advanceTimersByTimeAsync(2500)
    const types = session.eventSource.getSnapshot().entries.map(entry => entry.event.type)
    expect(types).toEqual([
      'turn/start', 'step/start', 'user/message', 'deliverables/presented', 'assistant/message', 'step/end', 'turn/end',
    ])
    // Synthetic seq of deliverables/presented maps back to local seq 63.
    const presentedEntry = session.eventSource.getSnapshot().entries.find(entry => entry.event.type === 'deliverables/presented')
    expect(presentedEntry).toBeDefined()
    expect(session.resolveExternalLocalSeq(presentedEntry!.event.seq)).toBe(63)
  } finally {
    await session.dispose()
    vi.useRealTimers()
  }
})
