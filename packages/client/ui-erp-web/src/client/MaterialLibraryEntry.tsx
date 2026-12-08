import { IconFolderOpenOutlineRegular, IconUsersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './MaterialLibrary.module.css'

/**
 * Render the library's navigation icon.
 * @param props - Navigation icon size.
 * @returns The folder icon.
 */
export function MaterialLibraryIcon(props: PropsRuntime<'sidebar.panellist'>) {
  return <IconFolderOpenOutlineRegular size={props.size} />
}

/** Sidebar icon for the collaboration workspace picker. */
export function CollaborationIcon(props: PropsRuntime<'sidebar.panellist'>) {
  return <IconUsersOutlineRegular size={props.size} />
}

/**
 * Render the library upload action icon.
 * @param props - Icon size.
 * @returns The decorative upload icon.
 */
export function CloudUploadIcon(props: { size: number }) {
  const { size } = props
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7.5 18H7a4.5 4.5 0 0 1-.7-8.95 6 6 0 0 1 11.5.45A4.3 4.3 0 0 1 17 18h-.5" />
    <path d="M12 21v-8m-3 3 3-3 3 3" />
  </svg>
}

/**
 * Render the overwrite-upload action icon for personal and shared library rows.
 * @param props - Icon size.
 * @returns The decorative overwrite-upload icon.
 */
export function UploadReplaceIcon(props: { size: number }) {
  const { size } = props
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 16V4m-4 4 4-4 4 4" />
    <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
  </svg>
}

/**
 * Offer the knowledge library upload form for a selected delivery.
 * @param props - Delivery address, library opener, and localized action label.
 * @returns The delivery upload action.
 */
export function MaterialDeliveryAction(props: PropsRuntime<'deliverables.file.actions'>
  & PropsLocale<'erpWeb'> & InjectFace<{ openLibrary: (actionUrl: string, sourceSessionId?: string) => void }>) {
  const { actionUrl, sessionId, openLibrary, t } = props
  return <button type="button" className={css.iconAction} aria-label={t('libraryStore')} title={t('libraryStore')}
    onClick={() => { openLibrary(actionUrl, sessionId) }}><CloudUploadIcon size={16} /></button>
}
