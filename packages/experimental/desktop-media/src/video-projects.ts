/** Workspace-owned video project revisions, drafts, backing-session bindings, preview cache, and local exports. */

import { randomUUID } from 'node:crypto'
import { constants, existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type {
  SessionMediaWork,
  SessionVideoProjectRequest,
  SessionVideoProjectResult,
  VideoProject,
  VideoProjectDraft,
  VideoProjectGenerationRecord,
  VideoProjectRecipe,
  VideoProjectRevision,
  VideoProjectSource,
  VideoProjectTracks,
  VideoShotCrop,
  VideoShotFraming,
} from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { artifactFilePath, classifyImportName } from './admission.ts'
import { listWorks, upsertWork } from './catalogue.ts'
import { normalizeShotCrop } from './compositor.ts'
import { MediaError } from './error.ts'
import { sha256Bytes, sha256File } from './hash.ts'
import { MediaArtifactId, MediaRequestId } from './ids.ts'
import { mediaRuntimeBinaries, resolveMediaHome, tryResolveMediaRuntimeHome } from './media-home.ts'
import {
  acquirePreviewLease,
  lookupPreviewCache,
  releasePreviewLease,
  renderProject,
  cacheProjectMovie,
  runtimeBinaryFingerprint,
  serializeCaptionCuesToSrt,
  storePreviewCache,
} from './project-render.ts'
import { recipeOptions, renderRecipe, validateRecipe, type RecipePin } from './project-recipe.ts'
import type { DesktopMediaConfig } from './service.ts'
import type { MediaArtifactRecord } from './types.ts'

type ProjectConfig = Pick<DesktopMediaConfig, 'maxClipCount' | 'mediaRuntimePath' | 'mediaRuntimeManifestPath'>

const uuid = z.uuid()
const title = z.string().trim().min(1).max(100)
const artifactId = z.string().min(1).max(100)
const rev = z.number().int().positive()
const durationSeconds = z.number().min(0.2).max(120).optional()
const scriptSchema = z.string().max(20_000).optional()
const targetDurationSchema = z.number().min(5).max(300).optional()
const visualSourceSchema = z.enum(['local', 'generate-still', 'generate-video', 'missing']).optional()
const shotCrop = z.strictObject({
  focalX: z.number().min(0).max(1),
  focalY: z.number().min(0).max(1),
  zoom: z.number().min(1).max(4),
})
const shotFraming = z.strictObject({
  landscape: shotCrop.optional(),
  portrait: shotCrop.optional(),
})
const captionCueSchema = z.strictObject({
  cueId: z.string().min(1).max(100),
  startSeconds: z.number().min(0).max(3600),
  endSeconds: z.number().min(0).max(3600),
  text: z.string().max(500),
  shotId: z.string().min(1).max(100).optional(),
})
const captionStyleSchema = z.strictObject({
  size: z.enum(['small', 'medium', 'large']).optional(),
  position: z.enum(['bottom', 'center', 'top']).optional(),
  background: z.enum(['none', 'dark', 'light']).optional(),
})
const narrationItemSchema = z.strictObject({
  artifactId,
  startsAtSeconds: z.number().min(0).max(480),
  shotId: z.string().min(1).max(100).optional(),
  label: z.string().max(200).optional(),
  durationSeconds: z.number().min(0.05).max(3600).optional(),
})
const tracks = z.strictObject({
  layout: z.enum(['landscape', 'portrait']).optional(),
  narration: z.array(narrationItemSchema).max(16).optional(),
  musicId: artifactId.optional(),
  subtitlesId: artifactId.optional(),
  captions: z.array(captionCueSchema).max(256).optional(),
  captionSource: z.enum(['editable', 'srt']).optional(),
  captionStyle: captionStyleSchema.optional(),
})
const recipe = z.strictObject({
  theme: z.string().min(1).max(40),
  shot: z.string().min(1).max(40).optional(),
  frame: z.number().int().nonnegative(),
  screenshots: z.array(z.strictObject({ texture: z.string().min(1).max(80), artifactId })).max(26).optional(),
})
const recipePin = z.strictObject({ templateRevision: z.string(), rendererVersion: z.string() })
const sourceSchema = z.strictObject({
  sessionId: z.string().min(1).optional(),
  copy: z.string().max(20_000).optional(),
  shots: z.array(z.strictObject({
    label: z.string().min(1).max(200),
    durationSeconds: z.number().min(0.2).max(120).optional(),
    assetRef: z.string().max(200).optional(),
  })).max(64).optional(),
  assetRefs: z.array(z.strictObject({
    artifactId,
    name: z.string().min(1).max(200),
    kind: z.string().min(1).max(40),
  })).max(64).optional(),
})
const savedShotSchema = z.strictObject({
  shotId: uuid,
  artifactId: artifactId.optional(),
  label: z.string().max(200).optional(),
  copy: z.string().max(4000).optional(),
  durationSeconds,
  visualSource: visualSourceSchema,
  visualPrompt: z.string().max(2000).optional(),
  framing: shotFraming.optional(),
})
const shotInputSchema = z.strictObject({
  shotId: uuid.optional(),
  artifactId: artifactId.optional(),
  label: z.string().max(200).optional(),
  copy: z.string().max(4000).optional(),
  durationSeconds,
  visualSource: visualSourceSchema,
  visualPrompt: z.string().max(2000).optional(),
  framing: shotFraming.optional(),
})
const draftSchema = z.strictObject({
  baseRevision: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
  title,
  script: scriptSchema,
  targetDurationSeconds: targetDurationSchema,
  shots: z.array(savedShotSchema),
  tracks: tracks.optional(),
  recipe: recipe.optional(),
  selectedShotId: z.string().min(1).max(100).optional(),
  previewPositionSeconds: z.number().min(0).max(3600).optional(),
})
const projectSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  projectId: uuid,
  createRequestId: z.string().min(1).max(128).optional(),
  backingSessionId: z.string().min(1).optional(),
  backingSessionDedicated: z.boolean().optional(),
  source: sourceSchema.optional(),
  draft: draftSchema.optional(),
  archived: z.boolean().optional(),
  revisions: z.array(z.strictObject({
    revision: rev,
    title,
    script: scriptSchema,
    targetDurationSeconds: targetDurationSchema,
    shots: z.array(savedShotSchema),
    tracks: tracks.optional(),
    recipe: recipe.optional(),
    recipePin: recipePin.optional(),
  })).nonempty(),
})
const op = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('list'), includeArchived: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('listAll'), includeArchived: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('get'), projectId: uuid }),
  z.strictObject({
    kind: z.literal('create'),
    createRequestId: z.string().min(1).max(128),
    title,
    script: scriptSchema,
    targetDurationSeconds: targetDurationSchema,
    shots: z.array(shotInputSchema).optional(),
    tracks: tracks.optional(),
    recipe: recipe.optional(),
    source: sourceSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('save'),
    projectId: uuid.optional(),
    createRequestId: z.string().min(1).max(128).optional(),
    expectedRevision: z.number().int().nonnegative(),
    clearDraft: z.boolean().optional(),
    title,
    script: scriptSchema,
    targetDurationSeconds: targetDurationSchema,
    shots: z.array(shotInputSchema),
    tracks: tracks.optional(),
    recipe: recipe.optional(),
    source: sourceSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('saveDraft'),
    projectId: uuid,
    baseRevision: z.number().int().nonnegative(),
    title,
    script: scriptSchema,
    targetDurationSeconds: targetDurationSchema,
    shots: z.array(shotInputSchema),
    tracks: tracks.optional(),
    recipe: recipe.optional(),
    selectedShotId: z.string().min(1).max(100).optional(),
    previewPositionSeconds: z.number().min(0).max(3600).optional(),
  }),
  z.strictObject({ kind: z.literal('discardDraft'), projectId: uuid }),
  z.strictObject({
    kind: z.literal('duplicate'),
    projectId: uuid,
    createRequestId: z.string().min(1).max(128),
    fromDraft: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('archive'), projectId: uuid, archived: z.boolean() }),
  z.strictObject({ kind: z.literal('export'), projectId: uuid, revision: rev }),
  z.strictObject({ kind: z.literal('recipeOptions') }),
  z.strictObject({ kind: z.literal('recipePreview'), projectId: uuid, revision: rev }),
  z.strictObject({
    kind: z.literal('preview'),
    artifactId,
    projectId: uuid.optional(),
    offset: z.number().int().nonnegative(),
    version: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    lease: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('readAudio'),
    artifactId,
    projectId: uuid.optional(),
    offset: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('renderPreview'),
    projectId: uuid,
    scope: z.enum(['full', 'shot']),
    shotId: uuid.optional(),
    title,
    script: scriptSchema,
    targetDurationSeconds: targetDurationSchema,
    shots: z.array(shotInputSchema),
    tracks: tracks.optional(),
    recipe: recipe.optional(),
  }),
  z.strictObject({ kind: z.literal('cancelPreview'), projectId: uuid }),
  z.strictObject({
    kind: z.literal('releasePreview'),
    projectId: uuid,
    version: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  z.strictObject({ kind: z.literal('openSource'), projectId: uuid }),
])
const outputRecord = z.strictObject({
  version: z.literal(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.iso.datetime(),
  sessionId: z.string().min(1),
  subtitlesDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  project: z.object({ workspaceId: z.string().min(1), title, revision: rev }).optional(),
})
const createRequestIndexSchema = z.strictObject({
  version: z.literal(1),
  requests: z.record(z.string(), uuid),
})
const sessionBindingIndexSchema = z.strictObject({
  version: z.literal(1),
  bindings: z.record(z.string(), z.strictObject({
    projectId: uuid,
    workspaceId: z.string().min(1),
    dedicated: z.boolean(),
  })),
})

type StoredProject = z.infer<typeof projectSchema>
type SessionBindingEntry = z.infer<typeof sessionBindingIndexSchema>['bindings'][string]

/** Summary of an authorized workspace visible to the video workbench. */
export interface AuthorizedWorkspaceSummary {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

/** Host context callbacks injected from DesktopMedia for workspace, session, and approval state. */
export interface VideoProjectHostBridge {
  readonly listWorkspaces?: () => readonly AuthorizedWorkspaceSummary[]
  readonly ensureDefaultWorkspace?: () => Promise<{ readonly id: string; readonly title: string; readonly path: string }>
  readonly ensureBackingSession?: (workspaceId: string, sessionId: SessionId) => Promise<void>
  readonly isSourceAccessible?: (projectWorkspaceId: string, sourceSessionId: SessionId) => Promise<boolean>
  readonly pendingApprovalCount?: (sessionId: SessionId) => number
  readonly now?: () => Date
}

const activePreviews = new Map<string, { controller: AbortController; token: number }>()
const activeExportJobs = new Map<string, { readonly kind: 'export'; readonly startedAt: string }>()
let previewTokenSeq = 1

function projectKey(workspaceId: string, projectId: string): string {
  return `${workspaceId}:${projectId}`
}

function sessionBindingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveMediaHome(env), 'projects', 'session-bindings.json')
}

