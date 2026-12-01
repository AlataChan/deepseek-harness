/** JSON-safe inputs and results of the desktop Product Library Remote namespace. */
import type {} from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The request named an unknown operation or carried a field the operation does not accept. */
    'productLibrary/invalid-request': { readonly reason: string }
    /** The pinned Open Artifact bundle has no Host route for the operation (disabled or not loaded). */
    'productLibrary/unavailable': { readonly operation: ProductLibraryOperation }
    /** The Open Artifact answer exceeded the configured size bound. */
    'productLibrary/too-large': { readonly limitBytes: number }
    /** Open Artifact returned a viewer URL outside the allowed local loopback viewer origin and path. */
    'productLibrary/invalid-viewer-url': { readonly reason: string }
    /** Launching the system browser for a validated local viewer URL failed. */
    'productLibrary/viewer-failed': { readonly reason: string }
    /**
     * The call reached its configured Host deadline before headers, body disposal, or local viewer handoff settled.
     * Mutating operations are never auto-retried and may already have been accepted by the daemon before cutoff.
     */
    'productLibrary/timeout': { readonly operation: ProductLibraryOperation; readonly timeoutMs: number }
  }
}

/** Named Product Library operations backed by the pinned `dsh-open-artifact` Host routes. */
export type ProductLibraryOperation =
  | 'list'
  | 'updates'
  | 'changelog'
  | 'open'
  | 'preview'
  | 'update'
  | 'delete'
  | 'restore'
  | 'thumbnail'
  | 'saveThumbnail'

/** Optional panel opened inside the local Open Artifact viewer. */
export type ProductLibraryViewerPanel = 'share' | 'export'

/**
 * One Product Library call. Only the fields an operation accepts may be present:
 * `id` for `open`, `preview`, `update`, `delete`, `thumbnail` and `saveThumbnail`;
 * `viewer`, `panel` and `thread` for `open` (local viewer handoff);
 * `version` for the thumbnail operations; `trash` for `restore`; `title` and `pinned`
 * for `update`; `upcoming` for `changelog`; `jpegBase64` for `saveThumbnail`.
 */
export interface ProductLibraryRequest {
  readonly operation: ProductLibraryOperation
  readonly id?: string
  readonly viewer?: 'browser'
  readonly panel?: ProductLibraryViewerPanel
  readonly thread?: string
  readonly version?: string
  readonly trash?: string
  readonly title?: string
  readonly pinned?: boolean
  readonly upcoming?: boolean
  readonly jpegBase64?: string
}

/** The Open Artifact route answer: JSON text, or JPEG bytes as base64 for `thumbnail`. */
export interface ProductLibraryResponse {
  readonly status: number
  readonly contentType: string
  readonly encoding: 'utf8' | 'base64'
  readonly body: string
}
