import { useState } from 'react'
import css from './MessageAuthor.module.css'

/** Compact author identity displayed beside a message timestamp. */
export function MessageAuthor({ name, avatarUrl, avatarOnly }: {
  name: string
  avatarUrl?: string | undefined
  avatarOnly?: boolean
}) {
  const [failedUrl, setFailedUrl] = useState<string>()
  const initials = Array.from(name.trim()).slice(0, 2).join('').toUpperCase()
  return <span className={css.author} data-message-author="" title={avatarOnly ? name : undefined}
    role={avatarOnly ? 'img' : undefined} aria-label={avatarOnly ? name : undefined}>
    <span className={css.avatar} aria-hidden="true">
      {avatarUrl && failedUrl !== avatarUrl
        ? <img alt="" src={avatarUrl} referrerPolicy="no-referrer" onError={() => setFailedUrl(avatarUrl)} />
        : initials}
    </span>
    {!avatarOnly && <span className={css.name} title={name}>{name}</span>}
  </span>
}
