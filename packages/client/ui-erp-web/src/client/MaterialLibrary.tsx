import { useEffect, useState, type FormEvent } from 'react'
import {
  FileTypeIcon, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconClockOutlineRegular,
  IconEllipsisOutlineRegular, IconFolderCloseRegular, IconFolderOpenOutlineRegular, IconNewChatOutlineRegular,
  IconPlusOutlineRegular, IconRefreshOutlineRegular, IconDownloadOutlineRegular, IconSearchOutlineRegular,
  IconTrashOutlineRegular, IconUsersOutlineRegular, Menu, MessageAuthor, Modal, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { MaterialFileDialog, type MaterialFileSelection } from './MaterialFileDialog.tsx'
import { CloudUploadIcon, UploadReplaceIcon } from './MaterialLibraryEntry.tsx'
import {
  invalidateMaterialBasesCache,
  materialRequest as request,
  requestMaterialBases,
} from './material-library-request.ts'
import css from './MaterialLibrary.module.css'

type Delivery = {
  sessionId: string
  seq: number
  index: number
  name?: string
  time?: number
  sessionTitle?: string
  sourceSessionId?: string
}
type Folder = { id: string; folder_name: string }
type Base = { project_id?: string | null; id: string; knowledge_base_name: string; can_contribute: boolean; is_review_exempt: boolean }
type Item = {
  id: string
  file_name: string
  saved_at: string
  content_type: string
  version_no?: number | null
  status_code?: string | null
}
type Document = {
  id: string
  document_name: string
  updated_at?: string
  document_type?: string
  can_read?: boolean
  can_edit?: boolean
  can_replace?: boolean
  replace_unavailable_reason?: string | null
  base_source_hash_snapshot?: string
  version_status_code?: string
  publish_status_code?: string
  latest_version_no?: number | null
  published_version_no?: number | null
  is_active?: boolean
  has_external_changes?: boolean
  updated_by_name?: string | null
  updated_by_avatar_url?: string | null
  can_delete?: boolean
  delete_unavailable_reason?: string | null
}
type DeleteTarget = { kind: 'personal' | 'shared'; id: string; name: string }
type ReplaceTarget =
  | { readonly kind: 'personal'; readonly id: string; readonly name: string; readonly currentVersionNo: number }
  | {
    readonly kind: 'shared'
    readonly baseId: string
    readonly baseName: string
    readonly isReviewExempt: boolean
    readonly id: string
    readonly name: string
    readonly currentVersionNo: number
    readonly isManual: boolean
    readonly baseSourceHashSnapshot: string
  }
type Page = { folders: Folder[]; files: Item[]; total: number }
type Shared = { folders: Folder[]; documents: { items: Document[]; total: number } }
type Branch = { folders: Folder[]; files: (Item | Document)[] }
type Upload = { file?: File; delivery?: Delivery; file_id?: string; name: string }
type Result = {
  id?: string
  document_name?: string
  version_no?: number
  version_status_code?: string
  publish_status_code?: string
  submission_error?: string
}
type NoticeEntry =
  | { readonly kind: 'text'; readonly text: string }
  | {
    readonly kind: 'shared-document'
    readonly baseId: string
    readonly documentId?: string | undefined
    readonly name: string
    readonly versionTag: string
    readonly expectedVersionNo?: number | undefined
    readonly statusText: string
  }
type MatchCandidate = {
  readonly document_id: string
  readonly document_name: string
  readonly folder_id?: string | null
  readonly folder_path: string
  readonly document_type: 'file' | 'manual'
  readonly current_version_no: number
  readonly version_status_code: string
  readonly publish_status_code?: string
  readonly base_source_hash_snapshot: string
  readonly can_revise: boolean
  readonly conflict_reason: string | null
}
type MatchResponse = {
  readonly items: readonly { readonly file_name: string; readonly matches: readonly MatchCandidate[] }[]
}
type PersonalMatchCandidate = {
  readonly file_id: string
  readonly file_name: string
  readonly folder_id?: string | null
  readonly folder_path: string
  readonly current_version_no: number
  readonly status_code: string
  readonly can_replace: boolean
  readonly conflict_reason: string | null
}
type PersonalMatchResponse = {
  readonly items: readonly { readonly file_name: string; readonly matches: readonly PersonalMatchCandidate[] }[]
}
type UploadMatchCandidate = {
  readonly id: string
  readonly name: string
  readonly folder_id?: string | null
  readonly folder_path: string
  readonly current_version_no: number
  readonly can_replace: boolean
  readonly conflict_reason: string | null
  readonly base_source_hash_snapshot?: string
}

function toSharedUploadCandidates(candidates: readonly MatchCandidate[]): UploadMatchCandidate[] {
  return candidates.map(item => ({
    id: item.document_id,
    name: item.document_name,
    ...(item.folder_id === undefined ? {} : { folder_id: item.folder_id }),
    folder_path: item.folder_path,
    current_version_no: item.current_version_no,
    can_replace: item.can_revise,
    conflict_reason: item.conflict_reason,
    base_source_hash_snapshot: item.base_source_hash_snapshot,
  }))
}

function toPersonalUploadCandidates(candidates: readonly PersonalMatchCandidate[]): UploadMatchCandidate[] {
  return candidates.map(item => ({
    id: item.file_id,
    name: item.file_name,
    ...(item.folder_id === undefined ? {} : { folder_id: item.folder_id }),
    folder_path: item.folder_path,
    current_version_no: item.current_version_no,
    can_replace: item.can_replace,
    conflict_reason: item.conflict_reason,
  }))
}

function resolveUploadMatch(
  candidates: readonly UploadMatchCandidate[],
  targetFolderId: string | undefined,
  targetFolderPath: string,
): {
  readonly revisable: readonly UploadMatchCandidate[]
  readonly defaultChoice: string
  readonly blockedReason?: string
} {
  const folderMatches = candidates.filter(item =>
    item.folder_id !== undefined
      ? (item.folder_id ?? null) === (targetFolderId ?? null)
      : item.folder_path === targetFolderPath)
  const scoped = folderMatches.length > 0 ? folderMatches : targetFolderId === undefined ? candidates : []
  const revisable = scoped.filter(item => item.can_replace)
  if (revisable[0] !== undefined) {
    return { revisable, defaultChoice: revisable[0].id }
  }
  const blocked = scoped.find(item => !item.can_replace && item.conflict_reason)
  if (blocked?.conflict_reason) {
    return { revisable: [], defaultChoice: 'blocked', blockedReason: blocked.conflict_reason }
  }
  return { revisable: [], defaultChoice: 'create' }
}
/** One file selected from the knowledge library to insert into a conversation draft. */
export type ChatReferenceItem =
  | { readonly kind: 'local'; readonly delivery: Delivery; readonly name: string }
  | { readonly kind: 'personal'; readonly id: string; readonly name: string }
  | { readonly kind: 'shared'; readonly baseId: string; readonly id: string; readonly name: string }

/** Desktop actions available to the material library panel. */
export type MaterialFace = {
  takeDelivery: () => Delivery | undefined
  openSession: (sessionId: string) => void
  onPreviewInvalidated?: (listener: () => void) => () => void
  startSharedSession?: (baseId: string) => Promise<void>
  addToChat?: (items: readonly ChatReferenceItem[]) => Promise<void>
}

const keyOf = (file: Delivery): string => [file.sessionId, file.seq, file.index].join(':')
const date = (value: number | string): string => new Date(value).toLocaleString()
function status(item: Result, t: PropsLocale<'erpWeb'>['t']): string {
  if (item.submission_error) return t('libraryDraftSaved') + ' · ' + item.submission_error
  if (item.publish_status_code === 'failed' || item.publish_status_code === 'uncertain') return t('libraryPublishPending')
  if (['queued', 'creating', 'indexing'].includes(item.publish_status_code ?? '')) return t('libraryPublishing')
  return ({ published: t('libraryPublished'), review: t('libraryReview'), draft: t('libraryDraft'), rejected: t('libraryRejected'), approved: t('libraryApproved') } as Record<string, string>)[item.version_status_code ?? ''] ?? t('librarySaved')
}

function sharedDocumentStatus(
  item: Document,
  t: PropsLocale<'erpWeb'>['t'],
): { readonly label: string; readonly tone: 'success' | 'active' | 'warning' | 'danger' | 'neutral' } {
  if (item.has_external_changes) return { label: t('libraryExternalChanges'), tone: 'warning' }
  if (item.publish_status_code === 'failed' || item.publish_status_code === 'uncertain') {
    return { label: t('libraryPublishPending'), tone: 'danger' }
  }
  if (['queued', 'creating', 'indexing'].includes(item.publish_status_code ?? '')) {
    return { label: t('libraryPublishing'), tone: 'active' }
  }
  if (item.version_status_code === 'published') {
    return item.is_active === false
      ? { label: t('libraryDisabled'), tone: 'neutral' }
      : { label: t('libraryPublished'), tone: 'success' }
  }
  if (item.version_status_code === 'review') return { label: t('libraryReview'), tone: 'warning' }
  if (item.version_status_code === 'draft') return { label: t('libraryDraft'), tone: 'neutral' }
  if (item.version_status_code === 'rejected') return { label: t('libraryRejected'), tone: 'danger' }
  if (item.version_status_code === 'approved') return { label: t('libraryApproved'), tone: 'active' }
  if (item.is_active === false) return { label: t('libraryDisabled'), tone: 'neutral' }
  return { label: status(item, t), tone: 'neutral' }
}

function sharedVersionLabel(item: Document): string {
  const versionNo = item.latest_version_no ?? item.published_version_no
  return typeof versionNo === 'number' && versionNo > 0 ? `v${versionNo}` : '—'
}

function personalVersionLabel(item: Item): string {
  const versionNo = item.version_no ?? 1
  return typeof versionNo === 'number' && versionNo > 0 ? `v${versionNo}` : '—'
}

function personalFileStatus(
  item: Item,
  t: PropsLocale<'erpWeb'>['t'],
): { readonly label: string; readonly tone: 'success' | 'active' | 'warning' | 'danger' | 'neutral' } {
  switch (item.status_code) {
    case 'ready':
      return { label: t('libraryPublished'), tone: 'success' }
    case 'indexing':
      return { label: t('libraryPublishing'), tone: 'active' }
    case 'failed':
      return { label: t('libraryPublishPending'), tone: 'danger' }
    case 'missing':
      return { label: t('libraryNotSynced'), tone: 'warning' }
    case 'disabled':
      return { label: t('libraryDisabled'), tone: 'neutral' }
    default:
      return { label: t('librarySaved'), tone: 'neutral' }
  }
}

function statusToneClass(tone: 'success' | 'active' | 'warning' | 'danger' | 'neutral'): string {
  return (tone === 'success'
    ? css.statusSuccess
    : tone === 'active'
      ? css.statusActive
      : tone === 'warning'
        ? css.statusWarning
        : tone === 'danger'
          ? css.statusDanger
          : undefined) ?? ''
}

async function fileBody(entry: Upload, t: PropsLocale<'erpWeb'>['t']): Promise<object> {
  if (entry.delivery) return { delivery: entry.delivery }
  if (entry.file_id) return { file_id: entry.file_id }
  const file = entry.file
  if (!file || file.size === 0 || file.size > 20 * 1024 * 1024) throw new Error(t('libraryFileSize'))
  const content = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(new Error(t('libraryReadUploadFailed')))
    reader.readAsDataURL(file)
  })
  const contentType = /\.md$/iu.test(file.name) ? 'text/markdown' : file.type || 'application/octet-stream'
  return { file_name: file.name, content_type: contentType, content_base64: content }
}

