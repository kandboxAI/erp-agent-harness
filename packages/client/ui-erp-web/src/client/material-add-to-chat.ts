/** Target session resolution and composer reference insertion for Material Library "add to chat" actions. */
import type { ReferenceInsert } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SharedSession } from './shared-chat-resource.ts'
import type { ChatReferenceItem, MaterialFace } from './MaterialLibrary.tsx'
import { materialRequest } from './material-library-request.ts'
import type { SharedNativeSessions } from './shared-native-session.ts'

/** Minimal client services required to route a Material Library reference into a conversation composer. */
export interface MaterialAddToChatDeps<TScope = object> {
  readonly sessions: {
    readonly list: {
      readonly getSnapshot: () => {
        readonly ids: readonly SessionId[]
        readonly byId: Readonly<Record<string, {
          readonly id: SessionId
          readonly origin?: string
          readonly updatedAt: number
        } | undefined>>
      }
    }
    readonly isExternal: (id: SessionId) => boolean
    readonly externalExecutionSessionId?: (id: SessionId) => SessionId | undefined
    readonly scope: (id: SessionId) => TScope | undefined
    readonly create: () => Promise<SessionId>
  }
  readonly workspaces: {
    readonly list: {
      readonly getSnapshot: () => { readonly archivedSessionIds: readonly SessionId[] }
    }
  }
  readonly layout: {
    readonly beginNavigation: () => AbortSignal
  }
  readonly uiWorkspace: {
    readonly openSession: (id: SessionId) => void
  }
  readonly inputFor: (actx: TScope) => {
    readonly insertReferences: (references: readonly ReferenceInsert[]) => boolean
    readonly focus: () => void
  }
  readonly shared: Pick<SharedNativeSessions, 'remoteId' | 'baseId' | 'latestForBase' | 'open'>
  readonly getLastMainSessionId: () => SessionId | undefined
  readonly createAndOpenSharedSession: (baseId: string, signal: AbortSignal) => Promise<SessionId>
  readonly t: (key: 'libraryPersonalInSharedChatBlocked' | 'libraryAddToChatFailed' | 'libraryAddToChatBusy') => string
}

function escapeKnowledgeLabel(name: string): string {
  return name.replace(/[\r\n]/g, ' ').replace(/[\\\]]/g, '\\$&')
}

