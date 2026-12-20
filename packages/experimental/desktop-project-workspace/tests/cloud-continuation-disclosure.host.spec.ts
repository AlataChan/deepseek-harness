/**
 * Real Host + SQLite disclosure regression tests for known downloaded cloud continuations:
 * - Unchanged narrow-audience files (including nested, cross-project, renamed, and pasted)
 * - Nested modified downloaded files and browser File.name ambiguity refusal
 * - Conflicting multi-origin basenames with differing recorded audience scopes
 * - Strict confinement of recorded continuation reads (no unrecorded paths, no symlinks, TOCTOU digest guard)
 * - Genuinely new ordinary local uploads and multiline Markdown paste without false destination-path collisions
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { CloudProjectHubBridge } from '@deepseek-ai/dsh-experimental-project-workspace'
import type {
  CloudProjectAssetUploadInput,
  CloudProjectAssetUploadResult,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import { disclosureMetadataSchema, evaluateDisclosurePolicy } from '@deepseek-ai/dsh-experimental-im-feishu'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

async function bootMinimalHost(dshHome: string, workspaceRoot: string): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Loader)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions'), compression: 'none' })
  await ctx.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 120 })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(ApprovalService, { policy: 'never' })
  await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot })
  await ctx.plugin(SandboxedFileSystem, { cwd: workspaceRoot })
  ctx.provide('shell', { sandboxMode: 'read-only' } as never)
  ctx.provide('sandbox', {
    confine: async (argv: readonly string[]) => ({
      argv: [...argv],
      enforcement: 'full' as const,
      denialSignatures: [],
      runnerFailureRules: [],
    }),
  } as never)
  await ctx.plugin(PermissionPresetService, {
    defaultPreset: 'read-only',
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'never' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
  })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
  await ctx.plugin(LocalCredentialProvider, {
    path: join(dshHome, 'credentials', 'credentials.yaml'),
    watch: false,
  })
  await ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock-chat' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
  await ctx.agentPresets.register({ id: 'standard', name: 'Standard', plugins: [] })
  ctx.provide('attachments', {
    admitPromptContent: async (content: unknown) => content,
    imageLimits: {
      maxImageBytes: 1_048_576,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 4_194_304,
      maxImagePixels: 4_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png'],
    },
  } as never)
  ctx.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
    retirePrompt: () => {},
  } as never)
  await ctx.plugin(SessionController, { nativeOpen: false })
  await ctx.plugin(DesktopProjectWorkspaceProvider, {
    projectsRoot: join(dshHome, 'project-workspaces'),
  })
  return ctx
}

/**
 * Policy-enforcing synthetic bridge matching `desktop-im`'s real preflight `evaluateDisclosurePolicy`
 * before any remote upload happens. Never performs network calls.
 */
interface TestApprovalGrant {
  readonly approvalId: string
  readonly projectCode: string
  readonly destinationProjectCode: string
  readonly destinationAudienceScope: 'narrow' | 'project_members' | 'organization_wide'
}

