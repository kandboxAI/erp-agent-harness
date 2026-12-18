/** Optional knowledge-base and knowledge-document references supplied by the authenticated Host. */
import type { Context } from '@deepseek-ai/cordis'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { IconDatabaseOutlineRegular, IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { NS } from './locales.ts'

interface BaseOption {
  knowledge_base_id: Branded<'ErpKnowledgeBaseId'> | 'personal'
  knowledge_base_name: string
}

interface DocumentOption {
  scope: 'shared' | 'personal'
  document_id: Branded<'ErpKnowledgeDocumentId'>
  document_name: string
  knowledge_base_name: string
}

type KnowledgeOption =
  | { kind: 'base'; base: BaseOption }
  | { kind: 'doc'; document: DocumentOption }

const UUID_PATTERN = /^[0-9a-f-]{36}$/
const FULL_SNAPSHOT_LIMIT = 50
const SNAPSHOT_TTL_MS = 15_000
const SEARCH_DEBOUNCE_MS = 120

interface KnowledgeOptions {
  readonly bases: readonly BaseOption[]
  readonly documents: readonly DocumentOption[]
}

interface SnapshotEntry {
  readonly expiresAt: number
  readonly options: KnowledgeOptions
}

function escapeLabel(name: string): string {
  return name.replace(/[\r\n]/g, ' ').replace(/[\\\]]/g, '\\$&')
}

function filterLocally(options: KnowledgeOptions, rawQuery: string): KnowledgeOptions {
  const needle = rawQuery.trim().toLowerCase()
  if (needle === '') return options
  return {
    bases: options.bases.filter(base => base.knowledge_base_name.toLowerCase().includes(needle)),
    documents: options.documents.filter(doc =>
      doc.document_name.toLowerCase().includes(needle)
      || doc.knowledge_base_name.toLowerCase().includes(needle)),
  }
}

function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function baseOf(row: unknown): BaseOption {
  if (row === null || typeof row !== 'object'
      || !('knowledge_base_id' in row) || typeof row.knowledge_base_id !== 'string'
      || (row.knowledge_base_id !== 'personal' && !UUID_PATTERN.test(row.knowledge_base_id))
      || !('knowledge_base_name' in row) || typeof row.knowledge_base_name !== 'string') {
    throw new Error('Invalid knowledge base option')
  }
  return {
    knowledge_base_id: row.knowledge_base_id as BaseOption['knowledge_base_id'],
    knowledge_base_name: row.knowledge_base_name,
  }
}

function documentOf(row: unknown): DocumentOption {
  if (row === null || typeof row !== 'object'
      || !('scope' in row) || (row.scope !== 'shared' && row.scope !== 'personal')
      || !('document_id' in row) || typeof row.document_id !== 'string'
      || !UUID_PATTERN.test(row.document_id)
      || !('document_name' in row) || typeof row.document_name !== 'string'
      || !('knowledge_base_name' in row) || typeof row.knowledge_base_name !== 'string') {
    throw new Error('Invalid knowledge document option')
  }
  return {
    scope: row.scope,
    document_id: row.document_id as DocumentOption['document_id'],
    document_name: row.document_name,
    knowledge_base_name: row.knowledge_base_name,
  }
}

function optionsOf(value: unknown): { bases: BaseOption[]; documents: DocumentOption[] } {
  if (value === null || typeof value !== 'object' || !('bases' in value) || !Array.isArray(value.bases)) {
    throw new Error('Invalid knowledge base response')
  }
  const bases = value.bases.map(baseOf)
  const documents = 'documents' in value && Array.isArray(value.documents) ? value.documents.map(documentOf) : []
  return { bases, documents }
}

function parseOption(raw: string | undefined): KnowledgeOption {
  const value: unknown = JSON.parse(raw ?? 'null')
  if (value !== null && typeof value === 'object' && 'document_id' in value) {
    return { kind: 'doc', document: documentOf(value) }
  }
  return { kind: 'base', base: baseOf(value) }
}

/**
 * Register knowledge picking when the Host publishes its authenticated endpoint.
 * @param ctx - Reference plugin context owning menu and source disposal.
 * @returns Whether the Host offers knowledge-base discovery.
 */