/**
 * Browse desktop deliveries, private files, and authorized shared knowledge.
 * @param props - Desktop delivery actions and localized library copy.
 * @returns The knowledge library panel.
 */
export function MaterialLibrary(props: InjectFace<MaterialFace> & PropsLocale<'erpWeb'>
  & PropsRenderFactories & Pick<PropsRuntime<'main'>, 'useResource'>) {
  const { takeDelivery, openSession, onPreviewInvalidated, startSharedSession, addToChat, t, renderFactorySlot } = props
  const [view, setView] = useState('recent')
  const [stack, setStack] = useState<Folder[]>([])
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState('')
  const [bases, setBases] = useState<Base[]>([])
  const [local, setLocal] = useState<Delivery[]>([])
  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>({})
  const [loading, setLoading] = useState(true)
  const [mine, setMine] = useState<Page>()
  const [shared, setShared] = useState<Shared>()
  const [picked, setPicked] = useState<Delivery[]>([])
  const [batch, setBatch] = useState<Upload[]>([])
  const [target, setTarget] = useState('mine')
  const [preferredBaseId, setPreferredBaseId] = useState<string>()
  const [targetTouched, setTargetTouched] = useState(false)
  const [targetFolder, setTargetFolder] = useState<Folder[]>([])
  const [targetChildren, setTargetChildren] = useState<Folder[]>([])
  const [folderName, setFolderName] = useState('')
  const [folderDialog, setFolderDialog] = useState<'library' | 'upload' | null>(null)
  const [folderError, setFolderError] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [noticeEntries, setNoticeEntries] = useState<readonly NoticeEntry[]>([])
  const setNotice = (text: string): void => {
    setNoticeEntries(text ? [{ kind: 'text', text }] : [])
  }
  const notice = noticeEntries.map(entry => (
    entry.kind === 'text' ? entry.text : `${entry.name} · ${entry.versionTag}${entry.statusText}`
  )).join('\n')
  const [busy, setBusy] = useState(false)
  const [openingBaseId, setOpeningBaseId] = useState<string>()
  const [revision, setRevision] = useState(0)
  const [fileDialog, setFileDialog] = useState<MaterialFileSelection>()
  const [inlinePreview, setInlinePreview] = useState<{ item: Item | Document; openForEdit: boolean }>()
  const [fileMenu, setFileMenu] = useState<string>()
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>()
  const [deleting, setDeleting] = useState(false)
  const [replaceTarget, setReplaceTarget] = useState<ReplaceTarget>()
  const [replaceFile, setReplaceFile] = useState<File>()
  const [replacing, setReplacing] = useState(false)
  const [replaceError, setReplaceError] = useState('')
  const [uploadMatches, setUploadMatches] = useState<{
    readonly scope: string
    readonly byName: ReadonlyMap<string, readonly UploadMatchCandidate[]>
  }>()
  const [uploadChoices, setUploadChoices] = useState<Record<number, string>>({})
  const [checkingUploadMatches, setCheckingUploadMatches] = useState(false)
  const [matchRevision, setMatchRevision] = useState(0)
  const [treeOpen, setTreeOpen] = useState(true)
  const [branches, setBranches] = useState<Record<string, Branch>>({})
  const base = bases.find(item => item.id === view)
  const targetBase = bases.find(item => item.id === target)
  const folderId = stack.at(-1)?.id
  const targetFolderId = targetFolder.at(-1)?.id
  const isLocal = view === 'local' || view === 'recent'
  const isMineView = view === 'mine'
  const isSharedView = !isLocal && !isMineView
  const showVersionStatus = isMineView || isSharedView
  const fail = (error: unknown) => setNotice(error instanceof Error && error.message || t('libraryFailed'))

  useEffect(() => onPreviewInvalidated?.(() => {
    invalidateMaterialBasesCache()
    setFileDialog(undefined)
    setInlinePreview(undefined)
  }), [onPreviewInvalidated])

  useEffect(() => {
    const file = takeDelivery?.()
    if (!file) return
    setTarget('mine')
    setTargetFolder([])
    setTargetTouched(false)
    setPreferredBaseId(undefined)
    setBatch([{ delivery: file, name: file.name ?? t('libraryDelivery') }])
    const controller = new AbortController()
    const targetSessionId = file.sourceSessionId ?? file.sessionId
    void request<{ baseId: string | null; baseName?: string }>(
      'collaboration-target',
      { session_id: targetSessionId },
      controller.signal,
    ).then((resolved) => {
      if (!controller.signal.aborted && resolved.baseId) {
        setPreferredBaseId(resolved.baseId)
      }
    }).catch(() => undefined)
    return () => { controller.abort() }
  }, [takeDelivery])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void requestMaterialBases<Base>({ force: revision > 0, signal }).then((data) => {
      if (!signal.aborted) setBases([...data])
    }).catch((error: unknown) => {
      if (signal.aborted) return
      setBases([])
      fail(error)
    })
    return () => controller.abort()
  }, [revision])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setMine(undefined)
    setShared(undefined)
    setLocal([])
    const load = isLocal ? request<Delivery[]>('local', {}, signal).then(setLocal)
      : view === 'mine' ? request<Page>('mine', { folder_id: folderId, query, page }, signal).then((data) => {
        if (signal.aborted) return
        setMine(data)
        if (!query) setBranches(current => ({ ...current, [folderId ?? 'root']: data }))
      }) : request<Shared>('shared', { base_id: view, folder_id: folderId, page }, signal).then((data) => {
        if (signal.aborted) return
        setShared(data)
        setBranches(current => ({ ...current, [folderId ?? 'root']: { folders: data.folders, files: data.documents.items } }))
      })
    const requests = [load]
    if (view === 'recent') requests.push(request<Page>('mine', { recent: true }, signal).then(setMine))
    void Promise.allSettled(requests).then((results) => {
      if (signal.aborted) return
      const error = results.find(result => result.status === 'rejected')
      if (error?.status === 'rejected') fail(error.reason)
      setLoading(false)
    })
    return () => controller.abort()
  }, [view, isLocal, folderId, page, query, revision])

  const hasPendingPublication = (isSharedView && (shared?.documents.items.some(item =>
    item.publish_status_code === 'queued'
    || item.publish_status_code === 'creating'
    || item.publish_status_code === 'indexing') ?? false))
    || (isMineView && (mine?.files.some(file => file.status_code === 'indexing') ?? false))

  useEffect(() => {
    if (!hasPendingPublication || loading) return
    const controller = new AbortController()
    const { signal } = controller
    let attempts = 0
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const scheduleNext = (): void => {
      if (signal.aborted || attempts >= 60) return
      timer = setTimeout(() => { void poll() }, 5_000)
    }

    const poll = async (): Promise<void> => {
      if (inFlight || signal.aborted || attempts >= 60) return
      inFlight = true
      attempts += 1
      try {
        if (isMineView) {
          const data = await request<Page>('mine', { folder_id: folderId, query, page }, signal)
          if (signal.aborted) return
          setMine(data)
          if (!query) setBranches(current => ({ ...current, [folderId ?? 'root']: data }))
        } else if (isSharedView) {
          const data = await request<Shared>('shared', { base_id: view, folder_id: folderId, page }, signal)
          if (signal.aborted) return
          setShared(data)
          setBranches(current => ({ ...current, [folderId ?? 'root']: { folders: data.folders, files: data.documents.items } }))
        }
      } catch (_error) {
        // Keep the current list visible on transient polling failures.
      } finally {
        inFlight = false
        scheduleNext()
      }
    }

    const triggerImmediate = (): void => {
      if (signal.aborted || inFlight) return
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (attempts >= 60) attempts = 0
      void poll()
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') triggerImmediate()
    }

    scheduleNext()
    window.addEventListener('focus', triggerImmediate)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      window.removeEventListener('focus', triggerImmediate)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      controller.abort()
    }
  }, [hasPendingPublication, loading, isMineView, isSharedView, view, folderId, query, page])

  useEffect(() => {
    if (!isSharedView || !shared) return
    setNoticeEntries((current) => {
      let changed = false
      const next = current.map((entry) => {
        if (entry.kind !== 'shared-document' || entry.baseId !== view) return entry
        const liveDoc = shared.documents.items.find(item =>
          (entry.documentId !== undefined && item.id === entry.documentId)
          || (entry.documentId === undefined && item.document_name === entry.name))
        if (liveDoc === undefined) return entry
        if (entry.expectedVersionNo !== undefined && (liveDoc.latest_version_no ?? 0) < entry.expectedVersionNo) {
          return entry
        }
        const nextStatus = sharedDocumentStatus(liveDoc, t).label
        if (nextStatus === entry.statusText) return entry
        changed = true
        return { ...entry, documentId: liveDoc.id, statusText: nextStatus }
      })
      return changed ? next : current
    })
  }, [isSharedView, view, shared, t])

  const isUploading = batch.length > 0
  const batchNamesKey = batch.map(item => item.name).join('\n')
  const uploadMatchScope = `${target}:${targetFolderId ?? ''}:${batchNamesKey}`
  const targetFolderPath = targetFolder.map(item => item.folder_name).join('/')
  useEffect(() => {
    if (!isUploading || !preferredBaseId || targetTouched) return
    const matched = bases.find(item => item.id === preferredBaseId && item.can_contribute)
    if (matched === undefined) return
    setTarget(matched.id)
    setTargetFolder([])
    setPreferredBaseId(undefined)
  }, [isUploading, preferredBaseId, targetTouched, bases])
  useEffect(() => {
    setTargetChildren([])
    if (!isUploading) return
    const controller = new AbortController()
    const { signal } = controller
    const load = target === 'mine' ? request<Page>('mine', { folder_id: targetFolderId }, signal)
      : request<Shared>('shared', { base_id: target, folder_id: targetFolderId }, signal)
    void load.then(data => setTargetChildren(data.folders)).catch((error) => { if (!signal.aborted) fail(error) })
    return () => controller.abort()
  }, [isUploading, target, targetFolderId])
  useEffect(() => {
    if (!isUploading) {
      setUploadMatches(undefined)
      setUploadChoices({})
      setCheckingUploadMatches(false)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const fileNames = batch.map(entry => entry.name)
    setCheckingUploadMatches(true)
    const loadMatches = target === 'mine'
      ? request<PersonalMatchResponse>('match-personal', { file_names: fileNames }, signal)
        .then((matched) => {
          const map = new Map<string, readonly UploadMatchCandidate[]>()
          for (const item of matched.items) map.set(item.file_name, toPersonalUploadCandidates(item.matches))
          return map
        })
      : targetBase
        ? request<MatchResponse>('match-documents', { base_id: targetBase.id, file_names: fileNames }, signal)
          .then((matched) => {
            const map = new Map<string, readonly UploadMatchCandidate[]>()
            for (const item of matched.items) map.set(item.file_name, toSharedUploadCandidates(item.matches))
            return map
          })
        : Promise.resolve(new Map<string, readonly UploadMatchCandidate[]>())
    void loadMatches.then((byName) => {
      if (signal.aborted) return
      setUploadMatches({ scope: uploadMatchScope, byName })
      const nextChoices: Record<number, string> = {}
      batch.forEach((entry, index) => {
        nextChoices[index] = resolveUploadMatch(byName.get(entry.name) ?? [], targetFolderId, targetFolderPath).defaultChoice
      })
      setUploadChoices(nextChoices)
    }).catch(() => {
      if (signal.aborted) return
      setUploadMatches(undefined)
      setUploadChoices({})
    }).finally(() => {
      if (!signal.aborted) setCheckingUploadMatches(false)
    })
    return () => controller.abort()
  }, [isUploading, target, targetBase, targetFolderId, targetFolderPath, batch, uploadMatchScope, matchRevision])

  function select(next: string) {
    if (view !== next) setBranches({})
    setTreeOpen(true)
    setView(next); setStack([]); setPage(1); setQuery(''); setPicked([]); setNotice('')
    setFileDialog(undefined); setInlinePreview(undefined)
  }
  function navigate(next: Folder[]) {
    setStack(next)
    setPage(1)
    setQuery('')
    setNotice('')
  }
  function selectLibrary(next: string) {
    if (view === next && stack.length === 0 && !query) setTreeOpen(!treeOpen)
    else select(next)
  }
  function begin(files: Upload[], destination = 'mine') {
    setPreferredBaseId(undefined)
    setTargetTouched(false)
    setTarget(destination)
    setTargetFolder(destination === view ? stack : [])
    setBatch(files)
    setNotice('')
  }
  function importFiles(files: FileList | null) {
    if (!files?.length) return
    const destination = base?.can_contribute ? base.id : 'mine'
    begin(Array.from(files, file => ({ file, name: file.name })), destination)
  }
  async function upload() {
    setBusy(true)
    const failed: Upload[] = []
    const entries: NoticeEntry[] = []
    let matchesByName: ReadonlyMap<string, readonly UploadMatchCandidate[]>
    if (uploadMatches?.scope === uploadMatchScope) {
      matchesByName = uploadMatches.byName
    } else if (targetBase && batch.length > 0) {
      try {
        const matched = await request<MatchResponse>('match-documents', {
          base_id: targetBase.id,
          file_names: batch.map(entry => entry.name),
        })
        const map = new Map<string, readonly UploadMatchCandidate[]>()
        for (const item of matched.items) map.set(item.file_name, toSharedUploadCandidates(item.matches))
        matchesByName = map
      } catch (error) {
        setBusy(false)
        fail(error)
        return
      }
    } else if (!targetBase && batch.length > 0) {
      try {
        const matched = await request<PersonalMatchResponse>('match-personal', {
          file_names: batch.map(entry => entry.name),
        })
        const map = new Map<string, readonly UploadMatchCandidate[]>()
        for (const item of matched.items) map.set(item.file_name, toPersonalUploadCandidates(item.matches))
        matchesByName = map
      } catch (_error) {
        matchesByName = new Map()
      }
    } else {
      matchesByName = new Map()
    }
    for (let index = 0; index < batch.length; index += 1) {
      const entry = batch[index]
      if (entry === undefined) continue
      try {
        const resolved = resolveUploadMatch(matchesByName.get(entry.name) ?? [], targetFolderId, targetFolderPath)
        const choice = uploadChoices[index] ?? resolved.defaultChoice
        if (choice === 'blocked') {
          failed.push(entry)
          const reason = resolved.blockedReason ?? ''
          entries.push({
            kind: 'text',
            text: entry.name + ' · ' + t(
              targetBase ? 'collaborationDeliveryConflictFallback' : 'libraryPersonalConflictFallback',
              { reason },
            ),
          })
          continue
        }
        const selectedCandidate = choice === 'create'
          ? undefined
          : resolved.revisable.find(item => item.id === choice)
        const body = await fileBody(entry, t)
        if (!targetBase) {
          if (selectedCandidate !== undefined) {
            await request<Result>('replace-personal', {
              ...body,
              target_file_id: selectedCandidate.id,
            })
            entries.push({
              kind: 'text',
              text: entry.name + ' · '
                + t('collaborationDeliveryRevise', { version: selectedCandidate.current_version_no + 1 })
                + ' · ' + t('libraryPrivate'),
            })
          } else {
            await request<Result>('save', { ...body, folder_id: targetFolderId })
            entries.push({ kind: 'text', text: entry.name + ' · ' + t('libraryPrivate') })
          }
          continue
        }
        const result = selectedCandidate !== undefined
          ? await request<Result>('revise', {
            ...body,
            base_id: targetBase.id,
            document_id: selectedCandidate.id,
            base_source_hash_snapshot: selectedCandidate.base_source_hash_snapshot ?? '',
          })
          : await request<Result>('contribute', {
            ...body,
            base_id: targetBase.id,
            folder_id: targetFolderId,
          })
        const nextVersionNo = selectedCandidate !== undefined
          ? selectedCandidate.current_version_no + 1
          : result.version_no
        const versionTag = selectedCandidate !== undefined
          ? t('collaborationDeliveryRevise', { version: selectedCandidate.current_version_no + 1 }) + ' · '
          : ''
        const statusText = status(result, t)
        if (result.submission_error) {
          entries.push({ kind: 'text', text: entry.name + ' · ' + versionTag + statusText })
        } else {
          entries.push({
            kind: 'shared-document',
            baseId: targetBase.id,
            documentId: result.id ?? selectedCandidate?.id,
            name: entry.name,
            versionTag,
            ...(nextVersionNo === undefined ? {} : { expectedVersionNo: nextVersionNo }),
            statusText,
          })
        }
      } catch (error) {
        failed.push(entry)
        entries.push({
          kind: 'text',
          text: entry.name + ' · ' + (error instanceof Error && error.message || t('libraryUploadFailed')),
        })
      }
    }
    setBusy(false)
    setBatch(failed)
    if (!failed.length) { select(target); setStack(targetFolder) }
    setNoticeEntries(entries)
    setRevision(value => value + 1)
  }
  function startReplace(next: ReplaceTarget) {
    setReplaceTarget(next)
    setReplaceFile(undefined)
    setReplaceError('')
  }
  function closeReplace() {
    if (replacing) return
    setReplaceTarget(undefined)
    setReplaceFile(undefined)
    setReplaceError('')
  }
  async function submitReplace() {
    if (!replaceTarget || !replaceFile || replacing) return
    setReplacing(true)
    setReplaceError('')
    try {
      const body = await fileBody({ file: replaceFile, name: replaceFile.name }, t)
      if (replaceTarget.kind === 'personal') {
        await request<Result>('replace-personal', {
          ...body,
          target_file_id: replaceTarget.id,
        })
        setNotice(
          replaceFile.name + ' · '
          + t('collaborationDeliveryRevise', { version: replaceTarget.currentVersionNo + 1 })
          + ' · ' + t('libraryPrivate'),
        )
      } else {
        const result = await request<Result>('revise', {
          ...body,
          base_id: replaceTarget.baseId,
          document_id: replaceTarget.id,
          base_source_hash_snapshot: replaceTarget.baseSourceHashSnapshot,
        })
        const nextVersionNo = replaceTarget.currentVersionNo + 1
        const versionTag = t('collaborationDeliveryRevise', { version: nextVersionNo }) + ' · '
        const statusText = status(result, t)
        if (result.submission_error) {
          setNotice(replaceFile.name + ' · ' + versionTag + statusText)
        } else {
          setNoticeEntries([{
            kind: 'shared-document',
            baseId: replaceTarget.baseId,
            documentId: result.id ?? replaceTarget.id,
            name: replaceFile.name,
            versionTag,
            expectedVersionNo: nextVersionNo,
            statusText,
          }])
        }
      }
      setReplaceTarget(undefined)
      setReplaceFile(undefined)
      setRevision(value => value + 1)
    } catch (error) {
      setReplaceError(error instanceof Error && error.message || t('libraryUploadFailed'))
    } finally {
      setReplacing(false)
    }
  }
  function startFolderDialog(source: 'library' | 'upload') {
    setFolderName('')
    setFolderError('')
    setFolderDialog(source)
  }

  async function createFolder(event: FormEvent) {
    event.preventDefault()
    const name = folderName.trim()
    if (!name || creatingFolder || folderDialog === null) return
    setCreatingFolder(true)
    setFolderError('')
    try {
      const fromUpload = folderDialog === 'upload'
      const folder = await request<Folder>('folder', {
        folder_name: name, folder_id: fromUpload ? targetFolderId : folderId,
      })
      if (fromUpload) {
        setTargetFolder(current => [...current, folder])
      } else {
        setQuery('')
        setPage(1)
        setRevision(value => value + 1)
      }
      setFolderDialog(null)
    } catch (error) {
      setFolderError(error instanceof Error && error.message || t('libraryFolderFailed'))
    } finally {
      setCreatingFolder(false)
    }
  }

  const directory = mine?.folders ?? shared?.folders ?? []
  const total = view === 'recent' ? 0 : mine?.total ?? shared?.documents.total ?? 0
  async function download(file: Item) {
    try {
      const data = await request<{ url: string }>('download', { file_id: file.id })
      const desktop = window as Window & { dshDesktop?: { fileActions?: { save: (input: {
        url: string
        name: string
        mediaType: string
        mode: 'saveAs'
      }) => Promise<{ status: string }> } } }
      if (!desktop.dshDesktop?.fileActions) throw new Error(t('libraryDesktopDownload'))
      const result = await desktop.dshDesktop.fileActions.save({ url: data.url, name: file.file_name,
        mediaType: file.content_type, mode: 'saveAs' })
      if (result.status === 'saved') setNotice(t('libraryDownloaded', { name: file.file_name }))
    } catch (error) { fail(error) }
  }
  async function deleteFile() {
    const targetItem = deleteTarget
    if (!targetItem || deleting) return
    setDeleting(true)
    try {
      if (targetItem.kind === 'shared') {
        await request('delete-shared', { document_id: targetItem.id })
      } else {
        await request('delete', { file_id: targetItem.id })
      }
      setDeleteTarget(undefined)
      setNotice(t('libraryDeleteSuccess', { name: targetItem.name }))
      const onlyItemOnPage = (view === 'mine' && mine?.files.length === 1)
        || (isSharedView && shared?.documents.items.length === 1)
      if (onlyItemOnPage && page > 1) setPage(page - 1)
      else setRevision(value => value + 1)
    } catch (error) {
      setNotice(error instanceof Error && error.message || t('libraryDeleteFailed'))
    } finally {
      setDeleting(false)
    }
  }
  function openFile(item: Item | Document, preview = false) {
    setFileDialog(undefined)
    setInlinePreview({ item, openForEdit: !preview })
  }
  function inlineSelection(file: NonNullable<typeof inlinePreview>): MaterialFileSelection {
    const { item, openForEdit } = file
    if ('file_name' in item) {
      return {
        kind: 'personal', id: item.id, name: item.file_name, mediaType: item.content_type, openForEdit,
        download: () => { void download(item) },
      }
    }
    return {
      kind: 'shared', id: item.id, name: item.document_name, status: status(item, t), openForEdit,
      markdown: item.document_type === 'manual' || /\.md$/iu.test(item.document_name),
      canRead: item.can_read ?? Boolean(item.published_version_no), canEdit: item.can_edit === true,
    }
  }
  function tree(parent: Folder[], depth: number) {
    const branch = branches[parent.at(-1)?.id ?? 'root']
    if (!branch) return null
    return <ul className={css.branch}>
      {branch.folders.map((folder) => {
        const expanded = stack[depth]?.id === folder.id
        const next = [...parent, folder]
        return <li key={folder.id}>
          <button type="button" className={css.navItem} aria-expanded={expanded} title={folder.folder_name}
            aria-current={folderId === folder.id ? 'location' : undefined}
            onClick={() => navigate(expanded ? parent : next)}>
            {expanded ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
            <IconFolderCloseRegular size={15} /><span>{folder.folder_name}</span>
          </button>
          {expanded && tree(next, depth + 1)}
        </li>
      })}
      {branch.files.map((file) => {
        const name = 'file_name' in file ? file.file_name : file.document_name
        return <li key={file.id}><button type="button" className={css.navItem} title={name} onClick={() => openFile(file)}>
          <FileTypeIcon path={name} size={15} /><span>{name}</span>
        </button></li>
      })}
    </ul>
  }
  async function locate(file: Delivery) {
    const query = new URLSearchParams({ sessionId: file.sessionId, seq: String(file.seq),
      index: String(file.index), action: 'reveal' })
    try {
      const result = await fetch('/api/present.open?' + query.toString(), { method: 'POST' })
      if (!result.ok) throw new Error(t('libraryCannotLocate'))
    } catch (error) { fail(error) }
  }
  const title = view === 'recent' ? t('libraryRecent') : view === 'local' ? t('libraryLocal') : view === 'mine' ? t('libraryMine') : base?.knowledge_base_name ?? t('libraryShared')
  const localFiles = view === 'recent' ? local.slice(0, 15) : local
  const sessions = new Map<string, Delivery[]>()
  if (view === 'local') {
    for (const file of local) {
      const group = sessions.get(file.sessionId) ?? []
      group.push(file)
      sessions.set(file.sessionId, group)
    }
  }
  const canContribute = bases.find(item => item.can_contribute)
  const uploadSelection = () => begin(picked.map(delivery => ({ delivery, name: delivery.name ?? t('libraryDelivery') })))
  async function sendToChat(items: readonly ChatReferenceItem[], clearPicked = false) {
    if (!addToChat || items.length === 0 || busy) return
    setBusy(true)
    setNotice('')
    try {
      await addToChat(items)
      if (clearPicked) setPicked([])
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) fail(error)
    } finally {
      setBusy(false)
    }
  }
  const addSelectionToChat = () => {
    void sendToChat(
      picked.map(delivery => ({ kind: 'local' as const, delivery, name: delivery.name ?? t('libraryDelivery') })),
      true,
    )
  }
  const localRow = (file: Delivery) => {
    const name = file.name ?? t('libraryDelivery')
    const key = keyOf(file)
    return <tr key={key}>
      <td><label className={css.fileName} title={name}>
        <input type="checkbox" aria-label={t('librarySelectItem', { name })} checked={picked.some(item => keyOf(item) === key)}
          onChange={event => setPicked(current => event.target.checked
            ? [...current, file] : current.filter(item => keyOf(item) !== key))} />
        <FileTypeIcon path={name} size={17} /><span>{name}</span>
      </label></td>
      <td className={css.meta}>{file.time === undefined ? '—' : date(file.time)}</td>
      <td><div className={css.rowActions}>
        {addToChat && <button type="button" className={css.iconAction} disabled={busy} title={t('libraryAddToChat')}
          aria-label={t('libraryAddToChat')}
          onClick={() => { void sendToChat([{ kind: 'local', delivery: file, name }]) }}>
          <IconNewChatOutlineRegular size={17} />
        </button>}
        <button className={css.iconAction} disabled={busy} title={t('libraryStore')} aria-label={t('libraryStore')}
          onClick={() => begin([{ name, delivery: file }])}><CloudUploadIcon size={17} /></button>
        <button className={css.iconAction} title={t('libraryLocate')} aria-label={t('libraryLocate')} onClick={() => { void locate(file) }}>
          <IconFolderOpenOutlineRegular size={17} />
        </button>
      </div></td>
    </tr>
  }
  const cancelUpload = () => {
    if (!busy) {
      setBatch([])
      setNotice('')
      setPreferredBaseId(undefined)
      setTargetTouched(false)
    }
  }
  const closeFile = () => setFileDialog(undefined)
  async function openSharedSession(id: string) {
    if (!startSharedSession || openingBaseId !== undefined) return
    setOpeningBaseId(id)
    setNotice('')
    try {
      await startSharedSession(id)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setNotice(t('collaborationOpenFailed'))
    } finally {
      setOpeningBaseId(undefined)
    }
  }
  return <div className={css.library} onDragOver={event => event.preventDefault()} onDrop={(event) => {
    event.preventDefault()
    if (!busy && !isUploading && !fileDialog && !replaceTarget) importFiles(event.dataTransfer.files)
  }}>
    <nav className={css.navigation} aria-label={t('libraryTitle')}>
      <div className={css.brand}><IconFolderOpenOutlineRegular size={19} />{t('libraryTitle')}</div>
      <div className={css.navigationItems}>
        {([
          ['recent', t('libraryRecent'), IconClockOutlineRegular],
          ['local', t('libraryLocal'), IconFolderOpenOutlineRegular],
        ] as const).map(([id, label, Icon]) =>
          <button className={css.navItem} key={id} aria-current={view === id ? 'page' : undefined} onClick={() => select(id)}>
            <Icon size={16} /><span>{label}</span>
          </button>)}
        <button type="button" className={css.navItem} aria-expanded={view === 'mine' && treeOpen}
          aria-current={view === 'mine' && !folderId ? 'page' : undefined} onClick={() => selectLibrary('mine')}>
          {view === 'mine' && treeOpen ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
          <IconFolderCloseRegular size={15} /><span>{t('libraryMine')}</span>
        </button>
        {view === 'mine' && treeOpen && tree([], 0)}
      </div>
      {bases.length > 0 && <>
        <p className={css.navCaption}>{t('libraryShared')}</p>
        <div className={css.navigationItems}>
          {bases.map(item => <div key={item.id} className={css.branchGroup}>
            <div className={css.sharedBaseRow}>
              <button type="button" className={css.navItem} aria-expanded={view === item.id && treeOpen}
                aria-current={view === item.id && !folderId ? 'page' : undefined} onClick={() => selectLibrary(item.id)}>
                {view === item.id && treeOpen ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
                <IconFolderCloseRegular size={15} /><span>{item.knowledge_base_name}</span>
              </button>
              {startSharedSession && (!item.project_id || item.can_contribute) && <button type="button" className={`${css.navItem} ${css.sharedChatButton}`}
                aria-label={t('collaborationOpen') + ' · ' + item.knowledge_base_name}
                title={t(openingBaseId === item.id ? 'collaborationOpening' : 'collaborationOpen')}
                disabled={openingBaseId !== undefined} onClick={() => void openSharedSession(item.id)}>
                <IconUsersOutlineRegular size={16} />
              </button>}
            </div>
            {view === item.id && treeOpen && tree([], 0)}
          </div>)}
        </div>
      </>}
    </nav>
    <main className={[css.main, inlinePreview && css.mainPreview].filter(Boolean).join(' ')}>
      {inlinePreview ? <MaterialFileDialog key={`preview:${inlinePreview.item.id}`} embedded
        selection={inlineSelection(inlinePreview)}
        t={t} renderFactorySlot={renderFactorySlot} close={() => setInlinePreview(undefined)}
        saved={(result, name, sharedFile) => {
          const itemId = inlinePreview.item.id
          setInlinePreview(undefined)
          if (sharedFile && base && !result.submission_error) {
            setNoticeEntries([{
              kind: 'shared-document',
              baseId: base.id,
              documentId: result.id ?? itemId,
              name,
              versionTag: '',
              ...(result.version_no === undefined ? {} : { expectedVersionNo: result.version_no }),
              statusText: status(result, t),
            }])
          } else {
            setNotice(name + ' · ' + (sharedFile ? status(result, t) : t('librarySaved')))
          }
          setQuery('')
          setPage(1)
          setRevision(value => value + 1)
        }} /> : <>
        <header className={css.pageHeader}>
          <div className={css.heading}><h2>{title}</h2>
            {view === 'mine' && <span className={css.meta}>{t('libraryPrivateCaption')}</span>}
          </div>
          <div className={css.toolbar}>
            {base && startSharedSession && (!base.project_id || base.can_contribute) && <button className={css.secondary} type="button" disabled={openingBaseId !== undefined}
              onClick={() => void openSharedSession(base.id)}>
              {t(openingBaseId === base.id ? 'collaborationOpening' : 'collaborationOpen')}
            </button>}
            {(view === 'mine' || base?.can_contribute) && <button className={css.secondary} type="button"
              onClick={() => setFileDialog({ kind: 'new', folderId, baseId: base?.id })}>
              <IconPlusOutlineRegular size={16} />{t('libraryNewDocument')}
            </button>}
            <button className={css.iconButton} type="button" aria-label={t('libraryRefresh')} title={t('libraryRefresh')} onClick={() => setRevision(value => value + 1)}>
              <IconRefreshOutlineRegular size={16} />
            </button>
            <label className={css.import}><IconPlusOutlineRegular size={16} />{t('libraryImport')}
              <input aria-label={t('libraryImport')} type="file" multiple disabled={busy} onChange={(event) => {
                importFiles(event.target.files)
                event.target.value = ''
              }} />
            </label>
          </div>
        </header>
        {view === 'mine' && <div className={css.controls}>
          <label className={css.search}><IconSearchOutlineRegular size={17} />
            <input aria-label={t('librarySearchMine')} placeholder={t('librarySearchName')} maxLength={128} value={query}
              onChange={(event) => { setQuery(event.target.value); setPage(1) }} />
          </label>
          <button className={css.secondary} onClick={() => startFolderDialog('library')}>
            <IconPlusOutlineRegular size={16} />{t('libraryNewFolder')}
          </button>
        </div>}
        {stack.length > 0 && <div className={css.breadcrumb}>
          <button className={css.textAction} onClick={() => navigate(stack.slice(0, -1))}>{t('libraryGoUp')}</button>
          <span>{stack.map(item => item.folder_name).join(' / ')}</span>
        </div>}
        {picked.length > 0 && <div className={css.selection}>
          <span>{t('librarySelectedCount', { count: picked.length })}</span>
          <button className={css.textAction} onClick={() => setPicked([])}>{t('libraryClearSelection')}</button>
          {addToChat && <button className={css.secondary} type="button" disabled={busy} onClick={addSelectionToChat}>{t('libraryAddSelectedToChat')}</button>}
          <button className={css.primary} disabled={busy} onClick={uploadSelection}>{t('libraryUploadSelected')}</button>
        </div>}
        {notice && !isUploading && <p className={css.notice} role="status">{notice}</p>}
        {localFiles.length > 0 || directory.length > 0 || Boolean(mine?.files.length || shared?.documents.items.length) ?
          <div className={css.tableScroll}><table className={
            isSharedView ? `${css.table} ${css.sharedTable}` : isMineView ? `${css.table} ${css.mineTable}` : css.table
          }>
            <thead><tr>
              <th scope="col">{t('libraryName')}</th>
              {showVersionStatus && <>
                <th scope="col">{t('libraryVersion')}</th>
                <th scope="col">{t('libraryStatus')}</th>
              </>}
              {isSharedView && <th scope="col">{t('libraryUpdatedBy')}</th>}
              <th scope="col">{t('libraryTime')}</th>
              <th scope="col">{t('libraryActions')}</th>
            </tr></thead>
            {view === 'local' ? [...sessions].map(([sessionId, files], index) => {
              const [file] = files
              if (!file) return null
              const expanded = expandedSessions[sessionId] ?? index === 0
              return <tbody key={sessionId} className={css.session}>
                <tr className={css.sessionHeader}><td colSpan={3}>
                  <div className={css.sessionHeading}>
                    <button className={css.sessionToggle} aria-expanded={expanded} aria-label={expanded ? t('libraryCollapseFiles') : t('libraryExpandFiles')}
                      title={expanded ? t('libraryCollapseFiles') : t('libraryExpandFiles')}
                      onClick={() => setExpandedSessions(current => ({ ...current, [sessionId]: !expanded }))}>
                      {expanded ? <IconChevronDownOutlineRegular size={16} /> : <IconChevronRightOutlineRegular size={16} />}
                    </button>
                    <button className={css.sessionTitle} title={t('libraryOpenSession')} onClick={() => openSession?.(sessionId)}>
                      {file.sessionTitle || t('libraryUntitledSession')}
                    </button>
                    <span className={css.sessionCount}>{t('libraryFileCount', { count: files.length })}</span>
                  </div>
                </td></tr>
                {expanded && files.map(localRow)}
              </tbody>
            }) : <tbody>
              {directory.map(folder => <tr key={folder.id}>
                <td><button className={css.fileName} title={folder.folder_name}
                  onClick={() => { setTreeOpen(true); navigate([...stack, folder]) }}>
                  <IconFolderCloseRegular size={18} /><span>{folder.folder_name}</span>
                </button></td>
                {showVersionStatus && <>
                  <td className={css.meta}>—</td>
                  <td className={css.meta}>—</td>
                </>}
                {isSharedView && <td className={css.meta}>—</td>}
                <td className={css.meta}>—</td><td />
              </tr>)}
              {localFiles.map(localRow)}
              {mine?.files.map((file) => {
                const fileStatus = personalFileStatus(file, t)
                const toneClass = statusToneClass(fileStatus.tone)
                const personalReady = file.status_code === undefined || file.status_code === null
                  || file.status_code === 'ready' || file.status_code === 'saved'
                const personalMenuItems: MenuEntry[] = [
                  { id: 'download', label: t('libraryDownload'), icon: <IconDownloadOutlineRegular /> },
                  ...(canContribute ? [{
                    id: 'contribute',
                    label: t('libraryContribute'),
                    icon: <CloudUploadIcon size={14} />,
                    disabled: busy,
                  }] : []),
                  { type: 'separator', id: 'danger' },
                  { id: 'delete', label: t('libraryDelete'), icon: <IconTrashOutlineRegular />, danger: true },
                ]
                return <tr key={file.id}>
                  <td><button className={css.fileName} title={file.file_name} onClick={() => openFile(file)}>
                    <FileTypeIcon path={file.file_name} size={17} /><span>{file.file_name}</span>
                  </button></td>
                  {isMineView && <>
                    <td><span className={css.versionTag}>{personalVersionLabel(file)}</span></td>
                    <td><span className={toneClass ? `${css.statusTag} ${toneClass}` : css.statusTag} title={fileStatus.label}>{fileStatus.label}</span></td>
                  </>}
                  <td className={css.meta}>{date(file.saved_at)}</td>
                  <td><div className={css.rowActions}>
                    {addToChat && <button type="button" className={css.iconAction} disabled={busy || !personalReady}
                      aria-label={t('libraryAddToChat')}
                      title={personalReady ? t('libraryAddToChat') : t('libraryPersonalNotReady')}
                      onClick={() => { void sendToChat([{ kind: 'personal', id: file.id, name: file.file_name }]) }}>
                      <IconNewChatOutlineRegular size={17} />
                    </button>}
                    <button className={css.iconAction} aria-label={t('libraryPreview')} title={t('libraryPreview')}
                      onClick={() => openFile(file, true)}><IconSearchOutlineRegular size={17} /></button>
                    <button
                      type="button"
                      className={css.iconAction}
                      aria-label={t('libraryReplace')}
                      title={file.status_code === 'indexing' ? t('libraryReplaceIndexingBlocked') : t('libraryReplace')}
                      disabled={busy || file.status_code === 'indexing'}
                      onClick={() => {
                        startReplace({
                          kind: 'personal',
                          id: file.id,
                          name: file.file_name,
                          currentVersionNo: file.version_no ?? 1,
                        })
                      }}
                    >
                      <UploadReplaceIcon size={17} />
                    </button>
                    <Menu open={fileMenu === file.id} onClose={() => setFileMenu(undefined)} align="end" portal
                      items={personalMenuItems}
                      onSelect={(actionId) => {
                        setFileMenu(undefined)
                        if (actionId === 'download') {
                          void download(file)
                          return
                        }
                        if (actionId === 'contribute' && canContribute) {
                          begin([{ file_id: file.id, name: file.file_name }], canContribute.id)
                          return
                        }
                        if (actionId === 'delete') {
                          setDeleteTarget({ kind: 'personal', id: file.id, name: file.file_name })
                        }
                      }}
                      anchor={<button className={css.iconAction} type="button" aria-label={t('libraryMoreActions')}
                        title={t('libraryMoreActions')} aria-haspopup="menu" aria-expanded={fileMenu === file.id}
                        onClick={() => setFileMenu(current => current === file.id ? undefined : file.id)}>
                        <IconEllipsisOutlineRegular size={17} />
                      </button>} />
                  </div></td>
                </tr>
              })}
              {shared?.documents.items.map((item) => {
                const docStatus = sharedDocumentStatus(item, t)
                const toneClass = statusToneClass(docStatus.tone)
                const sharedReadable = (item.can_read ?? Boolean(item.published_version_no)) && item.is_active !== false
                return <tr key={item.id}>
                  <td><button className={css.fileName} title={item.document_name} onClick={() => openFile(item)}>
                    <FileTypeIcon path={item.document_name} size={17} /><span>{item.document_name}</span>
                  </button></td>
                  <td><span className={css.versionTag}>{sharedVersionLabel(item)}</span></td>
                  <td><span className={toneClass ? `${css.statusTag} ${toneClass}` : css.statusTag} title={docStatus.label}>{docStatus.label}</span></td>
                  <td><div className={css.updaterCell}>
                    {item.updated_by_name
                      ? <MessageAuthor name={item.updated_by_name} avatarUrl={item.updated_by_avatar_url ?? undefined} />
                      : <span className={css.meta}>—</span>}
                  </div></td>
                  <td className={css.meta}>{item.updated_at ? date(item.updated_at) : '—'}</td>
                  <td><div className={css.rowActions}>
                    {addToChat && base && <button type="button" className={css.iconAction} disabled={busy || !sharedReadable}
                      aria-label={t('libraryAddToChat')}
                      title={sharedReadable ? t('libraryAddToChat') : t('librarySharedNotReadable')}
                      onClick={() => { void sendToChat([{ kind: 'shared', baseId: base.id, id: item.id, name: item.document_name }]) }}>
                      <IconNewChatOutlineRegular size={17} />
                    </button>}
                    <button className={css.iconAction} aria-label={t('libraryPreview')} title={t('libraryPreview')}
                      onClick={() => openFile(item, true)}><IconSearchOutlineRegular size={17} /></button>
                    {base?.can_contribute
                      && (item.can_replace === true || (item.can_replace === false && item.replace_unavailable_reason)) && (
                      <button
                        type="button"
                        className={css.iconAction}
                        aria-label={t('libraryReplace')}
                        title={item.can_replace ? t('libraryReplace') : (item.replace_unavailable_reason ?? t('libraryReplace'))}
                        disabled={busy || !item.can_replace}
                        onClick={() => {
                          startReplace({
                            kind: 'shared',
                            baseId: base.id,
                            baseName: base.knowledge_base_name,
                            isReviewExempt: base.is_review_exempt,
                            id: item.id,
                            name: item.document_name,
                            currentVersionNo: item.latest_version_no ?? item.published_version_no ?? 1,
                            isManual: item.document_type === 'manual',
                            baseSourceHashSnapshot: item.base_source_hash_snapshot ?? '',
                          })
                        }}
                      >
                        <UploadReplaceIcon size={17} />
                      </button>
                    )}
                    {(item.can_delete === true || (item.can_delete === false && item.delete_unavailable_reason)) && (
                      <button
                        type="button"
                        className={`${css.iconAction} ${css.dangerIconAction}`}
                        aria-label={t('libraryDelete')}
                        title={item.can_delete ? t('libraryDelete') : (item.delete_unavailable_reason ?? t('libraryDelete'))}
                        disabled={!item.can_delete || deleting}
                        onClick={() => { setDeleteTarget({ kind: 'shared', id: item.id, name: item.document_name }) }}
                      >
                        <IconTrashOutlineRegular size={17} />
                      </button>
                    )}
                  </div></td>
                </tr>
              })}
            </tbody>}
          </table></div> : <div className={css.empty}>
            <IconFolderOpenOutlineRegular size={28} />
            <p>{loading ? t('libraryLoading') : isLocal ? t('libraryNoLocal') : query ? t('libraryNoMatches') : t('libraryNoFiles')}</p>
          </div>}
        {total > 20 && <div className={css.pagination}>
          <button className={css.secondary} disabled={page <= 1} onClick={() => setPage(page - 1)}>{t('libraryPrevious')}</button>
          <span className={css.meta}>{page} / {Math.ceil(total / 20)}</span>
          <button className={css.secondary} disabled={page * 20 >= total} onClick={() => setPage(page + 1)}>{t('libraryNext')}</button>
        </div>}
      </>}
      <Modal open={deleteTarget !== undefined} title={t('libraryDeleteTitle')} closeLabel={t('libraryClose')}
        className={css.dialog ?? ''} onClose={() => { if (!deleting) setDeleteTarget(undefined) }}
        footer={<>
          <button className={css.secondary} type="button" disabled={deleting} onClick={() => setDeleteTarget(undefined)}>
            {t('libraryCancel')}
          </button>
          <button className={css.dangerButton} type="button" disabled={deleting} onClick={() => { void deleteFile() }}>
            {deleting ? t('libraryDeleting') : t('libraryDelete')}
          </button>
        </>}>
        <p>{t(
          deleteTarget?.kind === 'shared' ? 'libraryDeleteSharedConfirm' : 'libraryDeleteConfirm',
          { name: deleteTarget?.name ?? '' },
        )}</p>
      </Modal>
      <Modal open={replaceTarget !== undefined} title={t('libraryReplaceTitle')} onClose={closeReplace} closeLabel={t('libraryClose')} className={css.dialog ?? ''}
        footer={<>
          <button className={css.secondary} type="button" disabled={replacing} onClick={closeReplace}>{t('libraryCancel')}</button>
          <button className={css.primary} type="button" disabled={replacing || replaceFile === undefined}
            onClick={() => { void submitReplace() }}>
            {replacing ? t('libraryUploading') : t('libraryReplaceConfirm')}
          </button>
        </>}>
        {replaceTarget !== undefined && <div className={css.destination}>
          <div className={css.replaceCard}>
            <span className={css.meta}>
              {t('libraryReplaceTarget')} · {replaceTarget.kind === 'shared' ? replaceTarget.baseName : t('libraryMine')}
            </span>
            <div className={css.uploadFileRow}>
              <FileTypeIcon path={replaceTarget.name} size={17} />
              <span>{replaceTarget.name}</span>
            </div>
            <span className={css.meta}>
              {t('libraryReplaceVersionHint', {
                current: replaceTarget.currentVersionNo,
                next: replaceTarget.currentVersionNo + 1,
              })}
            </span>
          </div>
          <label
            className={css.replaceDropzone}
            onDragOver={(event) => { event.preventDefault(); event.stopPropagation() }}
            onDrop={(event) => {
              event.preventDefault()
              event.stopPropagation()
              if (replacing) return
              const dropped = event.dataTransfer.files[0]
              if (dropped) {
                setReplaceFile(dropped)
                setReplaceError('')
              }
            }}
          >
            {replaceFile ? (
              <div className={css.replaceSelectedFile}>
                <FileTypeIcon path={replaceFile.name} size={17} />
                <span>{replaceFile.name}</span>
              </div>
            ) : (
              <>
                <UploadReplaceIcon size={20} />
                <span>{t('libraryReplaceDropHint')}</span>
              </>
            )}
            <input
              type="file"
              aria-label={t('libraryReplacePickFile')}
              disabled={replacing}
              accept={replaceTarget.kind === 'shared' && replaceTarget.isManual ? '.md,.markdown,text/markdown' : undefined}
              onChange={(event) => {
                const selected = event.target.files?.[0]
                if (selected) {
                  setReplaceFile(selected)
                  setReplaceError('')
                }
                event.target.value = ''
              }}
            />
          </label>
          {replaceTarget.kind === 'shared' && replaceTarget.isManual && (
            <p className={css.access}>{t('libraryReplaceMarkdownHint')}</p>
          )}
          <p className={css.access}>
            {replaceTarget.kind === 'shared'
              ? replaceTarget.isReviewExempt ? t('libraryExemptHelp') : t('libraryReviewHelp')
              : t('libraryReplacePersonalHelp')}
          </p>
          {replaceError && <p className={css.notice} role="alert">{replaceError}</p>}
        </div>}
      </Modal>
      <Modal open={isUploading && folderDialog !== 'upload'} title={t('libraryStore')} onClose={cancelUpload} closeLabel={t('libraryClose')} className={css.dialog ?? ''}
        footer={<>
          <button className={css.secondary} disabled={busy} onClick={cancelUpload}>{t('libraryCancel')}</button>
          <button className={css.primary} disabled={busy || (target !== 'mine' && !targetBase?.can_contribute)}
            onClick={() => { void upload() }}>{busy ? t('libraryUploading') : targetBase ? (targetBase.is_review_exempt ? t('libraryContribute') : t('libraryUploadReview')) : t('librarySaveMine')}</button>
        </>}>
        <ul className={css.uploadFiles}>{batch.map((item, index) => {
          const candidates = uploadMatches?.scope === uploadMatchScope
            ? (uploadMatches.byName.get(item.name) ?? [])
            : []
          const resolved = resolveUploadMatch(candidates, targetFolderId, targetFolderPath)
          const choice = uploadChoices[index] ?? resolved.defaultChoice
          return <li key={index}>
            <div className={css.uploadFileRow}>
              <FileTypeIcon path={item.name} size={17} /><span>{item.name}</span>
            </div>
            {resolved.revisable.length > 0 && <div className={css.uploadModeRow}>
              <select
                className={css.uploadModeSelect}
                aria-label={t('collaborationDeliveryActionLabel')}
                disabled={busy}
                value={choice}
                onChange={(event) => {
                  setUploadChoices(current => ({ ...current, [index]: event.target.value }))
                }}
              >
                {resolved.revisable.map(candidate => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.folder_path
                      ? t('collaborationDeliveryReviseInFolder', {
                        version: candidate.current_version_no + 1,
                        folder: candidate.folder_path,
                      })
                      : t('collaborationDeliveryRevise', { version: candidate.current_version_no + 1 })}
                  </option>
                ))}
                <option value="create">
                  {targetBase ? t('collaborationDeliveryCreateInstead') : t('libraryReplaceFileCreateInstead')}
                </option>
              </select>
            </div>}
            {choice === 'blocked' && resolved.blockedReason && <div className={css.uploadConflictRow}>
              <span>{t(
                targetBase ? 'collaborationDeliveryConflictFallback' : 'libraryPersonalConflictFallback',
                { reason: resolved.blockedReason },
              )}</span>
              <button
                type="button"
                className={css.textAction}
                disabled={busy || checkingUploadMatches}
                onClick={() => { setMatchRevision(value => value + 1) }}
              >
                {t('collaborationDeliveryRetryCheck')}
              </button>
              <button
                type="button"
                className={css.textAction}
                disabled={busy}
                onClick={() => { setUploadChoices(current => ({ ...current, [index]: 'create' })) }}
              >
                {t('collaborationDeliverySwitchToCreate')}
              </button>
            </div>}
          </li>
        })}</ul>
        {checkingUploadMatches && <p className={css.meta}>{t('libraryCheckingDuplicates')}</p>}
        <div className={css.destination}>
          <label>{t('libraryDestination')}
            <select className={css.field} data-modal-autofocus value={target} disabled={busy}
              onChange={(event) => {
                setTargetTouched(true)
                setPreferredBaseId(undefined)
                setTarget(event.target.value)
                setTargetFolder([])
                setNotice('')
              }}>
              {!batch.some(item => item.file_id) && <option value="mine">{t('libraryMine')}</option>}
              {bases.filter(item => item.can_contribute).map(item =>
                <option key={item.id} value={item.id}>{item.knowledge_base_name}</option>)}
            </select>
          </label>
          <div className={css.folderPicker}>
            <span className={css.meta}>{t('libraryLocation')}</span>
            <span>{targetFolder.map(item => item.folder_name).join(' / ') || t('libraryRoot')}</span>
            {(target === 'mine' || targetFolder.length > 0 || targetChildren.length > 0) && <div className={css.toolbar}>
              {target === 'mine' && <button className={css.secondary} disabled={busy}
                onClick={() => startFolderDialog('upload')}><IconPlusOutlineRegular size={15} />{t('libraryNewFolder')}</button>}
              {targetFolder.length > 0 && <button className={css.secondary} disabled={busy}
                onClick={() => setTargetFolder(targetFolder.slice(0, -1))}>{t('libraryGoUp')}</button>}
              {targetChildren.map(folder => <button className={css.secondary} key={folder.id} disabled={busy}
                onClick={() => setTargetFolder([...targetFolder, folder])}>{folder.folder_name}</button>)}
            </div>}
          </div>
          <p className={css.access}>{targetBase
            ? targetBase.is_review_exempt ? t('libraryExemptHelp') : t('libraryReviewHelp')
            : t('libraryPrivate')}</p>
        </div>
        {notice && <p className={css.notice} role="status">{notice}</p>}
      </Modal>
      <Modal open={folderDialog !== null} title={t('libraryNewFolder')} closeLabel={t('libraryClose')} className={css.dialog ?? ''}
        onClose={() => { if (!creatingFolder) setFolderDialog(null) }}
        footer={<>
          <button className={css.secondary} disabled={creatingFolder} onClick={() => setFolderDialog(null)}>{t('libraryCancel')}</button>
          <button form="material-folder-form" type="submit" className={css.primary}
            disabled={!folderName.trim() || creatingFolder}>{creatingFolder ? t('libraryCreating') : t('libraryCreate')}</button>
        </>}>
        <form id="material-folder-form" className={css.destination} onSubmit={(event) => { void createFolder(event) }}>
          <label>{t('libraryFolderName')}
            <input className={css.field} data-modal-autofocus maxLength={128} value={folderName}
              onChange={event => setFolderName(event.target.value)} />
          </label>
          {folderError && <p className={css.notice} role="alert">{folderError}</p>}
        </form>
      </Modal>
      {fileDialog && <MaterialFileDialog key={fileDialog.kind === 'new' ? 'new' : fileDialog.kind + ':' + fileDialog.id}
        selection={fileDialog} t={t} renderFactorySlot={renderFactorySlot} close={closeFile} saved={(result, name, sharedFile) => {
          const sharedBaseId = fileDialog.kind === 'new' ? fileDialog.baseId : base?.id
          const docId = result.id ?? (fileDialog.kind === 'shared' ? fileDialog.id : undefined)
          closeFile()
          if (sharedFile && sharedBaseId && !result.submission_error) {
            setNoticeEntries([{
              kind: 'shared-document',
              baseId: sharedBaseId,
              documentId: docId,
              name,
              versionTag: '',
              ...(result.version_no === undefined ? {} : { expectedVersionNo: result.version_no }),
              statusText: status(result, t),
            }])
          } else {
            setNotice(name + ' · ' + (sharedFile ? status(result, t) : t('librarySaved')))
          }
          setQuery('')
          setPage(1)
          setRevision(value => value + 1)
        }} />}
    </main>
  </div>
}
