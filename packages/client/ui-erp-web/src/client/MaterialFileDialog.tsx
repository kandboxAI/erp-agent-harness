import { useDeferredValue, useEffect, useRef, useState, type FormEvent } from 'react'
import { IconChevronLeftOutlineRegular, MarkdownText, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { MaterialRequestError, materialExcel, materialPdf, materialRequest as request } from './material-library-request.ts'
import css from './MaterialLibrary.module.css'

/** File or destination selected by the library navigator. */
export type MaterialFileSelection =
  | { kind: 'personal'; id: string; name: string; mediaType: string; openForEdit?: boolean; download: () => void }
  | { kind: 'shared'; id: string; name: string; status: string; markdown: boolean; canRead: boolean; canEdit: boolean; openForEdit?: boolean }
  | { kind: 'new'; folderId: string | undefined; baseId: string | undefined }

type WriteResult = {
  id?: string
  document_name?: string
  version_no?: number
  version_status_code?: string
  publish_status_code?: string
  submission_error?: string
}
type ReadResult = { text: string; image?: undefined }
  | { image: string; text?: undefined }
  | { text: string; total: number; size: number }
  | { excel: Uint8Array<ArrayBuffer>; fileName: string; text?: undefined }
  | { pdf: Uint8Array<ArrayBuffer>; text?: undefined }
type SharedEditor = { content: string; source_hash_snapshot: string; change_reason: string }

const editorViews = [
  ['source', 'libraryEdit'], ['split', 'libraryEditorSplit'], ['preview', 'libraryPreview'],
] as const
const formatting = [
  ['libraryFormatHeading', '## ', ''],
  ['libraryFormatBold', '**', '**'],
  ['libraryFormatItalic', '*', '*'],
  ['libraryFormatList', '- ', ''],
  ['libraryFormatCode', '\n```\n', '\n```\n'],
] as const

const markdownName = /\.(md|markdown)$/iu
const textName = /\.(md|markdown|txt|csv)$/iu
const imageName = /\.(jpe?g|png|webp)$/iu
const spreadsheetName = /\.xlsx?$/iu
const documentName = /\.(pdf|docx?|xlsx?|pptx?)$/iu

/**
 * Preview a selected file or save Markdown in the selected directory.
 * @param props - Selected file or destination, localized copy, and dialog callbacks.
 * @returns The file dialog with preview and any authorized write actions.
 */
export function MaterialFileDialog(props: PropsLocale<'erpWeb'> & PropsRenderFactories & {
  selection: MaterialFileSelection
  close: () => void
  saved: (result: WriteResult, name: string, shared: boolean) => void
  embedded?: boolean
}) {
  const { selection, close, saved, t, renderFactorySlot, embedded = false } = props
  const creating = selection.kind === 'new'
  const shared = selection.kind === 'shared' || (creating && selection.baseId !== undefined)
  const markdown = creating || (selection.kind === 'shared' ? selection.markdown : markdownName.test(selection.name))
  const canEdit = selection.kind === 'shared' ? selection.canEdit
    : selection.kind === 'personal' && /\.md$/iu.test(selection.name)
  const openForEdit = !creating && canEdit && selection.openForEdit === true
  const [read, setRead] = useState<ReadResult>()
  const [page, setPage] = useState(1)
  const [editing, setEditing] = useState(creating)
  const [editorView, setEditorView] = useState<(typeof editorViews)[number][0]>('split')
  const [draft, setDraft] = useState('')
  const previewDraft = useDeferredValue(draft)
  const [initial, setInitial] = useState('')
  const [name, setName] = useState('')
  const [sharedEditor, setSharedEditor] = useState<SharedEditor>()
  const [loading, setLoading] = useState(!creating && (openForEdit || selection.kind !== 'shared' || selection.canRead))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(false)
  const sourceField = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editing && !creating && !discard) sourceField.current?.focus()
  }, [editing, creating, discard])

  function format(before: string, after: string) {
    const field = sourceField.current
    if (!field) return
    const { selectionStart, selectionEnd } = field
    const start = after ? selectionStart : draft.slice(0, selectionStart).lastIndexOf('\n') + 1
    const next = draft.slice(0, start) + before + draft.slice(start, selectionEnd) + after + draft.slice(selectionEnd)
    if (next.length > field.maxLength) return
    setDraft(next)
    requestAnimationFrame(() => {
      field.focus()
      field.setSelectionRange(selectionStart + before.length, selectionEnd + before.length)
    })
  }

  useEffect(() => {
    if (selection.kind === 'new' || (selection.kind === 'shared' && !selection.canRead && !openForEdit)) return
    const controller = new AbortController()
    const { signal } = controller
    const file = selection
    async function load(): Promise<ReadResult | { editor: SharedEditor } | undefined> {
      if (file.kind === 'shared' && openForEdit) {
        return { editor: await request<SharedEditor>('edit-shared-markdown', { document_id: file.id }, signal) }
      }
      if (spreadsheetName.test(file.name)) {
        const excel = await materialExcel(file, signal)
        if (typeof excel !== 'number') return { excel, fileName: file.name }
        if (file.kind === 'shared') {
          throw new Error(t(excel === 413 ? 'librarySharedWorkbookTooLarge' : 'librarySharedWorkbookUnavailable'))
        }
        throw new Error(t(excel === 413 ? 'libraryPreviewTooLarge' : 'libraryDownloadToView'))
      }
      if (file.kind === 'shared') {
        if (documentName.test(file.name)) {
          const pdf = await materialPdf(file, signal)
          if (typeof pdf !== 'number') return { pdf }
          if (pdf === 413) throw new Error(t('libraryPreviewTooLarge'))
          if (pdf !== 404 && pdf !== 503) throw new Error(t('libraryReadFailed'))
        }
        if (imageName.test(file.name)) {
          try {
            const data = await request<{ url: string }>('shared-image-link', { document_id: file.id }, signal)
            if (data.url) return { image: data.url }
          } catch (failure) {
            if (signal.aborted || !(failure instanceof MaterialRequestError) || failure.status !== 404) throw failure
          }
        }
        const data = await request<{ chunks: { content: string }[]; total_chunks: number; page_size: number }>(
          'read', { document_id: file.id, page }, signal,
        )
        return { text: data.chunks.map(chunk => chunk.content).join('\n\n'), total: data.total_chunks, size: data.page_size }
      }
      if (documentName.test(file.name)) {
        const pdf = await materialPdf(file, signal)
        if (typeof pdf === 'number') throw new Error(t(pdf === 413 ? 'libraryPreviewTooLarge' : 'libraryDownloadToView'))
        return { pdf }
      }
      if (file.mediaType.startsWith('image/')) {
        const data = await request<{ url: string }>('download', { file_id: file.id }, signal)
        return { image: data.url }
      }
      if (textName.test(file.name) || file.mediaType.startsWith('text/')) {
        return request<{ text: string }>('preview-file', { file_id: file.id }, signal)
      }
      return undefined
    }
    setRead(undefined)
    setLoading(true)
    setError('')
    void load().then((result) => {
      if (signal.aborted) return
      if (result && 'editor' in result) {
        setSharedEditor(result.editor)
        setDraft(result.editor.content)
        setInitial(result.editor.content)
        setEditing(true)
      } else {
        setRead(result)
        if (openForEdit && result?.text !== undefined) {
          setDraft(result.text)
          setInitial(result.text)
          setEditing(true)
        }
      }
    }).catch((failure: unknown) => {
      if (!signal.aborted) setError(failure instanceof Error && failure.message || t('libraryReadFailed'))
    }).finally(() => { if (!signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [selection, openForEdit, page, t])

  async function edit() {
    setError('')
    if (selection.kind === 'personal' && read?.text !== undefined) {
      setDraft(read.text)
      setInitial(read.text)
      setEditing(true)
    } else if (selection.kind === 'shared') {
      setLoading(true)
      try {
        const data = await request<SharedEditor>('edit-shared-markdown', { document_id: selection.id })
        setSharedEditor(data)
        setDraft(data.content)
        setInitial(data.content)
        setEditing(true)
      } catch (failure) {
        setError(failure instanceof Error && failure.message || t('libraryReadFailed'))
      } finally {
        setLoading(false)
      }
    }
  }

  function dismiss() {
    if (saving) return
    if (editing && (draft !== initial || (creating && name.trim()))) setDiscard(true)
    else close()
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (saving || (creating && !name.trim()) || (shared && !draft.trim())) return
    const trimmed = name.trim()
    const fileName = creating ? (/\.md$/iu.test(trimmed) ? trimmed : trimmed + '.md') : selection.name
    if (creating && (!fileName.slice(0, -3).trim() || /[\\/]/u.test(fileName) || fileName.length > 255)) {
      setError(t('libraryInvalidDocumentName'))
      return
    }
    setSaving(true)
    setError('')
    try {
      let result: WriteResult
      if (selection.kind === 'shared') {
        if (!sharedEditor) return
        await request('save-shared-markdown', {
          document_id: selection.id, source_hash_snapshot: sharedEditor.source_hash_snapshot,
          change_reason: sharedEditor.change_reason, content: draft,
        })
        result = { version_status_code: 'draft' }
      } else if (selection.kind === 'new' && selection.baseId !== undefined) {
        result = await request('create-shared-markdown', {
          base_id: selection.baseId, folder_id: selection.folderId, document_name: fileName, content: draft,
        })
      } else {
        result = await request('write-markdown', selection.kind === 'personal'
          ? { file_id: selection.id, content: draft }
          : { file_name: fileName, folder_id: selection.folderId, content: draft })
      }
      saved(result, fileName, shared)
    } catch (failure) {
      setError(failure instanceof Error && failure.message || t('librarySaveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const pageCount = read && 'total' in read ? Math.ceil(read.total / read.size) : 0
  const title = creating ? t('libraryNewDocument') : selection.name
  const saveLabel = saving ? t('personalPromptSaving') : shared
    ? t(creating ? 'libraryCreateAndSubmit' : 'librarySaveDraft') : t('librarySave')
  const labels = { code: { copyLabel: t('libraryCopy'), copiedLabel: t('libraryCopied') }, footnotes: t('libraryFootnotes') }
  const text = read?.text
  const showSource = editorView !== 'preview'
  const showPreview = editorView !== 'source'

  const pdf = read && 'pdf' in read ? read.pdf : undefined
  const excel = read && 'excel' in read ? read.excel : undefined
  const footer = discard ? <>
    <button type="button" className={css.secondary} onClick={() => setDiscard(false)}>{t('libraryKeepEditing')}</button>
    <button type="button" className={css.primary} onClick={close}>{t('libraryDiscard')}</button>
  </> : editing ? <>
    <button key="save" className={css.primary} type="submit" form="material-markdown-form"
      disabled={saving || (creating && !name.trim()) || (shared && !draft.trim())}>{saveLabel}</button>
  </> : <>
    {selection.kind === 'personal' && <button type="button" className={css.secondary} onClick={selection.download}>{t('libraryDownload')}</button>}
    {canEdit && (selection.kind === 'shared' || read?.text !== undefined) && <button key="edit" type="button" className={css.primary}
      disabled={loading} onClick={() => { void edit() }}>{t('libraryEdit')}</button>}
  </>
  const body = discard ? <p>{t('libraryDiscardPrompt')}</p> : <>
    {editing && <form id="material-markdown-form" className={css.editor} onSubmit={(event) => { void save(event) }}>
      {creating && <div className={css.editorField}>
        <label htmlFor="material-markdown-name">{t('libraryFilename')}</label>
        <input id="material-markdown-name" className={css.field} data-modal-autofocus value={name} maxLength={255} disabled={saving}
          onChange={event => setName(event.target.value)} />
      </div>}
      <div className={css.editorToolbar}>
        <div className={css.editorControls} role="group" aria-label={t('libraryEditorView')}>
          {editorViews.map(([view, label]) => (
            <button key={view} type="button" className={css.secondary} aria-pressed={editorView === view}
              onClick={() => setEditorView(view)}>{t(label)}</button>
          ))}
        </div>
        {showSource && <div className={css.editorControls} role="group" aria-label={t('libraryEditorFormatting')}>
          {formatting.map(([label, before, after]) => (
            <button key={label} type="button" className={css.secondary} disabled={saving}
              onMouseDown={event => event.preventDefault()} onClick={() => format(before, after)}>{t(label)}</button>
          ))}
        </div>}
      </div>
      <div className={editorView === 'split' ? css.editorSplit : css.editorPanes}>
        {showSource && <div className={css.editorField}>
          <label htmlFor="material-markdown-body">{t('libraryDocumentBody')}</label>
          <textarea id="material-markdown-body" ref={sourceField} className={css.sourceField}
            value={draft} maxLength={200_000} disabled={saving} spellCheck={false}
            onChange={event => setDraft(event.target.value)} />
        </div>}
        {showPreview && <section className={css.editorField} aria-label={t('libraryPreview')}>
          <div>{t('libraryPreview')}</div>
          <div className={css.livePreview}>
            {previewDraft.trim() ? <MarkdownText text={previewDraft} labels={labels} />
              : <p className={css.meta}>{t('libraryEmptyPreview')}</p>}
          </div>
        </section>}
      </div>
    </form>}
    {!editing && selection.kind === 'shared' && <p className={css.meta}>{selection.status}</p>}
    {loading && <p className={css.meta} role="status">{t('libraryLoading')}</p>}
    {error && <p className={css.notice} role="alert">{error}</p>}
    {!editing && !error && read && 'image' in read && read.image &&
        <img className={css.previewImage} src={read.image} alt={title} onError={() => setError(t('libraryReadFailed'))} />}
    {!editing && text !== undefined && (text.trim() ? markdown
      ? <MarkdownText text={text} labels={labels} />
      : <p className={css.previewText}>{text}</p>
      : <p className={css.meta}>{t('libraryEmptyPreview')}</p>)}
    {pdf !== undefined && <div className={css.binaryPreview}>
      {renderFactorySlot('document.preview.pdf', { bytes: pdf }, {
        fallback: <p className={css.meta}>{t('libraryDownloadToView')}</p>,
      })}
    </div>}
    {excel !== undefined && read && 'excel' in read && <div className={css.binaryPreview}>
      {renderFactorySlot('document.preview.excel', { bytes: excel, fileName: read.fileName }, {
        fallback: <p className={css.meta}>{t(shared ? 'librarySharedWorkbookUnavailable' : 'libraryDownloadToView')}</p>,
      })}
    </div>}
    {!editing && !loading && !error && !read && <p className={css.meta}>
      {t(selection.kind === 'personal' ? 'libraryDownloadToView' : 'libraryNoSharedPreview')}
    </p>}
    {!editing && pageCount > 1 && <div className={css.pagination}>
      <button type="button" className={css.secondary} disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>{t('libraryPrevious')}</button>
      <span className={css.meta}>{page} / {pageCount}</span>
      <button type="button" className={css.secondary} disabled={loading || page >= pageCount} onClick={() => setPage(page + 1)}>{t('libraryNext')}</button>
    </div>}
  </>
  const contentClass = [css.fileDialog, (pdf !== undefined || excel !== undefined || editing && !discard) && css.documentDialog]
    .filter(Boolean).join(' ')
  if (embedded) {
    return <section className={[css.embeddedPreview, contentClass].join(' ')}>
      <header className={css.embeddedHeader}>
        <button type="button" className={css.secondary} onClick={dismiss}>
          <IconChevronLeftOutlineRegular size={16} />{t('libraryBackToList')}
        </button>
        <h2 className={css.embeddedTitle} title={title}>{title}</h2>
        <div className={css.embeddedActions}>{footer}</div>
      </header>
      <div className={css.embeddedBody}>{body}</div>
    </section>
  }
  return <Modal open title={title} onClose={dismiss} closeLabel={t('libraryClose')}
    className={contentClass} footer={footer}>{body}</Modal>
}