export function registerKnowledgeReferences(ctx: Context): boolean {
  const path = (globalThis as { __DSH_KNOWLEDGE_BASES_PATH__?: string }).__DSH_KNOWLEDGE_BASES_PATH__
  if (path === undefined) return false
  if (!path.startsWith('/api/') || path.startsWith('//')) throw new Error('Invalid knowledge base endpoint')
  ctx.inject(['commandUi', 'conversation'], (scope) => {
    const t = scope.locale.bind(NS)
    const sessions = scope.get('sessions') as ISessions
    const snapshots = new Map<string, SnapshotEntry>()
    const inFlightEmpty = new Map<string, Promise<KnowledgeOptions>>()
    const clearCache = (): void => {
      snapshots.clear()
      inFlightEmpty.clear()
    }
    const desktop = (globalThis as { erpDesktop?: { onErpPreviewInvalidated?: (listener: () => void) => () => void } }).erpDesktop
    const onAccountChange = desktop?.onErpPreviewInvalidated
    if (onAccountChange !== undefined) scope.effect(() => onAccountChange(clearCache), 'ui-reference: knowledge cache invalidation')
    scope.effect(() => clearCache, 'ui-reference: knowledge cache cleanup')
    const toRows = (options: KnowledgeOptions) => [
      ...options.bases.map(base => ({
        name: base.knowledge_base_name, label: base.knowledge_base_name,
        section: t('knowledge.label'), icon: IconDatabaseOutlineRegular,
        value: JSON.stringify(base),
      })),
      ...options.documents.map(doc => ({
        name: doc.document_name, label: doc.document_name,
        description: doc.knowledge_base_name,
        section: t('knowledge.documents'), icon: IconLayersOutlineRegular,
        value: JSON.stringify(doc),
      })),
    ]
    const fetchOptions = async (targetId: string, isShared: boolean, term: string, signal?: AbortSignal): Promise<KnowledgeOptions> => {
      const url = new URL(path, globalThis.location.origin)
      url.searchParams.set('sessionId', targetId)
      url.searchParams.set('query', term)
      url.searchParams.set('includeDocs', '1')
      url.searchParams.set('includePersonal', isShared ? '0' : '1')
      const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...signal === undefined ? {} : { signal } })
      if (!response.ok) throw new Error(t('knowledge.loadFailed'))
      return optionsOf(await response.json())
    }
    const source: InputTriggerSource = {
      trigger: '@', name: 'knowledge', order: 1, showGroupTitle: false,
      async candidates(session, { query, quoted, drilled, signal }) {
        if (quoted === true) return []
        const explicit = query.startsWith('kb:')
        if (!explicit && (drilled || query.includes('/') || query.includes('\\'))) return []
        const isShared = sessions.isExternal(session.sessionId)
        const targetId = sessions.externalExecutionSessionId?.(session.sessionId) ?? session.sessionId
        const term = explicit ? query.slice(3) : query
        const cacheKey = `${targetId}:${isShared ? '0' : '1'}`
        const load = async (): Promise<KnowledgeOptions> => {
          const cached = snapshots.get(cacheKey)
          if (cached !== undefined && cached.expiresAt > Date.now()) {
            return filterLocally(cached.options, term)
          }
          if (cached !== undefined) snapshots.delete(cacheKey)
          if (term === '') {
            let pending = inFlightEmpty.get(cacheKey)
            if (pending === undefined) {
              pending = fetchOptions(targetId, isShared, '').then((options) => {
                if (options.bases.length < FULL_SNAPSHOT_LIMIT && options.documents.length < FULL_SNAPSHOT_LIMIT) {
                  snapshots.set(cacheKey, { expiresAt: Date.now() + SNAPSHOT_TTL_MS, options })
                }
                return options
              }).finally(() => {
                if (inFlightEmpty.get(cacheKey) === pending) inFlightEmpty.delete(cacheKey)
              })
              inFlightEmpty.set(cacheKey, pending)
            }
            const options = await pending
            if (signal.aborted) return { bases: [], documents: [] }
            return options
          }
          const pendingEmpty = inFlightEmpty.get(cacheKey)
          if (pendingEmpty !== undefined) {
            const options = await pendingEmpty.catch(() => undefined)
            if (signal.aborted) return { bases: [], documents: [] }
            if (options !== undefined && options.bases.length < FULL_SNAPSHOT_LIMIT && options.documents.length < FULL_SNAPSHOT_LIMIT) {
              return filterLocally(options, term)
            }
          }
          if (!await delay(SEARCH_DEBOUNCE_MS, signal)) return { bases: [], documents: [] }
          return fetchOptions(targetId, isShared, term, signal)
        }
        try {
          return toRows(await load())
        } catch (error) {
          if (explicit || signal.aborted) throw error
          return []
        }
      },
      header(_session, { query }) {
        return query.startsWith('kb:') ? [{ label: t('knowledge.searchHint'), value: '', current: true }] : undefined
      },
      onPick({ candidate }) {
        const picked = parseOption(candidate.value)
        if (picked.kind === 'doc') {
          const { document: doc } = picked
          const label = escapeLabel(doc.document_name)
          const ref = `@[${label}](knowledge-doc:${doc.scope}:${doc.document_id})`
          return {
            insert: {
              source: 'knowledge',
              ref,
              label: doc.document_name,
              appearance: 'knowledge',
              clipboardText: ref,
            },
          }
        }
        const { base } = picked
        const label = escapeLabel(base.knowledge_base_name)
        const ref = `@[${label}](knowledge-base:${base.knowledge_base_id})`
        return {
          insert: {
            source: 'knowledge',
            ref,
            label: base.knowledge_base_name,
            appearance: 'knowledge',
            clipboardText: ref,
          },
        }
      },
      codec: { clipboardText: ref => ref, serialize: ref => Promise.resolve(ref) },
    }
    scope.effect(() => scope.inputTriggers.registerSource(source), 'ui-reference: knowledge source')
    scope.effect(() => scope.commandUi.register({
      name: 'knowledge', label: () => t('knowledge.label'),
      description: () => t('knowledge.description'), icon: IconDatabaseOutlineRegular,
      available: session => sessions.binding(session.sessionId) !== undefined,
      ui: {
        kind: 'action',
        run(session) {
          // 指令选中后仍会关闭旧菜单；下一微任务再打开知识库列表。
          queueMicrotask(() => {
            const actx = sessions.scope(session.sessionId)
            if (actx === undefined) return
            const input = scope.conversation.input.for(actx)
            const applied = actx.bail('slash/input-insert-text', {
              text: '@kb:', span: { start: 0, end: 0, draftRev: input.state.getSnapshot().draftRev },
            })
            if (applied !== true) return
            scope.inputTriggers.sessionOf(actx).toggleSource('knowledge', {
              trigger: '@', query: 'kb:', quoted: false, position: 'inline',
              span: { start: 0, end: 4, draftRev: input.state.getSnapshot().draftRev },
            })
          })
        },
      },
    }), 'ui-reference: knowledge command')
  })
  return true
}
