import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  FileTypeIcon,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconPauseOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconWarningTriangleOutlineRegular,
  Modal,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ErpWebLocaleKey } from './locales.ts'
import { CloudUploadIcon } from './MaterialLibraryEntry.tsx'
import { materialRequest } from './material-library-request.ts'
import css from './SharedFilesDialog.module.css'

/** One file entry reported by the Desktop Host collaboration sync endpoint. */
export type SharedFileRow = {
  readonly name: string
  readonly status: string
  readonly version?: number | undefined
  readonly documentId?: string | undefined
  readonly localExists?: boolean | undefined
  readonly localOnly?: boolean | undefined
  readonly canUpload?: boolean | undefined
  readonly size?: number | undefined
  readonly updatedAt?: number | undefined
}

/** Sync state snapshot returned by `collaboration-file-sync`. */
export type SharedFilesSyncState = {
  readonly enabled: boolean
  readonly busy?: boolean | undefined
  readonly unchanged?: boolean | undefined
  readonly watching?: boolean | undefined
  readonly baseId?: string | undefined
  readonly cwd?: string | undefined
  readonly rows?: readonly SharedFileRow[] | undefined
}

type SyncAction = 'poll' | 'watch' | 'pause' | 'enable' | 'refresh' | 'upload'
type FilterMode = 'all' | 'attention' | 'local' | 'synced'
type BadgeTone = 'success' | 'active' | 'warning' | 'danger' | 'neutral'

type StatusClassification = {
  readonly category: 'synced' | 'attention' | 'local'
  readonly tone: BadgeTone
  readonly badgeKey: ErpWebLocaleKey
  readonly priority: 0 | 1 | 2
  readonly showDetail: boolean
  readonly isConflict: boolean
}

const PAGE_SIZE = 30
const MAX_UPLOAD_BATCH = 50
const EMPTY_UPLOADING: ReadonlySet<string> = new Set()

function classifyRowStatus(raw: string, localOnly?: boolean): StatusClassification {
  if (/^\u5df2\u540c\u6b65$/u.test(raw)) {
    return { category: 'synced', tone: 'success', badgeKey: 'sharedFilesBadgeSynced', priority: 2, showDetail: false, isConflict: false }
  }
  if (/\u51b2\u7a81|\u540c\u540d/u.test(raw)) {
    return { category: 'attention', tone: 'danger', badgeKey: 'sharedFilesBadgeConflict', priority: 0, showDetail: true, isConflict: true }
  }
  if (/\u63d0\u4ea4\u5931\u8d25|\u540c\u6b65\u5931\u8d25|\u65e0\u4e0a\u4f20\u6743\u9650/u.test(raw)) {
    return { category: 'attention', tone: 'danger', badgeKey: 'sharedFilesBadgeFailed', priority: 0, showDetail: true, isConflict: false }
  }
  if (/\u672c\u5730\u6587\u4ef6\u4e0d\u5b58\u5728/u.test(raw)) {
    return { category: 'attention', tone: 'danger', badgeKey: 'sharedFilesBadgeMissing', priority: 0, showDetail: false, isConflict: false }
  }
  if (/\u5f85\u5ba1\u6838/u.test(raw)) {
    return { category: 'attention', tone: 'warning', badgeKey: 'sharedFilesBadgeReview', priority: 1, showDetail: false, isConflict: false }
  }
  if (/\u672c\u5730\u5df2\u79fb\u9664/u.test(raw)) {
    return { category: 'attention', tone: 'warning', badgeKey: 'sharedFilesBadgeRemoved', priority: 1, showDetail: true, isConflict: false }
  }
  if (/^\u4ec5\u672c\u5730/u.test(raw) || localOnly === true) {
    if (/\u53ea\u8bfb/u.test(raw)) {
      return {
        category: 'local',
        tone: 'warning',
        badgeKey: 'sharedFilesBadgeReadOnly',
        priority: 1,
        showDetail: true,
        isConflict: false,
      }
    }
    if (/\u8d85\u8fc7|\u7a7a\u6587\u4ef6|\u4e0d\u53ef\u4e0a\u4f20/u.test(raw)) {
      return {
        category: 'local',
        tone: 'neutral',
        badgeKey: 'sharedFilesBadgeLocalOnly',
        priority: 1,
        showDetail: true,
        isConflict: false,
      }
    }
    return {
      category: 'local',
      tone: 'active',
      badgeKey: 'sharedFilesBadgeLocalOnly',
      priority: 1,
      showDetail: raw !== '\u4ec5\u672c\u5730\uff0c\u672a\u4e0a\u4f20',
      isConflict: false,
    }
  }
  if (/\u53ea\u8bfb/u.test(raw)) {
    return { category: 'attention', tone: 'warning', badgeKey: 'sharedFilesBadgeReadOnly', priority: 1, showDetail: true, isConflict: false }
  }
  if (/\u5df2\u63d0\u4ea4/u.test(raw)) {
    const detailed = raw.length > 3
    return {
      category: 'attention',
      tone: 'active',
      badgeKey: 'sharedFilesBadgeSubmitted',
      priority: 1,
      showDetail: detailed,
      isConflict: false,
    }
  }
  if (/\u7248\u672c\u5df2\u53d8\u66f4/u.test(raw)) {
    return {
      category: 'attention',
      tone: 'active',
      badgeKey: 'sharedFilesBadgeOutdated',
      priority: 1,
      showDetail: true,
      isConflict: false,
    }
  }
  if (/\u4e0d\u652f\u6301/u.test(raw)) {
    return {
      category: 'attention',
      tone: 'neutral',
      badgeKey: 'sharedFilesBadgeUnsupported',
      priority: 1,
      showDetail: false,
      isConflict: false,
    }
  }
  return { category: 'attention', tone: 'warning', badgeKey: 'sharedFilesBadgeOutdated', priority: 1, showDetail: true, isConflict: false }
}

function formatFileSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function joinWorkspacePath(cwd: string, fileName: string): string {
  const separator = cwd.includes('\\') ? '\\' : '/'
  const trimmed = cwd.replace(/[/\\]+$/u, '')
  return `${trimmed}${separator}${fileName}`
}

function badgeToneClass(tone: BadgeTone): string | undefined {
  switch (tone) {
    case 'success': return css.badgeSuccess
    case 'active': return css.badgeActive
    case 'warning': return css.badgeWarning
    case 'danger': return css.badgeDanger
    case 'neutral': return css.badgeNeutral
  }
}

export type SharedFilesControlProps = PropsLocale<'erpWeb'> & {
  readonly sessionId: string
  readonly onOpenFile?: ((fileName: string) => void) | undefined
  readonly onOpenLocalPath?: ((path: string, action: 'open' | 'reveal') => Promise<boolean>) | undefined
  readonly canOpenLocalPath?: boolean | undefined
  readonly onBaseResolved?: ((baseId: string) => void) | undefined
}

/**
 * Header trigger and native modal for inspecting, searching, filtering,
 * and previewing files synchronized inside a shared collaboration session.
 * @param props - Session identity, localization, preview opener, and desktop reveal callbacks.
 * @returns The header pill trigger and its modal dialog.
 */
