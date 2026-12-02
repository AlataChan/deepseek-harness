/** Project revisions survive reopens and reject concurrent overwrites. */

import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionVideoProjectRequest } from '@deepseek-ai/dsh-api-session-controller'
import { MediaArtifactId, MediaRequestId } from '../src/ids.ts'
import { listWorks, upsertWork } from '../src/catalogue.ts'
import { DesktopMedia, type DesktopMediaConfig } from '../src/service.ts'
import { acquirePreviewLease, releasePreviewLease, storePreviewCache } from '../src/project-render.ts'
import {
  isDedicatedProjectSession,
  isProjectReferencedSession,
  runVideoProject,
  type VideoProjectHostBridge,
} from '../src/video-projects.ts'
import { artifactFilePath } from '../src/admission.ts'

const execFileAsync = promisify(execFile)

let root: string
const sessionId = SessionId('session-one')
const signal = new AbortController().signal
const config = { maxClipCount: 4 }
const mediaConfig: DesktopMediaConfig = {
  mediaRuntimePath: '',
  maxPaidCallsPerSession: 8,
  maxEstimatedSpendYuan: 40,
  maxClipCount: 4,
  maxClipDurationSeconds: 15,
  maxFileBytes: 20 * 1024 * 1024,
  pollIntervalMs: 1,
  pollTimeoutMs: 50,
  videoModel: 'MiniMax-H3-Max',
  ttsModel: 'speech-2.8-hd',
  defaultDurationSeconds: 5,
  defaultResolution: '768P',
  defaultRatio: '16:9',
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'desktop-video-projects-'))
  vi.stubEnv('DSH_HOME', root)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { force: true, recursive: true })
})

function openProject(
  workspaceId: string,
  operation: SessionVideoProjectRequest['operation'],
  session = sessionId,
) {
  return runVideoProject({ workspaceId, sessionId: session, operation }, config, signal)
}

async function addClip(workspaceId: string, id: string) {
  await upsertWork({
    artifactId: MediaArtifactId(id),
    requestId: MediaRequestId('r_' + id),
    sessionId,
    workspaceId,
    kind: 'import',
    name: id + '.mp4',
    file: 'source.mp4',
    digest: 'digest',
    createdAt: '2026-11-23T00:00:00.000Z',
  })
}

