/**
 * Client-safe media remotes. Cast `ctx.remote.session` to this face.
 * @module @deepseek-ai/dsh-experimental-desktop-media/client/remotes
 */

import type { SettingsDescribeValue, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionVideoProjectRequest, SessionVideoProjectResult } from '@deepseek-ai/dsh-api-session-controller/client'

/** One Works row on the wire. */
export interface MediaWorkRow {
  readonly artifactId: string
  readonly requestId: string
  readonly kind: 'video' | 'speech' | 'composed' | 'import'
  readonly name: string
  readonly sessionId: string
  readonly workspaceId?: string
  readonly createdAt: string
  readonly durationSeconds?: number
}

/** Voice row on the wire. */
export interface MediaVoiceRow {
  readonly voiceId: string
  readonly label: string
  readonly system: boolean
}

/** Runtime status on the wire. */
export interface MediaRuntimeRow {
  readonly ready: boolean
  readonly guidance: string
  readonly homeDisplay?: string | undefined
  readonly workbenchEnabled?: boolean | undefined
  readonly source?: 'configured' | 'env' | 'managed' | 'user' | 'none' | undefined
  readonly subtitleMode?: 'burn-in' | 'external-srt' | undefined
  readonly libassAvailable?: boolean | undefined
  readonly chineseFontAvailable?: boolean | undefined
  readonly fontName?: string | undefined
  readonly distributionConfigured?: boolean | undefined
  readonly installState?: 'idle' | 'installing' | 'cancelled' | 'failed' | undefined
  readonly installError?: string | undefined
  readonly runtimeVersion?: string | undefined
}

/** Session remotes used by the media overlay. */
export interface MediaSessionRemotes {
  videoProject?(request: SessionVideoProjectRequest, signal?: AbortSignal): Promise<RemoteResult<SessionVideoProjectResult>>
  listMediaWorks(request: {
    workspaceId?: string
    sessionId?: string
  }, signal?: AbortSignal): Promise<RemoteResult<readonly MediaWorkRow[]>>
  mediaRuntimeStatus(signal?: AbortSignal): Promise<RemoteResult<MediaRuntimeRow>>
  openMediaWork(request: { artifactId: string }, signal?: AbortSignal): Promise<RemoteResult<{ requested: true }>>
  revealMediaWork(request: { artifactId: string }, signal?: AbortSignal): Promise<RemoteResult<{ requested: true }>>
  copyMediaWorkPath(request: { artifactId: string }): Promise<RemoteResult<{ path: string }>>
  listMediaVoices(signal?: AbortSignal): Promise<RemoteResult<readonly MediaVoiceRow[]>>
  importMediaBytes(request: {
    filename: string
    bytes: string
    sessionId: string
    workspaceId?: string
  }, signal?: AbortSignal): Promise<RemoteResult<MediaWorkRow>>
  saveMediaWorkAs(request: {
    artifactId: string
    directory: string
    filename: string
  }, signal?: AbortSignal): Promise<RemoteResult<{ path: string }>>
}

/**
 * Bind `remotes.videoProject` safely when present so callers never detach `this`.
 * @param remotes - client media remotes container.
 * @returns bound invocation function, or undefined when unavailable.
 */
export function projectRemoteOf(
  remotes: MediaSessionRemotes,
): ((request: SessionVideoProjectRequest, signal?: AbortSignal) => Promise<RemoteResult<SessionVideoProjectResult>>) | undefined {
  if (remotes.videoProject === undefined) return undefined
  return (request, signal) => {
    if (remotes.videoProject === undefined) {
      return Promise.reject(new Error('videoProject remote unavailable'))
    }
    return signal === undefined
      ? remotes.videoProject(request)
      : remotes.videoProject(request, signal)
  }
}

/** Credential facts a configuration surface may show. Never includes the secret. */
export interface MediaCredentialInfo {
  readonly configured: boolean
  readonly writable: boolean
  readonly source?: string
}

/** Credentials remotes used by the MiniMax key card. */
export interface MediaCredentialsRemotes {
  describe(refs: string[], signal?: AbortSignal): Promise<RemoteResult<Record<string, MediaCredentialInfo>>>
  set(ref: string, value: string): Promise<RemoteResult<void>>
}

/** Profile settings remotes for Ark routing. */
export interface ArkSettingsRemotes {
  describe(): Promise<RemoteResult<SettingsDescribeValue>>
  mutate(ns: string, ops: SettingsPathOpView[], revision: number): Promise<RemoteResult<SettingsNamespaceView>>
}
