/**
 * Dual-face Host plugin for conversation-driven media creation.
 * @module @deepseek-ai/dsh-experimental-desktop-media
 */

import { FiberState, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-workspace'
import type { MediaProjectionState } from './types.ts'
import { MEDIA_CREATION_PROMPT } from './prompt.ts'
import { mediaProjectionDefinition } from './projection.ts'
import { DesktopMedia, optionalHostSeam, type DesktopMediaConfig } from './service.ts'
import { registerMediaTools } from './tools.ts'
import { SEEDANCE_BASE_URL, SEEDANCE_MODEL, SEEDANCE_TARGET_PATTERN } from './seedance-route.ts'
import { resolveMediaRuntimeHome } from './media-home.ts'
import { recoverVideoProjectExports } from './video-projects.ts'

export { MediaError, type MediaErrorCode } from './error.ts'
export {
  MANAGED_RUNTIME_RECORD_FILE,
  managedRuntimeHome,
  mediaHomeDisplay,
  mediaRuntimeBinaries,
  readManagedRuntimeHome,
  readManagedRuntimeHomeSync,
  readUserRuntimeHome,
  readUserRuntimeHomeSync,
  resolveMediaHome,
  resolveMediaRuntimeHome,
  tryResolveMediaRuntimeHome,
  writeUserRuntimeHome,
  USER_RUNTIME_HOME_FILE,
  type MediaRuntimeHomeConfig,
} from './media-home.ts'
export {
  assertEncodersAvailable,
  assertShippableFfmpeg,
  assertUserRuntimeReady,
  CHINESE_FONT_CANDIDATES,
  DEFAULT_AUDIO_ENCODER,
  DEFAULT_VIDEO_ENCODER,
  inspectFfmpegLicense,
  inspectFfmpegVersionOutput,
  probeRuntimeCapabilities,
  type FfmpegLicenseReport,
  type RuntimeCapabilities,
} from './runtime.ts'
export {
  APPROVED_MACOS_ARM64_MANIFEST,
  detectHomebrewRuntime,
  installMediaRuntime,
  readManagedInstallRecord,
  resolveDistributionManifest,
  runtimeDistributionManifestSchema,
  runtimeInstallRecordSchema,
  verifyRuntimeSignature,
  type RuntimeDistributionManifest,
  type RuntimeInstallRecord,
  type RuntimeInstallerInternals,
} from './runtime-installer.ts'
export {
  buildCaptionsFromShotsAndNarration,
  buildSubtitleForceStyle,
  formatSrtTimestamp,
  parseSrtToCaptionCues,
  serializeCaptionCuesToSrt,
} from './project-render.ts'
export {
  isDedicatedProjectSession,
  isProjectReferencedSession,
  resolveProjectBudgetContext,
  runVideoProject,
  type VideoProjectHostBridge,
} from './video-projects.ts'
export {
  composeAudiovisual,
  parseProbe,
  probeMedia,
  type ComposeBinaries,
  type ComposeClip,
  type ComposeNarration,
  type ComposeRequest,
  type ComposeResult,
  type MediaProbe,
} from './compositor.ts'
export {
  assertAbsoluteMediaPath,
  assertExistingMediaFile,
  canOpenMediaFile,
  openMediaFile,
  revealMediaFile,
  SYSTEM_OPEN_REQUESTED,
  type MediaOpenInternals,
} from './local-open.ts'
export {
  cloneVoice,
  createCloneVoiceId,
  createMinimaxTransport,
  createVideoTask,
  decodeHexAudio,
  DEFAULT_MINIMAX_BASE_URL,
  downloadProviderFile,
  MINIMAX_API_KEY_REF,
  queryVideoTask,
  resolveMinimaxApiKey,
  synthesizeSpeech,
  uploadVoiceCloneFile,
  waitForVideoTask,
} from './provider.ts'
export {
  DesktopMedia,
  optionalHostSeam,
  type DesktopMediaConfig,
  type MediaApprovalInput,
  type MediaRuntimeStatus,
} from './service.ts'
export { applyMediaEvent, emptyMediaState, mediaProjectionDefinition } from './projection.ts'
export { hashPrompt, registerMediaTools } from './tools.ts'
export { recoverMediaJobs, recoverableRequests } from './recovery.ts'
export { spentBudget, assertBudgetAllows, ESTIMATE_VIDEO_YUAN } from './budget.ts'
export { assertApprovalMatches, sameHashSet } from './approval.ts'
export { classifyImportName, assertImportSize, admitImportBytes, imageMediaType } from './admission.ts'
export { listWorks, upsertWork, findWork, listVoices } from './catalogue.ts'
export { MEDIA_CREATION_PROMPT } from './prompt.ts'
export { startMediaJob, mediaJobHooks, isMissingJobController } from './jobs.ts'

/** Cordis plugin name. */
export const name = 'experimental-desktop-media'

/** Wait for Host seams that register tools, jobs, projection, prompt, and flush. Other seams stay optional via `ctx.get`. */
export const inject = ['tools', 'jobs', 'sessionProjections', 'systemPrompt', 'sessions']

/** Runtime validation for {@link DesktopMediaConfig}. */
export const Config: z<DesktopMediaConfig> = z.object({
  mediaRuntimePath: z.string().default(''),
  mediaRuntimeManifestPath: z.string().default(''),
  maxPaidCallsPerSession: z.natural().default(8),
  maxEstimatedSpendYuan: z.number().default(40),
  maxClipCount: z.natural().default(4),
  workbenchEnabled: z.boolean().default(true),
  maxClipDurationSeconds: z.natural().default(15),
  maxFileBytes: z.natural().default(20 * 1024 * 1024),
  pollIntervalMs: z.natural().default(4000),
  pollTimeoutMs: z.natural().default(600_000),
  videoModel: z.string().default('MiniMax-H3-Max'),
  seedanceBaseUrl: z.string().pattern(/^https:\/\/[^\s@?#]+$/u).default(SEEDANCE_BASE_URL).volatile(),
  seedanceModel: z.string().pattern(SEEDANCE_TARGET_PATTERN).default(SEEDANCE_MODEL).volatile(),
  ttsModel: z.string().default('speech-2.8-hd'),
  defaultDurationSeconds: z.natural().default(5),
  defaultResolution: z.string().default('768P'),
  defaultRatio: z.string().default('16:9'),
}) as z<DesktopMediaConfig>

/**
 * Load the media service, projection, tools, prompt, and recovery listener.
 * Projection-ready continuations install nothing once the owning fiber is disposed or unloading.
 * @param ctx - Host context.
 * @param config - validated plugin configuration.
 * @returns after the media projection handle is installed, when that seam is present.
 */
export async function apply(ctx: Context, config: DesktopMediaConfig): Promise<void> {
  if ((config.mediaRuntimePath ?? '').trim() !== '') resolveMediaRuntimeHome(config)
  const media = new DesktopMedia(ctx, config)
  ctx.inject(['settings'], (scope) => {
    const settings = scope.get('settings') as {
      configure(presentation: { auto: boolean }, owner: typeof ctx.fiber): () => void
    }
    scope.effect(() => settings.configure({ auto: false }, ctx.fiber), 'desktop-media.settings')
  })
  const projections = optionalHostSeam(ctx, 'sessionProjections') as {
    register: (definition: typeof mediaProjectionDefinition) => Promise<ProjectionHandle<MediaProjectionState>>
  } | undefined
  if (projections !== undefined) {
    const handle = await projections.register(mediaProjectionDefinition)
    if (ctx.fiber.uid === null || ctx.fiber.state === FiberState.UNLOADING) return
    media.bindMediaProjection(handle)
  }
  const systemPrompt = optionalHostSeam(ctx, 'systemPrompt') as {
    section: (entry: { name: string; order: number; text: () => string }) => () => void
  } | undefined
  if (systemPrompt !== undefined) {
    ctx.effect(() => systemPrompt.section({
      name: 'desktop-media:creation',
      order: 92,
      text: () => MEDIA_CREATION_PROMPT,
    }), 'desktop-media.prompt')
  }
  ctx.effect(() => registerMediaTools(ctx, media), 'desktop-media.tools')
  ctx.effect(() => {
    const lifetime = new AbortController()
    void recoverVideoProjectExports(lifetime.signal).catch((error: unknown) => {
      if (!lifetime.signal.aborted) console.error('Video project catalogue recovery failed', error)
    })
    return () => { lifetime.abort() }
  }, 'desktop-media.project-export-recovery')
  ctx.on('agent/created', ({ agent }: { agent: Agent }) => {
    media.recover(agent)
  })
  ctx.on('workspace/session-archive-guard', async ({ sessionId }, next) => {
    if (await media.isProjectReferencedSession(sessionId)) {
      return 'this session is referenced by a video project'
    }
    return next()
  })
}
