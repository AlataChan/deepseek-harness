/**
 * Blank-session headline for the desktop overlay.
 */

import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

/** Host typography, workspace binding state, plus this overlay's locale seat. */
export type OctopusHeroHeadlineProps = {
  /** Host class preserving the official headline typography. */
  className?: string | undefined
  /** True when a Workspace is bound to the Hero composer. */
  workspaceBound?: boolean | undefined
} & PropsLocale<'desktop-ask-data'>

/**
 * Render the overlay headline, switching copy once a workspace is bound.
 * @param props - host class, workspace binding flag, and locale seat.
 * @returns the headline span.
 */
export function OctopusHeroHeadline({ className, workspaceBound = false, t }: OctopusHeroHeadlineProps) {
  return <span className={className}>{t(workspaceBound ? 'heroHeadlineBound' : 'heroHeadline')}</span>
}