describe('video projects', () => {
  it('reads bounded preview chunks only in the owning workspace and rejects changed files', async () => {
    await addClip('a', 'a_preview')
    const path = artifactFilePath('a_preview', 'source.mp4')
    await mkdir(join(path, '..'), { recursive: true })
    const firstBytes = Buffer.alloc(4 * 1024 * 1024, 42)
    await writeFile(path, Buffer.concat([firstBytes, Buffer.from('end')]))
    const operation = { kind: 'preview', artifactId: 'a_preview', offset: 0 } as const
    await expect(openProject('b', operation)).rejects.toMatchObject({ code: 'preview-unavailable' })
    const first = await openProject('a', operation)
    if (first.kind !== 'preview') throw new Error('Expected a preview')
    expect(Buffer.from(first.bytes, 'base64').equals(firstBytes)).toBe(true)
    expect(first.size).toBe(firstBytes.length + 3)
    const next = { ...operation, offset: firstBytes.length, version: first.version }
    await expect(openProject('a', { ...operation, offset: next.offset })).rejects.toMatchObject({ code: 'preview-unavailable' })
    await expect(openProject('a', next)).resolves.toMatchObject({ kind: 'preview', bytes: 'ZW5k' })
    await appendFile(path, 'changed')
    await expect(openProject('a', next)).rejects.toMatchObject({ code: 'preview-unavailable' })
    await rm(path)
    const external = join(root, 'outside.mp4')
    await writeFile(external, 'outside')
    await symlink(external, path, 'file')
    await expect(openProject('a', operation)).rejects.toMatchObject({ code: 'preview-unavailable' })
  })

  it('reopens immutable revisions from another workspace session and keeps stable shot IDs', async () => {
    await Promise.all([addClip('a', 'a_first'), addClip('a', 'a_second')])
    expect(await listWorks({ workspaceId: 'a' })).toHaveLength(2)
    const result = await openProject('a', {
      kind: 'save', expectedRevision: 0, title: 'Whale', shots: [{ artifactId: 'a_first' }, { artifactId: 'a_second' }],
    })
    if (result.kind !== 'save') throw new Error('Expected a saved project')
    const projectId = result.project.projectId
    const first = result.project.revisions[0]
    if (first === undefined) throw new Error('Expected a project revision')
    const otherSession = SessionId('session-two')
    const reversed = [...first.shots].reverse()
    const revised = await openProject('a', {
      kind: 'save', projectId, expectedRevision: 1, title: 'Whale cut', shots: reversed,
    }, otherSession)
    expect(revised).toMatchObject({
      kind: 'save', project: { projectId, revisions: [{ revision: 2, shots: reversed }, first] },
    })
    const reopened = await openProject('a', { kind: 'list' }, otherSession)
    expect(reopened).toMatchObject({ kind: 'list', projects: [{ projectId }] })
    expect(await openProject('b', { kind: 'list' }, otherSession)).toEqual({ kind: 'list', projects: [] })
    await expect(openProject('b', { kind: 'export', projectId, revision: 1 })).rejects.toMatchObject({ code: 'project-missing' })
    await expect(openProject('b', {
      kind: 'save', expectedRevision: 0, title: 'Another workspace', shots: [{ artifactId: 'a_first' }],
    })).rejects.toMatchObject({ code: 'artifact-missing' })
  })

  it('rejects one of two simultaneous edits to the same revision', async () => {
    const result = await openProject('a', { kind: 'save', expectedRevision: 0, title: 'Whale', shots: [] })
    if (result.kind !== 'save') throw new Error('Expected a saved project')
    const projectId = result.project.projectId
    const edit = (title: string) => openProject('a', { kind: 'save', projectId, expectedRevision: 1, title, shots: [] })
    const results = await Promise.allSettled([edit('First'), edit('Second')])
    expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(row => row.status === 'rejected')).toMatchObject({ reason: { code: 'project-conflict' } })
  })

  it('creates home project without active workspace via app-managed default workspace, retries createRequestId idempotently, and hides backing session', async () => {
    const ensuredSessions: Array<{ workspaceId: string; sessionId: SessionId }> = []
    let defaultWs: { id: string; title: string; path: string } | undefined
    const bridge: VideoProjectHostBridge = {
      listWorkspaces: () => (defaultWs === undefined ? [] : [{ ...defaultWs, sessionIds: ensuredSessions.map(s => s.sessionId) }]),
      ensureDefaultWorkspace: async () => {
        defaultWs ??= { id: 'ws-default-video', title: '视频创作工作区', path: join(root, 'default-workspace') }
        return defaultWs
      },
      ensureBackingSession: async (workspaceId, sessionId) => {
        ensuredSessions.push({ workspaceId, sessionId })
      },
    }

    const first = await runVideoProject({
      operation: {
        kind: 'create',
        createRequestId: 'req-home-1',
        title: 'Home Story',
        shots: [],
        source: { copy: '开场旁白', shots: [{ label: '开场镜头', durationSeconds: 3 }] },
      },
    }, config, signal, bridge)
    if (first.kind !== 'create') throw new Error('Expected create')
    expect(first.project.workspaceId).toBe('ws-default-video')
    expect(first.project.sessionStatus).toBe('dedicated')
    expect(first.project.backingSessionId).toBe(`video-proj-${first.project.projectId}`)
    expect(isDedicatedProjectSession(first.project.backingSessionId!)).toBe(true)
    expect(await isProjectReferencedSession(first.project.backingSessionId!)).toBe(true)
    expect(ensuredSessions).toHaveLength(1)

    // Retry with same createRequestId reuses project and backing session idempotently
    const retried = await runVideoProject({
      operation: { kind: 'create', createRequestId: 'req-home-1', title: 'Home Story Retry', shots: [] },
    }, config, signal, bridge)
    if (retried.kind !== 'create') throw new Error('Expected create retry')
    expect(retried.project.projectId).toBe(first.project.projectId)
    expect(retried.project.backingSessionId).toBe(first.project.backingSessionId)
    expect(ensuredSessions).toHaveLength(1)

    // Archiving retains backing session and project remains queryable when requested
    const archived = await runVideoProject({
      operation: { kind: 'archive', projectId: first.project.projectId, archived: true },
    }, config, signal, bridge)
    expect(archived).toMatchObject({ kind: 'archive', project: { archived: true, backingSessionId: first.project.backingSessionId } })
    expect(await isProjectReferencedSession(first.project.backingSessionId!)).toBe(true)
    const activeOnly = await runVideoProject({ operation: { kind: 'listAll' } }, config, signal, bridge)
    expect(activeOnly).toMatchObject({ kind: 'listAll', projects: [] })
    const allProjects = await runVideoProject({ operation: { kind: 'listAll', includeArchived: true } }, config, signal, bridge)
    expect(allProjects).toMatchObject({ kind: 'listAll', projects: [{ projectId: first.project.projectId, archived: true }] })
  })

  it('supports legacy projects, explicit duplicate, draft autosave, conflict retention, and authorized source checks', async () => {
    await addClip('ws-legacy', 'a_leg1')
    const legacySession = SessionId('s-legacy-chat')
    await upsertWork({
      artifactId: MediaArtifactId('a_leg2'),
      requestId: MediaRequestId('r_leg2'),
      sessionId: legacySession,
      workspaceId: 'ws-legacy',
      kind: 'import',
      name: 'leg2.mp4',
      file: 'source.mp4',
      digest: 'd2',
      createdAt: '2026-11-23T00:00:00.000Z',
    })
    const bridge: VideoProjectHostBridge = {
      listWorkspaces: () => [
        { id: 'ws-legacy', title: 'Legacy', path: join(root, 'ws-legacy'), sessionIds: [legacySession] },
        { id: 'ws-other', title: 'Other', path: join(root, 'ws-other'), sessionIds: [SessionId('s-foreign')] },
      ],
      isSourceAccessible: async (wsId, sid) => wsId === 'ws-legacy' && sid === legacySession,
    }
    const created = await runVideoProject({
      workspaceId: 'ws-legacy',
      operation: {
        kind: 'save',
        expectedRevision: 0,
        title: 'Legacy',
        shots: [{ artifactId: 'a_leg2', framing: { landscape: { focalX: 0.25, focalY: 0.5, zoom: 1.5 }, portrait: { focalX: 0.8, focalY: 0.2, zoom: 2 } } }],
        source: { sessionId: legacySession, copy: '原始文案' },
      },
    }, config, signal, bridge)
    if (created.kind !== 'save') throw new Error('Expected save')
    const pid = created.project.projectId

    // Source accessible in owning workspace, rejected if moved/foreign
    await expect(runVideoProject({
      operation: { kind: 'openSource', projectId: pid },
    }, config, signal, bridge)).resolves.toMatchObject({
      kind: 'openSource',
      sessionId: legacySession,
      workspaceId: 'ws-legacy',
    })

    // Autosaved draft + conflict when underlying revision advances
    const drafted = await runVideoProject({
      operation: {
        kind: 'saveDraft',
        projectId: pid,
        baseRevision: 1,
        title: 'Local Draft Title',
        shots: created.project.revisions[0]!.shots,
        selectedShotId: created.project.revisions[0]!.shots[0]!.shotId,
        previewPositionSeconds: 1.5,
      },
    }, config, signal, bridge)
    expect(drafted).toMatchObject({
      kind: 'saveDraft',
      project: { draft: { title: 'Local Draft Title', baseRevision: 1, previewPositionSeconds: 1.5 } },
    })
    expect(drafted.kind === 'saveDraft' ? drafted.project.draftConflict : undefined).toBeUndefined()
    // External save advances revision to 2 while draft still targets baseRevision 1
    await runVideoProject({
      workspaceId: 'ws-legacy',
      operation: {
        kind: 'save',
        projectId: pid,
        expectedRevision: 1,
        title: 'Rev 2',
        shots: created.project.revisions[0]!.shots,
      },
    }, config, signal, bridge)
    const reopened = await runVideoProject({ operation: { kind: 'get', projectId: pid } }, config, signal, bridge)
    expect(reopened).toMatchObject({
      kind: 'get',
      project: {
        draftConflict: true,
        draft: { title: 'Local Draft Title', baseRevision: 1 },
        revisions: [{ revision: 2, title: 'Rev 2' }, { revision: 1, title: 'Legacy' }],
      },
    })
    // Save as copy from draft creates a dedicated-session duplicate in same workspace
    const copied = await runVideoProject({
      workspaceId: 'ws-legacy',
      operation: { kind: 'duplicate', projectId: pid, createRequestId: 'dup-1', fromDraft: true },
    }, config, signal, bridge)
    expect(copied).toMatchObject({
      kind: 'duplicate',
      project: {
        workspaceId: 'ws-legacy',
        sessionStatus: 'dedicated',
        revisions: [{ title: 'Local Draft Title (Copy)' }],
      },
    })
    const discarded = await runVideoProject({ operation: { kind: 'discardDraft', projectId: pid } }, config, signal, bridge)
    expect(discarded.kind).toBe('discardDraft')
    if (discarded.kind === 'discardDraft') expect(discarded.project.draft).toBeUndefined()

    // Missing source keeps project editable while list/listAll/get redact source payload and openSource fails closed
    const hiddenSourceBridge: VideoProjectHostBridge = {
      ...bridge,
      isSourceAccessible: async () => false,
    }
    const deniedGet = await runVideoProject({ operation: { kind: 'get', projectId: pid } }, config, signal, hiddenSourceBridge)
    expect(deniedGet).toMatchObject({ kind: 'get', project: { projectId: pid, sourceAccessible: false } })
    if (deniedGet.kind === 'get') expect(deniedGet.project.source).toBeUndefined()
    const deniedList = await runVideoProject({ workspaceId: 'ws-legacy', operation: { kind: 'list' } }, config, signal, hiddenSourceBridge)
    expect(deniedList.kind).toBe('list')
    if (deniedList.kind === 'list') {
      const deniedEntry = deniedList.projects.find(item => item.projectId === pid)
      expect(deniedEntry?.sourceAccessible).toBe(false)
      expect(deniedEntry?.source).toBeUndefined()
      expect(deniedList.projects.every(item => item.source === undefined)).toBe(true)
    }
    await expect(runVideoProject({
      operation: { kind: 'openSource', projectId: pid },
    }, config, signal, hiddenSourceBridge)).rejects.toMatchObject({ code: 'source-unavailable' })
    await expect(runVideoProject({
      workspaceId: 'ws-legacy',
      operation: { kind: 'save', projectId: pid, expectedRevision: 2, title: 'Still Editable', shots: created.project.revisions[0]!.shots },
    }, config, signal, hiddenSourceBridge)).resolves.toMatchObject({ kind: 'save', project: { sourceAccessible: false } })
    // Local inline topic copy (no sessionId) stays visible without session authorization
    const inlineTopic = await runVideoProject({
      workspaceId: 'ws-legacy',
      operation: { kind: 'create', createRequestId: 'inline-topic-1', title: 'Inline Topic', shots: [], source: { copy: '纯本地主题文案' } },
    }, config, signal, hiddenSourceBridge)
    expect(inlineTopic).toMatchObject({ kind: 'create', project: { source: { copy: '纯本地主题文案' } } })
    if (inlineTopic.kind === 'create') expect(inlineTopic.project.sourceAccessible).toBeUndefined()
  })

  it('scopes cancelPreview and releasePreview to validated workspace and project', async () => {
    const bridge: VideoProjectHostBridge = {
      listWorkspaces: () => [
        { id: 'ws-a', title: 'A', path: join(root, 'ws-a'), sessionIds: [] },
        { id: 'ws-b', title: 'B', path: join(root, 'ws-b'), sessionIds: [] },
      ],
    }
    const projA = await runVideoProject({
      workspaceId: 'ws-a',
      operation: { kind: 'save', expectedRevision: 0, title: 'Proj A', shots: [] },
    }, config, signal, bridge)
    if (projA.kind !== 'save') throw new Error('Expected projA')
    const pid = projA.project.projectId
    const ver = 'a'.repeat(64)
    const cacheDir = join(root, 'preview-isolation')
    const src = join(root, 'iso.mp4')
    await writeFile(src, Buffer.alloc(600, 3))
    const stored = await storePreviewCache({
      workspaceId: 'ws-a',
      projectId: pid,
      cacheDir,
      key: ver,
      sourcePath: src,
      subtitleMode: 'external-srt',
      durationSeconds: 1,
      maxBytes: 700,
      maxAgeMs: 60_000,
    })
    acquirePreviewLease(pid, stored.version, 'ws-a')
    await expect(runVideoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'cancelPreview', projectId: pid },
    }, config, signal, bridge)).rejects.toMatchObject({ code: 'project-missing' })
    await expect(runVideoProject({
      workspaceId: 'ws-unauth',
      operation: { kind: 'releasePreview', projectId: pid, version: stored.version },
    }, config, signal, bridge)).rejects.toMatchObject({ code: 'workspace-mismatch' })
    await expect(runVideoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'releasePreview', projectId: pid, version: stored.version },
    }, config, signal, bridge)).rejects.toMatchObject({ code: 'project-missing' })
    // Evicting in ws-a while ws-a lease is untouched preserves the cached preview MP4
    const src2 = join(root, 'iso2.mp4')
    await writeFile(src2, Buffer.alloc(600, 4))
    await storePreviewCache({
      workspaceId: 'ws-a',
      projectId: pid,
      cacheDir,
      key: 'b'.repeat(64),
      sourcePath: src2,
      subtitleMode: 'external-srt',
      durationSeconds: 1,
      maxBytes: 700,
      maxAgeMs: 60_000,
    })
    expect(existsSync(stored.path)).toBe(true)
    await expect(runVideoProject({
      workspaceId: 'ws-a',
      operation: { kind: 'releasePreview', projectId: pid, version: stored.version },
    }, config, signal, bridge)).resolves.toMatchObject({ kind: 'releasePreview', released: true })
  })

  it('evicts unleased preview cache entries while preserving active playback leases', async () => {
    const cacheDir = join(root, 'preview-cache')
    const srcA = join(root, 'a.mp4')
    const srcB = join(root, 'b.mp4')
    await writeFile(srcA, Buffer.alloc(600, 1))
    await writeFile(srcB, Buffer.alloc(600, 2))
    const storedA = await storePreviewCache({
      projectId: 'p1',
      cacheDir,
      key: 'k'.repeat(64),
      sourcePath: srcA,
      subtitleMode: 'external-srt',
      durationSeconds: 1,
      maxBytes: 800,
      maxEntries: 5,
      maxAgeMs: 60_000,
    })
    acquirePreviewLease('p1', storedA.version)
    await storePreviewCache({
      projectId: 'p1',
      cacheDir,
      key: 'm'.repeat(64),
      sourcePath: srcB,
      subtitleMode: 'external-srt',
      durationSeconds: 1,
      maxBytes: 800,
      maxEntries: 5,
      maxAgeMs: 60_000,
    })
    // Leased entry remains on disk despite total exceeding 800 bytes
    expect(existsSync(storedA.path)).toBe(true)
    releasePreviewLease('p1', storedA.version)
  })

  it('enforces workbenchEnabled: false on mutating/install operations while keeping read/preview working', async () => {
    const ctx = new Context()
    const disabledConfig: DesktopMediaConfig = {
      maxPaidCallsPerSession: 8,
      maxEstimatedSpendYuan: 40,
      maxClipCount: 4,
      workbenchEnabled: false,
      maxClipDurationSeconds: 15,
      maxFileBytes: 1024 * 1024,
      pollIntervalMs: 1000,
      pollTimeoutMs: 5000,
      videoModel: 'MiniMax-H3',
      ttsModel: 'speech-2.8-hd',
      defaultDurationSeconds: 5,
      defaultResolution: '768P',
      defaultRatio: '16:9',
    }
    const media = new DesktopMedia(ctx, disabledConfig)
    await expect(media.videoProject({
      operation: { kind: 'create', createRequestId: 'dis-1', title: 'No', shots: [] },
    }, signal)).rejects.toMatchObject({ code: 'workbench-disabled' })
    await expect(media.videoProject({
      operation: { kind: 'runtimeInstall' },
    }, signal)).rejects.toMatchObject({ code: 'workbench-disabled' })
    await expect(media.videoProject({
      workspaceId: 'any',
      operation: { kind: 'list' },
    }, signal)).resolves.toEqual({ kind: 'list', projects: [] })
  })

  it('renders low-res aspect-cropped draft preview and supports cancel when /opt/homebrew/bin/ffmpeg is available', async () => {
    const brewFfmpeg = '/opt/homebrew/bin/ffmpeg'
    const brewFfprobe = '/opt/homebrew/bin/ffprobe'
    if (!existsSync(brewFfmpeg) || !existsSync(brewFfprobe)) return

    // Create a real tiny still PNG using ffmpeg lavfi so crop + scale + fps=30 + external SRT are exercised on the real binary.
    const pngPath = artifactFilePath('a_realpng', 'frame.png')
    await mkdir(join(pngPath, '..'), { recursive: true })
    await execFileAsync(brewFfmpeg, [
      '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1', '-frames:v', '1', '-update', '1', pngPath,
    ])
    const srtPath = artifactFilePath('a_realsrt', 'captions.srt')
    await mkdir(join(srtPath, '..'), { recursive: true })
    await writeFile(srtPath, '1\n00:00:00,000 --> 00:00:00,800\n测试字幕\n', 'utf8')
    const { createHash } = await import('node:crypto')
    const { readFile } = await import('node:fs/promises')
    const pngDigest = createHash('sha256').update(await readFile(pngPath)).digest('hex')
    const srtDigest = createHash('sha256').update(await readFile(srtPath)).digest('hex')
    await upsertWork({
      artifactId: MediaArtifactId('a_realpng'),
      requestId: MediaRequestId('r_realpng'),
      sessionId,
      workspaceId: 'ws-real',
      kind: 'import',
      name: 'frame.png',
      file: 'frame.png',
      digest: pngDigest,
      createdAt: '2026-11-23T00:00:00.000Z',
    })
    await upsertWork({
      artifactId: MediaArtifactId('a_realsrt'),
      requestId: MediaRequestId('r_realsrt'),
      sessionId,
      workspaceId: 'ws-real',
      kind: 'import',
      name: 'captions.srt',
      file: 'captions.srt',
      digest: srtDigest,
      createdAt: '2026-11-23T00:00:00.000Z',
    })
    const realConfig = { ...config, mediaRuntimePath: '/opt/homebrew' }
    const saved = await runVideoProject({
      workspaceId: 'ws-real',
      sessionId,
      operation: {
        kind: 'save',
        expectedRevision: 0,
        title: 'Real FFmpeg Framing',
        shots: [{
          artifactId: 'a_realpng',
          durationSeconds: 1,
          framing: {
            landscape: { focalX: 0.2, focalY: 0.5, zoom: 1.5 },
            portrait: { focalX: 0.8, focalY: 0.2, zoom: 1.8 },
          },
        }],
        tracks: { layout: 'portrait', subtitlesId: 'a_realsrt' },
      },
    }, realConfig, signal)
    if (saved.kind !== 'save') throw new Error('Expected save')
    const preview = await runVideoProject({
      workspaceId: 'ws-real',
      sessionId,
      operation: {
        kind: 'renderPreview',
        projectId: saved.project.projectId,
        scope: 'full',
        title: 'Real FFmpeg Framing',
        shots: saved.project.revisions[0]!.shots,
        tracks: saved.project.revisions[0]!.tracks,
      },
    }, realConfig, signal)
    if (preview.kind !== 'renderPreview') throw new Error('Expected renderPreview')
    expect(preview.size).toBeGreaterThan(0)
    expect(['burn-in', 'external-srt']).toContain(preview.subtitleMode)
    const chunk = await runVideoProject({
      workspaceId: 'ws-real',
      sessionId,
      operation: { kind: 'preview', artifactId: preview.artifactId, projectId: saved.project.projectId, offset: 0 },
    }, realConfig, signal)
    expect(chunk).toMatchObject({ kind: 'preview', size: preview.size })
    // Different landscape aspect triggers distinct cropped preview
    const landscapePreview = await runVideoProject({
      workspaceId: 'ws-real',
      sessionId,
      operation: {
        kind: 'renderPreview',
        projectId: saved.project.projectId,
        scope: 'full',
        title: 'Real FFmpeg Framing',
        shots: saved.project.revisions[0]!.shots,
        tracks: { layout: 'landscape', subtitlesId: 'a_realsrt' },
      },
    }, realConfig, signal)
    if (landscapePreview.kind !== 'renderPreview') throw new Error('Expected landscape renderPreview')
    expect(landscapePreview.artifactId).not.toBe(preview.artifactId)
    expect(await runVideoProject({
      workspaceId: 'ws-real',
      operation: { kind: 'cancelPreview', projectId: saved.project.projectId },
    }, realConfig, signal)).toMatchObject({ kind: 'cancelPreview', cancelled: false })

    // Replacing FFmpeg binary at the exact same mediaRuntimePath busts preview/render cache identity
    const runtimeHome = join(root, 'same-runtime-home')
    const binDir = join(runtimeHome, 'bin')
    await mkdir(binDir, { recursive: true })
    const { chmod } = await import('node:fs/promises')
    const wrapperFfmpeg = join(binDir, 'ffmpeg')
    const wrapperFfprobe = join(binDir, 'ffprobe')
    await writeFile(wrapperFfmpeg, `#!/bin/sh\n# build-one\nexec ${brewFfmpeg} "$@"\n`)
    await writeFile(wrapperFfprobe, `#!/bin/sh\n# build-one\nexec ${brewFfprobe} "$@"\n`)
    await chmod(wrapperFfmpeg, 0o755)
    await chmod(wrapperFfprobe, 0o755)
    const wrappedConfig = { ...config, mediaRuntimePath: runtimeHome }
    const renderOne = await runVideoProject({
      workspaceId: 'ws-real',
      sessionId,
      operation: {
        kind: 'renderPreview',
        projectId: saved.project.projectId,
        scope: 'full',
        title: 'Real FFmpeg Framing',
        shots: saved.project.revisions[0]!.shots,
        tracks: { layout: 'landscape' },
      },
    }, wrappedConfig, signal)
    if (renderOne.kind !== 'renderPreview') throw new Error('Expected renderOne')
    await writeFile(wrapperFfmpeg, `#!/bin/sh\n# build-two-updated\nexec ${brewFfmpeg} "$@"\n`)
    await chmod(wrapperFfmpeg, 0o755)
    const renderTwo = await runVideoProject({
      workspaceId: 'ws-real',
      sessionId,
      operation: {
        kind: 'renderPreview',
        projectId: saved.project.projectId,
        scope: 'full',
        title: 'Real FFmpeg Framing',
        shots: saved.project.revisions[0]!.shots,
        tracks: { layout: 'landscape' },
      },
    }, wrappedConfig, signal)
    if (renderTwo.kind !== 'renderPreview') throw new Error('Expected renderTwo')
    expect(renderTwo.cached).toBe(false)
    expect(renderTwo.artifactId).not.toBe(renderOne.artifactId)
  }, 20_000)

  it('rejects render/export on missing-asset placeholder shots, streams authorized audio chunks, and runs hash-bound generation approval/cancel/recovery', async () => {
    const { DesktopMedia } = await import('../src/service.ts')
    const { Context } = await import('@deepseek-ai/cordis')
    const { MediaArtifactId, MediaRequestId } = await import('../src/ids.ts')
    const { randomUUID } = await import('node:crypto')
    const { sha256File } = await import('../src/hash.ts')
    const missingShotId = randomUUID()
    const audioPath = artifactFilePath('a_aud1', 'voice.mp3')
    await mkdir(join(audioPath, '..'), { recursive: true })
    await writeFile(audioPath, Buffer.from('ID3-mock-mp3-audio-payload'))
    await upsertWork({
      artifactId: MediaArtifactId('a_aud1'),
      requestId: MediaRequestId('r_aud1'),
      sessionId,
      workspaceId: 'ws-b',
      kind: 'speech',
      name: 'voice.mp3',
      file: 'voice.mp3',
      digest: await sha256File(audioPath),
      durationSeconds: 3.2,
      createdAt: '2026-11-27T00:00:00.000Z',
    })

    const created = await runVideoProject({
      workspaceId: 'ws-b',
      sessionId,
      operation: {
        kind: 'create',
        createRequestId: 'phaseb-1',
        title: 'Phase B Test',
        script: '第一段旁白。',
        targetDurationSeconds: 12,
        shots: [{ shotId: missingShotId, label: '空镜头', visualSource: 'missing', durationSeconds: 4 }],
      },
    }, config, signal)
    if (created.kind !== 'create') throw new Error('Expected create')
    const pid = created.project.projectId

    // Rendering preview or exporting with a missing-asset shot fails loud
    await expect(runVideoProject({
      workspaceId: 'ws-b',
      sessionId,
      operation: {
        kind: 'renderPreview',
        projectId: pid,
        scope: 'full',
        title: 'Phase B Test',
        shots: [{ shotId: missingShotId, label: '空镜头', visualSource: 'missing', durationSeconds: 4 }],
      },
    }, config, signal)).rejects.toMatchObject({ code: 'artifact-missing' })
    await expect(runVideoProject({
      workspaceId: 'ws-b',
      sessionId,
      operation: { kind: 'export', projectId: pid, revision: 1 },
    }, config, signal)).rejects.toMatchObject({ code: 'artifact-missing' })

    // Authorized readAudio streams audio bytes; foreign workspace is rejected
    const chunk = await runVideoProject({
      workspaceId: 'ws-b',
      sessionId,
      operation: { kind: 'readAudio', artifactId: 'a_aud1', projectId: pid, offset: 0 },
    }, config, signal)
    expect(chunk).toMatchObject({ kind: 'readAudio', mimeType: 'audio/mpeg', size: 26 })
    await expect(runVideoProject({
      workspaceId: 'ws-other',
      sessionId,
      operation: { kind: 'readAudio', artifactId: 'a_aud1', offset: 0 },
    }, config, signal)).rejects.toMatchObject({ code: 'preview-unavailable' })

    // Propose -> reject (¥0 spend) -> propose -> hash-mismatch fail -> approve (reserved)
    // Duplicate approval and cancellation are idempotent across restart.
    const { applyMediaEvent, emptyMediaState } = await import('../src/projection.ts')
    const { createMinimaxTransport } = await import('../src/provider.ts')
    let projState = emptyMediaState()
    const mountMedia = async (
      transportFetch: NonNullable<Parameters<typeof createMinimaxTransport>[0]['fetch']>,
      answerer?: (req: {
        wait?: { callId?: string }
        questions: readonly { id: string; question: string; detail?: string; options?: readonly { label: string }[] }[]
        signal?: AbortSignal
      }) => Promise<{ answers: { id: string; selected: string[] }[] }>,
    ) => {
      const mountCtx = new Context()
      const UserQuestionService = (await import('@deepseek-ai/dsh-user-questions')).default
      await mountCtx.plugin(UserQuestionService)
      if (answerer !== undefined) {
        mountCtx.on('user-questions/request', req => answerer(req as never))
      }
      mountCtx.provide('workspaceRegistry', {
        list: () => [{ id: 'ws-b', title: 'WS B', path: join(root, 'ws-b'), sessionIds: [] }],
      })
      mountCtx.provide('credentials', {
        resolve: async () => ({ value: 'minimax-test-key', source: 'memory' }),
      })
      const agentMap = new Map<string, unknown>()
      const rootAgents: unknown[] = []
      mountCtx.provide('agents', {
        get: (id: string) => agentMap.get(id),
        roots: () => rootAgents,
        async create(opts: { sessionId: string }) {
          const createdAgent = {
            id: opts.sessionId,
            session: {
              id: opts.sessionId,
              append(type: string, data: unknown) {
                projState = applyMediaEvent(projState, { type, data } as Parameters<typeof applyMediaEvent>[1])
              },
            },
            followup() {},
          }
          agentMap.set(opts.sessionId, createdAgent)
          rootAgents.push(createdAgent)
          return { agent: createdAgent }
        },
      })
      let jobCancel: (() => void) | undefined
      mountCtx.provide('jobs', {
        start(input: { run: () => { cancel: () => void; done: Promise<unknown> } }) {
          const hooks = input.run()
          jobCancel = () => { hooks.cancel() }
          return 'job-phase-b'
        },
        cancel() {
          jobCancel?.()
        },
      })
      const mounted = new DesktopMedia(mountCtx, mediaConfig, {
        transport: createMinimaxTransport({
          apiKey: 'minimax-test-key',
          baseUrl: 'https://transport.invalid/',
          now: () => 0,
          sleep: async () => undefined,
          fetch: transportFetch,
        }),
        flush: async () => undefined,
      })
      mounted.bindMediaProjection({
        stateOf: () => projState,
        readerFor: () => () => projState,
        dispose: async () => undefined,
      })
      return { mounted, mountCtx }
    }
    const ttsFetch: NonNullable<Parameters<typeof createMinimaxTransport>[0]['fetch']> = async () => new Response(JSON.stringify({
      data: { audio: '4d5033' },
      extra_info: { usage_characters: 4 },
      base_resp: { status_code: 0 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })

    // Missing userQuestions answerer fails closed and cannot dispatch
    const { mounted: noProviderMedia } = await mountMedia(ttsFetch)
    await expect(noProviderMedia.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'proposeGeneration', projectId: pid, createRequestId: 'req-no-uq', shotId: missingShotId, mode: 'still', prompt: '无人应答' },
    }, signal)).rejects.toMatchObject({ code: 'approval-required' })

    // Route through canonical userQuestions; echoing proposal fields to confirmGeneration cannot dispatch
    let pendingResolver: ((ans: { answers: { id: string; selected: string[] }[] }) => void) | undefined
    let lastAskedQuestion: { callId?: string | undefined; id: string; detail?: string | undefined } | undefined
    const seenProviderFetches: number[] = []
    const { mounted: media } = await mountMedia(async (input, init) => {
      seenProviderFetches.push(1)
      return ttsFetch(input, init)
    }, req => new Promise((resolve, reject) => {
      lastAskedQuestion = {
        callId: req.wait?.callId,
        id: req.questions[0]!.id,
        detail: req.questions[0]!.detail,
      }
      pendingResolver = resolve
      req.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    }))

    // 1. Rejection via userQuestions answer ('取消') stops at ¥0 and never dispatches
    const rejProp = await media.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'proposeGeneration', projectId: pid, createRequestId: 'req-rej', shotId: missingShotId, mode: 'still', prompt: '绿色山谷' },
    }, signal)
    if (rejProp.kind !== 'proposeGeneration') throw new Error('Expected proposeGeneration')
    expect(rejProp.record.stage).toBe('proposed')
    expect(rejProp.record.estimatedYuan).toBe(0.025)
    expect(rejProp.budget.yuan).toBe(0)
    expect(lastAskedQuestion?.callId).toBe(`media-gen-${rejProp.record.requestId}`)
    expect(lastAskedQuestion?.detail).toContain(rejProp.record.requestId)
    expect(lastAskedQuestion?.detail).toContain(rejProp.record.promptHash.slice(0, 12))

    // Echoing fields to confirmGeneration('approve') MUST fail closed and never dispatch
    await expect(media.videoProject({
      workspaceId: 'ws-b',
      operation: {
        kind: 'confirmGeneration',
        projectId: pid,
        requestId: rejProp.record.requestId,
        promptHash: rejProp.record.promptHash,
        inputHashes: [...rejProp.record.inputHashes],
        estimatedYuan: rejProp.record.estimatedYuan,
        decision: 'approve',
      },
    }, signal)).rejects.toMatchObject({ code: 'approval-required' })
    expect(seenProviderFetches).toHaveLength(0)

    pendingResolver!({ answers: [{ id: lastAskedQuestion!.id, selected: ['取消'] }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    const afterReject = await media.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'generationStatus', projectId: pid },
    }, signal)
    if (afterReject.kind !== 'generationStatus') throw new Error('Expected generationStatus')
    expect(afterReject.generations.find(g => g.requestId === rejProp.record.requestId)?.stage).toBe('stopped')
    expect(seenProviderFetches).toHaveLength(0)

    // 2. Empty/cancelled or mismatched question id fails closed without dispatch
    const cancelledProp = await media.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'proposeGeneration', projectId: pid, createRequestId: 'req-empty-ans', shotId: missingShotId, mode: 'speech', prompt: '空回答测试', voiceId: 'male-qn-qingse' },
    }, signal)
    if (cancelledProp.kind !== 'proposeGeneration') throw new Error('Expected proposeGeneration')
    pendingResolver!({ answers: [{ id: 'wrong-question-id', selected: ['确认'] }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    const afterWrongId = await media.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'generationStatus', projectId: pid },
    }, signal)
    if (afterWrongId.kind !== 'generationStatus') throw new Error('Expected generationStatus')
    expect(afterWrongId.generations.find(g => g.requestId === cancelledProp.record.requestId)?.stage).toBe('stopped')
    expect(seenProviderFetches).toHaveLength(0)

    // 3. Actual userQuestions consent bound to request/hash/price dispatches at most once
    const prop2 = await media.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'proposeGeneration', projectId: pid, createRequestId: 'req-app', shotId: missingShotId, mode: 'speech', prompt: '旁白合成文案', voiceId: 'male-qn-qingse' },
    }, signal)
    if (prop2.kind !== 'proposeGeneration') throw new Error('Expected proposeGeneration')
    await expect(media.videoProject({
      workspaceId: 'ws-b',
      operation: {
        kind: 'confirmGeneration',
        projectId: pid,
        requestId: prop2.record.requestId,
        promptHash: prop2.record.promptHash,
        inputHashes: [...prop2.record.inputHashes],
        estimatedYuan: prop2.record.estimatedYuan,
        decision: 'approve',
      },
    }, signal)).rejects.toMatchObject({ code: 'approval-required' })

    const answerId = lastAskedQuestion!.id
    pendingResolver!({ answers: [{ id: answerId, selected: ['确认'] }] })
    pendingResolver!({ answers: [{ id: answerId, selected: ['确认'] }] })
    await new Promise(resolve => setTimeout(resolve, 30))
    const afterApprove = await media.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'generationStatus', projectId: pid },
    }, signal)
    if (afterApprove.kind !== 'generationStatus') throw new Error('Expected generationStatus')
    const approvedRec = afterApprove.generations.find(g => g.requestId === prop2.record.requestId)
    expect(['approved', 'submitted', 'running', 'downloaded', 'failed']).toContain(approvedRec?.stage)
    expect(seenProviderFetches).toHaveLength(1)

    // 4. Race between cancelGeneration and userQuestions answer: cancel wins and never dispatches
    let raceResolver: ((ans: { answers: { id: string; selected: string[] }[] }) => void) | undefined
    let approvalSignal: AbortSignal | undefined
    const { mounted: inflightMedia } = await mountMedia((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    }), req => new Promise((resolve) => {
      lastAskedQuestion = { callId: req.wait?.callId, id: req.questions[0]!.id, detail: req.questions[0]!.detail }
      raceResolver = resolve
      approvalSignal = req.signal
    }))
    const propRace = await inflightMedia.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'proposeGeneration', projectId: pid, createRequestId: 'req-race-cancel', shotId: missingShotId, mode: 'speech', prompt: '竞态取消', voiceId: 'male-qn-qingse' },
    }, signal)
    if (propRace.kind !== 'proposeGeneration') throw new Error('Expected proposeGeneration')
    await expect(inflightMedia.videoProject({
      workspaceId: 'ws-other',
      operation: { kind: 'cancelGeneration', projectId: pid, requestId: propRace.record.requestId },
    }, signal)).rejects.toThrow()
    expect(approvalSignal?.aborted).toBe(false)
    const stillPending = await inflightMedia.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'generationStatus', projectId: pid },
    }, signal)
    expect(stillPending).toMatchObject({
      kind: 'generationStatus',
      generations: expect.arrayContaining([expect.objectContaining({
        requestId: propRace.record.requestId, stage: 'proposed',
      })]),
    })
    const cancelled1 = await inflightMedia.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'cancelGeneration', projectId: pid, requestId: propRace.record.requestId },
    }, signal)
    const cancelled2 = await inflightMedia.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'cancelGeneration', projectId: pid, requestId: propRace.record.requestId },
    }, signal)
    expect(cancelled1).toMatchObject({ kind: 'cancelGeneration', record: { stage: 'stopped' } })
    expect(approvalSignal?.aborted).toBe(true)
    expect(cancelled2).toMatchObject({ kind: 'cancelGeneration', record: { stage: 'stopped' } })
    raceResolver!({ answers: [{ id: lastAskedQuestion!.id, selected: ['确认'] }] })
    await new Promise(resolve => setTimeout(resolve, 20))
    const raceStatus = await inflightMedia.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'generationStatus', projectId: pid },
    }, signal)
    if (raceStatus.kind !== 'generationStatus') throw new Error('Expected generationStatus')
    expect(raceStatus.generations.find(g => g.requestId === propRace.record.requestId)?.stage).toBe('stopped')

    // 5. Simulate restart: pending 'proposed' reconciles to 'stopped' and 'running' transitions to 'pending-recovery';
    // confirmGeneration still fails closed
    const { upsertProjectGeneration } = await import('../src/video-projects.ts')
    await upsertProjectGeneration('ws-b', pid, {
      requestId: 'req-unanswered-restart',
      createRequestId: 'create-unanswered-restart',
      projectId: pid,
      shotId: missingShotId,
      mode: 'still',
      stage: 'proposed',
      label: 'Proposed before restart',
      prompt: '重启前未确认',
      promptHash: 'h_proposed',
      inputHashes: [],
      estimatedYuan: 0.025,
      createdAt: '2026-11-27T00:00:00.000Z',
    })
    await upsertProjectGeneration('ws-b', pid, {
      requestId: 'req-inflight',
      createRequestId: 'create-inflight',
      projectId: pid,
      shotId: missingShotId,
      mode: 'video',
      stage: 'running',
      label: 'Video generation',
      prompt: '海岸清晨',
      provider: 'minimax',
      providerTaskId: 'task-lost-99',
      promptHash: 'h_lost',
      inputHashes: [],
      estimatedYuan: 2.5,
      createdAt: '2026-11-27T00:00:00.000Z',
    })
    const freshMedia = new DesktopMedia(new Context(), mediaConfig)
    await expect(freshMedia.videoProject({
      workspaceId: 'ws-b',
      operation: {
        kind: 'confirmGeneration',
        projectId: pid,
        requestId: 'req-unanswered-restart',
        promptHash: 'h_proposed',
        inputHashes: [],
        estimatedYuan: 0.025,
        decision: 'approve',
      },
    }, signal)).rejects.toMatchObject({ code: 'approval-required' })
    const statusAfterRestart = await freshMedia.videoProject({
      workspaceId: 'ws-b',
      operation: { kind: 'generationStatus', projectId: pid },
    }, signal)
    if (statusAfterRestart.kind !== 'generationStatus') throw new Error('Expected generationStatus')
    expect(statusAfterRestart.generations.find(g => g.requestId === 'req-unanswered-restart')?.stage).toBe('stopped')
    const recovered = statusAfterRestart.generations.find(g => g.requestId === 'req-inflight')
    expect(recovered?.stage).toBe('pending-recovery')
  })
})