function readSessionBindingsSync(env: NodeJS.ProcessEnv = process.env): Record<string, SessionBindingEntry> {
  const path = sessionBindingsPath(env)
  if (!existsSync(path)) return {}
  try {
    const parsed = sessionBindingIndexSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
    return parsed.bindings
  } catch {
    return {}
  }
}

async function recordSessionBinding(
  sessionId: string,
  entry: SessionBindingEntry,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const path = sessionBindingsPath(env)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await withFileLock(path, async () => {
    const existing = await readJson(path, sessionBindingIndexSchema) ?? { version: 1 as const, bindings: {} }
    const next = {
      version: 1 as const,
      bindings: { ...existing.bindings, [sessionId]: entry },
    }
    await writeJson(path, next)
  })
}

/**
 * Synchronous check for whether a session is a dedicated project backing session
 * hidden from ordinary conversation lists and search.
 * @param sessionId - candidate session identity.
 * @param env - process environment, injectable for tests.
 * @returns true when a dedicated project binding owns this session.
 */
export function isDedicatedProjectSession(sessionId: SessionId, env: NodeJS.ProcessEnv = process.env): boolean {
  const binding = readSessionBindingsSync(env)[sessionId]
  return binding?.dedicated === true
}

/**
 * Read the persisted dedicated backing-session binding for a session.
 * @param sessionId - candidate session identity.
 * @param env - process environment, injectable for tests.
 * @returns exact persisted `{ projectId, workspaceId }` when dedicated, otherwise undefined.
 */
export function dedicatedProjectSessionBinding(
  sessionId: SessionId,
  env: NodeJS.ProcessEnv = process.env,
): { readonly projectId: string; readonly workspaceId: string } | undefined {
  const binding = readSessionBindingsSync(env)[sessionId]
  if (binding?.dedicated !== true) return undefined
  return { projectId: binding.projectId, workspaceId: binding.workspaceId }
}

/**
 * Check whether any project (active or archived) references this session so direct
 * session archive or deletion can be denied.
 * @param sessionId - candidate session identity.
 * @param env - process environment, injectable for tests.
 * @returns true when at least one project owns or verified this session.
 */
export async function isProjectReferencedSession(
  sessionId: SessionId,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (readSessionBindingsSync(env)[sessionId] !== undefined) return true
  const projectsRoot = join(resolveMediaHome(env), 'projects')
  const workspaces = await readdir(projectsRoot, { withFileTypes: true }).catch(() => [])
  for (const dir of workspaces) {
    if (!dir.isDirectory()) continue
    const files = await readdir(join(projectsRoot, dir.name)).catch(() => [])
    for (const file of files) {
      if (!file.endsWith('.json') || !uuid.safeParse(file.slice(0, -5)).success) continue
      const project = await readJson(join(projectsRoot, dir.name, file), projectSchema).catch(() => undefined)
      if (project?.backingSessionId === sessionId) return true
    }
  }
  return false
}

async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  return schema.parse(JSON.parse(text))
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFileAtomic(path, JSON.stringify(value) + '\n', { mode: 0o600, dirMode: 0o700 })
}