function createPolicyEnforcingBridge(approved: ReadonlySet<string> | readonly TestApprovalGrant[]) {
  const rank: Record<'narrow' | 'project_members' | 'organization_wide', number> = {
    narrow: 1,
    project_members: 2,
    organization_wide: 3,
  }
  const isGrantList = (
    value: ReadonlySet<string> | readonly TestApprovalGrant[],
  ): value is readonly TestApprovalGrant[] => Array.isArray(value)
  const grants: readonly TestApprovalGrant[] | undefined = isGrantList(approved) ? approved : undefined
  const idSet: ReadonlySet<string> | undefined = isGrantList(approved) ? undefined : approved
  const matchesGrant = (
    id: string,
    expectedSourceProject: string | undefined,
    expectedDestProject: string | undefined,
    destScope: 'narrow' | 'project_members' | 'organization_wide' | undefined,
  ): boolean => {
    if (idSet !== undefined) return idSet.has(id)
    return (grants ?? []).some(g => (
      g.approvalId === id
      && (expectedSourceProject === undefined || g.projectCode === expectedSourceProject)
      && (expectedDestProject === undefined || g.destinationProjectCode === expectedDestProject)
      && (destScope === undefined || rank[destScope] <= rank[g.destinationAudienceScope])
    ))
  }
  const acceptedUploads: CloudProjectAssetUploadInput[] = []
  const uploadAsset = vi.fn(async (input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> => {
    const bytes = Buffer.from(input.contentBase64, 'base64')
    const expectedSha256 = sha256Hex(bytes)
    const destinationAudienceScope = input.destinationAudienceScope ?? 'project_members'
    const disclosureMeta = disclosureMetadataSchema.parse({
      origin: 'local_authored',
      ...input.disclosure,
    })
    const decision = evaluateDisclosurePolicy({
      route: 'project_asset_push',
      contentDigest: expectedSha256,
      destinationProjectCode: input.projectCode,
      destinationAudienceScope,
      metadata: disclosureMeta,
      verifyRenewedReviewApproval: (id, _digest, scope, destProject) =>
        matchesGrant(id, undefined, destProject ?? input.projectCode, scope ?? destinationAudienceScope),
      verifyExplicitReleaseApproval: (id, _digest, scope, sourceProject, destProject) =>
        matchesGrant(id, sourceProject ?? input.projectCode, destProject ?? input.projectCode, scope),
    })
    if (!decision.allowed) {
      throw new RemoteError('desktopProjectWorkspace/failed', decision.reason, { code: decision.code })
    }
    acceptedUploads.push(input)
    return {
      asset: {
        projectCode: input.projectCode,
        relativePath: input.relativePath,
        currentDigest: expectedSha256,
        currentVersion: 1,
        byteLength: bytes.byteLength,
        contentType: input.contentType,
        status: 'active',
        versions: [{
          versionNumber: 1,
          digest: expectedSha256,
          byteLength: bytes.byteLength,
          contentType: input.contentType,
          committedByMemberId: 'bob',
          committedAt: '2026-12-20T12:00:00.000Z',
          kbIndexed: true,
        }],
        kbRawRelPath: `raw/${input.relativePath.replaceAll('/', '__')}`,
        updatedAt: '2026-12-20T12:00:00.000Z',
      },
      idempotentReplay: false,
    }
  })
  const bridge = { uploadAsset } as Partial<CloudProjectHubBridge> as CloudProjectHubBridge
  return { bridge, uploadAsset, acceptedUploads }
}

describe('DesktopProjectWorkspaceRemote downloaded-continuation disclosure and confinement', () => {
  it('preserves recorded narrow audience for unchanged nested/cross-project/renamed/pasted files before transfer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cont-narrow-'))
    tempDirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const nestedDownloadDir = join(root, 'downloads', 'nested', 'deep')
    await mkdir(nestedDownloadDir, { recursive: true })

    const narrowBody = '# Narrow Allowlist Brief\nConfidential partner notes.\n'
    const narrowBuf = Buffer.from(narrowBody, 'utf8')
    const narrowSha = sha256Hex(narrowBuf)
    const narrowPath = join(nestedDownloadDir, 'narrow-brief.md')
    await writeFile(narrowPath, narrowBuf)
    const canonicalNarrowPath = await realpath(narrowPath)

    const ctx = await bootMinimalHost(dshHome, root)
    try {
      const { bridge, acceptedUploads } = createPolicyEnforcingBridge([
        {
          approvalId: 'appr-alpha-to-beta-1',
          projectCode: 'proj-alpha',
          destinationProjectCode: 'proj-beta',
          destinationAudienceScope: 'project_members',
        },
        {
          approvalId: 'appr-beta-self-invalid',
          projectCode: 'proj-beta',
          destinationProjectCode: 'proj-beta',
          destinationAudienceScope: 'project_members',
        },
      ])
      ctx.projectWorkspaces.registerCloudBridge(bridge)

      ctx.projectWorkspaces.recordDownloadedCloudAsset(narrowPath, {
        projectCode: 'proj-alpha',
        relativePath: 'vault/narrow-brief.md',
        downloadedDigest: narrowSha,
        sourceAudienceScope: 'narrow',
      })

      // 1. Direct cross-project upload with sourceLocalPath (unchanged file!) MUST preserve origin & narrow scope and block!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'reports/reused-narrow.md',
        contentType: 'text/markdown',
        contentBase64: narrowBuf.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'op-narrow-path-block',
        sourceLocalPath: canonicalNarrowPath,
        destinationAudienceScope: 'project_members',
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

      // 2. Cross-project narrow -> narrow WITHOUT source-project release MUST ALSO block!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'reports/cross-narrow-equal-scope.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-cross-narrow-equal-block',
        sourceLocalPath: canonicalNarrowPath,
        expectedContinuationDigest: narrowSha,
        destinationAudienceScope: 'narrow',
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

      // 2b. Destination manager self-approval on proj-beta MUST NOT unlock proj-alpha's file!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'reports/cross-narrow-wrong-mgr.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-cross-narrow-wrong-mgr',
        sourceLocalPath: canonicalNarrowPath,
        expectedContinuationDigest: narrowSha,
        destinationAudienceScope: 'project_members',
        disclosure: { explicitReleaseApprovalId: 'appr-beta-self-invalid' },
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

      // 3. Browser <input type="file"> upload EVEN RENAMED with no sourceLocalPath MUST catch digest match and block!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'reports/renamed-narrow.md',
        contentType: 'text/markdown',
        contentBase64: narrowBuf.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'op-narrow-renamed-block',
        sourceFileName: 'totally-unrelated-copy.md',
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

      // 4. Multiline text paste with identical narrow bytes MUST also preserve narrow scope and block!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'reports/pasted-narrow.md',
        contentType: 'text/markdown',
        contentBase64: narrowBuf.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'op-narrow-pasted-block',
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })
      expect(acceptedUploads).toHaveLength(0)

      // 5. Same-project proj-alpha narrow -> narrow via recorded continuation succeeds preserving origin & narrow scope!
      const narrowOk = await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/kept-narrow.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-narrow-keep-ok',
        sourceLocalPath: canonicalNarrowPath,
        expectedContinuationDigest: narrowSha,
        destinationAudienceScope: 'narrow',
      })
      expect(narrowOk.asset.currentDigest).toBe(narrowSha)
      expect(acceptedUploads[0]?.disclosure).toMatchObject({
        origin: 'continuation_artifact',
        sourceAudienceScope: 'narrow',
        sourceOrigins: [{ projectCode: 'proj-alpha', audienceScope: 'narrow' }],
      })

      // 6. Cross-project proj-alpha -> proj-beta WITH source-project manager explicitReleaseApprovalId bound to proj-beta succeeds!
      const releaseOk = await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'reports/released-narrow.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-narrow-release-ok',
        sourceLocalPath: canonicalNarrowPath,
        expectedContinuationDigest: narrowSha,
        destinationAudienceScope: 'project_members',
        disclosure: {
          explicitReleaseApprovalId: 'appr-alpha-to-beta-1',
        },
      })
      expect(releaseOk.asset.currentDigest).toBe(narrowSha)
      expect(acceptedUploads).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('refuses unverifiable browser basenames, nested edits without approval, TOCTOU drift, symlinks, and unrecorded paths while keeping ordinary uploads simple', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cont-nested-'))
    tempDirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const nestedDir = join(root, 'downloads', 'team', 'sub')
    const outsideDir = join(root, 'outside')
    await mkdir(nestedDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const v1Buf = Buffer.from('# Plan Draft v1\nOriginal lines.\n', 'utf8')
    const v1Sha = sha256Hex(v1Buf)
    const nestedPath = join(nestedDir, 'plan-draft.md')
    await writeFile(nestedPath, v1Buf)
    const canonicalNestedPath = await realpath(nestedPath)

    // Unrecorded file outside downloaded_cloud_assets (must NEVER be readable via continuation path!).
    const unrecordedPath = join(outsideDir, 'private-secret.md')
    const unrecordedBuf = Buffer.from('# Secret unrecorded local file\n', 'utf8')
    await writeFile(unrecordedPath, unrecordedBuf)
    const canonicalUnrecordedPath = await realpath(unrecordedPath)

    const ctx = await bootMinimalHost(dshHome, root)
    try {
      const approved = new Set(['appr-renewed-v2'])
      const { bridge, uploadAsset, acceptedUploads } = createPolicyEnforcingBridge(approved)
      ctx.projectWorkspaces.registerCloudBridge(bridge)

      ctx.projectWorkspaces.recordDownloadedCloudAsset(nestedPath, {
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        downloadedDigest: v1Sha,
        sourceAudienceScope: 'project_members',
      })

      // Edit the nested downloaded file locally!
      const v2Buf = Buffer.from('# Plan Draft v2\nLocally revised in nested folder.\n', 'utf8')
      const v2Sha = sha256Hex(v2Buf)
      await writeFile(nestedPath, v2Buf)

      const list = await ctx.desktopProjectWorkspace.listDownloadedCloudContinuations()
      expect(list).toEqual([
        expect.objectContaining({
          localPath: canonicalNestedPath,
          fileName: 'plan-draft.md',
          originProjectCode: 'proj-alpha',
          originRelativePath: 'reports/plan-draft.md',
          downloadedDigest: v1Sha,
          sourceAudienceScope: 'project_members',
          liveState: 'modified',
          currentDigest: v2Sha,
          currentByteLength: v2Buf.byteLength,
          contentType: 'text/markdown',
        }),
      ])

      // 1. Browser <input type="file"> with bare File.name='plan-draft.md' MUST fail closed before calling bridge!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        contentType: 'text/markdown',
        contentBase64: v2Buf.toString('base64'),
        expectedBaseDigest: v1Sha,
        operationId: 'op-browser-ambiguous-fail',
        sourceFileName: 'plan-draft.md',
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })
      expect(uploadAsset).not.toHaveBeenCalled()

      // 2. Relative sourceLocalPath without sourceWorkspaceId MUST fail closed before calling bridge!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        contentType: 'text/markdown',
        contentBase64: v2Buf.toString('base64'),
        expectedBaseDigest: v1Sha,
        operationId: 'op-relative-unresolvable-fail',
        sourceLocalPath: 'plan-draft.md',
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })
      expect(uploadAsset).not.toHaveBeenCalled()

      // 3. Unrecorded arbitrary local file path MUST be refused (no unrestricted path reading)!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/private-secret.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-unrecorded-path-fail',
        sourceLocalPath: canonicalUnrecordedPath,
        expectedContinuationDigest: sha256Hex(unrecordedBuf),
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })
      expect(uploadAsset).not.toHaveBeenCalled()

      // 4. Stale expectedContinuationDigest (TOCTOU edit after preview) MUST fail closed before calling bridge!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: v1Sha,
        operationId: 'op-toctou-fail',
        sourceLocalPath: canonicalNestedPath,
        expectedContinuationDigest: v1Sha,
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_DIGEST_CHANGED' } })
      expect(uploadAsset).not.toHaveBeenCalled()

      // 5. Recorded continuation upload WITHOUT renewed approval fails closed with RENEWED_PUBLICATION_REVIEW_REQUIRED!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: v1Sha,
        operationId: 'op-cont-unapproved-fail',
        sourceLocalPath: canonicalNestedPath,
        expectedContinuationDigest: v2Sha,
      })).rejects.toMatchObject({ details: { code: 'RENEWED_PUBLICATION_REVIEW_REQUIRED' } })
      expect(acceptedUploads).toHaveLength(0)

      // 6. Recorded continuation upload WITH valid digest-bound renewed approval succeeds with exact disk bytes!
      const approvedRes = await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: v1Sha,
        operationId: 'op-cont-approved-ok',
        sourceLocalPath: canonicalNestedPath,
        expectedContinuationDigest: v2Sha,
        disclosure: {
          origin: 'continuation_artifact',
          locallyModifiedContinuation: true,
          renewedReviewApprovalId: 'appr-renewed-v2',
          renewedReviewBoundDigest: v2Sha,
        },
      })
      expect(approvedRes.asset.currentDigest).toBe(v2Sha)
      expect(approvedRes.asset.byteLength).toBe(v2Buf.byteLength)
      expect(Buffer.from(acceptedUploads[0]!.contentBase64, 'base64')).toEqual(v2Buf)

      // 7. Replacing recorded file with a symlink MUST be reported unreadable and refused before transfer!
      await unlink(nestedPath)
      await symlink(canonicalUnrecordedPath, nestedPath)
      const listAfterSymlink = await ctx.desktopProjectWorkspace.listDownloadedCloudContinuations()
      expect(listAfterSymlink[0]?.liveState).toBe('unreadable')
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: v2Sha,
        operationId: 'op-symlink-fail',
        sourceLocalPath: canonicalNestedPath,
        expectedContinuationDigest: sha256Hex(unrecordedBuf),
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })

      // 8. Genuinely new ordinary local upload (distinct filename) succeeds simply!
      const freshBuf = Buffer.from('# Brand New Field Notes\nLine 2\n', 'utf8')
      const freshRes = await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'notes/brand-new.md',
        contentType: 'text/markdown',
        contentBase64: freshBuf.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'op-fresh-ordinary-ok',
        sourceFileName: 'brand-new.md',
      })
      expect(freshRes.asset.currentDigest).toBe(sha256Hex(freshBuf))

      // 9. Multiline Markdown paste succeeds cleanly even targeting vault path 'reports/plan-draft.md'
      // (destination vault path is never mistaken for a local source file!).
      const pastedMd = '# Overview\n\nFirst paragraph · 日志 🌊\n- 计划\n- Review\n'
      const pastedBuf = Buffer.from(pastedMd, 'utf8')
      const pastedRes = await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'reports/plan-draft.md',
        contentType: 'text/markdown',
        contentBase64: pastedBuf.toString('base64'),
        expectedBaseDigest: v2Sha,
        operationId: 'op-multiline-paste-ok',
      })
      expect(pastedRes.asset.currentDigest).toBe('508cbdd21e68142ef228aaa17367c4429853566dbc37aa418f42d0b3f12e2cbc')
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('distinguishes conflicting multi-origin basenames with differing audience scopes unambiguously', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cont-ambig-'))
    tempDirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const dirA = join(root, 'dir-a')
    const dirB = join(root, 'dir-b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const narrowOrig = Buffer.from('# Alpha Narrow v1\n', 'utf8')
    const memberOrig = Buffer.from('# Beta Members v1\n', 'utf8')
    const pathA = join(dirA, 'brief.md')
    const pathB = join(dirB, 'brief.md')
    await writeFile(pathA, narrowOrig)
    await writeFile(pathB, memberOrig)
    const canonicalA = await realpath(pathA)
    const canonicalB = await realpath(pathB)

    const ctx = await bootMinimalHost(dshHome, root)
    try {
      const approved = new Set(['appr-renewed-a', 'appr-renewed-b'])
      const { bridge, uploadAsset, acceptedUploads } = createPolicyEnforcingBridge(approved)
      ctx.projectWorkspaces.registerCloudBridge(bridge)

      ctx.projectWorkspaces.recordDownloadedCloudAsset(pathA, {
        projectCode: 'proj-alpha',
        relativePath: 'vault/brief.md',
        downloadedDigest: sha256Hex(narrowOrig),
        sourceAudienceScope: 'narrow',
      })
      ctx.projectWorkspaces.recordDownloadedCloudAsset(pathB, {
        projectCode: 'proj-beta',
        relativePath: 'vault/brief.md',
        downloadedDigest: sha256Hex(memberOrig),
        sourceAudienceScope: 'project_members',
      })

      // Edit both copies locally!
      const narrowEdited = Buffer.from('# Alpha Narrow v2\n', 'utf8')
      const narrowEditedSha = sha256Hex(narrowEdited)
      const memberEdited = Buffer.from('# Beta Members v2\n', 'utf8')
      const memberEditedSha = sha256Hex(memberEdited)
      await writeFile(pathA, narrowEdited)
      await writeFile(pathB, memberEdited)

      // Ambiguous browser File.name='brief.md' refuses fail-closed BEFORE bridge!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'vault/brief.md',
        contentType: 'text/markdown',
        contentBase64: narrowEdited.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'op-ambig-browser',
        sourceFileName: 'brief.md',
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })
      expect(uploadAsset).not.toHaveBeenCalled()

      // Selecting canonicalA (narrow!) to project_members with ONLY renewedReviewApprovalId (no explicitReleaseApprovalId)
      // STILL fails closed with AUDIENCE_ESCALATION_BLOCKED!
      await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'vault/brief.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-ambig-a-escalate',
        sourceLocalPath: canonicalA,
        expectedContinuationDigest: narrowEditedSha,
        destinationAudienceScope: 'project_members',
        disclosure: {
          renewedReviewApprovalId: 'appr-renewed-a',
          renewedReviewBoundDigest: narrowEditedSha,
        },
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

      // Selecting canonicalA keeping destinationAudienceScope: 'narrow' + renewed approval succeeds!
      const okA = await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'vault/brief.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-ambig-a-narrow-ok',
        sourceLocalPath: canonicalA,
        expectedContinuationDigest: narrowEditedSha,
        destinationAudienceScope: 'narrow',
        disclosure: {
          renewedReviewApprovalId: 'appr-renewed-a',
          renewedReviewBoundDigest: narrowEditedSha,
        },
      })
      expect(okA.asset.currentDigest).toBe(narrowEditedSha)

      // Selecting canonicalB (project_members) to project_members + renewed approval succeeds unambiguously!
      const okB = await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'vault/brief.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-ambig-b-ok',
        sourceLocalPath: canonicalB,
        expectedContinuationDigest: memberEditedSha,
        destinationAudienceScope: 'project_members',
        disclosure: {
          renewedReviewApprovalId: 'appr-renewed-b',
          renewedReviewBoundDigest: memberEditedSha,
        },
      })
      expect(okB.asset.currentDigest).toBe(memberEditedSha)
      expect(acceptedUploads).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('rejects indirect symlinked continuation paths (leaf and ancestor) and preserves per-file project_members & narrow evidence across cold SQLite restart', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-cont-indirect-')))
    tempDirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const wsDir = join(root, 'ws')
    const realDir = join(wsDir, 'real')
    const linkDir = join(wsDir, 'link-dir')
    await mkdir(realDir, { recursive: true })

    const membersBuf = Buffer.from('# Alpha Members File\n', 'utf8')
    const membersSha = sha256Hex(membersBuf)
    const pathA = join(realDir, 'a.md')
    const pathB = join(realDir, 'b.md')
    const cleanBuf = Buffer.from('# Clean Independent File\n', 'utf8')
    const cleanSha = sha256Hex(cleanBuf)
    const cleanPath = join(wsDir, 'clean.md')
    await writeFile(pathA, Buffer.from('# Record A original\n', 'utf8'))
    await writeFile(pathB, membersBuf)
    await writeFile(cleanPath, cleanBuf)
    await symlink(realDir, linkDir)

    const ctx1 = await bootMinimalHost(dshHome, wsDir)
    try {
      ctx1.projectWorkspaces.recordDownloadedCloudAsset(pathA, {
        projectCode: 'proj-alpha',
        relativePath: 'vault/a.md',
        downloadedDigest: sha256Hex(Buffer.from('# Record A original\n', 'utf8')),
        sourceAudienceScope: 'narrow',
      })
      ctx1.projectWorkspaces.recordDownloadedCloudAsset(pathB, {
        projectCode: 'proj-alpha',
        relativePath: 'vault/b.md',
        downloadedDigest: membersSha,
        sourceAudienceScope: 'project_members',
      })
    } finally {
      await ctx1.fiber.dispose()
    }

    // Replace Recorded Path A with a symlink pointing to Recorded Path B!
    await rm(pathA)
    await symlink(pathB, pathA)

    // Cold restart Desktop Host against the SAME $DSH_HOME SQLite!
    const ctx2 = await bootMinimalHost(dshHome, wsDir)
    try {
      const { bridge, uploadAsset } = createPolicyEnforcingBridge(new Set())
      ctx2.projectWorkspaces.registerCloudBridge(bridge)

      // 1. Symlink placed at Recorded Path A pointing to Recorded Path B MUST fail closed immediately!
      await expect(ctx2.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'vault/a.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-indirect-leaf',
        sourceLocalPath: pathA,
        expectedContinuationDigest: membersSha,
        destinationAudienceScope: 'project_members',
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })

      // 2. Indirect path through a symlinked parent directory MUST ALSO fail closed!
      await expect(ctx2.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'vault/b.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'op-indirect-parent',
        sourceLocalPath: join(linkDir, 'b.md'),
        expectedContinuationDigest: membersSha,
        destinationAudienceScope: 'project_members',
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })

      // 3. Relative traversal escaping workspace MUST fail closed!
      const ws = await ctx2.workspaceRegistry.create(wsDir, 'WS Indirect')
      await expect(ctx2.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'vault/b.md',
        contentType: 'text/markdown',
        contentBase64: membersBuf.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'op-indirect-escape',
        sourceWorkspaceId: ws.id,
        sourceLocalPath: '../outside.md',
      })).rejects.toMatchObject({ details: { code: 'CONTINUATION_SOURCE_UNVERIFIABLE' } })
      expect(uploadAsset).not.toHaveBeenCalled()

      // 4. After cold restart, inspectLocalDisclosureEvidence preserves unchanged 'project_members' scope
      //    and per-file sourceProjectCode WITHOUT falsely matching unrelated clean.md!
      const evidence = await ctx2.projectWorkspaces.inspectLocalDisclosureEvidence({
        workspaceId: ws.id,
        files: [
          { relativePath: 'clean.md', sha256: cleanSha },
          { relativePath: 'real/b.md', sha256: membersSha },
        ],
      })
      expect(evidence.restrictedSourceAudienceScope).toBe('project_members')
      expect(evidence.matchedContinuationFiles?.filter(m => m.relativePath === 'clean.md')).toEqual([])
      expect(evidence.matchedContinuationFiles?.filter(m => m.relativePath === 'real/b.md')).toEqual([
        expect.objectContaining({
          relativePath: 'real/b.md',
          sourceProjectCode: 'proj-alpha',
          sourceAudienceScope: 'project_members',
          modified: false,
        }),
      ])
    } finally {
      await ctx2.fiber.dispose()
    }
  }, 30_000)
})
