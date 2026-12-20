/**
 * Shared client-side active grant filtering, reactive deadline clock, and
 * localized remaining-time formatting used by both the Tasks view and the
 * persistent composer inline grants popover.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/grant-expiry
 */

import { useEffect, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { ProjectProjectionAudience } from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectScopedGrantItem } from '../remote-types.ts'

/** Cap timer delays below the 32-bit signed millisecond ceiling (`2^31 - 1`). */
const MAX_GRANT_TIMER_MS = 2_147_483_000

/** Small buffer after each display/expiry boundary so `Date.now()` is strictly past it. */
const EXPIRY_WAKE_BUFFER_MS = 15

/**
 * Filter scoped grants to those unexpired at `now` and permitted under
 * `audience` (hiding task grants bound to private sessions in Shared Preview).
 * @param grants - Raw workspace grants from the latest project overview.
 * @param options - Current wall-clock timestamp, audience mode, and visible session IDs.
 * @returns Active visible grants shared by Tasks view and Composer popover.
 */
export function filterActiveVisibleGrants(
  grants: readonly ProjectScopedGrantItem[],
  options: {
    readonly now: number
    readonly audience: ProjectProjectionAudience
    readonly visibleSessionIds: ReadonlySet<string>
  },
): readonly ProjectScopedGrantItem[] {
  return grants.filter((grant) => {
    if (options.now >= grant.expiresAt) return false
    if (options.audience === 'shared') {
      return grant.scope === 'workspace'
        || (grant.sessionId !== undefined && options.visibleSessionIds.has(grant.sessionId))
    }
    return true
  })
}

/**
 * Format localized expiry time and accurate remaining duration (seconds under
 * one minute, minutes above one minute) for an active grant.
 * @param expiresAt - Grant expiration timestamp in epoch milliseconds.
 * @param now - Current wall-clock timestamp in epoch milliseconds.
 * @param locale - Active BCP-47 locale identifier.
 * @param t - Localized translator for `desktop-project-workspace`.
 * @returns Localized expiration and remaining-time copy.
 */
export function formatGrantExpiryLabel(
  expiresAt: number,
  now: number,
  locale: string,
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  const time = new Date(expiresAt).toLocaleTimeString(
    locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US',
    { hour: '2-digit', minute: '2-digit', second: '2-digit' },
  )
  const remainingMs = Math.max(0, expiresAt - now)
  if (remainingMs <= 60_000) {
    const seconds = String(Math.max(1, Math.ceil(remainingMs / 1_000)))
    return t('tasks.grantExpiresSeconds', { time, seconds })
  }
  const minutes = String(Math.ceil(remainingMs / 60_000))
  return t('tasks.grantExpires', { time, minutes })
}

/**
 * Compute the next wake delay in milliseconds for reactive grant expiration
 * and countdown rendering. Returns `null` when no active grants remain.
 * When `detailedCountdown` is `false`, schedules only one timeout at the
 * earliest expiry boundary instead of periodic ticks.
 * @param grants - Candidate grants for the active workspace.
 * @param now - Current wall-clock timestamp in epoch milliseconds.
 * @param detailedCountdown - Whether a countdown label is currently visible.
 * @returns Milliseconds until the next required UI update, or `null`.
 */
export function nextGrantClockDelayMs(
  grants: readonly ProjectScopedGrantItem[],
  now: number,
  detailedCountdown: boolean,
): number | null {
  let minDelay = Number.POSITIVE_INFINITY
  for (const grant of grants) {
    const remainingMs = grant.expiresAt - now
    if (remainingMs <= 0) continue
    let delayMs: number
    if (!detailedCountdown) {
      delayMs = remainingMs + EXPIRY_WAKE_BUFFER_MS
    } else if (remainingMs <= 60_000) {
      const nextWholeSeconds = Math.ceil(remainingMs / 1_000) - 1
      delayMs = (remainingMs - nextWholeSeconds * 1_000) + EXPIRY_WAKE_BUFFER_MS
    } else {
      const nextWholeMinutes = Math.ceil(remainingMs / 60_000) - 1
      delayMs = (remainingMs - nextWholeMinutes * 60_000) + EXPIRY_WAKE_BUFFER_MS
    }
    if (delayMs < minDelay) minDelay = delayMs
  }
  if (!Number.isFinite(minDelay)) return null
  return Math.min(MAX_GRANT_TIMER_MS, Math.max(EXPIRY_WAKE_BUFFER_MS, Math.ceil(minDelay)))
}

/**
 * Reactive wall-clock hook driven strictly by active grant deadlines. Schedules
 * no timer when `enabled` is `false`, when no active grants exist, or after
 * unmount; cancels pending timers immediately when `grants` or workspace change.
 * @param grants - Candidate grants for the currently mounted workspace.
 * @param detailedCountdown - Whether countdown text is currently rendered.
 * @param enabled - Set `false` when a parent already owns the shared clock.
 * @returns Current epoch millisecond timestamp evaluated on each render.
 */
export function useGrantClock(
  grants: readonly ProjectScopedGrantItem[],
  detailedCountdown: boolean,
  enabled = true,
): number {
  const [tick, setTick] = useState(0)
  const now = Date.now()

  useEffect(() => {
    if (!enabled) return
    const delayMs = nextGrantClockDelayMs(grants, Date.now(), detailedCountdown)
    if (delayMs === null) return
    const timer = setTimeout(() => {
      setTick(current => current + 1)
    }, delayMs)
    return () => {
      clearTimeout(timer)
    }
  }, [enabled, grants, detailedCountdown, tick])

  return now
}
