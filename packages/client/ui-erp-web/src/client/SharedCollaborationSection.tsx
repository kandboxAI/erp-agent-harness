import { useCallback, useEffect, useRef, useState } from 'react'
import {
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
  IconTriangleRightFillRegular,
  IconUsersOutlineRegular,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SharedSession } from './shared-chat-resource.ts'
import {
  invalidateMaterialBasesCache,
  materialRequest,
  requestMaterialBases,
} from './material-library-request.ts'
import css from './SharedCollaborationSection.module.css'

export type SharedKnowledgeBase = {
  readonly id: string
  readonly knowledge_base_name: string
  readonly project_id?: string | null
  readonly can_contribute?: boolean
  readonly has_collaboration_chats?: boolean
  readonly collaboration_sessions?: {
    readonly items: readonly SharedSession[]
    readonly more: boolean
  }
}

type FolderState = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly items: readonly SharedSession[]
  readonly more: boolean
  readonly loadingMore: boolean
}

export type SharedCollaborationSectionFace = {
  readonly openShared: (chat: SharedSession) => void
  readonly startSharedSession: (baseId: string) => Promise<void>
  readonly onAccountChange?: ((listener: () => void) => () => void) | undefined
  readonly subscribeRefresh?: ((listener: (baseId?: string) => void) => () => void) | undefined
}

type Props = Pick<PropsRuntime<'sidebar.workspaces.sections'>, 'useSessions'>
  & PropsLocale<'erpWeb'>
  & InjectFace<SharedCollaborationSectionFace>

const EMPTY_FOLDER: FolderState = { status: 'idle', items: [], more: false, loadingMore: false }

/**
 * Shared collaboration section rendered below Workspaces in the sidebar:
 * each accessible ERP knowledge library is a collapsible folder containing its shared sessions.
 */
