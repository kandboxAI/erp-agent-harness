import { useEffect, useState, type PropsWithChildren } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SharedSession } from './shared-chat-resource.ts'
import { materialRequest } from './material-library-request.ts'
import css from './MaterialLibrary.module.css'

type Access = { kind: 'local' } | { kind: 'shared'; id: string; title?: string } | { kind: 'denied' }
export type SharedChatAccessFace = {
  onAccountChange?: ((listener: () => void) => () => void) | undefined
  isShared?: (sessionId: string) => boolean
  openShared?: (chat: SharedSession) => void
}

/** Show the authorized record when an ERP member opens a different account's shared chat. */
export function SharedChatAccess({ sessionId, children, onAccountChange, isShared, openShared, t }:
PropsWithChildren<Pick<PropsRuntime<'conversation.hero.frame'>, 'sessionId'>
    & PropsLocale<'erpWeb'> & InjectFace<SharedChatAccessFace>>) {
  const [revision, setRevision] = useState(0)
  const key = sessionId === undefined || isShared?.(sessionId) ? undefined : JSON.stringify([sessionId, revision])
  const [check, setCheck] = useState<{ key: string; access: Access }>()
  useEffect(() => onAccountChange?.(() => setRevision(current => current + 1)), [onAccountChange])
  useEffect(() => {
    if (sessionId === undefined || key === undefined) return
    const controller = new AbortController()
    void materialRequest<Access>('collaboration-open', { session_id: sessionId }, controller.signal)
      .then((access) => {
        if (!controller.signal.aborted) setCheck({ key, access })
      }).catch(() => {
        if (!controller.signal.aborted) setCheck({ key, access: { kind: 'denied' } })
      })
    return () => controller.abort()
  }, [key, sessionId])
  const access = check?.key === key ? check?.access : undefined
  useEffect(() => {
    if (access?.kind === 'shared') openShared?.({ id: access.id, title: access.title || t('sharedChatTitle') })
  }, [access, openShared, t])
  if (key === undefined) return children
  if (access?.kind === 'local') return children
  return <p className={css.empty} role={access?.kind === 'denied' ? 'alert' : 'status'}>
    {t(access?.kind === 'denied' ? 'sharedChatUnavailable' : 'libraryLoading')}
  </p>
}
