import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-deliverables/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { CloudUploadIcon } from './MaterialLibraryEntry.tsx'
import { MaterialRequestError, materialRequest } from './material-library-request.ts'
import css from './CollaborationDeliveryBanner.module.css'

const SUPPORTED_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.jpg', '.jpeg', '.png', '.webp', '.md', '.txt', '.csv',
])

type DeliveryItem = {
  readonly key: string
  readonly sessionId: string
  readonly seq: number
  readonly index: number
  readonly fileName: string
}

type MatchCandidate = {
  readonly document_id: string
  readonly document_name: string
  readonly folder_path: string
  readonly document_type: 'file' | 'manual'
  readonly current_version_no: number
  readonly version_status_code: string
  readonly publish_status_code?: string
  readonly base_source_hash_snapshot: string
  readonly latest_content_sha256?: string | null
  readonly can_revise: boolean
  readonly conflict_reason: string | null
}

type RecordedUpload = {
  readonly base_id: string
  readonly key: string
  readonly content_sha256: string
  readonly document_id?: string | undefined
  readonly dismissed?: boolean | undefined
  readonly version_status_code?: string | undefined
  readonly publish_status_code?: string | undefined
  readonly updated_at: number
}

type MatchEntry = {
  readonly auto_sync?: boolean
  readonly file_name: string
  readonly matches: readonly MatchCandidate[]
  readonly local_content_sha256?: string | null
  readonly recorded_upload?: RecordedUpload | null
}

type MatchResponse = {
  readonly base_id: string
  readonly knowledge_base_name: string
  readonly items: readonly MatchEntry[]
}

type UploadResult = {
  readonly id?: string
  readonly document_name?: string
  readonly version_status_code?: string
  readonly publish_status_code?: string
  readonly submission_error?: string
  readonly local_content_sha256?: string
}

type RowState = {
  readonly item: DeliveryItem
  readonly matches: readonly MatchCandidate[]
  readonly selected: boolean
  /** `'create'` creates a new document; `'blocked'` waits on an existing open version; otherwise the target `document_id`. */
  readonly target: string
  readonly documentId?: string | undefined
  readonly localContentSha256?: string | null | undefined
  readonly versionStatusCode?: string | undefined
  readonly publishStatusCode?: string | undefined
  readonly status?: string | undefined
  readonly error?: string | undefined
  readonly conflict?: boolean | undefined
  readonly waitingPublish?: boolean | undefined
  readonly uploaded?: boolean | undefined
  readonly alreadySynced?: boolean | undefined
  readonly dismissedUnchanged?: boolean | undefined
  readonly pendingPublish?: boolean | undefined
  readonly pendingReview?: boolean | undefined
}

/** Dependencies injected into the shared-collaboration delivery upload bar. */
export type CollaborationDeliveryFace = {
  readonly resolveCoordinates?: (
    (sessionId: string, seq: number) => { readonly sessionId: string; readonly seq: number } | undefined
  ) | undefined
  readonly onAccountChange?: ((listener: () => void) => () => void) | undefined
}

type TargetInfo = { readonly baseId: string | null; readonly baseName?: string }
type ResolvedTarget = { readonly baseId: string; readonly baseName: string }
type CompletedEntry = { readonly target: ResolvedTarget; readonly rows: readonly RowState[] }

const PUBLISH_POLL_FAST_MS = 3_000
const PUBLISH_POLL_SLOW_MS = 10_000
const PUBLISH_POLL_FAST_ATTEMPTS = 40
const PUBLISH_POLL_MAX_ATTEMPTS = 160

const targetCache = new Map<string, Promise<TargetInfo>>()
const dismissedTurns = new Set<string>()
const completedTurns = new Map<string, CompletedEntry>()

function isPendingPublish(publishStatusCode: string | undefined): boolean {
  return publishStatusCode === 'queued' || publishStatusCode === 'creating' || publishStatusCode === 'indexing'
}