async function missingDigest(filename: string): Promise<string | undefined> {
  try {
    return await sha256File(filename)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function registerExport(
  id: string, record: z.infer<typeof outputRecord>, project: NonNullable<z.infer<typeof outputRecord>['project']>,
): Promise<MediaArtifactRecord> {
  const { workspaceId, title, revision } = project
  const artifact: MediaArtifactRecord = {
    artifactId: MediaArtifactId(id), requestId: MediaRequestId('r_' + id.slice(2)), kind: 'composed',
    name: `${title} · v${revision}.mp4`, file: 'result.mp4', digest: record.digest,
    sessionId: SessionId(record.sessionId), workspaceId, createdAt: record.createdAt,
  }
  const works = await listWorks({ workspaceId })
  const existing = works.find(row => row.artifactId === id)
  if (existing?.digest !== record.digest) await upsertWork(artifact)
  if (record.subtitlesDigest !== undefined) {
    const srtId = MediaArtifactId('a_subtitles_' + id.slice(2))
    const path = artifactFilePath(srtId, 'captions.srt')
    if (await missingDigest(path) !== record.subtitlesDigest) {
      const text = await readFile(artifactFilePath(id, 'captions.srt'), 'utf8')
      await writeFileAtomic(path, text, { mode: 0o600, dirMode: 0o700 })
    }
    const prior = works.find(row => row.artifactId === srtId)
    if (prior?.digest !== record.subtitlesDigest) {
      await upsertWork({
        ...artifact, artifactId: srtId, kind: 'import', file: 'captions.srt', digest: record.subtitlesDigest,
        name: `${title} · v${revision}.srt`,
      })
    }
  }
  return existing?.digest === record.digest ? existing : artifact
}

/** Restore catalogue entries after a process stopped between committing media and indexing it.
 * @param signal - cancels the recovery scan when the plugin is unloading.
 */
export async function recoverVideoProjectExports(signal: AbortSignal): Promise<void> {
  const root = join(resolveMediaHome(), 'files')
  const names = await readdir(root).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const present = new Set((await listWorks()).map(row => row.artifactId))
  for (const id of names) {
    if (signal.aborted) return
    if (!/^a_[a-f0-9]{64}$/u.test(id)) continue
    const receipt = artifactFilePath(id, 'project-export.json')
    const record = await readJson(receipt, outputRecord)
    if (record?.project === undefined) continue
    if (present.has(MediaArtifactId(id)) && (record.subtitlesDigest === undefined
      || present.has(MediaArtifactId('a_subtitles_' + id.slice(2))))) continue
    await withFileLock(receipt, async () => {
      if (signal.aborted || await missingDigest(artifactFilePath(id, 'result.mp4')) !== record.digest) return
      if (record.subtitlesDigest !== undefined
        && await missingDigest(artifactFilePath(id, 'captions.srt')) !== record.subtitlesDigest) return
      if (record.project !== undefined) await registerExport(id, record, record.project)
    })
  }
}

function collectProjectArtifactIds(project: StoredProject): Set<string> {
  const ids = new Set<string>()
  for (const revision of project.revisions) {
    for (const shot of revision.shots) {
      if (shot.artifactId !== undefined) ids.add(shot.artifactId)
    }
    for (const track of revision.tracks?.narration ?? []) ids.add(track.artifactId)
    for (const image of revision.recipe?.screenshots ?? []) ids.add(image.artifactId)
    if (revision.tracks?.musicId !== undefined) ids.add(revision.tracks.musicId)
    if (revision.tracks?.subtitlesId !== undefined) ids.add(revision.tracks.subtitlesId)
  }
  return ids
}

async function resolveLegacySessionBinding(
  workspaceId: string,
  project: StoredProject,
): Promise<{ backingSessionId?: SessionId; sessionStatus: 'dedicated' | 'verified-legacy' | 'unverified' }> {
  if (project.backingSessionId !== undefined) {
    return {
      backingSessionId: SessionId(project.backingSessionId),
      sessionStatus: project.backingSessionDedicated === true ? 'dedicated' : 'verified-legacy',
    }
  }
  const ids = collectProjectArtifactIds(project)
  const works = (await listWorks({ workspaceId })).filter(row => ids.has(row.artifactId))
  const sessionIds = new Set(works.map(row => row.sessionId))
  for (const revision of project.revisions) {
    const key = sha256Bytes(Buffer.from(JSON.stringify([workspaceId, project.projectId, revision.revision])))
    const exportId = MediaArtifactId('a_' + key)
    const receipt = await readJson(artifactFilePath(exportId, 'project-export.json'), outputRecord).catch(() => undefined)
    if (receipt?.sessionId) sessionIds.add(SessionId(receipt.sessionId))
  }
  if (sessionIds.size === 1) {
    const [only] = [...sessionIds]
    if (only !== undefined) {
      await recordSessionBinding(only, { projectId: project.projectId, workspaceId, dedicated: false })
      return { backingSessionId: only, sessionStatus: 'verified-legacy' }
    }
  }
  return { sessionStatus: 'unverified' }
}

function latestProjectExport(
  workspaceId: string,
  project: StoredProject,
  works: readonly MediaArtifactRecord[],
): SessionMediaWork | undefined {
  for (const revision of project.revisions) {
    const key = sha256Bytes(Buffer.from(JSON.stringify([workspaceId, project.projectId, revision.revision])))
    const id = 'a_' + key
    const match = works.find(row => row.artifactId === id)
    if (match !== undefined) return match
  }
  return undefined
}

async function publicProject(
  project: StoredProject,
  options: {
    readonly workspaceId?: string
    readonly workspaceTitle?: string
    readonly bridge?: VideoProjectHostBridge
    readonly works?: readonly MediaArtifactRecord[]
  } = {},
): Promise<VideoProject> {
  const revisions: VideoProjectRevision[] = project.revisions.map(({ recipePin: _pin, ...revision }) => revision)
  const headRevision = revisions[0]?.revision ?? 0
  const draft = project.draft === undefined ? undefined : (project.draft as VideoProjectDraft)
  const draftConflict = draft !== undefined && draft.baseRevision !== headRevision

  let sessionStatus: VideoProject['sessionStatus']
  let backingSessionId: SessionId | undefined = project.backingSessionId === undefined
    ? undefined
    : SessionId(project.backingSessionId)

  if (options.workspaceId !== undefined) {
    const resolved = await resolveLegacySessionBinding(options.workspaceId, project)
    backingSessionId = resolved.backingSessionId
    sessionStatus = resolved.sessionStatus
  } else if (backingSessionId !== undefined) {
    sessionStatus = project.backingSessionDedicated === true ? 'dedicated' : 'verified-legacy'
  }

  let sourceAccessible: boolean | undefined
  if (project.source?.sessionId !== undefined) {
    if (options.workspaceId !== undefined && options.bridge?.isSourceAccessible !== undefined) {
      sourceAccessible = await options.bridge.isSourceAccessible(
        options.workspaceId,
        SessionId(project.source.sessionId),
      )
    } else {
      sourceAccessible = false
    }
  }

  const jobKey = options.workspaceId === undefined
    ? project.projectId
    : projectKey(options.workspaceId, project.projectId)
  const activeExport = activeExportJobs.get(jobKey)
  const activePreview = activePreviews.get(jobKey)
  const activeJob = activeExport ?? (activePreview !== undefined
    ? { kind: 'preview' as const, startedAt: new Date().toISOString() }
    : undefined)
  const pendingApprovalCount = backingSessionId !== undefined && options.bridge?.pendingApprovalCount !== undefined
    ? options.bridge.pendingApprovalCount(backingSessionId)
    : undefined
  const latestExport = options.workspaceId !== undefined && options.works !== undefined
    ? latestProjectExport(options.workspaceId, project, options.works)
    : undefined
  const includeSource = project.source !== undefined && (project.source.sessionId === undefined || sourceAccessible === true)

  return {
    projectId: project.projectId,
    ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    ...(options.workspaceTitle === undefined ? {} : { workspaceTitle: options.workspaceTitle }),
    ...(backingSessionId === undefined ? {} : { backingSessionId }),
    ...(sessionStatus === undefined ? {} : { sessionStatus }),
    ...(!includeSource ? {} : {
      source: {
        ...project.source,
        ...(project.source?.sessionId === undefined ? {} : { sessionId: SessionId(project.source.sessionId) }),
      } as VideoProjectSource,
    }),
    ...(sourceAccessible === undefined ? {} : { sourceAccessible }),
    ...(draft === undefined ? {} : { draft }),
    ...(draftConflict ? { draftConflict: true } : {}),
    ...(project.archived ? { archived: true } : {}),
    ...(activeJob === undefined ? {} : { activeJob }),
    ...(pendingApprovalCount === undefined || pendingApprovalCount === 0 ? {} : { pendingApprovalCount }),
    ...(latestExport === undefined ? {} : { latestExport }),
    revisions,
  }
}

/** Resolve unique workspace asset references across the complete saved revision history.
 * @param workspaceId - authorized workspace.
 * @param projectId - selected project's opaque identity.
 * @returns registered asset references and missing catalogue rows.
 */
export async function projectBudgetSources(workspaceId: string, projectId: string): Promise<{
  works: readonly MediaArtifactRecord[]
  missing: number
}> {
  if (!uuid.safeParse(projectId).success) throw new MediaError('project-missing', 'Video project is unavailable')
  const workspace = sha256Bytes(Buffer.from(workspaceId))
  const project = await readJson(join(resolveMediaHome(), 'projects', workspace, projectId + '.json'), projectSchema)
  if (project === undefined) throw new MediaError('project-missing', 'Video project is unavailable')
  const ids = collectProjectArtifactIds(project)
  const works = (await listWorks({ workspaceId })).filter(row => ids.has(row.artifactId))
  return { works, missing: ids.size - works.length }
}

async function checkRecipePin(recipe: VideoProjectRecipe, expected: RecipePin | undefined): Promise<RecipePin> {
  const current = await validateRecipe(recipe)
  if (expected !== undefined && (expected.templateRevision !== current.templateRevision
    || expected.rendererVersion !== current.rendererVersion)) {
    throw new MediaError('recipe-runtime-missing', 'Install the Shotcraft version recorded in this revision')
  }
  return current
}

async function listProjects(
  directory: string,
  options: {
    readonly includeArchived?: boolean
    readonly workspaceId?: string
    readonly workspaceTitle?: string
    readonly bridge?: VideoProjectHostBridge
  } = {},
): Promise<readonly VideoProject[]> {
  await mkdir(directory, { mode: 0o700, recursive: true })
  const names = await readdir(directory)
  const works = options.workspaceId === undefined ? undefined : await listWorks({ workspaceId: options.workspaceId })
  const raw = await Promise.all(names.flatMap((name) => {
    const id = name.slice(0, -5)
    return name.endsWith('.json') && uuid.safeParse(id).success ? [readJson(join(directory, name), projectSchema)] : []
  }))
  const projects: VideoProject[] = []
  for (const project of raw) {
    if (project === undefined) continue
    if (project.archived === true && options.includeArchived !== true) continue
    projects.push(await publicProject(project, {
      ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
      ...(options.workspaceTitle === undefined ? {} : { workspaceTitle: options.workspaceTitle }),
      ...(options.bridge === undefined ? {} : { bridge: options.bridge }),
      ...(works === undefined ? {} : { works }),
    }))
  }
  return projects
}

async function videoAssets(workspaceId: string): Promise<ReadonlyMap<string, MediaArtifactRecord>> {
  const works = await listWorks({ workspaceId })
  return new Map(works.filter(row => ['.mp4', '.mov'].includes(extname(row.file).toLowerCase())).map(row => [row.artifactId, row]))
}

async function audioWorkspaceAssets(workspaceId: string): Promise<ReadonlyMap<string, MediaArtifactRecord>> {
  const works = await listWorks({ workspaceId })
  return new Map(works.filter(row => ['.mp3', '.m4a', '.wav'].includes(extname(row.file).toLowerCase())).map(row => [row.artifactId, row]))
}

function audioMimeType(file: string): string {
  const ext = extname(file).toLowerCase()
  if (ext === '.wav') return 'audio/wav'
  if (ext === '.m4a') return 'audio/mp4'
  return 'audio/mpeg'
}

function checkedAsset(
  assets: ReadonlyMap<string, MediaArtifactRecord>, id: string, allowed: readonly ReturnType<typeof classifyImportName>[],
): MediaArtifactRecord {
  const asset = assets.get(id)
  if (asset === undefined || !allowed.includes(classifyImportName(asset.file))) {
    throw new MediaError('artifact-missing', 'A selected asset is unavailable for this track in this workspace')
  }
  return asset
}

async function verifiedPath(asset: MediaArtifactRecord): Promise<string> {
  const path = artifactFilePath(asset.artifactId, asset.file)
  if (await sha256File(path) !== asset.digest) throw new MediaError('project-invalid', 'A project asset has changed on disk')
  return path
}

function trackAssets(assets: ReadonlyMap<string, MediaArtifactRecord>, selection: VideoProjectTracks | undefined) {
  return {
    narration: (selection?.narration ?? []).map(clip => ({ ...clip, asset: checkedAsset(assets, clip.artifactId, ['audio']) })),
    music: selection?.musicId === undefined ? undefined : checkedAsset(assets, selection.musicId, ['audio']),
    subtitles: selection?.subtitlesId === undefined ? undefined : checkedAsset(assets, selection.subtitlesId, ['subtitle']),
  }
}

function recipeImages(assets: ReadonlyMap<string, MediaArtifactRecord>, recipe: VideoProjectRecipe): MediaArtifactRecord[] {
  return (recipe.screenshots ?? []).map(({ artifactId }) => {
    const image = checkedAsset(assets, artifactId, ['image'])
    if (extname(image.file).toLowerCase() !== '.png') throw new MediaError('project-invalid', 'Shotcraft replacements require PNG files')
    return image
  })
}

function validateFraming(framing: VideoShotFraming | undefined): VideoShotFraming | undefined {
  if (framing === undefined) return undefined
  const cleanCrop = (crop: VideoShotCrop | undefined): VideoShotCrop | undefined =>
    crop === undefined ? undefined : normalizeShotCrop(crop)
  const landscape = cleanCrop(framing.landscape)
  const portrait = cleanCrop(framing.portrait)
  if (landscape === undefined && portrait === undefined) return undefined
  return {
    ...(landscape === undefined ? {} : { landscape }),
    ...(portrait === undefined ? {} : { portrait }),
  }
}

const PREVIEW_CHUNK_BYTES = 4 * 1024 * 1024
const PREVIEW_MAX_BYTES = 128 * 1024 * 1024

async function readChunkFromVerifiedPath(
  path: string,
  root: string,
  digestHint: string,
  offset: number,
  expectedVersion: string | undefined,
  signal: AbortSignal,
): Promise<Extract<SessionVideoProjectResult, { kind: 'preview' }>> {
  const resolvedRoot = await realpath(root)
  const resolvedPath = await realpath(path)
  const name = relative(resolvedRoot, resolvedPath)
  if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep)) {
    throw new MediaError('preview-unavailable', 'The preview file leaves the media library')
  }
  const handle = await open(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const state = await handle.stat({ bigint: true })
    if (!state.isFile() || state.size <= 0n || state.size > BigInt(PREVIEW_MAX_BYTES)) {
      throw new MediaError('preview-unavailable', 'The preview exceeds its supported size')
    }
    const size = Number(state.size)
    const version = sha256Bytes(Buffer.from([digestHint, state.dev, state.ino, size, state.mtimeNs, state.ctimeNs].join(':')))
    if (offset >= size || (offset !== 0 && expectedVersion !== version)) {
      throw new MediaError('preview-unavailable', 'The preview file changed or its offset is invalid')
    }
    signal.throwIfAborted()
    const data = Buffer.allocUnsafe(Math.min(size - offset, PREVIEW_CHUNK_BYTES))
    const { bytesRead } = await handle.read(data, 0, data.length, offset)
    const after = await handle.stat({ bigint: true })
    if (bytesRead !== data.length || state.mtimeNs !== after.mtimeNs || state.ctimeNs !== after.ctimeNs || state.size !== after.size) {
      throw new MediaError('preview-unavailable', 'The preview file changed while reading')
    }
    signal.throwIfAborted()
    return { kind: 'preview', size, version, bytes: data.toString('base64') }
  } finally {
    await handle.close()
  }
}

