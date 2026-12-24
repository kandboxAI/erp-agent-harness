import type { Context } from '@deepseek-ai/cordis'
import type {
  ExternalSessionLiveSnapshot,
  ExternalSessionMessage,
  ExternalSessionSource,
  SessionEventLikeEntry,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SharedEvent, SharedSession } from './shared-chat-resource.ts'
import { MaterialRequestError, materialRequest } from './material-library-request.ts'

type SessionId = Parameters<Context['sessions']['registerExternal']>[0]
export type SharedMessageAuthor = { name: string; avatarUrl?: string | undefined }
type AuthorEntry = { user?: SharedMessageAuthor; assistant?: SharedMessageAuthor }
type LocalOverlay = {
  readonly localId: string | null
  readonly title?: string | null
  readonly commandToTurn: Readonly<Record<string, number>>
  readonly turns: Readonly<Record<string, readonly SessionEvent[]>>
  readonly activeCommandNos: readonly string[]
}

const PLACEHOLDER_TITLES = new Set(['多人会话', 'Shared sessions'])
const PENDING_TITLE_RE = /^共享会话 [\da-f]{8}$/iu

function isPlaceholderTitle(title: string | null | undefined): boolean {
  const trimmed = title?.trim() ?? ''
  return trimmed === '' || PLACEHOLDER_TITLES.has(trimmed) || PENDING_TITLE_RE.test(trimmed)
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { sharedExecution: unknown }
}

const denied = () => new RemoteError('erp-shared-chat/unavailable', '共享会话不可用，请检查知识库权限', {})
const EMPTY_OVERLAY: LocalOverlay = { localId: null, commandToTurn: {}, turns: {}, activeCommandNos: [] }
const EMPTY_MODEL_SELECTION = { lastUsed: null, next: null } as const

function isSharedContextMessage(entry: SessionEventLikeEntry): boolean {
  return entry.type === 'event'
    && entry.event.type === 'user/message'
    && (entry.event.data.source as { kind?: string }).kind === 'erp-shared-context'
}

/** Extract the currently in-flight local turn entries (without internal shared-context prompts). */
function activeLiveTail(entries: readonly SessionEventLikeEntry[], running: boolean): readonly SessionEventLikeEntry[] {
  let lastStartIndex = -1
  let closed = true
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry === undefined || entry.type !== 'event') continue
    if (entry.event.type === 'turn/start') {
      lastStartIndex = i
      closed = false
    } else if (entry.event.type === 'turn/end') {
      closed = true
    }
  }
  if (lastStartIndex < 0 || (closed && !running)) return []
  return entries.slice(lastStartIndex).filter(entry => !isSharedContextMessage(entry))
}

function eventRole(row: SharedEvent): 'user' | 'assistant' {
  if (row.role === 'user' || row.role === 'assistant') return row.role
  return row.author_snapshot === 'AI 助手' ? 'assistant' : 'user'
}