function isPendingReview(versionStatusCode: string | undefined, publishStatusCode: string | undefined): boolean {
  if (versionStatusCode === 'review') return true
  return versionStatusCode === 'approved'
    && !isPendingPublish(publishStatusCode)
    && publishStatusCode !== 'failed'
    && publishStatusCode !== 'uncertain'
}

function isTerminalPublished(versionStatusCode: string | undefined, publishStatusCode: string | undefined): boolean {
  return versionStatusCode === 'published'
    && !isPendingPublish(publishStatusCode)
    && publishStatusCode !== 'failed'
    && publishStatusCode !== 'uncertain'
}

function canRefreshUploadedRow(row: RowState): boolean {
  return row.uploaded === true && !isTerminalPublished(row.versionStatusCode, row.publishStatusCode)
}

function clearSharedTargetCache(): void {
  targetCache.clear()
  dismissedTurns.clear()
  completedTurns.clear()
}

function resolveTarget(sessionId: string): Promise<TargetInfo> {
  const existing = targetCache.get(sessionId)
  if (existing !== undefined) return existing
  const pending = materialRequest<TargetInfo>('collaboration-target', { session_id: sessionId })
    .catch((error: unknown) => {
      targetCache.delete(sessionId)
      throw error
    })
  targetCache.set(sessionId, pending)
  return pending
}