/** Resolve workspace and optional verified backing session for one budget query.
 * @param projectId - target project identifier.
 * @param explicitWorkspaceId - explicit workspace scope when supplied by caller.
 * @param bridge - optional Host callbacks listing authorized workspaces.
 * @returns resolved workspace id and backing session id when recorded or unambiguous.
 */
export async function resolveProjectBudgetContext(
  projectId: string,
  explicitWorkspaceId: string | undefined,
  bridge: VideoProjectHostBridge | undefined,
): Promise<{ readonly workspaceId: string; readonly backingSessionId?: SessionId }> {
  if (!uuid.safeParse(projectId).success) throw new MediaError('project-missing', 'Video project is unavailable')
  const resolved = resolveProjectAcrossAuthorizedWorkspaces(projectId, explicitWorkspaceId, bridge)
  const stored = await readJson(resolved.path, projectSchema)
  if (stored === undefined) throw new MediaError('project-missing', 'Video project is unavailable')
  const binding = await resolveLegacySessionBinding(resolved.workspaceId, stored)
  return {
    workspaceId: resolved.workspaceId,
    ...(binding.backingSessionId === undefined ? {} : { backingSessionId: binding.backingSessionId }),
  }
}

async function previewChunk(
  operation: Extract<z.infer<typeof op>, { kind: 'preview' }>,
  workspaceId: string,
  signal: AbortSignal,
): Promise<Extract<SessionVideoProjectResult, { kind: 'preview' }>> {
  if (operation.projectId !== undefined && /^[a-f0-9]{64}$/u.test(operation.artifactId)) {
    const workspaceHash = sha256Bytes(Buffer.from(workspaceId))
    const cacheDir = join(resolveMediaHome(), 'projects', workspaceHash, `${operation.projectId}.preview-cache`)
    const cached = await lookupPreviewCache(cacheDir, operation.artifactId)
    if (cached === undefined) {
      throw new MediaError('preview-unavailable', 'Cached preview expired or is unavailable')
    }
    if (operation.offset === 0 && operation.version !== undefined && cached.version !== operation.version) {
      throw new MediaError('preview-unavailable', 'Cached preview version no longer matches')
    }
    if (operation.offset === 0 && operation.lease === true) {
      acquirePreviewLease(operation.projectId, cached.version, workspaceId)
    }
    return await readChunkFromVerifiedPath(
      cached.path,
      cacheDir,
      operation.artifactId,
      operation.offset,
      operation.offset === 0 ? undefined : operation.version,
      signal,
    )
  }
  const work = (await videoAssets(workspaceId)).get(operation.artifactId)
  if (work === undefined || extname(work.file).toLowerCase() !== '.mp4') {
    throw new MediaError('preview-unavailable', 'MP4 preview is unavailable in this workspace')
  }
  return await readChunkFromVerifiedPath(
    artifactFilePath(work.artifactId, work.file),
    join(resolveMediaHome(), 'files'),
    work.digest,
    operation.offset,
    operation.version,
    signal,
  )
}

function projectFilePath(workspaceId: string, projectId: string): string {
  return join(resolveMediaHome(), 'projects', sha256Bytes(Buffer.from(workspaceId)), `${projectId}.json`)
}

function deterministicCreateProjectId(workspaceId: string, createRequestId: string): string {
  const hex = sha256Bytes(Buffer.from(`video-project-create:${workspaceId}:${createRequestId}`)).slice(0, 32)
  // Format as canonical RFC 4122 UUIDv4 so uuid schema validation always accepts deterministic retry IDs.
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${(0x8 | (Number.parseInt(hex.slice(16, 17), 16) & 0x3)).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}

function buildSavedShot(
  entry: z.infer<typeof shotInputSchema>,
  assets: ReadonlyMap<string, MediaArtifactRecord>,
  shotId: string,
): z.infer<typeof savedShotSchema> {
  if (entry.artifactId !== undefined) {
    checkedAsset(assets, entry.artifactId, ['video', 'image'])
  }
  const framing = validateFraming(entry.framing)
  return {
    shotId,
    ...(entry.artifactId === undefined ? {} : { artifactId: entry.artifactId }),
    ...(entry.label === undefined || entry.label.trim() === '' ? {} : { label: entry.label.trim() }),
    ...(entry.copy === undefined ? {} : { copy: entry.copy }),
    ...(entry.durationSeconds === undefined ? {} : { durationSeconds: entry.durationSeconds }),
    ...(entry.visualSource === undefined ? {} : { visualSource: entry.visualSource }),
    ...(entry.visualPrompt === undefined ? {} : { visualPrompt: entry.visualPrompt }),
    ...(framing === undefined ? {} : { framing }),
  }
}

async function readAudioChunk(
  operation: Extract<z.infer<typeof op>, { kind: 'readAudio' }>,
  workspaceId: string,
  signal: AbortSignal,
): Promise<Extract<SessionVideoProjectResult, { kind: 'readAudio' }>> {
  const work = (await audioWorkspaceAssets(workspaceId)).get(operation.artifactId)
  if (work === undefined) {
    throw new MediaError('preview-unavailable', 'Audio playback is unavailable in this workspace')
  }
  const chunk = await readChunkFromVerifiedPath(
    artifactFilePath(work.artifactId, work.file),
    join(resolveMediaHome(), 'files'),
    work.digest,
    operation.offset,
    undefined,
    signal,
  )
  return {
    kind: 'readAudio',
    size: chunk.size,
    mimeType: audioMimeType(work.file),
    bytes: chunk.bytes,
  }
}

async function createOrReuseProject(
  directory: string,
  workspaceId: string,
  workspaceTitle: string | undefined,
  input: {
    readonly createRequestId?: string
    readonly title: string
    readonly script?: string | undefined
    readonly targetDurationSeconds?: number | undefined
    readonly shots: readonly z.infer<typeof shotInputSchema>[]
    readonly tracks?: VideoProjectTracks | undefined
    readonly recipe?: VideoProjectRecipe | undefined
    readonly source?: z.infer<typeof sourceSchema> | undefined
  },
  maxClipCount: number,
  bridge: VideoProjectHostBridge | undefined,
  signal: AbortSignal,
): Promise<VideoProject> {
  if (input.shots.length > maxClipCount) throw new MediaError('clips-empty', 'Project exceeds the configured clip limit')
  await mkdir(directory, { mode: 0o700, recursive: true })
  const requestIndexPath = join(directory, 'create-requests.json')

  const createRequestId = input.createRequestId
  const existingId = createRequestId === undefined ? undefined : await withFileLock(requestIndexPath, async () => {
    const index = await readJson(requestIndexPath, createRequestIndexSchema)
    return index?.requests[createRequestId]
  })
  if (existingId !== undefined) {
    const existing = await readJson(join(directory, `${existingId}.json`), projectSchema)
    if (existing !== undefined) {
      return await publicProject(existing, {
        workspaceId,
        ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
        ...(bridge === undefined ? {} : { bridge }),
      })
    }
  }

  const projectId = input.createRequestId === undefined
    ? randomUUID()
    : deterministicCreateProjectId(workspaceId, input.createRequestId)
  const path = join(directory, `${projectId}.json`)
  const alreadyWritten = await readJson(path, projectSchema)
  if (alreadyWritten !== undefined) {
    return await publicProject(alreadyWritten, {
      workspaceId,
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      ...(bridge === undefined ? {} : { bridge }),
    })
  }
  const backingSessionId = SessionId(`video-proj-${projectId}`)
  await recordSessionBinding(backingSessionId, { projectId, workspaceId, dedicated: true })
  if (bridge?.ensureBackingSession !== undefined) {
    await bridge.ensureBackingSession(workspaceId, backingSessionId)
  }
  const created = await withFileLock(path, async () => {
    signal.throwIfAborted()
    const assets = new Map((await listWorks({ workspaceId })).map(row => [row.artifactId, row]))
    trackAssets(assets, input.tracks)
    let pin: RecipePin | undefined
    if (input.recipe !== undefined) {
      pin = await validateRecipe(input.recipe)
      recipeImages(assets, input.recipe)
    }
    const shots = input.shots.map(entry => buildSavedShot(entry, assets, entry.shotId ?? randomUUID()))
    const normalizedTracks = input.tracks === undefined ? undefined : tracks.parse(input.tracks)
    const normalizedRecipe = input.recipe === undefined ? undefined : recipe.parse(input.recipe)
    const revision = {
      revision: 1,
      title: input.title,
      ...(input.script === undefined ? {} : { script: input.script }),
      ...(input.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: input.targetDurationSeconds }),
      shots,
      ...(normalizedTracks === undefined ? {} : { tracks: normalizedTracks }),
      ...(normalizedRecipe === undefined ? {} : { recipe: normalizedRecipe }),
      ...(pin === undefined ? {} : { recipePin: pin }),
    }
    const project: StoredProject = {
      version: 2,
      projectId,
      ...(input.createRequestId === undefined ? {} : { createRequestId: input.createRequestId }),
      backingSessionId,
      backingSessionDedicated: true,
      ...(input.source === undefined ? {} : { source: input.source }),
      revisions: [revision],
    }
    signal.throwIfAborted()
    await writeJson(path, project)
    if (createRequestId !== undefined) {
      await withFileLock(requestIndexPath, async () => {
        const index = await readJson(requestIndexPath, createRequestIndexSchema) ?? { version: 1 as const, requests: {} }
        await writeJson(requestIndexPath, {
          version: 1 as const,
          requests: { ...index.requests, [createRequestId]: projectId },
        })
      })
    }
    return await publicProject(project, {
      workspaceId,
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      ...(bridge === undefined ? {} : { bridge }),
    })
  })
  return created
}