function formatLocalMention(path: string): string | undefined {
  if (/[\u0000-\u001f\u007f-\u009f"]/u.test(path)) return undefined
  return /\s/u.test(path) ? `@"${path}"` : `@${path}`
}

/**
 * Create the Material Library `addToChat` handler that routes shared-library documents
 * to a shared session owned by the same knowledge base (reusing the active/latest one or
 * creating one when none exists) while keeping local and personal files on the recent main session.
 * @param deps - Workspace, session, shared-session, and composer input adapters.
 * @returns An async handler suitable for `MaterialFace.addToChat`.
 */
export function createMaterialAddToChat<TScope>(deps: MaterialAddToChatDeps<TScope>): NonNullable<MaterialFace['addToChat']> {
  const resolveRecentTargetSession = async (): Promise<SessionId> => {
    const catalog = deps.sessions.list.getSnapshot()
    const archived = new Set(deps.workspaces.list.getSnapshot().archivedSessionIds)
    const lastMainSessionId = deps.getLastMainSessionId()
    if (lastMainSessionId !== undefined && !archived.has(lastMainSessionId)) {
      const retained = catalog.byId[lastMainSessionId]
      if (retained !== undefined || deps.sessions.isExternal(lastMainSessionId)) {
        return lastMainSessionId
      }
    }
    const recent = catalog.ids
      .flatMap((id) => {
        const summary = catalog.byId[id]
        return summary !== undefined && summary.origin !== 'subagent' && !archived.has(summary.id)
          ? [summary] : []
      })
      .sort((left, right) => right.updatedAt - left.updatedAt)[0]
    if (recent !== undefined) return recent.id
    return deps.sessions.create()
  }

  const resolveSharedTargetSession = async (
    baseId: string,
    signal: AbortSignal,
  ): Promise<{ readonly sessionId: SessionId; readonly opened: boolean }> => {
    const archived = new Set(deps.workspaces.list.getSnapshot().archivedSessionIds)
    const lastMainSessionId = deps.getLastMainSessionId()
    if (
      lastMainSessionId !== undefined
      && !archived.has(lastMainSessionId)
      && deps.shared.baseId(lastMainSessionId) === baseId
      && deps.sessions.isExternal(lastMainSessionId)
    ) {
      return { sessionId: lastMainSessionId, opened: false }
    }
    const page = await materialRequest<{ items: SharedSession[]; more: boolean }>(
      'collaboration-sessions',
      { base_id: baseId },
      signal,
    )
    signal.throwIfAborted()
    const latest = page.items[0]
    if (latest !== undefined) {
      const sessionId = deps.shared.open({
        ...latest,
        knowledge_base_id: latest.knowledge_base_id ?? baseId,
      })
      return { sessionId, opened: true }
    }
    const cached = deps.shared.latestForBase(baseId)
    if (cached !== undefined && !archived.has(cached) && deps.sessions.isExternal(cached)) {
      return { sessionId: cached, opened: false }
    }
    const sessionId = await deps.createAndOpenSharedSession(baseId, signal)
    return { sessionId, opened: true }
  }

  return async (items: readonly ChatReferenceItem[]) => {
    if (items.length === 0) return
    const sharedBaseId = items.find(item => item.kind === 'shared')?.baseId
    let targetSessionId: SessionId
    let opened = false
    if (sharedBaseId !== undefined) {
      if (items.some(item => item.kind === 'personal')) {
        throw new Error(deps.t('libraryPersonalInSharedChatBlocked'))
      }
      const signal = deps.layout.beginNavigation()
      const resolved = await resolveSharedTargetSession(sharedBaseId, signal)
      if (!resolved.opened) signal.throwIfAborted()
      targetSessionId = resolved.sessionId
      opened = resolved.opened
    } else {
      targetSessionId = await resolveRecentTargetSession()
      const isSharedTarget = deps.shared.remoteId(targetSessionId) !== undefined
        || deps.sessions.isExternal(targetSessionId)
      if (isSharedTarget && items.some(item => item.kind === 'personal')) {
        throw new Error(deps.t('libraryPersonalInSharedChatBlocked'))
      }
    }

    const backingTargetId = deps.sessions.externalExecutionSessionId?.(targetSessionId) ?? targetSessionId
    const references: ReferenceInsert[] = []
    for (const item of items) {
      if (item.kind === 'local') {
        const resolved = await materialRequest<{ path: string; name: string }>('resolve-local', {
          sessionId: item.delivery.sessionId,
          seq: item.delivery.seq,
          index: item.delivery.index,
          targetSessionId: backingTargetId,
        })
        const mention = formatLocalMention(resolved.path)
        if (mention === undefined) throw new Error(deps.t('libraryAddToChatFailed'))
        references.push({
          source: 'reference',
          ref: mention,
          label: resolved.name || item.name,
          appearance: 'file',
          clipboardText: mention,
        })
      } else {
        const escaped = escapeKnowledgeLabel(item.name)
        const ref = `@[${escaped}](knowledge-doc:${item.kind}:${item.id})`
        references.push({
          source: 'knowledge',
          ref,
          label: item.name,
          appearance: 'knowledge',
          clipboardText: ref,
        })
      }
    }

    if (!opened) deps.uiWorkspace.openSession(targetSessionId)
    const focusAfterMount = (): void => {
      const schedule = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb: () => void) => { queueMicrotask(cb) }
      schedule(() => {
        const actx = deps.sessions.scope(targetSessionId)
        if (actx !== undefined) deps.inputFor(actx).focus()
      })
    }
    const insertNow = (): boolean => {
      const actx = deps.sessions.scope(targetSessionId)
      if (actx === undefined) return false
      const applied = deps.inputFor(actx).insertReferences(references)
      if (applied) focusAfterMount()
      return applied
    }
    if (insertNow()) return
    const applied = await new Promise<boolean>((resolve) => {
      queueMicrotask(() => { resolve(insertNow()) })
    })
    if (!applied) throw new Error(deps.t('libraryAddToChatBusy'))
  }
}
