import { useEffect, useState } from 'react'
import { MessageAuthor } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SharedNativeSessions } from './shared-native-session.ts'
import { SharedFilesControl } from './SharedFilesDialog.tsx'
import { materialRequest } from './material-library-request.ts'
import css from './MaterialLibrary.module.css'

type Participant = { id: string; name: string; avatarUrl?: string }
export type SharedChatParticipantsFace = {
  shared?: SharedNativeSessions
  onAccountChange?: ((listener: () => void) => () => void) | undefined
  openFile?: ((sessionId: string, fileName: string) => void) | undefined
  openLocalPath?: ((path: string, action: 'open' | 'reveal') => Promise<boolean>) | undefined
  canOpenLocalPath?: (() => Promise<boolean>) | undefined
}
type Props = Pick<PropsRuntime<'conversation.session.header.actions'>, 'sessionId'>
  & PropsLocale<'erpWeb'> & InjectFace<SharedChatParticipantsFace>

export type SharedChatAuthorFace = { shared: SharedNativeSessions }
export function SharedChatMessageAuthor(props: PropsRuntime<'conversation.chat.message.metadata'> & InjectFace<SharedChatAuthorFace>) {
  const { sessionId, shared, seq, role } = props
  if (shared.remoteId(sessionId) === undefined) return <LocalChatMessageAuthor {...props} />
  const author = shared.author(sessionId, seq, role)
  return author ? <MessageAuthor name={author.name} avatarUrl={author.avatarUrl} /> : null
}

function LocalChatMessageAuthor({ role, sessionId, useResource }: PropsRuntime<'conversation.chat.message.metadata'>) {
  const result = useResource<'erp-shared-chat'>(`dsh-resource://erp-shared-chat/author/${encodeURIComponent(sessionId)}`)
  const author = result.status === 'live' ? result.value : undefined
  if (author?.kind !== 'author') return null
  return role === 'user' ? <MessageAuthor name={author.name} avatarUrl={author.avatarUrl} /> : <MessageAuthor name="AI" />
}

type PeerRun = { readonly name: string; readonly is_self?: boolean }

/** Show actual members, shared files control, and live peer execution status of a shared chat in its title bar. */
export function SharedChatParticipants({
  sessionId,
  t,
  shared,
  onAccountChange,
  openFile,
  openLocalPath,
  canOpenLocalPath,
}: Props) {
  const [revision, setRevision] = useState(0)
  const [desktopOpenReady, setDesktopOpenReady] = useState(false)
  const remoteId = shared?.remoteId(sessionId)
  const key = JSON.stringify([sessionId, revision])
  const [snapshot, setSnapshot] = useState<{ key: string; participants: Participant[] }>()
  const [peerRun, setPeerRun] = useState<{ key: string; name: string }>()
  useEffect(() => onAccountChange?.(() => setRevision(value => value + 1)), [onAccountChange])
  useEffect(() => {
    if (canOpenLocalPath === undefined) {
      setDesktopOpenReady(false)
      return
    }
    let cancelled = false
    void canOpenLocalPath().then(
      (available) => { if (!cancelled) setDesktopOpenReady(available) },
      () => { if (!cancelled) setDesktopOpenReady(false) },
    )
    return () => { cancelled = true }
  }, [canOpenLocalPath])
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      try {
        if (remoteId !== undefined) {
          const rows = await materialRequest<{ id: string; name: string; avatar_url: string | null }[]>(
            'collaboration-participants', { session_id: remoteId }, controller.signal)
          if (controller.signal.aborted) return
          setSnapshot({ key, participants: rows.map(row => ({
            id: row.id, name: row.name, ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
          })) })
          timer = setTimeout(() => void refresh(), 15_000)
          return
        }
        const response = await fetch('/api/erp/material-library/collaboration-author', {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({ session_id: sessionId, include_participants: true }),
        })
        const participants = response.ok ? (await response.json() as { participants?: Participant[] }).participants : undefined
        if (controller.signal.aborted) return
        setSnapshot(participants ? { key, participants } : undefined)
        if (response.ok) timer = setTimeout(() => void refresh(), 15_000)
      } catch {
        if (!controller.signal.aborted) {
          setSnapshot(undefined)
          timer = setTimeout(() => void refresh(), 15_000)
        }
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [key, remoteId, sessionId])
  useEffect(() => {
    if (remoteId === undefined) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function pollRun() {
      try {
        const result = await materialRequest<{ active: PeerRun | null }>(
          'collaboration-run', { session_id: remoteId, action: 'status' }, controller.signal)
        if (controller.signal.aborted) return
        setPeerRun(result.active && !result.active.is_self ? { key, name: result.active.name } : undefined)
      } catch {
        if (!controller.signal.aborted) setPeerRun(undefined)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void pollRun(), 4_000)
      }
    }
    void pollRun()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [key, remoteId])
  const participants = snapshot?.key === key ? snapshot.participants : undefined
  const activePeer = peerRun?.key === key ? peerRun.name : undefined
  if (participants === undefined && remoteId === undefined && activePeer === undefined) return null
  return <div className={css.sharedChatParticipants} role="group" tabIndex={0} aria-label={t('collaborationParticipants')}>
    <SharedFilesControl
      key={key}
      sessionId={sessionId}
      t={t}
      onOpenFile={openFile === undefined ? undefined : (name) => { openFile(sessionId, name) }}
      onOpenLocalPath={openLocalPath}
      canOpenLocalPath={desktopOpenReady}
      onBaseResolved={(baseId) => { shared?.setBaseId(sessionId, baseId) }}
    />
    {activePeer !== undefined && <span className={css.peerRunning} role="status">
      {t('collaborationPeerRunning', { name: activePeer })}
    </span>}
    {participants?.map(person => <MessageAuthor key={person.id} name={person.name} avatarUrl={person.avatarUrl} />)}
  </div>
}