async function saveProject(
  path: string,
  id: string,
  workspaceId: string,
  workspaceTitle: string | undefined,
  edit: z.infer<typeof op> & { kind: 'save' },
  maxClipCount: number,
  bridge: VideoProjectHostBridge | undefined,
  signal: AbortSignal,
): Promise<VideoProject> {
  if (edit.shots.length > maxClipCount) throw new MediaError('clips-empty', 'Project exceeds the configured clip limit')
  if (edit.projectId === undefined) {
    if (edit.expectedRevision !== 0) throw new MediaError('project-conflict', 'Project was already revised')
    return await createOrReuseProject(dirname(path), workspaceId, workspaceTitle, {
      ...(edit.createRequestId === undefined ? {} : { createRequestId: edit.createRequestId }),
      title: edit.title,
      ...(edit.script === undefined ? {} : { script: edit.script }),
      ...(edit.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: edit.targetDurationSeconds }),
      shots: edit.shots,
      ...(edit.tracks === undefined ? {} : { tracks: edit.tracks }),
      ...(edit.recipe === undefined ? {} : { recipe: edit.recipe }),
      ...(edit.source === undefined ? {} : { source: edit.source }),
    }, maxClipCount, bridge, signal)
  }

  await mkdir(dirname(path), { mode: 0o700, recursive: true })
  return await withFileLock(path, async () => {
    signal.throwIfAborted()
    const current = await readJson(path, projectSchema)
    const previous = current?.revisions[0]
    if (current === undefined) throw new MediaError('project-missing', 'Project is unavailable')
    if ((previous?.revision ?? 0) !== edit.expectedRevision) throw new MediaError('project-conflict', 'Project was already revised')
    const assets = new Map((await listWorks({ workspaceId })).map(row => [row.artifactId, row]))
    trackAssets(assets, edit.tracks)
    let pin: RecipePin | undefined
    if (edit.recipe !== undefined) {
      pin = await validateRecipe(edit.recipe)
      recipeImages(assets, edit.recipe)
    }
    const priorIds = new Set(current.revisions.flatMap(row => row.shots.map(shot => shot.shotId)))
    const draftIds = new Set(current.draft?.shots.map(shot => shot.shotId) ?? [])
    const seen = new Set<string>()
    const shots = edit.shots.map((entry) => {
      const shotId = entry.shotId ?? randomUUID()
      if (seen.has(shotId) || (entry.shotId !== undefined && !priorIds.has(shotId) && !draftIds.has(shotId))) {
        throw new MediaError('project-invalid', 'The timeline contains an invalid shot ID')
      }
      seen.add(shotId)
      return buildSavedShot(entry, assets, shotId)
    })
    const revision = {
      revision: edit.expectedRevision + 1,
      title: edit.title,
      ...(edit.script === undefined ? {} : { script: edit.script }),
      ...(edit.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: edit.targetDurationSeconds }),
      shots,
      ...(edit.tracks === undefined ? {} : { tracks: edit.tracks }),
      ...(edit.recipe === undefined ? {} : { recipe: edit.recipe }),
      ...(pin === undefined ? {} : { recipePin: pin }),
    }
    // Preserve any local autosaved draft across external saves unless the caller explicitly clears it.
    const nextDraft = edit.clearDraft === true ? undefined : current.draft
    const { draft: _discarded, ...rest } = current
    const project: StoredProject = {
      ...rest,
      version: current.version,
      projectId: id,
      ...(nextDraft === undefined ? {} : { draft: nextDraft }),
      ...(edit.source !== undefined ? { source: edit.source } : {}),
      revisions: [revision, ...current.revisions],
    }
    signal.throwIfAborted()
    await writeJson(path, project)
    return await publicProject(project, {
      workspaceId,
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      ...(bridge === undefined ? {} : { bridge }),
    })
  })
}

async function saveProjectDraft(
  path: string,
  workspaceId: string,
  workspaceTitle: string | undefined,
  edit: Extract<z.infer<typeof op>, { kind: 'saveDraft' }>,
  maxClipCount: number,
  bridge: VideoProjectHostBridge | undefined,
  signal: AbortSignal,
): Promise<VideoProject> {
  if (edit.shots.length > maxClipCount) throw new MediaError('clips-empty', 'Project exceeds the configured clip limit')
  return await withFileLock(path, async () => {
    signal.throwIfAborted()
    const current = await readJson(path, projectSchema)
    if (current === undefined) throw new MediaError('project-missing', 'Project is unavailable')
    const assets = new Map((await listWorks({ workspaceId })).map(row => [row.artifactId, row]))
    trackAssets(assets, edit.tracks)
    if (edit.recipe !== undefined) {
      await validateRecipe(edit.recipe)
      recipeImages(assets, edit.recipe)
    }
    const seen = new Set<string>()
    const shots = edit.shots.map((entry) => {
      const shotId = entry.shotId ?? randomUUID()
      if (seen.has(shotId)) throw new MediaError('project-invalid', 'The timeline contains duplicate shot IDs')
      seen.add(shotId)
      return buildSavedShot(entry, assets, shotId)
    })
    const draft = {
      baseRevision: edit.baseRevision,
      updatedAt: (bridge?.now ?? (() => new Date()))().toISOString(),
      title: edit.title,
      ...(edit.script === undefined ? {} : { script: edit.script }),
      ...(edit.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: edit.targetDurationSeconds }),
      shots,
      ...(edit.tracks === undefined ? {} : { tracks: edit.tracks }),
      ...(edit.recipe === undefined ? {} : { recipe: edit.recipe }),
      ...(edit.selectedShotId === undefined ? {} : { selectedShotId: edit.selectedShotId }),
      ...(edit.previewPositionSeconds === undefined ? {} : { previewPositionSeconds: edit.previewPositionSeconds }),
    }
    const next: StoredProject = { ...current, draft }
    signal.throwIfAborted()
    await writeJson(path, next)
    return await publicProject(next, {
      workspaceId,
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      ...(bridge === undefined ? {} : { bridge }),
    })
  })
}

async function discardProjectDraft(
  path: string,
  workspaceId: string,
  workspaceTitle: string | undefined,
  bridge: VideoProjectHostBridge | undefined,
  signal: AbortSignal,
): Promise<VideoProject> {
  return await withFileLock(path, async () => {
    signal.throwIfAborted()
    const current = await readJson(path, projectSchema)
    if (current === undefined) throw new MediaError('project-missing', 'Project is unavailable')
    const { draft: _discarded, ...rest } = current
    await writeJson(path, rest)
    return await publicProject(rest, {
      workspaceId,
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      ...(bridge === undefined ? {} : { bridge }),
    })
  })
}

async function archiveProject(
  path: string,
  workspaceId: string,
  workspaceTitle: string | undefined,
  archived: boolean,
  bridge: VideoProjectHostBridge | undefined,
  signal: AbortSignal,
): Promise<VideoProject> {
  return await withFileLock(path, async () => {
    signal.throwIfAborted()
    const current = await readJson(path, projectSchema)
    if (current === undefined) throw new MediaError('project-missing', 'Project is unavailable')
    const next: StoredProject = { ...current, archived }
    await writeJson(path, next)
    return await publicProject(next, {
      workspaceId,
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      ...(bridge === undefined ? {} : { bridge }),
    })
  })
}

async function duplicateProject(
  directory: string,
  sourcePath: string,
  workspaceId: string,
  workspaceTitle: string | undefined,
  operation: Extract<z.infer<typeof op>, { kind: 'duplicate' }>,
  maxClipCount: number,
  bridge: VideoProjectHostBridge | undefined,
  signal: AbortSignal,
): Promise<VideoProject> {
  const original = await readJson(sourcePath, projectSchema)
  if (original === undefined) throw new MediaError('project-missing', 'Project is unavailable')
  const base = operation.fromDraft && original.draft !== undefined ? original.draft : original.revisions[0]
  if (base === undefined) throw new MediaError('project-missing', 'Project revision is unavailable')
  let copiedSource = original.source
  if (copiedSource?.sessionId !== undefined) {
    const ok = bridge?.isSourceAccessible !== undefined
      ? await bridge.isSourceAccessible(workspaceId, SessionId(copiedSource.sessionId))
      : false
    if (!ok) copiedSource = undefined
  }
  return await createOrReuseProject(directory, workspaceId, workspaceTitle, {
    createRequestId: operation.createRequestId,
    title: `${base.title} (Copy)`,
    ...(base.script === undefined ? {} : { script: base.script }),
    ...(base.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: base.targetDurationSeconds }),
    shots: base.shots.map(shot => ({
      ...(shot.artifactId === undefined ? {} : { artifactId: shot.artifactId }),
      ...(shot.label === undefined ? {} : { label: shot.label }),
      ...(shot.copy === undefined ? {} : { copy: shot.copy }),
      ...(shot.durationSeconds === undefined ? {} : { durationSeconds: shot.durationSeconds }),
      ...(shot.visualSource === undefined ? {} : { visualSource: shot.visualSource }),
      ...(shot.visualPrompt === undefined ? {} : { visualPrompt: shot.visualPrompt }),
      ...(shot.framing === undefined ? {} : { framing: shot.framing }),
    })),
    ...(base.tracks === undefined ? {} : { tracks: base.tracks }),
    ...(base.recipe === undefined ? {} : { recipe: base.recipe }),
    ...(copiedSource === undefined ? {} : { source: copiedSource }),
  }, maxClipCount, bridge, signal)
}