export function SharedFilesControl({
  sessionId,
  t,
  onOpenFile,
  onOpenLocalPath,
  canOpenLocalPath = false,
  onBaseResolved,
}: SharedFilesControlProps) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<SharedFilesSyncState>({ enabled: true })
  const [loaded, setLoaded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [uploadingNames, setUploadingNames] = useState<ReadonlySet<string>>(EMPTY_UPLOADING)
  const [error, setError] = useState(false)
  const [request, setRequest] = useState<{ action: SyncAction; seq: number; files?: readonly string[] }>({ action: 'poll', seq: 0 })
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterMode>('all')
  const [page, setPage] = useState(1)
  const deferredQuery = useDeferredValue(query)
  const listRef = useRef<HTMLDivElement>(null)
  const onBaseResolvedRef = useRef(onBaseResolved)
  onBaseResolvedRef.current = onBaseResolved

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function run(action: SyncAction, files?: readonly string[]) {
      try {
        const next = await materialRequest<SharedFilesSyncState>('collaboration-file-sync', {
          session_id: sessionId,
          action,
          ...(files !== undefined && files.length > 0 ? { files } : {}),
        }, controller.signal)
        if (controller.signal.aborted) return
        if (next.baseId) onBaseResolvedRef.current?.(next.baseId)
        setLoaded(true)
        setError(false)
        if (!next.unchanged) {
          setState(old => (next.busy
            ? { ...old, enabled: true, ...(next.baseId ? { baseId: next.baseId } : {}), ...(next.cwd ? { cwd: next.cwd } : {}) }
            : {
              ...next,
              baseId: next.baseId ?? old.baseId,
              cwd: next.cwd ?? old.cwd,
              rows: next.rows ?? (next.enabled ? old.rows : []),
            }))
        }
        if (!next.busy) {
          setRefreshing(false)
          setUploadingNames(EMPTY_UPLOADING)
        }
        if (!next.enabled) {
          setRefreshing(false)
          setUploadingNames(EMPTY_UPLOADING)
          return
        }
        // Host 在文件变更稳定或 15 秒到期后响应，界面切换会中止等待。
        if (next.watching && !next.busy) {
          timer = setTimeout(() => { void run('watch') }, 0)
          return
        }
      } catch {
        if (controller.signal.aborted) return
        setLoaded(true)
        setRefreshing(false)
        setUploadingNames(EMPTY_UPLOADING)
        setError(true)
      }
      timer = setTimeout(() => { void run('poll') }, 15_000)
    }
    void run(request.action, request.files)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [request, sessionId])

  const classifiedRows = useMemo(() => {
    const rows = state.rows ?? []
    return rows
      .map(row => ({ row, info: classifyRowStatus(row.status, row.localOnly) }))
      .sort((left, right) => {
        if (left.info.priority !== right.info.priority) return left.info.priority - right.info.priority
        return left.row.name.localeCompare(right.row.name, undefined, { numeric: true, sensitivity: 'base' })
      })
  }, [state.rows])

  const totalCount = classifiedRows.length
  const attentionCount = useMemo(
    () => classifiedRows.filter(entry => entry.info.category === 'attention').length,
    [classifiedRows],
  )
  const localCount = useMemo(
    () => classifiedRows.filter(entry => entry.info.category === 'local').length,
    [classifiedRows],
  )
  const syncedCount = useMemo(
    () => classifiedRows.filter(entry => entry.info.category === 'synced').length,
    [classifiedRows],
  )
  const uploadableLocalNames = useMemo(
    () => classifiedRows.filter(entry => entry.row.canUpload === true).map(entry => entry.row.name),
    [classifiedRows],
  )
  const hasErrorRow = useMemo(
    () => classifiedRows.some(entry => entry.info.tone === 'danger'),
    [classifiedRows],
  )
  const effectiveFilter: FilterMode = filter === 'local' && localCount === 0 ? 'all' : filter

  const trimmedQuery = deferredQuery.trim().toLowerCase()
  const filteredRows = useMemo(() => classifiedRows.filter((entry) => {
    if (effectiveFilter === 'attention' && entry.info.category !== 'attention') return false
    if (effectiveFilter === 'local' && entry.info.category !== 'local') return false
    if (effectiveFilter === 'synced' && entry.info.category !== 'synced') return false
    if (trimmedQuery && !entry.row.name.toLowerCase().includes(trimmedQuery)) return false
    return true
  }), [classifiedRows, effectiveFilter, trimmedQuery])

  const pageCount = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount)
  const pageStart = (currentPage - 1) * PAGE_SIZE
  const visibleRows = filteredRows.slice(pageStart, pageStart + PAGE_SIZE)

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0
  }, [currentPage])

  const canOpenWorkspaceFolder = Boolean(canOpenLocalPath && onOpenLocalPath && state.cwd)

  const triggerClasses = [
    css.trigger,
    error ? css.triggerError : !state.enabled ? css.triggerPaused : attentionCount > 0 ? css.triggerWarning : '',
  ].filter(Boolean).join(' ')

  const isUploading = uploadingNames.size > 0
  const headerStatusText = error
    ? t('sharedFilesErrorShort')
    : !state.enabled
      ? t('sharedFilesPaused')
      : isUploading
        ? t('sharedFilesUploading')
        : refreshing
          ? t('sharedFilesAutoSyncing')
          : t('sharedFilesAutoSync')

  const handleToggleSync = (): void => {
    if (state.enabled) {
      setState(old => ({ ...old, enabled: false }))
      setRefreshing(false)
      setUploadingNames(EMPTY_UPLOADING)
      setRequest(current => ({ action: 'pause', seq: current.seq + 1 }))
    } else {
      setState(old => ({ ...old, enabled: true }))
      setRefreshing(true)
      setRequest(current => ({ action: 'enable', seq: current.seq + 1 }))
    }
  }

  const handleRefresh = (): void => {
    setRefreshing(true)
    setRequest(current => ({ action: 'refresh', seq: current.seq + 1 }))
  }

  const handleUploadFiles = (fileNames: readonly string[]): void => {
    const batch = [...new Set(fileNames)].slice(0, MAX_UPLOAD_BATCH)
    if (batch.length === 0 || uploadingNames.size > 0 || refreshing) return
    setUploadingNames(new Set(batch))
    setRequest(current => ({ action: 'upload', files: batch, seq: current.seq + 1 }))
  }

  const handleRetry = (): void => {
    if (state.enabled) setRefreshing(true)
    setRequest(current => ({ action: state.enabled ? 'poll' : 'enable', seq: current.seq + 1 }))
  }

  const handleOpenFile = (fileName: string): void => {
    if (onOpenFile === undefined) return
    onOpenFile(fileName)
    setOpen(false)
  }

  const handleSearchChange = (value: string): void => {
    setQuery(value)
    setPage(1)
  }

  const handleFilterChange = (next: FilterMode): void => {
    setFilter(next)
    setPage(1)
  }

  const handleClearFilters = (): void => {
    setQuery('')
    setFilter('all')
    setPage(1)
  }

  const hasActiveFilter = effectiveFilter !== 'all' || trimmedQuery !== ''

  return (
    <>
      <button
        type="button"
        className={triggerClasses}
        data-shared-files-trigger=""
        onClick={() => { setOpen(true) }}
      >
        {error ? (
          <StateDot state="error" />
        ) : !state.enabled ? (
          <IconPauseOutlineRegular size={12} className={css.pausedIcon} aria-hidden="true" />
        ) : attentionCount > 0 ? (
          <StateDot state={hasErrorRow ? 'error' : 'warning'} />
        ) : (
          <StateDot state={isUploading || refreshing ? 'ongoing' : 'done'} />
        )}
        <span>{t('sharedFilesTitle')}</span>
        {error ? (
          <>
            <span className={css.triggerDivider} aria-hidden="true">·</span>
            <span className={css.triggerMeta}>{t('sharedFilesErrorShort')}</span>
          </>
        ) : !state.enabled ? (
          <>
            <span className={css.triggerDivider} aria-hidden="true">·</span>
            <span className={css.triggerMeta}>{t('sharedFilesPaused')}</span>
          </>
        ) : attentionCount > 0 ? (
          <>
            <span className={css.triggerDivider} aria-hidden="true">·</span>
            <span className={css.triggerMeta}>{t('sharedFilesPendingCount', { count: attentionCount })}</span>
          </>
        ) : localCount > 0 ? (
          <>
            <span className={css.triggerDivider} aria-hidden="true">·</span>
            <span className={css.triggerMeta}>{t('sharedFilesLocalCount', { count: localCount })}</span>
          </>
        ) : totalCount > 0 ? (
          <span className={css.triggerCount}>{totalCount}</span>
        ) : (
          <>
            <span className={css.triggerDivider} aria-hidden="true">·</span>
            <span className={css.triggerMeta}>{t('sharedFilesAutoSync')}</span>
          </>
        )}
      </button>

      <Modal
        open={open}
        onClose={() => { setOpen(false) }}
        title={t('sharedFilesTitle')}
        headless
        className={css.modal ?? ''}
      >
        <header className={css.header}>
          <div className={css.headerMain}>
            <h2 className={css.title}>{t('sharedFilesTitle')}</h2>
            <span className={error ? `${css.statusPill} ${css.statusPillError}` : css.statusPill}>
              {error ? (
                <StateDot state="error" />
              ) : !state.enabled ? (
                <IconPauseOutlineRegular size={11} aria-hidden="true" />
              ) : (
                <StateDot state={isUploading || refreshing ? 'ongoing' : 'done'} />
              )}
              <span>{headerStatusText}</span>
            </span>
          </div>
          <div className={css.headerActions}>
            <button
              type="button"
              className={css.closeButton}
              aria-label={t('libraryClose')}
              onClick={() => { setOpen(false) }}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
        </header>

        {error && (
          <div className={css.bannerError} role="alert">
            <div className={css.bannerContent}>
              <IconWarningTriangleOutlineRegular size={14} className={css.bannerIcon} aria-hidden="true" />
              <span>{t('sharedFilesSyncFailed')}</span>
            </div>
            <button type="button" className={css.bannerAction} onClick={handleRetry}>
              {t('sharedFilesRetry')}
            </button>
          </div>
        )}

        {state.enabled && localCount > 0 && (
          <div className={css.bannerLocal} role="status">
            <div className={css.bannerContent}>
              <span>{t('sharedFilesLocalBanner', { count: localCount })}</span>
            </div>
            {uploadableLocalNames.length > 0 && (
              <button
                type="button"
                className={css.bannerLocalAction}
                disabled={isUploading || refreshing}
                onClick={() => { handleUploadFiles(uploadableLocalNames) }}
              >
                <CloudUploadIcon size={13} />
                <span>
                  {isUploading
                    ? t('sharedFilesUploading')
                    : t('sharedFilesUploadAll', { count: Math.min(uploadableLocalNames.length, MAX_UPLOAD_BATCH) })}
                </span>
              </button>
            )}
          </div>
        )}

        <div className={css.toolbar}>
          <div className={css.controlRow}>
            {(totalCount > 0 || query !== '') && (
              <label className={css.searchBox}>
                <IconSearchOutlineRegular size={14} aria-hidden="true" />
                <input
                  type="search"
                  className={css.searchInput}
                  value={query}
                  placeholder={t('sharedFilesSearchPlaceholder')}
                  aria-label={t('sharedFilesSearchPlaceholder')}
                  onChange={(event) => { handleSearchChange(event.target.value) }}
                />
                {query !== '' && (
                  <button
                    type="button"
                    className={css.searchClear}
                    aria-label={t('sharedFilesClearSearch')}
                    onClick={() => { handleSearchChange('') }}
                  >
                    <IconCloseOutlineRegular size={12} />
                  </button>
                )}
              </label>
            )}
            <div className={css.controlActions}>
              {canOpenWorkspaceFolder && (
                <button
                  type="button"
                  className={css.secondaryButton}
                  onClick={() => {
                    if (state.cwd && onOpenLocalPath) void onOpenLocalPath(state.cwd, 'open')
                  }}
                >
                  <IconFolderOpenOutlineRegular size={14} aria-hidden="true" />
                  <span>{t('sharedFilesOpenFolder')}</span>
                </button>
              )}
              <button
                type="button"
                className={state.enabled ? css.secondaryButton : css.primaryButton}
                onClick={handleToggleSync}
              >
                {state.enabled ? (
                  <IconPauseOutlineRegular size={14} aria-hidden="true" />
                ) : (
                  <IconPlayOutlineRegular size={14} aria-hidden="true" />
                )}
                <span>{t(state.enabled ? 'sharedFilesPause' : 'sharedFilesResume')}</span>
              </button>
              {state.enabled && (
                <button
                  type="button"
                  className={css.secondaryButton}
                  disabled={refreshing || isUploading}
                  onClick={handleRefresh}
                >
                  <IconRefreshOutlineRegular
                    size={14}
                    className={refreshing ? css.spinning : undefined}
                    aria-hidden="true"
                  />
                  <span>{t(refreshing ? 'sharedFilesRefreshing' : 'sharedFilesRefresh')}</span>
                </button>
              )}
            </div>
          </div>

          {totalCount > 0 && (
            <div className={css.filterRow}>
              <div className={css.tabs} role="tablist" aria-label={t('sharedFilesTitle')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveFilter === 'all'}
                  className={effectiveFilter === 'all' ? `${css.tab} ${css.tabActive}` : css.tab}
                  onClick={() => { handleFilterChange('all') }}
                >
                  <span>{t('sharedFilesFilterAll', { count: totalCount })}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveFilter === 'attention'}
                  className={effectiveFilter === 'attention' ? `${css.tab} ${css.tabActive}` : css.tab}
                  onClick={() => { handleFilterChange('attention') }}
                >
                  {attentionCount > 0 && <span className={css.tabDot} aria-hidden="true" />}
                  <span>{t('sharedFilesFilterAttention', { count: attentionCount })}</span>
                </button>
                {localCount > 0 && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveFilter === 'local'}
                    className={effectiveFilter === 'local' ? `${css.tab} ${css.tabActive}` : css.tab}
                    onClick={() => { handleFilterChange('local') }}
                  >
                    <span>{t('sharedFilesFilterLocal', { count: localCount })}</span>
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveFilter === 'synced'}
                  className={effectiveFilter === 'synced' ? `${css.tab} ${css.tabActive}` : css.tab}
                  onClick={() => { handleFilterChange('synced') }}
                >
                  <span>{t('sharedFilesFilterSynced', { count: syncedCount })}</span>
                </button>
              </div>
              <span className={css.countSummary}>
                {hasActiveFilter
                  ? t('sharedFilesMatchCount', { matched: filteredRows.length, total: totalCount })
                  : t('sharedFilesTotalCount', { count: totalCount })}
              </span>
            </div>
          )}
        </div>

        <div ref={listRef} className={css.listViewport}>
          {!state.enabled && totalCount === 0 ? (
            <div className={css.emptyState}>
              <p className={css.emptyText}>{t('sharedFilesPausedEmpty')}</p>
              <button type="button" className={css.primaryButton} onClick={handleToggleSync}>
                <IconPlayOutlineRegular size={14} aria-hidden="true" />
                <span>{t('sharedFilesResume')}</span>
              </button>
            </div>
          ) : !loaded && totalCount === 0 ? (
            <div className={css.emptyState} role="status">
              <p className={css.emptyText}>{t('sharedFilesLoading')}</p>
            </div>
          ) : totalCount === 0 ? (
            <div className={css.emptyState}>
              <p className={css.emptyText}>{t('sharedFilesEmpty')}</p>
            </div>
          ) : filteredRows.length === 0 ? (
            <div className={css.emptyState}>
              <p className={css.emptyText}>{t('sharedFilesNoMatches')}</p>
              <button type="button" className={css.secondaryButton} onClick={handleClearFilters}>
                {t('sharedFilesClearFilters')}
              </button>
            </div>
          ) : (
            <ul className={css.fileList}>
              {visibleRows.map(({ row, info }) => {
                const isMissingLocal = row.localExists === false || /\u672c\u5730\u6587\u4ef6\u4e0d\u5b58\u5728/u.test(row.status)
                const isUnavailable = isMissingLocal && !row.documentId
                const canView = onOpenFile !== undefined && !isUnavailable
                const canReveal = Boolean(canOpenLocalPath && onOpenLocalPath && state.cwd && !isMissingLocal)
                const sizeText = formatFileSize(row.size)
                const hasMeta = row.version !== undefined || sizeText !== undefined || info.showDetail
                return (
                  <li key={row.name} className={css.fileRow}>
                    <FileTypeIcon path={row.name} size={18} className={css.fileIcon} />
                    <button
                      type="button"
                      className={css.fileMain}
                      disabled={!canView}
                      title={canView ? row.name : t('sharedFilesViewUnavailable')}
                      onClick={() => { handleOpenFile(row.name) }}
                    >
                      <span className={css.fileName}>{row.name}</span>
                      {hasMeta && (
                        <span className={css.fileMeta}>
                          {row.version !== undefined && (
                            <span className={css.fileMetaItem}>{t('sharedFilesVersion', { version: row.version })}</span>
                          )}
                          {sizeText !== undefined && (
                            <span className={css.fileMetaItem}>{sizeText}</span>
                          )}
                          {info.showDetail && (
                            <span className={css.fileMetaDetail} title={row.status}>{row.status}</span>
                          )}
                        </span>
                      )}
                    </button>
                    <div className={css.rowEnd}>
                      <span className={`${css.badge ?? ''} ${badgeToneClass(info.tone) ?? ''}`} title={row.status}>
                        {t(info.badgeKey)}
                      </span>
                      {row.canUpload === true && state.enabled && (
                        <button
                          type="button"
                          className={css.uploadButton}
                          disabled={isUploading || refreshing}
                          aria-label={t('sharedFilesUploadFile', { name: row.name })}
                          onClick={() => { handleUploadFiles([row.name]) }}
                        >
                          <CloudUploadIcon size={13} />
                          <span>{t(uploadingNames.has(row.name) ? 'sharedFilesUploading' : 'sharedFilesUpload')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className={css.viewButton}
                        disabled={!canView}
                        aria-label={t('sharedFilesViewFile', { name: row.name })}
                        title={canView ? t('sharedFilesView') : t('sharedFilesViewUnavailable')}
                        onClick={() => { handleOpenFile(row.name) }}
                      >
                        {t('sharedFilesView')}
                      </button>
                      {canReveal && (
                        <Tooltip label={t('sharedFilesReveal')} side="top" delayMs={400} portal>
                          <button
                            type="button"
                            className={css.revealButton}
                            aria-label={t('sharedFilesRevealFile', { name: row.name })}
                            onClick={() => {
                              if (state.cwd && onOpenLocalPath) {
                                void onOpenLocalPath(joinWorkspacePath(state.cwd, row.name), 'reveal')
                              }
                            }}
                          >
                            <IconFolderOpenOutlineRegular size={15} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {filteredRows.length > PAGE_SIZE && (
          <footer className={css.pagination}>
            <span className={css.pageSummary}>
              {t('sharedFilesPageSummary', {
                start: pageStart + 1,
                end: Math.min(pageStart + PAGE_SIZE, filteredRows.length),
                total: filteredRows.length,
              })}
            </span>
            <div className={css.pageControls}>
              <button
                type="button"
                className={css.pageButton}
                disabled={currentPage <= 1}
                onClick={() => { setPage(current => Math.max(1, current - 1)) }}
              >
                <IconChevronLeftOutlineRegular size={13} aria-hidden="true" />
                <span>{t('libraryPrevious')}</span>
              </button>
              <span className={css.pageIndicator}>{`${currentPage} / ${pageCount}`}</span>
              <button
                type="button"
                className={css.pageButton}
                disabled={currentPage >= pageCount}
                onClick={() => { setPage(current => Math.min(pageCount, current + 1)) }}
              >
                <span>{t('libraryNext')}</span>
                <IconChevronRightOutlineRegular size={13} aria-hidden="true" />
              </button>
            </div>
          </footer>
        )}
      </Modal>
    </>
  )
}
