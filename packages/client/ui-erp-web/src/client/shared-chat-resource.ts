import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

export type SharedSpace = { id: string; name: string }
export type SharedSession = { id: string; title: string; knowledge_base_id?: string; knowledge_base_name?: string }
export type SharedEvent = {
  id: string
  event_no: number
  event_key: string
  root_message_id: string | null
  command_no?: string
  role?: 'user' | 'assistant'
  content: string
  author_snapshot: string
  avatar_url?: string | null
  created_at: string
}

type HistoryView =
  | { kind: 'author'; name: string; avatarUrl?: string }
  | { kind: 'spaces'; spaces: SharedSpace[] }
  | { kind: 'sessions'; items: SharedSession[]; more: boolean }
  | { kind: 'events'; events: SharedEvent[] }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface ResourceProtocolMap { 'erp-shared-chat': HistoryView }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'erp-shared-chat/unavailable': Record<string, never>
    'erp-shared-chat/read-failed': Record<string, never>
  }
}

class ReadError extends Error {
  constructor(readonly status: number) { super('Shared chat request failed') }
}

const materialPath = '/api/erp/material-library/'

async function read<T>(path: string, body: object, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST', cache: 'no-store', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new ReadError(response.status)
  const result = await response.json() as { code: number; data: T }
  if (result.code !== 0) throw new ReadError(response.status)
  return result.data
}

export const sharedChatResource: ResourceProvider<'erp-shared-chat'> = {
  protocol: 'erp-shared-chat',
  async *open(address, { signal }) {
    try {
      const url = new URL(address)
      const [, view, id] = url.pathname.split('/')
      const cursor = url.searchParams.get('before') ?? undefined
      if (view === 'author' && id !== undefined) {
        const response = await fetch(materialPath + 'collaboration-author', {
          method: 'POST', cache: 'no-store', signal, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: decodeURIComponent(id) }),
        })
        if (!response.ok) throw new ReadError(response.status)
        const author = await response.json() as { name: string; avatarUrl?: string }
        yield { ok: true, value: { kind: 'author', ...author } }
        return
      }
      const request = <T>(action: string, payload: object, _unused: object): Promise<T> =>
        read(materialPath + action, payload, signal)
      if (view === 'spaces') {
        const spaces = await request<SharedSpace[]>('bases', {}, {})
        yield { ok: true, value: { kind: 'spaces', spaces } }
        return
      }
      if (view === 'sessions') {
        const page = await request<{ items: SharedSession[]; more: boolean }>(
          'collaboration-sessions', { base_id: id, before: cursor }, { before: cursor },
        )
        yield { ok: true, value: { kind: 'sessions', ...page } }
        return
      }
      if (view !== 'events' || id === undefined) throw new ReadError(422)
      const before = cursor === undefined ? undefined : Number(cursor)
      const readEvents = (range: { before?: number | undefined; after?: number }): Promise<SharedEvent[]> =>
        request('collaboration-events', { session_id: id, ...range }, range)
      let events = await readEvents({ before })
      yield { ok: true, value: { kind: 'events', events } }
      if (cursor !== undefined) return
      // Keep the latest page current without fetching text the member already has.
      while (!signal.aborted) {
        const wake = AbortSignal.any([signal, AbortSignal.timeout(3500)])
        if (!wake.aborted) await new Promise<void>(resolve => wake.addEventListener('abort', () => resolve(), { once: true }))
        if (signal.aborted) return
        const after = events.at(-1)?.event_no ?? 0
        const next = (await readEvents({ after })).filter(event => event.event_no > after)
        if (next.length === 0) continue
        events = [...events, ...next]
        yield { ok: true, value: { kind: 'events', events } }
      }
    } catch (error) {
      if (signal.aborted) return
      const denied = error instanceof ReadError && [401, 403, 404].includes(error.status)
      yield {
        ok: false,
        error: new RemoteError(denied ? 'erp-shared-chat/unavailable' : 'erp-shared-chat/read-failed', 'Shared chat request failed', {}),
      }
    }
  },
}