async function buildComposeClips(
  workspaceId: string,
  shots: readonly {
    readonly shotId?: string | undefined
    readonly artifactId?: string | undefined
    readonly durationSeconds?: number | undefined
    readonly framing?: VideoShotFraming | undefined
  }[],
  layout: 'landscape' | 'portrait' | undefined,
): Promise<{
  readonly assets: ReadonlyMap<string, MediaArtifactRecord>
  readonly clips: {
    readonly id: string
    readonly path: string
    readonly digest: string
    readonly still: boolean
    readonly durationSeconds?: number
    readonly crop?: VideoShotCrop
  }[]
}> {
  const assets = new Map((await listWorks({ workspaceId })).map(row => [row.artifactId, row]))
  const activeAspect = layout === 'portrait' ? 'portrait' : 'landscape'
  const clips = await Promise.all(shots.map(async ({ shotId, artifactId, durationSeconds, framing }, index) => {
    if (artifactId === undefined || artifactId === '') {
      throw new MediaError('artifact-missing', 'Add or generate a visual asset for every shot before rendering')
    }
    const asset = checkedAsset(assets, artifactId, ['video', 'image'])
    const still = classifyImportName(asset.file) === 'image'
    const duration = durationSeconds ?? (still ? 4 : undefined)
    const crop = layout === undefined
      ? undefined
      : framing?.[activeAspect]
    return {
      id: shotId ?? `shot-${index}`,
      path: await verifiedPath(asset),
      digest: asset.digest,
      still,
      ...(duration === undefined ? {} : { durationSeconds: duration }),
      ...(crop === undefined ? {} : { crop: normalizeShotCrop(crop) }),
    }
  }))
  return { assets, clips }
}

async function resolveEffectiveSubtitles(
  tracksSelection: ReturnType<typeof trackAssets>,
  tracksInput: VideoProjectTracks | undefined,
  scratchDir: string,
): Promise<{ readonly path: string; readonly digest: string } | undefined> {
  const cues = tracksInput?.captions
  const useEditable = tracksInput?.captionSource === 'editable'
    || (tracksInput?.captionSource === undefined && cues !== undefined && cues.length > 0)
  if (useEditable && cues !== undefined && cues.length > 0) {
    const srtText = serializeCaptionCuesToSrt(cues)
    if (srtText.trim() !== '') {
      const path = join(scratchDir, 'editable-captions.srt')
      await writeFileAtomic(path, srtText, { mode: 0o600 })
      return { path, digest: sha256Bytes(Buffer.from(srtText, 'utf8')) }
    }
  }
  if (tracksSelection.subtitles !== undefined) {
    return {
      path: await verifiedPath(tracksSelection.subtitles),
      digest: tracksSelection.subtitles.digest,
    }
  }
  return undefined
}

function assertShotsHaveAssets(shots: readonly z.infer<typeof shotInputSchema>[]): void {
  const missing = shots.find(shot => shot.artifactId === undefined || shot.artifactId.trim() === '')
  if (missing !== undefined) {
    throw new MediaError('artifact-missing', `Shot "${missing.label ?? missing.shotId ?? 'untitled'}" needs local or generated visual footage before rendering`)
  }
}

async function renderDraftPreview(
  path: string,
  workspaceId: string,
  operation: Extract<z.infer<typeof op>, { kind: 'renderPreview' }>,
  config: ProjectConfig,
  callerSignal: AbortSignal,
): Promise<Extract<SessionVideoProjectResult, { kind: 'renderPreview' }>> {
  const project = await readJson(path, projectSchema)
  if (project === undefined) throw new MediaError('project-missing', 'Video project is unavailable')
  const selectedShots = operation.scope === 'shot'
    ? operation.shots.filter(shot => shot.shotId === operation.shotId)
    : operation.shots
  if (selectedShots.length === 0 && operation.recipe === undefined) {
    throw new MediaError('clips-empty', 'Select at least one shot to preview')
  }
  assertShotsHaveAssets(selectedShots)
  const home = await tryResolveMediaRuntimeHome(config)
  if (home === undefined) throw new MediaError('runtime-missing', 'Set up the video tools before previewing')

  const priorKey = projectKey(workspaceId, operation.projectId)
  const prior = activePreviews.get(priorKey)
  if (prior !== undefined) prior.controller.abort()
  const controller = new AbortController()
  const token = previewTokenSeq++
  activePreviews.set(priorKey, { controller, token })
  const signal = AbortSignal.any([callerSignal, controller.signal])

  try {
    const { assets, clips } = await buildComposeClips(workspaceId, selectedShots, operation.tracks?.layout)
    const tracksSelection = operation.scope === 'shot'
      ? trackAssets(assets, undefined)
      : trackAssets(assets, operation.tracks)
    const binaries = mediaRuntimeBinaries(home)
    const runtimeFingerprint = await runtimeBinaryFingerprint(binaries)
    const frameSize = operation.tracks?.layout === 'portrait'
      ? { width: 720, height: 1280 }
      : operation.tracks?.layout === 'landscape' || clips.some(clip => clip.still)
        ? { width: 1280, height: 720 }
        : undefined
    const editableCaptionsText = operation.scope !== 'shot'
      && (operation.tracks?.captionSource === 'editable'
        || (operation.tracks?.captionSource === undefined && (operation.tracks?.captions?.length ?? 0) > 0))
      ? serializeCaptionCuesToSrt(operation.tracks?.captions ?? [])
      : ''
    const subtitlesDigest = editableCaptionsText.trim() !== ''
      ? sha256Bytes(Buffer.from(editableCaptionsText, 'utf8'))
      : tracksSelection.subtitles?.digest ?? null

    const cacheKey = sha256Bytes(Buffer.from(JSON.stringify([
      'preview-v3',
      workspaceId,
      operation.projectId,
      operation.scope,
      operation.shotId ?? null,
      operation.tracks?.layout ?? 'original',
      frameSize ?? null,
      clips.map(c => [c.digest, c.durationSeconds ?? null, c.still, c.crop ?? null]),
      tracksSelection.narration.map(n => [n.asset.digest, n.startsAtSeconds]),
      tracksSelection.music?.digest ?? null,
      subtitlesDigest,
      operation.tracks?.captionStyle ?? null,
      operation.recipe ?? null,
      runtimeFingerprint,
    ])))
    const cacheDir = join(dirname(path), `${operation.projectId}.preview-cache`)
    const cached = await lookupPreviewCache(cacheDir, cacheKey)
    if (cached !== undefined) {
      return {
        kind: 'renderPreview',
        artifactId: cacheKey,
        version: cached.version,
        size: cached.bytes,
        subtitleMode: cached.subtitleMode,
        durationSeconds: cached.durationSeconds,
        cached: true,
        token,
      }
    }

    const scratch = await mkdtemp(join(dirname(path), '.preview-render-'))
    try {
      const temporary = join(scratch, 'preview.mp4')
      const resolvedSubtitles = operation.scope === 'shot'
        ? undefined
        : await resolveEffectiveSubtitles(tracksSelection, operation.tracks, scratch)
      const result = await renderProject({
        clips,
        frameSize,
        narration: await Promise.all(tracksSelection.narration.map(async ({ asset, startsAtSeconds }) => ({
          path: await verifiedPath(asset),
          startsAtSeconds,
        }))),
        ...(tracksSelection.music === undefined ? {} : { music: await verifiedPath(tracksSelection.music) }),
        ...(resolvedSubtitles === undefined ? {} : { subtitles: resolvedSubtitles.path }),
        ...(operation.tracks?.captionStyle === undefined ? {} : { captionStyle: operation.tracks.captionStyle }),
        output: temporary,
        cache: join(dirname(path), 'picture-cache'),
        binaries,
        preview: { maxDimension: 640, videoBitrate: '600k' },
        signal,
      })
      signal.throwIfAborted()
      if (activePreviews.get(priorKey)?.token !== token) {
        throw new MediaError('preview-cancelled', 'A newer preview edit superseded this render')
      }
      const stored = await storePreviewCache({
        workspaceId,
        projectId: operation.projectId,
        cacheDir,
        key: cacheKey,
        sourcePath: temporary,
        subtitleMode: result.subtitleMode,
        durationSeconds: result.durationSeconds,
      })
      return {
        kind: 'renderPreview',
        artifactId: cacheKey,
        version: stored.version,
        size: stored.bytes,
        subtitleMode: result.subtitleMode,
        durationSeconds: result.durationSeconds,
        cached: false,
        token,
      }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new MediaError('preview-cancelled', 'Preview render was cancelled')
    }
    throw error
  } finally {
    if (activePreviews.get(priorKey)?.token === token) {
      activePreviews.delete(priorKey)
    }
  }
}