/** Adapt ERP history + optional local execution overlay to DSH without polluting the ordinary workspace sidebar. */
export function sharedNativeSessions(ctx: Context, options?: {
  readonly onSessionEngaged?: () => void
  readonly onTitleChanged?: () => void
}) {
  type RegisteredEntry = {
    readonly remoteId: string
    baseId: string | undefined
    readonly authors: Map<number, AuthorEntry>
    readonly resetOverlayState: () => void
    readonly liveListeners: Set<(snapshot: ExternalSessionLiveSnapshot) => void>
    readonly attachLocal: (localId: SessionId) => void
    readonly detachLocal: () => void
    readonly applyTitle: (title: string | null | undefined, config?: { readonly notify?: boolean }) => void
    readonly dispose: () => void
  }
  const registered = new Map<string, RegisteredEntry>()
  const latestByBase = new Map<string, SessionId>()
  let executionLifetime = new AbortController()
  ctx.effect(() => () => {
    latestByBase.clear()
    for (const entry of registered.values()) {
      entry.detachLocal()
      entry.dispose()
    }
  }, 'erp shared native sessions')

  return {
    remoteId: (id: string) => registered.get(id)?.remoteId,
    baseId: (id: string) => registered.get(id)?.baseId,
    setBaseId: (id: string, baseId: string): void => {
      const entry = registered.get(id)
      if (entry === undefined || entry.baseId === baseId) return
      entry.baseId = baseId
      latestByBase.set(baseId, id as SessionId)
    },
    latestForBase: (baseId: string) => latestByBase.get(baseId),
    author: (id: string, seq?: number, role?: 'user' | 'assistant'): SharedMessageAuthor | undefined => {
      if (seq === undefined) return undefined
      const stride = ctx.sessions.externalTurnSeqStride ?? 10_000
      const entry = registered.get(id)?.authors.get(Math.floor(seq / stride) + 1)
      if (entry === undefined) {
        return role === 'assistant' ? { name: 'AI 助手' } : undefined
      }
      if (role === 'assistant') return entry.assistant ?? { name: 'AI 助手' }
      return entry.user ?? entry.assistant
    },
    invalidate() {
      executionLifetime.abort()
      executionLifetime = new AbortController()
      latestByBase.clear()
      for (const [id, entry] of registered) {
        entry.resetOverlayState()
        entry.detachLocal()
        void ctx.sessions.reloadExternal(id as SessionId)
      }
    },
    open(
      chat: SharedSession,
      initialLocalId?: SessionId,
      openOptions?: { readonly initialEmpty?: boolean; readonly cwd?: string },
    ): SessionId {
      const id = ('erp-shared-' + chat.id) as SessionId
      let existing = registered.get(id)
      if (existing === undefined) {
        const authors = new Map<number, AuthorEntry>()
        const emittedLocalTurns = new Set<number>()
        const turnAnchorIndex = new Map<number, number>()
        const plainRows = new Map<number, SharedEvent>()
        const liveListeners = new Set<(snapshot: ExternalSessionLiveSnapshot) => void>()
        let currentTitle = chat.title.trim()
        let localSessionId: SessionId | undefined
        let localRef: SessionReference | undefined
        let localUnsubSession: (() => void) | undefined
        let localUnsubEvents: (() => void) | undefined
        let localUnsubModel: (() => void) | undefined
        let localUnsubList: (() => void) | undefined
        let currentLive: ExternalSessionLiveSnapshot = {
          running: false,
          tailEntries: [],
          modelSelection: EMPTY_MODEL_SELECTION,
        }
        let skipInitialRemoteRead = openOptions?.initialEmpty === true
        let sawEmpty = skipInitialRemoteRead
        let notifiedEngaged = false

        const resetOverlayState = (): void => {
          skipInitialRemoteRead = false
          authors.clear()
          emittedLocalTurns.clear()
          turnAnchorIndex.clear()
          plainRows.clear()
        }

        const recordTurnAuthor = (anchor: number, role: 'user' | 'assistant', person: SharedMessageAuthor): void => {
          const slot = authors.get(anchor) ?? (role === 'assistant' ? {} : { assistant: { name: 'AI 助手' } })
          if (role === 'assistant') slot.assistant = person
          else slot.user = person
          authors.set(anchor, slot)
        }

        const authorOf = (row: SharedEvent): SharedMessageAuthor => ({
          name: row.author_snapshot,
          avatarUrl: row.avatar_url ?? undefined,
        })

        const hasCompletedLocalTurn = (turn: number): boolean => {
          if (localRef === undefined) return false
          return localRef.binding.eventSource.getSnapshot().entries.some(entry =>
            entry.type === 'event' && entry.event.type === 'turn/end' && entry.event.data.turn === turn)
        }

        const localSessionOpening = (): boolean => {
          if (localRef === undefined) return false
          const openState = localRef.binding.session.getSnapshot().openState
          return openState === 'cold' || openState === 'loading'
        }

        const applyTitle = (candidate: string | null | undefined, config?: { readonly notify?: boolean }): void => {
          const next = candidate?.trim() ?? ''
          if (!next) return
          if (!isPlaceholderTitle(currentTitle) && isPlaceholderTitle(next)) return
          if (next === currentTitle) return
          currentTitle = next
          ctx.sessions.updateExternalTitle?.(id, next)
          if (config?.notify) options?.onTitleChanged?.()
        }

        const publishLive = (next: ExternalSessionLiveSnapshot): void => {
          currentLive = next
          for (const listener of liveListeners) listener(next)
        }

        const detachLocal = (): void => {
          localUnsubSession?.()
          localUnsubEvents?.()
          localUnsubModel?.()
          localUnsubList?.()
          localUnsubSession = undefined
          localUnsubEvents = undefined
          localUnsubModel = undefined
          localUnsubList = undefined
          const releasing = localRef
          localRef = undefined
          localSessionId = undefined
          releasing?.release()
          if (currentLive.running || currentLive.tailEntries.length > 0 || currentLive.modelSelection !== EMPTY_MODEL_SELECTION) {
            publishLive({ running: false, tailEntries: [], modelSelection: EMPTY_MODEL_SELECTION })
          }
        }

        const attachLocal = (localId: SessionId): void => {
          if (localRef?.sessionId === localId) return
          detachLocal()
          localSessionId = localId
          let ref: SessionReference
          try {
            ref = ctx.sessions.retain(localId, { source: 'sharedExecution' })
          } catch (error) {
            localSessionId = undefined
            throw error
          }
          localRef = ref
          const modelFace = ref.binding.session.projections.faceOf('modelSelection')
          const syncLocalTitle = (): void => {
            if (localRef !== ref || !isPlaceholderTitle(currentTitle)) return
            const localTitle = ctx.sessions.list.getSnapshot().byId[localId]?.title
            if (!isPlaceholderTitle(localTitle)) applyTitle(localTitle)
          }
          const emit = (): void => {
            if (localRef !== ref) return
            const running = ref.binding.session.getSnapshot().running
            const entries = ref.binding.eventSource.getSnapshot().entries
            const modelSelection = modelFace.getSnapshot()
            publishLive({
              running,
              tailEntries: activeLiveTail(entries, running),
              modelSelection: modelSelection ?? EMPTY_MODEL_SELECTION,
            })
          }
          localUnsubSession = ref.binding.session.subscribe(emit)
          localUnsubEvents = ref.binding.eventSource.subscribe(emit)
          localUnsubModel = modelFace.subscribe(emit)
          localUnsubList = ctx.sessions.list.subscribe(syncLocalTitle)
          syncLocalTitle()
          emit()
        }

        const ensureLocal = async (signal?: AbortSignal, verify = false): Promise<SessionId> => {
          if (localRef !== undefined && !verify) return localRef.sessionId
          const requestSignal = AbortSignal.any(signal ? [signal, executionLifetime.signal] : [executionLifetime.signal])
          const target = await materialRequest<{ path: string } | { localId: SessionId }>(
            'collaboration-execution', { session_id: chat.id }, requestSignal)
          let localId: SessionId
          if ('localId' in target) localId = target.localId
          else {
            localId = await ctx.sessions.create({ cwd: target.path })
            requestSignal.throwIfAborted()
            await materialRequest('collaboration-execution', { session_id: chat.id, local_id: localId }, requestSignal)
          }
          requestSignal.throwIfAborted()
          attachLocal(localId)
          return localId
        }

        const source: ExternalSessionSource = {
          title: chat.title,
          ...(openOptions?.initialEmpty === true ? { initialBlank: true } : {}),
          ...(openOptions?.cwd ? { cwd: openOptions.cwd } : {}),
          zipExportRoute: `api/erp/material-library/collaboration-export?${new URLSearchParams({ sessionId: chat.id }).toString()}`,
          markdownExportRoute: `api/erp/material-library/collaboration-export?${
            new URLSearchParams({ sessionId: chat.id, format: 'markdown' }).toString()
          }`,
          executionSessionId: () => localSessionId,
          ensureExecutionSession: signal => ensureLocal(signal),
          subscribeLive(listener) {
            liveListeners.add(listener)
            listener(currentLive)
            return () => { liveListeners.delete(listener) }
          },
          async cancel() {
            if (localRef !== undefined) return localRef.binding.session.cancel()
            return { ok: true, value: { accepted: true } }
          },
          async read(range, signal) {
            try {
              const isAborted = (): boolean => signal.aborted
              const isFullRead = range.after === undefined && range.before === undefined
              if (isFullRead && skipInitialRemoteRead) {
                resetOverlayState()
                sawEmpty = true
                return { ok: true, value: { messages: [], hasMore: false, tailIndex: 0 } }
              }
              const wasLive = currentLive.running || currentLive.tailEntries.length > 0
              const [rows, fetchedOverlay] = await Promise.all([
                materialRequest<SharedEvent[]>('collaboration-events', { session_id: chat.id, ...range }, signal),
                materialRequest<LocalOverlay>('collaboration-local-overlay', { session_id: chat.id }, signal)
                  .catch(() => undefined),
              ])
              if (isAborted()) return { ok: false, error: denied() }
              const overlayFailed = fetchedOverlay === undefined
              if (isFullRead) resetOverlayState()
              if (rows.length === 0 && isFullRead) {
                sawEmpty = true
              } else if (sawEmpty && !notifiedEngaged && rows.length > 0) {
                notifiedEngaged = true
                options?.onSessionEngaged?.()
              }
              let overlay = fetchedOverlay ?? EMPTY_OVERLAY
              if (overlay.localId !== null && overlay.localId !== '') {
                attachLocal(overlay.localId as SessionId)
              }
              const isLiveNow = (): boolean => currentLive.running || currentLive.tailEntries.length > 0
              // If the local turn finished while this poll was in flight (or on the live stream
              // ahead of Host disk visibility), refresh the overlay once before deciding to defer.
              if (!overlayFailed && !isLiveNow() && overlay.activeCommandNos.length > 0) {
                const initialActive = new Set(overlay.activeCommandNos)
                const staleActive = rows.some((row) => {
                  if (row.command_no === undefined || !initialActive.has(row.command_no)) return false
                  const turn = overlay.commandToTurn[row.command_no]
                  return wasLive || (turn !== undefined && hasCompletedLocalTurn(turn))
                })
                if (staleActive) {
                  const refreshed = await materialRequest<LocalOverlay>(
                    'collaboration-local-overlay', { session_id: chat.id }, signal,
                  ).catch(() => undefined)
                  if (isAborted()) return { ok: false, error: denied() }
                  if (refreshed !== undefined) {
                    overlay = refreshed
                    if (overlay.localId !== null && overlay.localId !== '') {
                      attachLocal(overlay.localId as SessionId)
                    }
                  }
                }
              }
              if (!isPlaceholderTitle(overlay.title)) {
                applyTitle(overlay.title, { notify: true })
              }
              const activeCommands = new Set(overlay.activeCommandNos)
              const messages: ExternalSessionMessage[] = []
              const removedIndexes: number[] = []
              if (!overlayFailed && range.after !== undefined && plainRows.size > 0) {
                const upgradableByTurn = new Map<number, SharedEvent[]>()
                for (const row of [...plainRows.values()].sort((left, right) => left.event_no - right.event_no)) {
                  const localTurn = row.command_no === undefined ? undefined : overlay.commandToTurn[row.command_no]
                  const localEvents = localTurn === undefined ? undefined : overlay.turns[String(localTurn)]
                  if (localTurn === undefined || localEvents === undefined || localEvents.length === 0) continue
                  const group = upgradableByTurn.get(localTurn) ?? []
                  group.push(row)
                  upgradableByTurn.set(localTurn, group)
                }
                for (const [localTurn, group] of upgradableByTurn) {
                  const localEvents = overlay.turns[String(localTurn)]
                  if (localEvents === undefined || localEvents.length === 0) continue
                  let anchor = turnAnchorIndex.get(localTurn)
                  if (!emittedLocalTurns.has(localTurn)) {
                    const first = group[0]
                    if (first === undefined) continue
                    const firstRole = eventRole(first)
                    emittedLocalTurns.add(localTurn)
                    anchor = first.event_no
                    turnAnchorIndex.set(localTurn, anchor)
                    recordTurnAuthor(anchor, firstRole, authorOf(first))
                    messages.push({
                      id: first.id,
                      index: first.event_no,
                      time: Date.parse(first.created_at),
                      role: firstRole,
                      text: first.content,
                      localEvents,
                    })
                    plainRows.delete(first.event_no)
                    for (const sibling of group.slice(1)) {
                      recordTurnAuthor(anchor, eventRole(sibling), authorOf(sibling))
                      removedIndexes.push(sibling.event_no)
                      plainRows.delete(sibling.event_no)
                    }
                    continue
                  }
                  for (const sibling of group) {
                    if (anchor !== undefined) recordTurnAuthor(anchor, eventRole(sibling), authorOf(sibling))
                    removedIndexes.push(sibling.event_no)
                    plainRows.delete(sibling.event_no)
                  }
                }
              }
              let tailIndex: number | undefined
              for (const row of rows) {
                if (overlayFailed && (wasLive || isLiveNow())) {
                  // Leave an in-flight local turn in the live overlay when the local overlay read transiently fails.
                  break
                }
                const localTurn = row.command_no === undefined ? undefined : overlay.commandToTurn[row.command_no]
                if (row.command_no !== undefined && activeCommands.has(row.command_no)
                  && (wasLive || isLiveNow() || localSessionOpening() || (localTurn !== undefined && hasCompletedLocalTurn(localTurn)))) {
                  // Leave this in-flight or just-finished local turn out of plain history until overlay.turns contains it.
                  break
                }
                tailIndex = row.event_no
                const role = eventRole(row)
                const person = authorOf(row)
                const localEvents = localTurn === undefined ? undefined : overlay.turns[String(localTurn)]
                if (localTurn !== undefined && localEvents !== undefined && localEvents.length > 0) {
                  if (emittedLocalTurns.has(localTurn)) {
                    const anchor = turnAnchorIndex.get(localTurn)
                    if (anchor !== undefined) recordTurnAuthor(anchor, role, person)
                    continue
                  }
                  emittedLocalTurns.add(localTurn)
                  turnAnchorIndex.set(localTurn, row.event_no)
                  recordTurnAuthor(row.event_no, role, person)
                  messages.push({
                    id: row.id,
                    index: row.event_no,
                    time: Date.parse(row.created_at),
                    role,
                    text: row.content,
                    localEvents,
                  })
                  continue
                }
                if (row.command_no !== undefined && (overlayFailed || overlay.localId !== null || localSessionId !== undefined)) {
                  plainRows.set(row.event_no, row)
                }
                authors.set(row.event_no, role === 'assistant' ? { assistant: person } : { user: person })
                messages.push({
                  id: row.id,
                  index: row.event_no,
                  time: Date.parse(row.created_at),
                  role,
                  text: row.content,
                })
              }
              return {
                ok: true,
                value: {
                  messages,
                  hasMore: (rows[0]?.event_no ?? 1) > 1,
                  ...(tailIndex === undefined ? {} : { tailIndex }),
                  ...(removedIndexes.length === 0 ? {} : { removedIndexes }),
                },
              }
            } catch (error) {
              const message = error instanceof MaterialRequestError && error.message ? error.message : undefined
              return { ok: false, error: message ? new RemoteError('erp-shared-chat/unavailable', message, {}) : denied() }
            }
          },
          async send(content, command_no, signal) {
            if (content.some(part => part.type !== 'text')) return {
              ok: false, error: new RemoteError('erp-shared-chat/read-failed', '共享回复目前支持文字', {}),
            }
            const text = content.map(part => part.type === 'text' ? part.text : '').join('\n').trim()
            if (!text || Array.from(text).length > 6000) return {
              ok: false, error: new RemoteError('erp-shared-chat/read-failed', '请输入 1 到 6000 字的回复', {}),
            }
            try {
              const requestSignal = AbortSignal.any(signal ? [signal, executionLifetime.signal] : [executionLifetime.signal])
              await ensureLocal(requestSignal, true)
              if (localRef === undefined) return { ok: false, error: denied() }
              return await localRef.binding.session.prompt([{ type: 'text', text }], 'queue', requestSignal, command_no)
            } catch (error) {
              const message = error instanceof MaterialRequestError && error.message ? error.message : undefined
              return { ok: false, error: message ? new RemoteError('erp-shared-chat/unavailable', message, {}) : denied() }
            }
          },
        }
        const dispose = ctx.sessions.registerExternal(id, source)
        existing = {
          remoteId: chat.id,
          baseId: chat.knowledge_base_id,
          authors,
          resetOverlayState,
          liveListeners,
          attachLocal,
          detachLocal,
          applyTitle,
          dispose,
        }
        registered.set(id, existing)
      } else {
        if (chat.knowledge_base_id) existing.baseId = chat.knowledge_base_id
        existing.applyTitle(chat.title)
      }
      if (existing.baseId) latestByBase.set(existing.baseId, id)
      if (initialLocalId !== undefined) existing.attachLocal(initialLocalId)
      ctx.uiWorkspace.openSession(id)
      return id
    },
  }
}

export type SharedNativeSessions = ReturnType<typeof sharedNativeSessions>
