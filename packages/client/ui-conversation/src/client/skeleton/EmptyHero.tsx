// The composer remains in ConversationRoot so switching out of the blank-draft
// phase does not remount its textarea.

import type { ReactNode, RefObject } from 'react'
import {
  FishLogo, IconChevronDownOutlineRegular, IconFolderCloseRegular, IconFolderOpenRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import type { ConversationContentProps } from '../contract/slots.ts'
import css from './HeroShell.module.css'

/** The owner's locale seat type, passed to hero chrome as a plain prop. */
type HeroTranslate = ConversationContentProps['t']

/**
 * Basename label for the workspace chip (the shared derivation);
 * separator-only paths echo the raw cwd.
 * @param cwd - workspace directory path (non-empty).
 * @returns chip label.
 */
export function workspaceLabel(cwd: string): string {
  const base = workspaceTitleOf(cwd)
  return base !== '' ? base : cwd
}

/**
 * The workspace chip (folder + label + chevron). For ordinary blank Sessions
 * the chip stays interactive so the workspace can switch before the first
 * message; when `disabled` is true (an external Session bound to a fixed
 * directory), it renders a static folder indicator without a picker affordance.
 * Without a label the chip renders its placeholder state: closed folder + the
 * "Choose workspace" call to action.
 * @param props.label - chip label (see {@link workspaceLabel}); omitted → placeholder.
 * @param props.menuOpen - menu expansion echo.
 * @param props.disabled - locks the chip as a read-only workspace indicator.
 * @param props.onClick - menu toggle.
 * @returns the chip button element.
 */
export function WorkspaceChip({ buttonRef, label, menuOpen = false, disabled = false, onClick, t }: {
  buttonRef?: RefObject<HTMLButtonElement>
  label?: string | undefined
  menuOpen?: boolean
  disabled?: boolean
  onClick?: (() => void) | undefined
  t: HeroTranslate
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={css.workspace}
      disabled={disabled}
      aria-label={disabled ? label : t('hero.chooseWorkspace')}
      aria-haspopup={disabled ? undefined : 'menu'}
      aria-expanded={disabled ? undefined : menuOpen}
      onClick={disabled ? undefined : onClick}
    >
      {label === undefined
        ? <IconFolderCloseRegular className={css.folder} size={16} />
        : <IconFolderOpenRegular className={css.folder} size={16} />}
      <span className={css.workspaceLabel}>{label ?? t('hero.chooseWorkspace')}</span>
      {!disabled && <IconChevronDownOutlineRegular className={css.chevron} size={12} />}
    </button>
  )
}

/** Hero chrome props. The workspace row rides the InputBar accessory hole, not here. */
export interface HeroShellProps {
  /** The owner's locale seat, passed down as a plain prop. */
  t: HeroTranslate
  /** Authorized renderer for the hero brand-mark slot. */
  renderSlot: ConversationContentProps['renderSlot']
  /** Overlay content after the stack (modals). */
  children?: ReactNode
}

/**
 * Render the brand mark in the conversation hero.
 * @returns the static brand mark.
 */
function HeroBrandMark() {
  const icon = process.env.DSH_CLIENT_BRAND_ICON
  return icon === undefined ? <FishLogo size={34} className={css.brandMark} />
    : <img src={icon} alt="" aria-hidden className={css.brandMark} style={{ width: 34, height: 34, objectFit: 'contain' }} />
}

/**
 * Render the hero chrome (headline only; no composer, no workspace row).
 * @param props - see {@link HeroShellProps}.
 * @returns the centered hero element tree.
 */
export function HeroShell({ t, renderSlot, children }: HeroShellProps) {
  return (
    <div className={css.root}>
      <div className={css.stack}>
        <div className={css.headline}>
          {/* figma 34:10412: brand mark 34×34 leading the headline, gap 10. */}
          <span className={css.brandMarkHitbox}>
            {renderSlot('conversation.hero.brand.mark', { size: 34, className: css.brandMark }, {
              fallback: <HeroBrandMark />,
            })}
          </span>
          <span className={css.titleGroup}>
            {/* Own element: keeps the headline text addressable apart from the badge. */}
            <span>{process.env.DSH_CLIENT_ERP_BRAND === '1' ? process.env.DSH_CLIENT_TITLE ?? t('hero.headline') : t('hero.headline')}</span>
            <span className={css.previewBadge}>{t('hero.preview')}</span>
          </span>
        </div>
        <div className={css.body}>
          {/* The composer remains mounted outside this component. */}
        </div>
      </div>
      {children}
    </div>
  )
}