async function exportProject(
  path: string,
  request: { readonly workspaceId: string; readonly sessionId: SessionId },
  projectId: string,
  revisionId: number,
  config: ProjectConfig,
  signal: AbortSignal,
): Promise<{ readonly work: MediaArtifactRecord; readonly subtitleMode?: 'burn-in' | 'external-srt' }> {
  const project = await readJson(path, projectSchema)
  const revision = project?.revisions.find(item => item.revision === revisionId)
  if (revision === undefined) throw new MediaError('project-missing', 'Project revision is unavailable')
  if (revision.shots.length === 0 && revision.recipe === undefined) throw new MediaError('clips-empty', 'Add clips before exporting')
  assertShotsHaveAssets(revision.shots)
  const key = sha256Bytes(Buffer.from(JSON.stringify([request.workspaceId, projectId, revisionId])))
  const id = MediaArtifactId('a_' + key)
  const owner = { workspaceId: request.workspaceId, title: revision.title, revision: revisionId }
  const output = artifactFilePath(id, 'result.mp4')
  const recordPath = join(dirname(output), 'project-export.json')
  await mkdir(dirname(output), { recursive: true })
  const jobKey = projectKey(request.workspaceId, projectId)
  activeExportJobs.set(jobKey, { kind: 'export', startedAt: new Date().toISOString() })
  try {
    return await withFileLock(recordPath, async () => {
      signal.throwIfAborted()
      let record = await readJson(recordPath, outputRecord)
      let subtitleMode: 'burn-in' | 'external-srt' | undefined
      const subtitleOutput = join(dirname(output), 'captions.srt')
      if (record === undefined || record.digest !== await missingDigest(output)
        || (record.subtitlesDigest !== undefined && record.subtitlesDigest !== await missingDigest(subtitleOutput))) {
        const home = await tryResolveMediaRuntimeHome(config)
        if (home === undefined) throw new MediaError('runtime-missing', 'Set up the video tools before exporting')
        const binaries = mediaRuntimeBinaries(home)
        const runtimeFingerprint = await runtimeBinaryFingerprint(binaries)
        const { assets, clips } = await buildComposeClips(request.workspaceId, revision.shots, revision.tracks?.layout)
        const tracksSelection = trackAssets(assets, revision.tracks)
        const scratch = await mkdtemp(join(dirname(output), '.render-'))
        try {
          const temporary = join(scratch, 'result.mp4')
          let captions: string | undefined
          if (revision.recipe !== undefined) {
            const selected = revision.recipe
            const pin = await checkRecipePin(selected, revision.recipePin)
            const images = recipeImages(assets, selected)
            const inputs = await Promise.all(images.map(verifiedPath))
            const recipeKey = sha256Bytes(Buffer.from(JSON.stringify([
              'shotcraft-v2', runtimeFingerprint, pin, selected.theme, selected.shot, selected.screenshots, images.map(image => image.digest),
            ])))
            const templateOutput = await cacheProjectMovie(join(dirname(path), 'recipe-cache'), recipeKey, signal,
              target => renderRecipe(selected, inputs, target, signal, home))
            if (clips.length === 0 && revision.tracks === undefined) {
              await copyFile(templateOutput, temporary)
            } else {
              clips.unshift({ id: 'shotcraft', path: templateOutput, digest: await sha256File(templateOutput), still: false })
            }
          }
          if (clips.length > 0) {
            const resolvedSubtitles = await resolveEffectiveSubtitles(tracksSelection, revision.tracks, scratch)
            const rendered = await renderProject({
              clips,
              frameSize: revision.tracks?.layout === 'portrait' ? { width: 720, height: 1280 }
                : revision.tracks?.layout === 'landscape' || clips.some(clip => clip.still) ? { width: 1280, height: 720 }
                  : undefined,
              narration: await Promise.all(tracksSelection.narration.map(async ({ asset, startsAtSeconds }) => ({
                path: await verifiedPath(asset), startsAtSeconds,
              }))),
              ...(tracksSelection.music === undefined ? {} : { music: await verifiedPath(tracksSelection.music) }),
              ...(resolvedSubtitles === undefined ? {} : { subtitles: resolvedSubtitles.path }),
              ...(revision.tracks?.captionStyle === undefined ? {} : { captionStyle: revision.tracks.captionStyle }),
              output: temporary, cache: join(dirname(path), 'picture-cache'), binaries: mediaRuntimeBinaries(home), signal,
            })
            captions = rendered.captionsPath
            subtitleMode = rendered.subtitleMode
          }
          record = {
            version: 1,
            digest: await sha256File(temporary),
            createdAt: new Date().toISOString(),
            sessionId: record?.sessionId ?? project?.backingSessionId ?? request.sessionId,
            project: owner,
            ...(captions === undefined ? {} : { subtitlesDigest: await sha256File(captions) }),
          }
          signal.throwIfAborted()
          await rename(temporary, output)
          if (captions !== undefined) await rename(captions, subtitleOutput)
          await writeJson(recordPath, record)
        } finally {
          await rm(scratch, { recursive: true, force: true })
        }
      }
      if (record.project === undefined) await writeJson(recordPath, { ...record, project: owner })
      return {
        work: await registerExport(id, record, owner),
        ...(subtitleMode === undefined ? {} : { subtitleMode }),
      }
    }, { waitMs: 120_000 })
  } finally {
    activeExportJobs.delete(jobKey)
  }
}

function resolveProjectAcrossAuthorizedWorkspaces(
  projectId: string,
  explicitWorkspaceId: string | undefined,
  bridge: VideoProjectHostBridge | undefined,
): { readonly workspaceId: string; readonly workspaceTitle?: string; readonly path: string } {
  if (explicitWorkspaceId !== undefined) {
    const workspaces = bridge?.listWorkspaces?.()
    if (workspaces !== undefined && !workspaces.some(w => w.id === explicitWorkspaceId)) {
      throw new MediaError('workspace-mismatch', 'Project workspace is not authorized')
    }
    const path = projectFilePath(explicitWorkspaceId, projectId)
    const workspaceTitle = workspaces?.find(w => w.id === explicitWorkspaceId)?.title
    return {
      workspaceId: explicitWorkspaceId,
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      path,
    }
  }
  const workspaces = bridge?.listWorkspaces?.() ?? []
  for (const workspace of workspaces) {
    const candidate = projectFilePath(workspace.id, projectId)
    if (existsSync(candidate)) {
      return { workspaceId: workspace.id, workspaceTitle: workspace.title, path: candidate }
    }
  }
  throw new MediaError('project-missing', 'Video project is unavailable in authorized workspaces')
}

/** Run a video project operation after the Session Controller checks workspace membership.
 * @param request - operation and authorized workspace/session context.
 * @param config - the local media runtime and clip-count limit.
 * @param signal - caller lifetime.
 * @param bridge - optional Host callbacks for workspaces, backing sessions, and approvals.
 * @returns saved history, draft, preview, or committed export.
 */
