/** Read-only library fallback for missing collaboration files. */
import { useEffect, useState } from 'react'
import type { PropsLocale, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import { MaterialFileDialog, type MaterialFileSelection } from './MaterialFileDialog.tsx'
import { materialRequest } from './material-library-request.ts'
import css from './MaterialLibrary.module.css'

type Props = PropsLocale<'erpWeb'> & PropsRenderFactories & {
  readonly fileName: string
  readonly baseId: string | undefined
  readonly onAccountChange: ((listener: () => void) => () => void) | undefined
}
type Match = {
  id: string
  document_name: string
  document_type?: string
  published_version_no?: number
  is_active?: boolean
}
type Result = 'sharedFileMissing' | 'sharedFileMultiple' | 'sharedFileLookupFailed' | Match

async function findDocument(baseId: string, fileName: string, signal: AbortSignal): Promise<Result> {
  let match: Match | undefined
  let seen = 0
  for (let page = 1; ; page++) {
    const { items, total } = await materialRequest<{ items: Match[]; total: number }>(
      'find-shared', { base_id: baseId, file_name: fileName, page }, signal)
    // 历史消息只有路径，同名文档不唯一时不能替成员选择版本。
    for (const item of items) {
      if (item.document_name !== fileName) continue
      if (match) return 'sharedFileMultiple'
      match = item
    }
    seen += items.length
    if (seen >= total) return match ?? 'sharedFileMissing'
    if (!items.length) return 'sharedFileLookupFailed'
  }
}

/**
 * Look up a missing file in the current collaboration library.
 * @param props - Session library, file name and preview services.
 * @returns A published preview or the lookup outcome.
 */
export function SharedFilePreview(props: Props) {
  return <Lookup key={JSON.stringify([props.baseId, props.fileName])} {...props} />
}

function Lookup({ baseId, fileName, onAccountChange, renderFactorySlot, t }: Props) {
  const [result, setResult] = useState<Result>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!baseId) return
    const controller = new AbortController()
    const { signal } = controller
    const unsubscribe = onAccountChange?.(() => {
      controller.abort()
      setResult('sharedFileLookupFailed')
    })
    void findDocument(baseId, fileName, signal).then(
      (value) => { if (!signal.aborted) setResult(value) },
      () => { if (!signal.aborted) setResult('sharedFileLookupFailed') },
    )
    return () => { controller.abort(); unsubscribe?.() }
  }, [baseId, fileName, onAccountChange, revision])
  const retry = () => { setResult(undefined); setRevision(value => value + 1) }
  if (!baseId || typeof result !== 'object') {
    return <div className={css.sharedPreview}><div className={css.empty}>
      <p role="status">{t(!baseId ? 'sharedFileLookupFailed' : typeof result === 'string' ? result : 'libraryLoading')}</p>
      {baseId && result && <button type="button" className={css.secondary} onClick={retry}>{t('personalPromptRetry')}</button>}
    </div></div>
  }
  const selection: MaterialFileSelection = {
    kind: 'shared', id: result.id, name: fileName, status: t('sharedFileVersion'),
    markdown: result.document_type === 'manual' || /[.]md$/iu.test(fileName),
    canRead: Boolean(result.published_version_no || result.is_active), canEdit: false,
  }
  return <div className={css.sharedPreview}>
    <MaterialFileDialog embedded selection={selection} close={retry} saved={retry} t={t} renderFactorySlot={renderFactorySlot} />
  </div>
}
