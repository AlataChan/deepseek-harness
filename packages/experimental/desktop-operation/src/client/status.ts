/**
 * Locale lookup for desktop-operation status.
 * Ready has no extra sentence. The sentences are owned by src/copy.ts.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/client/status
 */

import { desktopOperationCopy, type DesktopOperationLocale } from '../copy.ts'
import { assertNeverBackend, type DesktopOperationBackend } from '../platform.ts'

/** Status the Host can publish. */
export type DesktopOperationNotice =
  | 'ready'
  | 'platform-unsupported'
  | 'permission-denied'
  | 'status-unavailable'
  | 'lease-busy'
  | 'windows-uipi'
  | 'text-only-route'

/**
 * Map a status to the locale sentence.
 * @param notice - ready, unsupported platform, permission denial, lease contention, UIPI, or text-only notice.
 * @param locale - `en` or `zh`.
 * @param backend - optional backend (`'agent-desktop'` by default).
 * @param platform - optional host platform (`'darwin'` by default).
 * @returns the sentence, or an empty string when the host is ready.
 */
export function desktopOperationStatusText(
  notice: DesktopOperationNotice,
  locale: DesktopOperationLocale,
  backend: DesktopOperationBackend = 'agent-desktop',
  platform: 'darwin' | 'win32' = 'darwin',
): string {
  const copy = desktopOperationCopy[locale]
  switch (notice) {
    case 'ready':
      return ''
    case 'platform-unsupported':
      return backend === 'cua-driver' ? copy.cuaPlatformUnsupported : copy.platformUnsupported
    case 'permission-denied':
      if (backend === 'cua-driver') {
        return platform === 'win32' ? copy.cuaPermissionDeniedWindows : copy.cuaPermissionDeniedMacos
      }
      return copy.permissionDenied
    case 'status-unavailable':
      switch (backend) {
        case 'agent-desktop':
          return copy.statusUnavailable
        case 'cua-driver':
          return copy.cuaStatusUnavailable
        /* v8 ignore next 2 -- closed-union exhaustiveness guard */
        default:
          return assertNeverBackend(backend)
      }
    case 'lease-busy':
      return copy.leaseBusy
    case 'windows-uipi':
      return copy.windowsUipiRefusal
    case 'text-only-route':
      return copy.textOnlyModelNotice
  }
}