export async function runVideoProject(
  request: SessionVideoProjectRequest,
  config: ProjectConfig,
  signal: AbortSignal,
  bridge?: VideoProjectHostBridge,
): Promise<SessionVideoProjectResult> {
  const command = op.safeParse(request.operation)
  if (!command.success) throw new MediaError('project-invalid', 'Invalid video project operation')
  const operation = command.data

  if (operation.kind === 'recipeOptions') return await recipeOptions()

  if (operation.kind === 'listAll') {
    const workspaces = bridge?.listWorkspaces?.() ?? []
    const all: VideoProject[] = []
    for (const workspace of workspaces) {
      const directory = join(resolveMediaHome(), 'projects', sha256Bytes(Buffer.from(workspace.id)))
      const listed = await listProjects(directory, {
        ...(operation.includeArchived === undefined ? {} : { includeArchived: operation.includeArchived }),
        workspaceId: workspace.id,
        workspaceTitle: workspace.title,
        ...(bridge === undefined ? {} : { bridge }),
      })
      all.push(...listed)
    }
    return { kind: 'listAll', projects: all }
  }

  if (operation.kind === 'list') {
    if (request.workspaceId === undefined) return { kind: 'list', projects: [] }
    const directory = join(resolveMediaHome(), 'projects', sha256Bytes(Buffer.from(request.workspaceId)))
    const workspaceTitle = bridge?.listWorkspaces?.().find(w => w.id === request.workspaceId)?.title
    return {
      kind: 'list',
      projects: await listProjects(directory, {
        ...(operation.includeArchived === undefined ? {} : { includeArchived: operation.includeArchived }),
        workspaceId: request.workspaceId,
        ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
        ...(bridge === undefined ? {} : { bridge }),
      }),
    }
  }

  if (operation.kind === 'preview') {
    if (request.workspaceId !== undefined) {
      const workspaces = bridge?.listWorkspaces?.()
      if (workspaces !== undefined && !workspaces.some(w => w.id === request.workspaceId)) {
        throw new MediaError('workspace-mismatch', 'Workspace is not authorized for preview')
      }
      return await previewChunk(operation, request.workspaceId, signal)
    }
    if (operation.projectId !== undefined) {
      const resolved = resolveProjectAcrossAuthorizedWorkspaces(operation.projectId, undefined, bridge)
      return await previewChunk(operation, resolved.workspaceId, signal)
    }
    throw new MediaError('preview-unavailable', 'MP4 preview requires an authorized workspace')
  }

  if (operation.kind === 'readAudio') {
    if (request.workspaceId !== undefined) {
      const workspaces = bridge?.listWorkspaces?.()
      if (workspaces !== undefined && !workspaces.some(w => w.id === request.workspaceId)) {
        throw new MediaError('workspace-mismatch', 'Workspace is not authorized for audio playback')
      }
      return await readAudioChunk(operation, request.workspaceId, signal)
    }
    if (operation.projectId !== undefined) {
      const resolved = resolveProjectAcrossAuthorizedWorkspaces(operation.projectId, undefined, bridge)
      return await readAudioChunk(operation, resolved.workspaceId, signal)
    }
    throw new MediaError('preview-unavailable', 'Audio playback requires an authorized workspace')
  }

  if (operation.kind === 'create' || (operation.kind === 'save' && operation.projectId === undefined)) {
    let targetWorkspaceId = request.workspaceId
    let targetWorkspaceTitle = targetWorkspaceId === undefined
      ? undefined
      : bridge?.listWorkspaces?.().find(w => w.id === targetWorkspaceId)?.title
    if (targetWorkspaceId === undefined) {
      if (bridge?.ensureDefaultWorkspace === undefined) {
        throw new MediaError('workspace-mismatch', 'An active or default workspace is required to create a video project')
      }
      const createdWorkspace = await bridge.ensureDefaultWorkspace()
      targetWorkspaceId = createdWorkspace.id
      targetWorkspaceTitle = createdWorkspace.title
    }
    const directory = join(resolveMediaHome(), 'projects', sha256Bytes(Buffer.from(targetWorkspaceId)))
    const project = operation.kind === 'create'
      ? await createOrReuseProject(directory, targetWorkspaceId, targetWorkspaceTitle, {
        createRequestId: operation.createRequestId,
        title: operation.title,
        ...(operation.script === undefined ? {} : { script: operation.script }),
        ...(operation.targetDurationSeconds === undefined ? {} : { targetDurationSeconds: operation.targetDurationSeconds }),
        shots: operation.shots ?? [],
        ...(operation.tracks === undefined ? {} : { tracks: operation.tracks }),
        ...(operation.recipe === undefined ? {} : { recipe: operation.recipe }),
        ...(operation.source === undefined ? {} : { source: operation.source }),
      }, config.maxClipCount, bridge, signal)
      : await saveProject(join(directory, 'new.json'), '', targetWorkspaceId, targetWorkspaceTitle, operation, config.maxClipCount, bridge, signal)
    return operation.kind === 'create' ? { kind: 'create', project } : { kind: 'save', project }
  }

  if (operation.projectId === undefined) throw new MediaError('project-invalid', 'Project identifier is required')
  const projectId = operation.projectId
  const resolved = resolveProjectAcrossAuthorizedWorkspaces(projectId, request.workspaceId, bridge)

  if (operation.kind === 'get') {
    const project = await readJson(resolved.path, projectSchema)
    if (project === undefined) throw new MediaError('project-missing', 'Video project is unavailable')
    const works = await listWorks({ workspaceId: resolved.workspaceId })
    return {
      kind: 'get',
      project: await publicProject(project, {
        workspaceId: resolved.workspaceId,
        ...(resolved.workspaceTitle === undefined ? {} : { workspaceTitle: resolved.workspaceTitle }),
        ...(bridge === undefined ? {} : { bridge }),
        works,
      }),
    }
  }

  if (operation.kind === 'openSource') {
    const project = await readJson(resolved.path, projectSchema)
    if (project === undefined) throw new MediaError('project-missing', 'Video project is unavailable')
    const sourceSessionId = project.source?.sessionId
    if (sourceSessionId === undefined) {
      throw new MediaError('source-unavailable', 'This project has no linked source conversation')
    }
    if (bridge?.isSourceAccessible !== undefined) {
      const ok = await bridge.isSourceAccessible(resolved.workspaceId, SessionId(sourceSessionId))
      if (!ok) throw new MediaError('source-unavailable', 'The source conversation is missing or outside authorized workspaces')
    }
    return { kind: 'openSource', sessionId: SessionId(sourceSessionId), workspaceId: resolved.workspaceId }
  }

  if (operation.kind === 'save') {
    return {
      kind: 'save',
      project: await saveProject(
        resolved.path,
        projectId,
        resolved.workspaceId,
        resolved.workspaceTitle,
        operation,
        config.maxClipCount,
        bridge,
        signal,
      ),
    }
  }

  if (operation.kind === 'saveDraft') {
    return {
      kind: 'saveDraft',
      project: await saveProjectDraft(
        resolved.path,
        resolved.workspaceId,
        resolved.workspaceTitle,
        operation,
        config.maxClipCount,
        bridge,
        signal,
      ),
    }
  }

  if (operation.kind === 'discardDraft') {
    return {
      kind: 'discardDraft',
      project: await discardProjectDraft(
        resolved.path,
        resolved.workspaceId,
        resolved.workspaceTitle,
        bridge,
        signal,
      ),
    }
  }

  if (operation.kind === 'archive') {
    return {
      kind: 'archive',
      project: await archiveProject(
        resolved.path,
        resolved.workspaceId,
        resolved.workspaceTitle,
        operation.archived,
        bridge,
        signal,
      ),
    }
  }

  if (operation.kind === 'duplicate') {
    const project = await duplicateProject(
      dirname(resolved.path),
      resolved.path,
      resolved.workspaceId,
      resolved.workspaceTitle,
      operation,
      config.maxClipCount,
      bridge,
      signal,
    )
    return { kind: 'duplicate', project }
  }

  if (operation.kind === 'cancelPreview') {
    if (!existsSync(resolved.path)) throw new MediaError('project-missing', 'Video project is unavailable')
    const key = projectKey(resolved.workspaceId, projectId)
    const active = activePreviews.get(key)
    if (active !== undefined) {
      active.controller.abort()
      activePreviews.delete(key)
      return { kind: 'cancelPreview', cancelled: true }
    }
    return { kind: 'cancelPreview', cancelled: false }
  }

  if (operation.kind === 'releasePreview') {
    if (!existsSync(resolved.path)) throw new MediaError('project-missing', 'Video project is unavailable')
    releasePreviewLease(projectId, operation.version, resolved.workspaceId)
    return { kind: 'releasePreview', released: true }
  }

  if (operation.kind === 'renderPreview') {
    const rendered = await renderDraftPreview(resolved.path, resolved.workspaceId, operation, config, signal)
    acquirePreviewLease(operation.projectId, rendered.version, resolved.workspaceId)
    return rendered
  }

  if (operation.kind === 'recipePreview') {
    const project = await readJson(resolved.path, projectSchema)
    const selected = project?.revisions.find(row => row.revision === operation.revision)
    if (selected?.recipe === undefined) throw new MediaError('project-missing', 'Saved Shotcraft recipe is unavailable')
    const recipeData = selected.recipe
    await checkRecipePin(recipeData, selected.recipePin)
    const assets = new Map((await listWorks({ workspaceId: resolved.workspaceId })).map(row => [row.artifactId, row]))
    const images = await Promise.all(recipeImages(assets, recipeData).map(verifiedPath))
    const scratch = await mkdtemp(join(dirname(resolved.path), '.preview-'))
    try {
      const output = join(scratch, 'frame.png')
      await renderRecipe(recipeData, images, output, signal)
      return { kind: 'recipePreview', bytes: (await readFile(output)).toString('base64') }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  const stored = await readJson(resolved.path, projectSchema)
  const fallbackSession = request.sessionId
    ?? (stored?.backingSessionId !== undefined ? SessionId(stored.backingSessionId) : undefined)
    ?? SessionId(`video-proj-${operation.projectId}`)
  const exported = await exportProject(
    resolved.path,
    { workspaceId: resolved.workspaceId, sessionId: fallbackSession },
    operation.projectId,
    operation.revision,
    config,
    signal,
  )
  return {
    kind: 'export',
    work: exported.work,
    ...(exported.subtitleMode === undefined ? {} : { subtitleMode: exported.subtitleMode }),
  }
}

const generationRecordSchema = z.strictObject({
  requestId: z.string().min(1),
  createRequestId: z.string().min(1),
  projectId: uuid,
  shotId: z.string().min(1).optional(),
  mode: z.enum(['still', 'video', 'speech']),
  stage: z.enum([
    'proposed',
    'approved',
    'submitted',
    'running',
    'downloaded',
    'composed',
    'failed',
    'stopped',
    'pending-recovery',
  ]),
  label: z.string(),
  prompt: z.string(),
  model: z.string().optional(),
  provider: z.enum(['minimax', 'seedance']).optional(),
  seedanceBaseUrl: z.string().optional(),
  ratio: z.enum(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']).optional(),
  duration: z.number().optional(),
  resolution: z.string().optional(),
  imageIds: z.array(z.string()).optional(),
  imageMode: z.enum(['reference', 'first_last']).optional(),
  voiceId: z.string().optional(),
  promptHash: z.string(),
  inputHashes: z.array(z.string()),
  estimatedYuan: z.number(),
  providerTaskId: z.string().optional(),
  jobId: z.string().optional(),
  artifactId: z.string().optional(),
  durationSeconds: z.number().optional(),
  failure: z.string().optional(),
  createdAt: z.string(),
})

const generationsLedgerSchema = z.strictObject({
  version: z.literal(1),
  records: z.array(generationRecordSchema),
})

/**
 * Resolve workspace, project file path, and optional verified backing session for a project.
 * @param projectId - target project UUID.
 * @param explicitWorkspaceId - optional workspace scope from caller.
 * @param bridge - optional Host callbacks listing authorized workspaces.
 * @returns resolved workspace, file path, public project view, and backing session id.
 */
export async function resolveProjectLocation(
  projectId: string,
  explicitWorkspaceId: string | undefined,
  bridge: VideoProjectHostBridge | undefined,
): Promise<{
  readonly workspaceId: string
  readonly path: string
  readonly project: VideoProject
  readonly backingSessionId?: SessionId
}> {
  if (!uuid.safeParse(projectId).success) {
    throw new MediaError('project-missing', 'Video project is unavailable')
  }
  const resolved = resolveProjectAcrossAuthorizedWorkspaces(projectId, explicitWorkspaceId, bridge)
  const stored = await readJson(resolved.path, projectSchema)
  if (stored === undefined) throw new MediaError('project-missing', 'Video project is unavailable')
  const works = await listWorks({ workspaceId: resolved.workspaceId })
  const pub = await publicProject(stored, {
    workspaceId: resolved.workspaceId,
    ...(resolved.workspaceTitle === undefined ? {} : { workspaceTitle: resolved.workspaceTitle }),
    ...(bridge === undefined ? {} : { bridge }),
    works,
  })
  return {
    workspaceId: resolved.workspaceId,
    path: resolved.path,
    project: pub,
    ...(pub.backingSessionId === undefined ? {} : { backingSessionId: pub.backingSessionId }),
  }
}

function generationsLedgerPath(workspaceId: string, projectId: string): string {
  return join(resolveMediaHome(), 'projects', sha256Bytes(Buffer.from(workspaceId)), `${projectId}.generations.json`)
}

/**
 * Read persisted shot and narration generation records for a project.
 * @param workspaceId - owning workspace id.
 * @param projectId - target project id.
 * @returns ordered generation records, newest first.
 */
export async function readProjectGenerations(
  workspaceId: string,
  projectId: string,
): Promise<readonly VideoProjectGenerationRecord[]> {
  const path = generationsLedgerPath(workspaceId, projectId)
  const stored = await readJson(path, generationsLedgerSchema).catch(() => undefined)
  return (stored?.records ?? []) as readonly VideoProjectGenerationRecord[]
}

/**
 * Persist or update one project generation record atomically.
 * @param workspaceId - owning workspace id.
 * @param projectId - target project id.
 * @param record - generation record to insert or update by `requestId`.
 * @returns updated ordered list of records.
 */
export async function upsertProjectGeneration(
  workspaceId: string,
  projectId: string,
  record: VideoProjectGenerationRecord,
): Promise<readonly VideoProjectGenerationRecord[]> {
  const path = generationsLedgerPath(workspaceId, projectId)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  return await withFileLock(path, async () => {
    const existing = await readJson(path, generationsLedgerSchema).catch(() => undefined)
    const filtered = (existing?.records ?? []).filter(row => row.requestId !== record.requestId)
    const next = [generationRecordSchema.parse(record), ...filtered]
    await writeJson(path, { version: 1 as const, records: next })
    return next as readonly VideoProjectGenerationRecord[]
  })
}