function fileBaseName(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const parts = normalized.split('/')
  return parts[parts.length - 1] ?? normalized
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

function statusLabel(result: UploadResult, t: PropsLocale<'erpWeb'>['t']): string {
  if (result.submission_error) return `${t('libraryDraftSaved')} · ${result.submission_error}`
  if (result.publish_status_code === 'failed' || result.publish_status_code === 'uncertain') {
    return t('libraryPublishPending')
  }
  if (['queued', 'creating', 'indexing'].includes(result.publish_status_code ?? '')) {
    return t('libraryPublishing')
  }
  const map: Record<string, string> = {
    published: t('libraryPublished'),
    review: t('libraryReview'),
    draft: t('libraryDraft'),
    rejected: t('libraryRejected'),
    approved: t('libraryApproved'),
  }
  return map[result.version_status_code ?? ''] ?? t('librarySaved')
}

function findContentMatch(
  candidates: readonly MatchCandidate[],
  localHash: string | null | undefined,
  recorded: RecordedUpload | null | undefined,
): MatchCandidate | undefined {
  if (typeof localHash !== 'string' || !localHash) return undefined
  const normalized = localHash.toLowerCase()
  const byHash = candidates.find(candidate =>
    typeof candidate.latest_content_sha256 === 'string'
    && candidate.latest_content_sha256.toLowerCase() === normalized)
  if (byHash !== undefined) return byHash
  if (recorded !== null && recorded !== undefined
    && !recorded.dismissed
    && recorded.content_sha256.toLowerCase() === normalized
    && recorded.document_id !== undefined) {
    return candidates.find(candidate =>
      candidate.document_id === recorded.document_id
      && (candidate.latest_content_sha256 === undefined || candidate.latest_content_sha256 === null))
  }
  return undefined
}

function buildInitialRows(
  items: readonly DeliveryItem[],
  entries: readonly MatchEntry[],
  t: PropsLocale<'erpWeb'>['t'],
): RowState[] {
  return items.map((item, idx) => {
    const entry = entries[idx]
    const matches = entry?.matches ?? []
    const localHash = entry?.local_content_sha256
    const recorded = entry?.recorded_upload
    const sameContent = findContentMatch(matches, localHash, recorded)
    if (sameContent !== undefined) {
      const pendingPublish = isPendingPublish(sameContent.publish_status_code)
      const pendingReview = isPendingReview(sameContent.version_status_code, sameContent.publish_status_code)
      const alreadySynced = isTerminalPublished(sameContent.version_status_code, sameContent.publish_status_code)
      return {
        item,
        matches,
        selected: false,
        target: sameContent.document_id,
        documentId: sameContent.document_id,
        localContentSha256: localHash,
        versionStatusCode: sameContent.version_status_code,
        publishStatusCode: sameContent.publish_status_code,
        uploaded: true,
        alreadySynced,
        pendingPublish,
        pendingReview,
        status: statusLabel({
          version_status_code: sameContent.version_status_code,
          ...(sameContent.publish_status_code === undefined ? {} : { publish_status_code: sameContent.publish_status_code }),
        }, t),
      }
    }
    if (recorded?.dismissed === true
      && typeof localHash === 'string'
      && recorded.content_sha256.toLowerCase() === localHash.toLowerCase()) {
      return {
        item,
        matches,
        selected: false,
        target: 'create',
        localContentSha256: localHash,
        dismissedUnchanged: true,
      }
    }
    if (localHash === null && recorded !== null && recorded !== undefined) {
      return {
        item,
        matches,
        selected: false,
        target: 'create',
        localContentSha256: null,
        alreadySynced: recorded.dismissed !== true,
        dismissedUnchanged: recorded.dismissed === true,
      }
    }
    const revisable = matches.find(candidate => candidate.can_revise)
    if (revisable !== undefined) {
      return { item, matches, selected: true, target: revisable.document_id, localContentSha256: localHash }
    }
    const blocked = matches.find(candidate => !candidate.can_revise && candidate.conflict_reason)
    if (blocked !== undefined) {
      const waitingPublish = blocked.version_status_code === 'approved' && isPendingPublish(blocked.publish_status_code)
      return {
        item,
        matches,
        selected: false,
        target: 'blocked',
        conflict: true,
        waitingPublish,
        error: blocked.conflict_reason ?? undefined,
        localContentSha256: localHash,
      }
    }
    return { item, matches, selected: true, target: 'create', localContentSha256: localHash }
  })
}

function mergePollResults(
  current: readonly RowState[],
  entriesByName: ReadonlyMap<string, MatchEntry>,
  t: PropsLocale<'erpWeb'>['t'],
): readonly RowState[] {
  return current.map((row) => {
    const entry = entriesByName.get(row.item.fileName)
    if (entry === undefined) return row
    const candidates = entry.matches
    const localHash = entry.local_content_sha256 !== undefined ? entry.local_content_sha256 : row.localContentSha256

    if (!row.uploaded) {
      const sameContent = findContentMatch(candidates, localHash, entry.recorded_upload)
      if (sameContent !== undefined) {
        const pendingPublish = isPendingPublish(sameContent.publish_status_code)
        const pendingReview = isPendingReview(sameContent.version_status_code, sameContent.publish_status_code)
        return {
          ...row,
          matches: candidates,
          selected: false,
          target: sameContent.document_id,
          documentId: sameContent.document_id,
          localContentSha256: localHash,
          versionStatusCode: sameContent.version_status_code,
          publishStatusCode: sameContent.publish_status_code,
          uploaded: true,
          alreadySynced: isTerminalPublished(sameContent.version_status_code, sameContent.publish_status_code),
          conflict: false,
          waitingPublish: false,
          error: undefined,
          pendingPublish,
          pendingReview,
          status: statusLabel({
            version_status_code: sameContent.version_status_code,
            ...(sameContent.publish_status_code === undefined ? {} : { publish_status_code: sameContent.publish_status_code }),
          }, t),
        }
      }
      if (row.target === 'blocked' && row.waitingPublish) {
        const revisable = candidates.find(candidate => candidate.can_revise)
        if (revisable !== undefined) {
          return {
            ...row,
            matches: candidates,
            selected: true,
            target: revisable.document_id,
            localContentSha256: localHash,
            conflict: false,
            waitingPublish: false,
            error: undefined,
          }
        }
        const blocked = candidates.find(candidate => !candidate.can_revise && candidate.conflict_reason)
        if (blocked !== undefined) {
          return {
            ...row,
            matches: candidates,
            localContentSha256: localHash,
            waitingPublish: blocked.version_status_code === 'approved' && isPendingPublish(blocked.publish_status_code),
            error: blocked.conflict_reason ?? row.error,
          }
        }
        return {
          ...row,
          matches: candidates,
          selected: true,
          target: 'create',
          localContentSha256: localHash,
          conflict: false,
          waitingPublish: false,
          error: undefined,
        }
      }
      return row
    }

    if (isTerminalPublished(row.versionStatusCode, row.publishStatusCode)) return row
    const hit = (row.documentId !== undefined
      ? candidates.find(candidate => candidate.document_id === row.documentId)
      : undefined) ?? candidates[0]
    if (hit === undefined) return row
    const stillPendingPublish = isPendingPublish(hit.publish_status_code)
    const stillPendingReview = isPendingReview(hit.version_status_code, hit.publish_status_code)
    return {
      ...row,
      matches: candidates,
      documentId: hit.document_id,
      localContentSha256: localHash,
      versionStatusCode: hit.version_status_code,
      publishStatusCode: hit.publish_status_code,
      pendingPublish: stillPendingPublish,
      pendingReview: stillPendingReview,
      alreadySynced: isTerminalPublished(hit.version_status_code, hit.publish_status_code),
      status: statusLabel({
        version_status_code: hit.version_status_code,
        ...(hit.publish_status_code === undefined ? {} : { publish_status_code: hit.publish_status_code }),
      }, t),
    }
  })
}

/**
 * Compact semi-automatic upload confirmation bar rendered beneath turn deliveries
 * inside a shared collaboration session. Defaults to revising matching documents.
 * @param props - Closing turn context, localized strings, and session coordinate resolver.
 * @returns The confirmation bar, or null when not applicable.
 */
export function CollaborationDeliveryBanner(
  props: Pick<PropsRuntime<'conversation.chat.turnTail'>, 'turn' | 'sessionId'>
    & PropsLocale<'erpWeb'>
    & InjectFace<CollaborationDeliveryFace>,
) {
  const { turn, sessionId, resolveCoordinates, onAccountChange, t } = props
  const presented = useMemo<readonly DeliveryItem[]>(() => {
    const raw = turn.data.get('deliverables')?.presented ?? []
    const dedup = new Map<string, { path: string; seq: number; index: number }>()
    for (const file of raw) dedup.set(file.path, file)
    const items: DeliveryItem[] = []
    for (const file of dedup.values()) {
      const name = fileBaseName(file.path)
      if (!SUPPORTED_EXTENSIONS.has(fileExtension(name))) continue
      const coord = resolveCoordinates?.(sessionId, file.seq)
      const fileSessionId = coord?.sessionId ?? sessionId
      const fileSeq = coord?.seq ?? file.seq
      items.push({
        key: `${fileSessionId}:${fileSeq}:${file.index}`,
        sessionId: fileSessionId,
        seq: fileSeq,
        index: file.index,
        fileName: name,
      })
    }
    return items
  }, [turn, sessionId, resolveCoordinates])

  const turnSignature = useMemo(
    () => `${sessionId}:${presented.map(item => item.key).join(',')}`,
    [sessionId, presented],
  )

  const [generation, setGeneration] = useState(0)
  const [dismissed, setDismissed] = useState(() => dismissedTurns.has(turnSignature))
  const [target, setTarget] = useState<ResolvedTarget | null>(() => completedTurns.get(turnSignature)?.target ?? null)
  const [hidden, setHidden] = useState(false)
  const [loading, setLoading] = useState(false)
  const [checkError, setCheckError] = useState<string>()
  const [rows, setRows] = useState<readonly RowState[]>(() => completedTurns.get(turnSignature)?.rows ?? [])
  const [uploading, setUploading] = useState(false)
  const [refreshingStatus, setRefreshingStatus] = useState(false)
  const rowsRef = useRef<readonly RowState[]>(rows)
  rowsRef.current = rows
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    setDismissed(dismissedTurns.has(turnSignature))
    const saved = completedTurns.get(turnSignature)
    if (saved !== undefined) {
      setTarget(saved.target)
      setRows(saved.rows)
    }
  }, [turnSignature])

  useEffect(() => onAccountChange?.(() => {
    clearSharedTargetCache()
    setGeneration(value => value + 1)
  }), [onAccountChange])

  const loadMatches = useCallback(async (signal: AbortSignal) => {
    if (presented.length === 0 || dismissedTurns.has(turnSignature) || completedTurns.has(turnSignature)) {
      return
    }
    setLoading(true)
    setCheckError(undefined)
    setHidden(false)
    const isAborted = (): boolean => signal.aborted
    try {
      const resolved = await resolveTarget(sessionId)
      if (isAborted()) return
      if (!resolved.baseId) {
        setHidden(true)
        setTarget(null)
        return
      }
      const matched = await materialRequest<MatchResponse>('match-documents', {
        base_id: resolved.baseId,
        file_names: presented.map(item => item.fileName),
        deliveries: presented.map(item => ({ sessionId: item.sessionId, seq: item.seq, index: item.index })),
      }, signal)
      if (isAborted()) return
      const resolvedTarget: ResolvedTarget = {
        baseId: matched.base_id,
        baseName: matched.knowledge_base_name || resolved.baseName || '',
      }
      // 自动队列由共享文件面板管理，避免手动按钮重复提交或误导用户。
      const initialRows = buildInitialRows(presented, matched.items, t)
        .filter((_, index) => !matched.items[index]?.auto_sync)
      if (initialRows.length === 0) {
        setHidden(true)
        setRows([])
        return
      }
      if (initialRows.length > 0 && initialRows.every(row => row.alreadySynced === true || row.dismissedUnchanged === true)) {
        setHidden(true)
        setTarget(resolvedTarget)
        setRows(initialRows)
        return
      }
      setTarget(resolvedTarget)
      setRows(initialRows)
    } catch (error: unknown) {
      if (isAborted()) return
      if (error instanceof MaterialRequestError && (error.status === 401 || error.status === 403 || error.status === 404)) {
        setHidden(true)
        return
      }
      setCheckError(error instanceof Error && error.message ? error.message : t('collaborationDeliveryCheckFailed'))
    } finally {
      if (!isAborted()) setLoading(false)
    }
  }, [presented, sessionId, turnSignature, t])

  useEffect(() => {
    if (presented.length === 0 || dismissed || completedTurns.has(turnSignature)) return
    const controller = new AbortController()
    void loadMatches(controller.signal)
    return () => { controller.abort() }
  }, [presented, dismissed, turnSignature, generation, loadMatches])

  const pollState = useMemo(() => {
    const fastRows: RowState[] = []
    const slowRows: RowState[] = []
    for (const row of rows) {
      if ((row.uploaded && row.pendingPublish) || (!row.uploaded && row.target === 'blocked' && row.waitingPublish)) {
        fastRows.push(row)
      } else if (row.uploaded && row.pendingReview) {
        slowRows.push(row)
      }
    }
    const pendingRows = [...fastRows, ...slowRows]
    const seen = new Set<string>()
    const items: DeliveryItem[] = []
    for (const row of pendingRows) {
      if (seen.has(row.item.fileName)) continue
      seen.add(row.item.fileName)
      items.push(row.item)
    }
    return {
      key: items.map(item => `${item.key}:${item.fileName}`).join('\n'),
      fast: fastRows.length > 0,
      items,
    }
  }, [rows])

  const pollMatchingRows = useCallback(async (itemsToPoll: readonly DeliveryItem[], signal?: AbortSignal) => {
    if (target === null || itemsToPoll.length === 0) return
    const matched = await materialRequest<MatchResponse>('match-documents', {
      base_id: target.baseId,
      file_names: itemsToPoll.map(item => item.fileName),
      deliveries: itemsToPoll.map(item => ({ sessionId: item.sessionId, seq: item.seq, index: item.index })),
    }, signal)
    if (signal?.aborted) return
    const entriesByName = new Map(matched.items.map(entry => [entry.file_name, entry]))
    setRows((current) => {
      const next = mergePollResults(current, entriesByName, t)
      if (completedTurns.has(turnSignature)) {
        completedTurns.set(turnSignature, { target, rows: next })
      }
      return next
    })
  }, [target, turnSignature, t])

  useEffect(() => {
    if (dismissed || hidden || target === null || !pollState.key) return
    const controller = new AbortController()
    const isAborted = (): boolean => controller.signal.aborted
    let attempts = 0
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const scheduleNext = (): void => {
      if (isAborted() || attempts >= PUBLISH_POLL_MAX_ATTEMPTS) return
      const delay = pollState.fast && attempts < PUBLISH_POLL_FAST_ATTEMPTS
        ? PUBLISH_POLL_FAST_MS
        : PUBLISH_POLL_SLOW_MS
      timer = setTimeout(() => { void poll() }, delay)
    }

    const poll = async (): Promise<void> => {
      if (inFlight || isAborted() || attempts >= PUBLISH_POLL_MAX_ATTEMPTS) return
      inFlight = true
      attempts += 1
      try {
        await pollMatchingRows(pollState.items, controller.signal)
      } catch (_error) {
        // Transient polling failures retry on the next tick without disturbing visible status.
      } finally {
        inFlight = false
        scheduleNext()
      }
    }

    const triggerImmediate = (): void => {
      if (isAborted() || inFlight) return
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (attempts >= PUBLISH_POLL_MAX_ATTEMPTS) attempts = PUBLISH_POLL_FAST_ATTEMPTS
      void poll()
    }

    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') triggerImmediate()
    }
    const onFocus = (): void => { triggerImmediate() }

    scheduleNext()
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      controller.abort()
    }
  }, [dismissed, hidden, target, pollState.key, pollState.fast, pollState.items, pollMatchingRows])

  useEffect(() => {
    if (dismissed || hidden || target === null || uploading || pollState.key) return
    const controller = new AbortController()
    let inFlight = false
    const checkOnFocus = (): void => {
      if (inFlight || controller.signal.aborted) return
      const candidates = rowsRef.current
        .filter(row => !row.uploaded || canRefreshUploadedRow(row))
        .map(row => row.item)
      if (candidates.length === 0) return
      const seen = new Set<string>()
      const unique = candidates.filter((item) => {
        if (seen.has(item.fileName)) return false
        seen.add(item.fileName)
        return true
      })
      inFlight = true
      void pollMatchingRows(unique, controller.signal)
        .catch(() => undefined)
        .finally(() => { inFlight = false })
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') checkOnFocus()
    }
    window.addEventListener('focus', checkOnFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', checkOnFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      controller.abort()
    }
  }, [dismissed, hidden, target, uploading, pollState.key, pollMatchingRows])

  if (presented.length === 0 || dismissed || hidden) return null
  if (!loading && target === null && checkError === undefined) return null

  const visibleRows = rows.filter(row => row.dismissedUnchanged !== true)
  const selectedCount = visibleRows.filter(row => row.selected && !row.uploaded).length
  const allUploaded = visibleRows.length > 0 && visibleRows.every(row => row.uploaded)

  const toggleRow = (key: string) => {
    setRows(current => current.map(row => (row.item.key === key ? { ...row, selected: !row.selected } : row)))
  }

  const changeTarget = (key: string, nextTarget: string) => {
    setRows(current => current.map((row) => {
      if (row.item.key !== key) return row
      const selected = nextTarget === 'create' ? true : row.selected
      return {
        ...row,
        target: nextTarget,
        selected,
        ...(nextTarget === 'create' ? { conflict: false, waitingPublish: false, error: undefined } : {}),
      }
    }))
  }

  const handleDismiss = () => {
    dismissedTurns.add(turnSignature)
    setDismissed(true)
    if (!allUploaded && target !== null) {
      const entries = rows
        .filter(row => !row.uploaded && typeof row.localContentSha256 === 'string' && row.localContentSha256)
        .map(row => ({
          key: row.item.key,
          content_sha256: row.localContentSha256 as string,
          dismissed: true,
        }))
      if (entries.length > 0) {
        void materialRequest('collaboration-delivery-state', {
          base_id: target.baseId,
          entries,
        }).catch(() => undefined)
      }
    }
  }

  const handleRefresh = () => {
    completedTurns.delete(turnSignature)
    setGeneration(value => value + 1)
  }

  const handleRefreshRowStatus = async (item: DeliveryItem) => {
    if (target === null || refreshingStatus) return
    setRefreshingStatus(true)
    try {
      await pollMatchingRows([item])
    } catch (_error) {
      // Preserve current visible status if a manual refresh fails transiently.
    } finally {
      if (mountedRef.current) setRefreshingStatus(false)
    }
  }

  const handleUpload = async () => {
    if (target === null || uploading) return
    setUploading(true)
    const updated: RowState[] = [...rows]
    for (let i = 0; i < updated.length; i += 1) {
      const row = updated[i]
      if (row === undefined || !row.selected || row.uploaded || row.target === 'blocked') continue
      const candidate = row.target === 'create'
        ? undefined
        : row.matches.find(match => match.document_id === row.target && match.can_revise)
      try {
        const result = candidate !== undefined
          ? await materialRequest<UploadResult>('revise', {
            base_id: target.baseId,
            document_id: candidate.document_id,
            base_source_hash_snapshot: candidate.base_source_hash_snapshot,
            delivery: { sessionId: row.item.sessionId, seq: row.item.seq, index: row.item.index },
          })
          : await materialRequest<UploadResult>('contribute', {
            base_id: target.baseId,
            delivery: { sessionId: row.item.sessionId, seq: row.item.seq, index: row.item.index },
          })
        updated[i] = {
          ...row,
          documentId: result.id ?? candidate?.document_id,
          localContentSha256: result.local_content_sha256 ?? row.localContentSha256,
          versionStatusCode: result.version_status_code,
          publishStatusCode: result.publish_status_code,
          uploaded: true,
          alreadySynced: isTerminalPublished(result.version_status_code, result.publish_status_code),
          conflict: false,
          error: undefined,
          pendingPublish: isPendingPublish(result.publish_status_code),
          pendingReview: isPendingReview(result.version_status_code, result.publish_status_code),
          status: statusLabel(result, t),
        }
      } catch (error: unknown) {
        const isConflict = error instanceof MaterialRequestError && error.status === 409
        updated[i] = {
          ...row,
          conflict: isConflict,
          error: error instanceof Error && error.message ? error.message : t('libraryUploadFailed'),
        }
      }
      setRows([...updated])
    }
    setUploading(false)
    if (updated.length > 0 && updated.every(row => !row.selected || row.uploaded)) {
      completedTurns.set(turnSignature, { target, rows: updated })
    }
  }

  return (
    <section className={css.banner} aria-label={t('collaborationDeliveryTitle', { name: target?.baseName ?? '' })}>
      <div className={css.header}>
        <div className={css.titleGroup}>
          <CloudUploadIcon size={15} />
          <span className={css.titleText}>
            {loading && target === null
              ? t('collaborationDeliveryChecking')
              : allUploaded
                ? t('collaborationDeliveryDone', { count: visibleRows.length })
                : t('collaborationDeliveryTitle', { name: target?.baseName ?? '' })}
          </span>
        </div>
        <div className={css.headerActions}>
          {!allUploaded && !loading && target !== null && (
            <button
              type="button"
              className={css.primaryButton}
              disabled={uploading || selectedCount === 0}
              onClick={() => { void handleUpload() }}
            >
              {uploading
                ? t('libraryUploading')
                : t('collaborationDeliveryUpload', { count: selectedCount })}
            </button>
          )}
          <button
            type="button"
            className={css.secondaryButton}
            disabled={uploading}
            onClick={handleDismiss}
          >
            {allUploaded ? t('libraryClose') : t('collaborationDeliveryDismiss')}
          </button>
        </div>
      </div>

      {checkError !== undefined && (
        <div className={css.hintRow}>
          <span className={css.warningText}>{checkError}</span>
          <button type="button" className={css.inlineButton} onClick={handleRefresh}>
            {t('collaborationDeliveryRetryCheck')}
          </button>
        </div>
      )}

      {!loading && visibleRows.length > 0 && (
        <div className={css.list}>
          {visibleRows.map((row) => {
            const revisableMatches = row.matches.filter(candidate => candidate.can_revise)
            return (
              <div key={row.item.key} className={css.row}>
                <div className={css.rowMain}>
                  <label className={css.fileCheck}>
                    <input
                      type="checkbox"
                      checked={row.selected}
                      disabled={uploading || row.uploaded === true || row.target === 'blocked'}
                      onChange={() => { toggleRow(row.item.key) }}
                    />
                    <span className={css.fileName} title={row.item.fileName}>{row.item.fileName}</span>
                  </label>
                  <div className={css.modeControl}>
                    {row.uploaded ? (
                      <>
                        <span className={css.statusText}>{row.status}</span>
                        {canRefreshUploadedRow(row) && (
                          <button
                            type="button"
                            className={css.inlineButton}
                            disabled={refreshingStatus}
                            onClick={() => { void handleRefreshRowStatus(row.item) }}
                          >
                            {t('collaborationDeliveryRetryCheck')}
                          </button>
                        )}
                      </>
                    ) : revisableMatches.length > 0 ? (
                      <select
                        className={css.select}
                        aria-label={t('collaborationDeliveryActionLabel')}
                        value={row.target}
                        disabled={uploading}
                        onChange={(event) => { changeTarget(row.item.key, event.target.value) }}
                      >
                        {revisableMatches.map(match => (
                          <option key={match.document_id} value={match.document_id}>
                            {match.folder_path
                              ? t('collaborationDeliveryReviseInFolder', {
                                version: match.current_version_no + 1,
                                folder: match.folder_path,
                              })
                              : t('collaborationDeliveryRevise', { version: match.current_version_no + 1 })}
                          </option>
                        ))}
                        <option value="create">{t('collaborationDeliveryCreateInstead')}</option>
                      </select>
                    ) : row.target === 'blocked' ? (
                      <span className={css.modeTag}>
                        {t(row.waitingPublish ? 'collaborationDeliveryWaitingPublish' : 'collaborationDeliveryBlocked')}
                      </span>
                    ) : (
                      <span className={css.modeTag}>{t('collaborationDeliveryCreate')}</span>
                    )}
                  </div>
                </div>
                {row.error !== undefined && (
                  <div className={css.hintRow}>
                    <span className={css.warningText}>
                      {row.conflict && row.target === 'blocked' && revisableMatches.length === 0
                        ? t('collaborationDeliveryConflictFallback', { reason: row.error })
                        : row.error}
                    </span>
                    <div className={css.headerActions}>
                      {row.conflict && row.target !== 'create' && (
                        <button
                          type="button"
                          className={css.inlineButton}
                          disabled={uploading}
                          onClick={() => { changeTarget(row.item.key, 'create') }}
                        >
                          {t('collaborationDeliverySwitchToCreate')}
                        </button>
                      )}
                      <button
                        type="button"
                        className={css.inlineButton}
                        disabled={uploading}
                        onClick={handleRefresh}
                      >
                        {t('collaborationDeliveryRetryCheck')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