export function SharedCollaborationSection({
  t, useSessions, openShared, startSharedSession, onAccountChange, subscribeRefresh,
}: Props) {
  const [bases, setBases] = useState<readonly SharedKnowledgeBase[]>([])
  const [basesStatus, setBasesStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({})
  const [folders, setFolders] = useState<Readonly<Record<string, FolderState>>>({})
  const [startingBaseId, setStartingBaseId] = useState<string>()
  const [revision, setRevision] = useState(0)
  const folderControllers = useRef(new Map<string, AbortController>())
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const basesRef = useRef(bases)
  basesRef.current = bases

  const activeSessionId = useSessions((state) => {
    for (const summary of Object.values(state.byId)) {
      if ((summary.retainedBy.mainView ?? 0) > 0) return summary.id
    }
    return undefined
  })
  const sessionsById = useSessions(state => state.byId)

  const loadFolder = useCallback(async (baseId: string, before?: string) => {
    const previous = folderControllers.current.get(baseId)
    if (before === undefined) previous?.abort()
    const controller = new AbortController()
    folderControllers.current.set(baseId, controller)
    setFolders((current) => {
      const existing = current[baseId] ?? EMPTY_FOLDER
      return {
        ...current,
        [baseId]: before === undefined
          ? { ...existing, status: 'loading', loadingMore: false }
          : { ...existing, loadingMore: true },
      }
    })
    try {
      const page = await materialRequest<{ items: SharedSession[]; more: boolean }>(
        'collaboration-sessions',
        before === undefined ? { base_id: baseId } : { base_id: baseId, before },
        controller.signal,
      )
      if (controller.signal.aborted) return
      setFolders((current) => {
        const existing = current[baseId] ?? EMPTY_FOLDER
        const merged = before === undefined
          ? page.items
          : [...existing.items, ...page.items.filter(item => !existing.items.some(prev => prev.id === item.id))]
        return {
          ...current,
          [baseId]: { status: 'ready', items: merged, more: page.more, loadingMore: false },
        }
      })
    } catch {
      if (controller.signal.aborted) return
      setFolders((current) => {
        const existing = current[baseId] ?? EMPTY_FOLDER
        return {
          ...current,
          [baseId]: { ...existing, status: 'error', loadingMore: false },
        }
      })
    }
  }, [])

  useEffect(() => () => {
    for (const controller of folderControllers.current.values()) controller.abort()
    folderControllers.current.clear()
  }, [])

  useEffect(() => onAccountChange?.(() => {
    invalidateMaterialBasesCache()
    for (const controller of folderControllers.current.values()) controller.abort()
    folderControllers.current.clear()
    setFolders({})
    setRevision(value => value + 1)
  }), [onAccountChange])

  useEffect(() => subscribeRefresh?.((baseId) => {
    invalidateMaterialBasesCache()
    if (baseId !== undefined) {
      setExpanded(current => ({ ...current, [baseId]: true }))
      if (basesRef.current.some(base => base.id === baseId)) {
        void loadFolder(baseId)
        return
      }
    }
    setRevision(value => value + 1)
  }), [loadFolder, subscribeRefresh])

  useEffect(() => {
    const controller = new AbortController()
    const isAborted = (): boolean => controller.signal.aborted
    if (basesRef.current.length === 0) setBasesStatus('loading')
    void (async () => {
      const rows = await requestMaterialBases<SharedKnowledgeBase>({
        force: revision > 0,
        signal: controller.signal,
      })
      if (isAborted()) return
      let visible: readonly SharedKnowledgeBase[]
      if (rows.some(row => typeof row.has_collaboration_chats === 'boolean')) {
        visible = rows.filter(row => row.project_id || row.has_collaboration_chats === true)
      } else if (rows.length > 0) {
        const page = await materialRequest<{ items: SharedSession[]; more: boolean }>(
          'collaboration-sessions', {}, controller.signal,
        )
        if (isAborted()) return
        const ids = new Set(page.items.flatMap(item => item.knowledge_base_id === undefined ? [] : [item.knowledge_base_id]))
        const names = new Set(page.items.flatMap(item => item.knowledge_base_name === undefined ? [] : [item.knowledge_base_name]))
        visible = rows.filter(row => ids.has(row.id) || names.has(row.knowledge_base_name))
      } else {
        visible = []
      }
      const sorted = [...visible].sort((a, b) => Number(Boolean(b.project_id)) - Number(Boolean(a.project_id)))
      setBases(sorted)
      setBasesStatus('ready')
      const bundledFolders: Record<string, FolderState> = {}
      const missingIds: string[] = []
      for (const base of sorted) {
        if (base.collaboration_sessions !== undefined) {
          bundledFolders[base.id] = {
            status: 'ready',
            items: base.collaboration_sessions.items,
            more: base.collaboration_sessions.more,
            loadingMore: false,
          }
        } else if (expandedRef.current[base.id] !== false) {
          missingIds.push(base.id)
        }
      }
      if (Object.keys(bundledFolders).length > 0) {
        setFolders(current => ({ ...current, ...bundledFolders }))
      }
      for (const baseId of missingIds) void loadFolder(baseId)
    })().catch(() => {
      if (isAborted()) return
      setBasesStatus('error')
    })
    return () => { controller.abort() }
  }, [loadFolder, revision])

  const toggleFolder = (baseId: string): void => {
    const nextOpen = expanded[baseId] === false
    setExpanded(current => ({ ...current, [baseId]: nextOpen }))
    if (nextOpen) {
      const state = folders[baseId]
      if (state === undefined || state.status === 'idle' || state.status === 'error') {
        void loadFolder(baseId)
      }
    }
  }

  const handleStart = async (baseId: string): Promise<void> => {
    if (startingBaseId !== undefined) return
    setStartingBaseId(baseId)
    try {
      await startSharedSession(baseId)
      setExpanded(current => ({ ...current, [baseId]: true }))
      const state = folders[baseId]
      if (state === undefined || state.status === 'idle' || state.status === 'error') {
        void loadFolder(baseId)
      }
    } catch {
      // Errors are surfaced or cancelled cleanly without disrupting existing rows.
    } finally {
      setStartingBaseId(undefined)
    }
  }

  return (
    <section className={css.section} aria-label={t('collaborationSectionTitle')}>
      <div className={css.sectionHeader}>
        <span className={css.sectionLabel}>{t('collaborationSectionTitle')}</span>
        <Tooltip label={t('libraryRefresh')} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('libraryRefresh')}
            disabled={basesStatus === 'loading'}
            onClick={() => {
              invalidateMaterialBasesCache()
              setRevision(value => value + 1)
            }}
          >
            <IconRefreshOutlineRegular size={15} />
          </button>
        </Tooltip>
      </div>

      {basesStatus === 'error' && (
        <div className={css.sectionStatus} role="alert">
          <span>{t('sharedChatReadFailed')}</span>
          <button
            type="button"
            className={css.textButton}
            onClick={() => {
              invalidateMaterialBasesCache()
              setRevision(value => value + 1)
            }}
          >
            {t('libraryRefresh')}
          </button>
        </div>
      )}

      {basesStatus === 'loading' && bases.length === 0 && (
        <div className={css.sectionStatus} role="status">{t('libraryLoading')}</div>
      )}

      {basesStatus === 'ready' && bases.length === 0 && (
        <div className={css.sectionStatus}>{t('sharedChatNoSessions')}</div>
      )}

      {bases.length > 0 && (
        <ul className={css.list} role="tree" aria-label={t('collaborationSectionTitle')}>
          {bases.map((base) => {
            const isOpen = expanded[base.id] !== false
            const folder = folders[base.id] ?? EMPTY_FOLDER
            const lastId = folder.items.at(-1)?.id
            return (
              <li key={base.id} role="treeitem" aria-expanded={isOpen}>
                <div className={css.folderRow}>
                  <button
                    type="button"
                    className={css.folderTrigger}
                    onClick={() => { toggleFolder(base.id) }}
                  >
                    <span className={isOpen ? `${css.chevron} ${css.chevronOpen}` : css.chevron} aria-hidden="true">
                      <IconTriangleRightFillRegular size={8} />
                    </span>
                    <span className={css.iconSlot} aria-hidden="true">
                      <IconUsersOutlineRegular size={15} />
                    </span>
                    <span className={css.folderLabel} title={base.knowledge_base_name}>
                      {base.project_id && (base.can_contribute ? t('projectPrefix') : t('readOnlyProjectPrefix'))}
                      {base.knowledge_base_name}
                    </span>
                  </button>
                  {(!base.project_id || base.can_contribute) && <Tooltip label={t('collaborationOpen')} side="right" delayMs={400} portal>
                    <button
                      type="button"
                      className={css.folderAction}
                      aria-label={`${t('collaborationOpen')} · ${base.knowledge_base_name}`}
                      disabled={startingBaseId !== undefined}
                      onClick={(event) => {
                        event.stopPropagation()
                        void handleStart(base.id)
                      }}
                    >
                      <IconNewChatOutlineRegular size={15} />
                    </button>
                  </Tooltip>}
                </div>

                {isOpen && (
                  <div role="group">
                    {folder.status === 'loading' && folder.items.length === 0 && (
                      <div className={css.statusRow} role="status">{t('libraryLoading')}</div>
                    )}
                    {folder.status === 'error' && (
                      <div className={css.statusRow} role="alert">
                        <span>{t('sharedChatReadFailed')}</span>
                        <button
                          type="button"
                          className={css.textButton}
                          onClick={() => { void loadFolder(base.id) }}
                        >
                          {t('libraryRefresh')}
                        </button>
                      </div>
                    )}
                    {folder.status === 'ready' && folder.items.length === 0 && (
                      <div className={css.statusRow}>{t('sharedChatNoSessions')}</div>
                    )}
                    {folder.items.length > 0 && (
                      <ul className={css.sessionList}>
                        {folder.items.map((item) => {
                          const externalId = `erp-shared-${item.id}`
                          const selected = activeSessionId === externalId
                          const running = sessionsById[externalId as keyof typeof sessionsById]?.running === true
                          return (
                            <li key={item.id}>
                              <button
                                type="button"
                                className={selected ? `${css.sessionRow} ${css.sessionRowSelected}` : css.sessionRow}
                                aria-current={selected ? 'page' : undefined}
                                onClick={() => { openShared({ ...item, knowledge_base_name: base.knowledge_base_name }) }}
                              >
                                {running && <StateDot state="ongoing" />}
                                <span className={css.sessionTitle} title={item.title}>{item.title}</span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                    {folder.more && lastId !== undefined && (
                      <div className={css.loadMoreRow}>
                        <button
                          type="button"
                          className={css.textButton}
                          disabled={folder.loadingMore}
                          onClick={() => { void loadFolder(base.id, lastId) }}
                        >
                          {t(folder.loadingMore ? 'libraryLoading' : 'sharedChatMoreSessions')}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
