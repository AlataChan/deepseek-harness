/**
 * End-to-end loopback TLS 1.3 + SQLite sharing isolation tests covering:
 * - Cross-project unchanged `project_members` & `narrow` refusal before sending bytes
 * - Inverted-manager rejection vs live source-project manager release bound to destination project & scope
 * - Unchanged `project_members` pre-transfer blocking in `CloudPublishStore` (`employee_attachment` & `direct_publication`)
 * - Multi-file mixed sources (clean file not falsely tainted while restricted sibling enforces origin)
 * - Private cloud task deliverable import via `DesktopIm.importCloudArtifact` preserving `'narrow'` scope across Desktop & Linux
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import DesktopIm from '../../desktop-im/src/index.ts'
import { createCloudProjectHubBridge } from '../../desktop-im/src/cloud-project-bridge.ts'
import {
  CloudPublishStore,
  type CloudPublishStoreOwner,
} from '../../desktop-im/src/cloud-publish-store.ts'
import type { ImSnapshot } from '../../desktop-im/src/schema.ts'
import {
  CloudArtifactStore,
  CloudDeploymentStore,
  CloudProjectPublicationService,
  CloudProjectWorkspaceService,
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  cloudArtifactsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudProjectPublicationsDomainSpec,
  cloudProjectWorkspaceDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  initAdminRegister,
  personKey,
  signDeviceProof,
} from '../../im-feishu/src/index.ts'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

const execFile = promisify(execFileCb)
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

const EMPTY_IM_SNAPSHOT: ImSnapshot = {
  channel: 'feishu',
  enabled: false,
  phase: 'off',
  secretConfigured: false,
  config: null,
  error: null,
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

async function generateLoopbackCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  await chmod(keyPath, 0o600)
  const caPem = await readFile(certPath, 'utf8')
  const sha256 = new X509Certificate(caPem).fingerprint256.replaceAll(':', '').toLowerCase()
  return { certPath, keyPath, caPem, sha256 }
}

async function bootMinimalDesktopHost(dshHome: string, workspaceRoot: string): Promise<Context> {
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

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('End-to-end Desktop Host, Desktop IM, and Linux sharing isolation', () => {
  it('blocks cross-project exfiltration, unchanged project_members widening, and unapproved private deliverable uploads before sending bytes while allowing approved workflows', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-sharing-e2e-')))
    tempDirs.push(root)
    const tenantId = 'tenant-sharing-e2e'
    const authorizedProjects = ['proj-alpha', 'proj-beta']
    const serverCtx = new Context()
    let sqlite: SqliteStorageBackend | undefined
    let facility: DomainFacility | undefined
    let server: ResidentAdminTlsServer | undefined
    let desktopCtx: Context | undefined
    let unreg: (() => void) | undefined

    try {
      const sqlitePath = join(root, 'tenant.sqlite')
      const publishRoot = join(root, 'publish')
      const projectsRoot = join(root, 'projects')
      const registerPath = join(root, 'admin-register.json')
      await mkdir(publishRoot, { recursive: true, mode: 0o700 })
      await mkdir(projectsRoot, { recursive: true, mode: 0o700 })
      const cert = await generateLoopbackCert(root)

      await initAdminRegister({
        registerPath,
        tenantId,
        organizationName: 'Sharing E2E Org',
        firstAdmin: {
          memberId: 'alice-admin',
          displayName: 'Alice Host Admin',
          sshPrincipal: 'alice@host',
          authorizedProjects,
        },
        hostActor: 'it-root',
      })

      const inventory = createLinuxCapabilityInventory({
        tenantId,
        installedTools: [
          ...PRIVATE_PILOT_TOOLS,
          ...PROJECT_MATERIAL_TOOLS,
          PROJECT_PLAN_QUERY_TOOL,
          PROJECT_PLAN_MUTATE_TOOL,
          PROJECT_KB_RETRIEVE_TOOL,
          PROJECT_KB_READ_TOOL,
          PROJECT_ASSET_PULL_TOOL,
          PROJECT_ASSET_PUSH_TOOL,
        ],
        supportedStandingTeams: [],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-1'],
        authorizedProjects,
        manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
        projectsQualified: true,
      })

      await serverCtx.plugin(Storage)
      sqlite = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
      unreg = serverCtx.storage.backend.register(`sqlite:${tenantId}`, sqlite)
      facility = new DomainFacility(serverCtx, { backend: `sqlite:${tenantId}`, routes: {} })

      const APP_ID = 'cli_sharing_e2e'
      const FEISHU_TENANT = 'org_sharing_e2e'
      const BOB_PERSON = {
        provider: 'feishu' as const,
        appId: APP_ID,
        tenantId: FEISHU_TENANT,
        family: 'open_id' as const,
        value: 'ou_bob_sharing_e2e',
      }
      const store = await CloudDeploymentStore.open({
        domain: await facility.open(cloudDeploymentDomainSpec),
        stateDirectory: root,
        publishRoot,
        sqlitePath,
        getInventory: () => inventory,
        initialSeed: { projectCode: 'proj-alpha', ingressEnabled: true },
        adminRegisterPath: registerPath,
        enforceRegisterPermissions: false,
        organizationName: 'Sharing E2E Org',
        ingressCoordinator: {
          prepareRoute: async cmd => ({ prepared: true, generation: cmd.generation }),
          commitRoute: async cmd => ({ committed: true, activeGeneration: cmd.generation }),
          inspectRequest: async () => ({ prepared: false, committed: false }),
          inspectListenerStatus: async () => ({
            configuredAppId: APP_ID,
            botOpenId: 'ou_bot_e2e',
            websocketState: 'connected',
            listenerState: 'active',
            activeIngressEnabled: true,
            activeGroupRouteChatId: null,
            releasedApps: {},
          }),
          activateParticipantDmBinding: async cmd => ({
            status: 'activated',
            bindingKey: `${cmd.appId}:${cmd.dmChatId}:${cmd.senderId}`,
          }),
          revokeParticipantDmBinding: async () => ({ revoked: true }),
        },
      })
      const artifactStore = new CloudArtifactStore(
        await facility.open(cloudArtifactsDomainSpec),
        join(root, 'artifacts'),
      )
      const projectPublication = new CloudProjectPublicationService(
        await facility.open(cloudProjectPublicationsDomainSpec),
        store,
        artifactStore,
      )
      const projectWorkspace = new CloudProjectWorkspaceService({
        domain: await facility.open(cloudProjectWorkspaceDomainSpec),
        deploymentStore: store,
        projectsRoot,
        limits: { maxChunkBytes: 4096, maxUploadBytes: 128 * 1024 },
        handoffReviewInbox: projectPublication,
      })
      server = new ResidentAdminTlsServer(
        {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          maxEnrollsPerWindow: 40,
        },
        store,
        undefined,
        undefined,
        projectPublication,
        undefined,
        undefined,
        projectWorkspace,
      )
      const addr = await server.listen()
      const endpointUrl = `https://127.0.0.1:${addr.port}`
      const client = new RemoteResidentAdminClient({
        endpointUrl,
        caCertPem: cert.caPem,
        serverCertSha256: cert.sha256,
      })

      const adminKeys = generateDeviceKeyPair()
      const begunAdmin = await client.beginFirstAdminEnrollment({
        memberId: 'alice-admin',
        deviceLabel: 'Admin Mac',
        publicKeyPem: adminKeys.publicKeyPem,
      })
      await store.verifySshChallenge({
        tenantId,
        challengeId: begunAdmin.challengeId,
        nonce: begunAdmin.nonce,
        memberId: 'alice-admin',
        deviceId: begunAdmin.deviceId,
        publicKeyFingerprint: adminKeys.publicKeyFingerprint,
        verifiedSshPrincipal: 'alice@host',
        sshKeyKind: 'admin_personal',
      })
      const adminEnrolled = await client.completeFirstAdminEnrollment({
        enrollmentId: begunAdmin.enrollmentId,
        challengeId: begunAdmin.challengeId,
        signatureBase64: signDeviceProof(adminKeys.privateKeyPem, begunAdmin.proofChallenge),
      })
      const adminSession = adminEnrolled.adminSession.sessionToken

      const enrollMember = async (memberId: string, displayName: string, projects: readonly string[]) => {
        const inv = await client.createInvitation(adminSession, {
          intendedMemberId: memberId,
          intendedDisplayName: displayName,
          authorizedProjects: projects,
        })
        const keys = generateDeviceKeyPair()
        const claim = await client.claimInvitation({ inviteCode: inv.inviteCode, publicKeyPem: keys.publicKeyPem })
        await client.confirmMemberEnrollment(adminSession, {
          enrollmentId: claim.enrollmentId,
          verificationCode: claim.verificationCode,
        })
        const done = await client.completeMemberEnrollment({
          enrollmentId: claim.enrollmentId,
          signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
        })
        return { ...done, keys }
      }

      const bob = await enrollMember('bob', 'Bob Dual Member', ['proj-alpha', 'proj-beta'])
      const carol = await enrollMember('carol', 'Carol Alpha Manager', ['proj-alpha'])
      const dave = await enrollMember('dave', 'Dave Beta Manager', ['proj-beta'])

      await client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })
      await client.setProjectManager(adminSession, { projectCode: 'proj-beta', memberId: 'dave', status: 'active' })

      const approveInSingleInbox = async (
        manager: { readonly deviceToken: string; readonly keys: { readonly privateKeyPem: string } },
        publicationId: string,
      ) => {
        const rec = await client.getProjectPublication(manager.deviceToken, publicationId, {
          includeProjectDetails: true,
        })
        const challenge = await client.issueProjectPublicationChallenge(manager.deviceToken, {
          publicationId: rec.publicationId,
          action: 'approve',
          expectedTaskId: rec.taskId,
          expectedRevisionId: rec.revisionId,
          expectedDestinationChatId: rec.destinationChatId,
          expectedBindingDigest: rec.bindingDigest,
          expectedSummarySha256: rec.summarySha256,
        })
        return client.decideProjectPublication(undefined, {
          publicationId: rec.publicationId,
          decision: 'approve',
          expectedTaskId: rec.taskId,
          expectedRevisionId: rec.revisionId,
          expectedDestinationChatId: rec.destinationChatId,
          expectedBindingDigest: rec.bindingDigest,
          expectedSummarySha256: rec.summarySha256,
          actionProof: {
            deviceId: challenge.deviceId,
            challengeId: challenge.challengeId,
            signatureBase64: signDeviceProof(manager.keys.privateKeyPem, challenge.proofPayload),
          },
        })
      }

      const dshHome = join(root, 'bob-dsh-home')
      const bobWsDir = join(root, 'bob-local-ws')
      const bobDownloadsDir = join(root, 'bob-downloads', 'nested')
      await mkdir(bobWsDir, { recursive: true })
      await mkdir(bobDownloadsDir, { recursive: true })
      desktopCtx = await bootMinimalDesktopHost(dshHome, bobWsDir)
      await desktopCtx.plugin(DesktopIm, { configPath: join(dshHome, 'im-config.json') })

      const bridge = createCloudProjectHubBridge(async () => ({
        client,
        deviceToken: bob.deviceToken,
        memberId: 'bob',
        organizationName: 'Sharing E2E Org',
      }))
      desktopCtx.projectWorkspaces.registerCloudBridge(bridge)

      // Seed proj-alpha assets (project_members + narrow)
      const alphaMembersBuf = Buffer.from('# Proj-Alpha Confidential Donor Roadmap\nStrictly proj-alpha.\n', 'utf8')
      const alphaMembersSha = sha256Hex(alphaMembersBuf)
      const alphaNarrowBuf = Buffer.from('# Proj-Alpha Narrow Allowlist Notes\nStrictly allowlist.\n', 'utf8')
      const alphaNarrowSha = sha256Hex(alphaNarrowBuf)

      await desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'vault/alpha-members.md',
        contentType: 'text/markdown',
        contentBase64: alphaMembersBuf.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'seed-alpha-members',
        destinationAudienceScope: 'project_members',
      })
      await desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'vault/alpha-narrow.md',
        contentType: 'text/markdown',
        contentBase64: alphaNarrowBuf.toString('base64'),
        expectedBaseDigest: null,
        operationId: 'seed-alpha-narrow',
        destinationAudienceScope: 'narrow',
      })

      const dlMembers = await desktopCtx.desktopProjectWorkspace.downloadCloudAssetToLocal({
        projectCode: 'proj-alpha',
        relativePath: 'vault/alpha-members.md',
        destinationDir: bobWsDir,
        expectedDigest: alphaMembersSha,
      })
      const dlNarrow = await desktopCtx.desktopProjectWorkspace.downloadCloudAssetToLocal({
        projectCode: 'proj-alpha',
        relativePath: 'vault/alpha-narrow.md',
        destinationDir: bobDownloadsDir,
        expectedDigest: alphaNarrowSha,
      })

      // 1A + 1B: Unchanged proj-alpha project_members & narrow refused BEFORE any HTTP beginAssetUpload call!
      const beginUploadSpy = vi.spyOn(RemoteResidentAdminClient.prototype, 'beginProjectAssetUpload')
      try {
        await expect(desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
          projectCode: 'proj-beta',
          relativePath: 'leaked/members-cont.md',
          contentType: 'text/markdown',
          contentBase64: '',
          expectedBaseDigest: null,
          operationId: 'e2e-1a-cont',
          sourceLocalPath: dlMembers.localPath,
          expectedContinuationDigest: alphaMembersSha,
          destinationAudienceScope: 'project_members',
        })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

        await expect(desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
          projectCode: 'proj-beta',
          relativePath: 'leaked/members-picker.md',
          contentType: 'text/markdown',
          contentBase64: alphaMembersBuf.toString('base64'),
          expectedBaseDigest: null,
          operationId: 'e2e-1a-picker',
          sourceFileName: 'alpha-members.md',
        })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

        await expect(desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
          projectCode: 'proj-beta',
          relativePath: 'leaked/narrow-equal.md',
          contentType: 'text/markdown',
          contentBase64: '',
          expectedBaseDigest: null,
          operationId: 'e2e-1b-narrow',
          sourceLocalPath: dlNarrow.localPath,
          expectedContinuationDigest: alphaNarrowSha,
          destinationAudienceScope: 'narrow',
        })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })
        expect(beginUploadSpy).not.toHaveBeenCalled()
      } finally {
        beginUploadSpy.mockRestore()
      }

      // 1C: Dave's proj-beta self-approval is rejected while Carol's proj-alpha -> proj-beta release succeeds!
      const daveSelf = await client.requestRenewedDisclosureReview(bob.deviceToken, {
        projectCode: 'proj-beta',
        boundDigest: alphaNarrowSha,
        destinationAudienceScope: 'project_members',
        reason: 'Invalid destination self-approval',
      })
      await approveInSingleInbox(dave, daveSelf.publicationId!)
      await expect(desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'leaked/dave-self.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'e2e-1c-dave',
        sourceLocalPath: dlNarrow.localPath,
        expectedContinuationDigest: alphaNarrowSha,
        destinationAudienceScope: 'project_members',
        disclosure: { explicitReleaseApprovalId: daveSelf.approval.approvalId },
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

      const carolBetaRelease = await client.requestRenewedDisclosureReview(bob.deviceToken, {
        projectCode: 'proj-alpha',
        destinationProjectCode: 'proj-beta',
        boundDigest: alphaNarrowSha,
        destinationAudienceScope: 'project_members',
        sourcePath: 'vault/alpha-narrow.md',
        reason: 'Legitimate alpha -> beta release',
      })
      await approveInSingleInbox(carol, carolBetaRelease.publicationId!)
      const carolReleased = await desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-beta',
        relativePath: 'released/carol-approved.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'e2e-1c-carol',
        sourceLocalPath: dlNarrow.localPath,
        expectedContinuationDigest: alphaNarrowSha,
        destinationAudienceScope: 'project_members',
        disclosure: { explicitReleaseApprovalId: carolBetaRelease.approval.approvalId },
      })
      expect(carolReleased.asset.currentDigest).toBe(alphaNarrowSha)

      // 2A: CloudPublishStore blocks unchanged project_members widening to organization_wide AND cross-project
      //     employee attachment locally BEFORE transmitting any bytes over HTTPS, while allowing multi-file clean siblings!
      await writeFile(join(bobWsDir, 'clean-guidelines.md'), '# Clean Local Guidelines\nNew independent guidance.\n')
      let orgDeviceToken: string | undefined
      let orgDeviceKey: string | undefined
      let pendingKey: string | undefined
      const storeOwner: CloudPublishStoreOwner = {
        getAdminToken: async () => undefined,
        setAdminToken: async () => {},
        clearAdminToken: async () => {},
        getOrgDeviceToken: async () => orgDeviceToken,
        setOrgDeviceToken: async (t) => { orgDeviceToken = t },
        clearOrgDeviceToken: async () => { orgDeviceToken = undefined },
        getOrgDevicePrivateKey: async () => orgDeviceKey,
        setOrgDevicePrivateKey: async (k) => { orgDeviceKey = k },
        clearOrgDevicePrivateKey: async () => { orgDeviceKey = undefined },
        getPendingEnrollmentPrivateKey: async () => pendingKey,
        setPendingEnrollmentPrivateKey: async (k) => { pendingKey = k },
        clearPendingEnrollmentPrivateKey: async () => { pendingKey = undefined },
        getAssistants: () => ({
          listProfiles: async () => [{
            id: 'emp-e2e',
            name: 'E2E Employee',
            responsibility: 'Test employee',
            instructions: 'Help the project.',
            defaultModel: ROUTE,
            capabilities: { allowedTools: ['read'] },
            revision: 1,
            updatedAt: Date.now(),
          }] as never,
          getProfile: async () => ({
            id: 'emp-e2e',
            name: 'E2E Employee',
            responsibility: 'Test employee',
            instructions: 'Help the project.',
            defaultModel: ROUTE,
            capabilities: { allowedTools: ['read'] },
            revision: 1,
            updatedAt: Date.now(),
          }) as never,
          listTeams: async () => [],
          getTeam: async () => undefined,
          listSeats: async () => [],
        }),
        listLocalProviders: () => ['deepseek-official'],
        getLocalFeishuSnapshot: async () => EMPTY_IM_SNAPSHOT,
        disableLocalFeishu: async () => EMPTY_IM_SNAPSHOT,
        cancelLocalFeishuPairing: async () => EMPTY_IM_SNAPSHOT,
        inspectLocalDisclosureEvidence: req => desktopCtx!.projectWorkspaces.inspectLocalDisclosureEvidence(req),
      }
      const bobDesktopInv = await client.createInvitation(adminSession, {
        intendedMemberId: 'bob',
        intendedDisplayName: 'Bob Dual Member',
        authorizedProjects,
        intendedFeishuPerson: BOB_PERSON,
      })
      const bobStoreDir = join(root, 'bob-publish-store')
      await mkdir(bobStoreDir, { recursive: true, mode: 0o700 })
      const publishStore = new CloudPublishStore(bobStoreDir, storeOwner)
      await publishStore.load()
      const bobClaimed = await publishStore.claimCloudInvite({
        endpointUrl,
        caCertPem: cert.caPem,
        serverCertSha256: cert.sha256,
        inviteCode: bobDesktopInv.inviteCode,
        deviceLabel: 'Bob Desktop Mac',
      })
      await client.confirmMemberEnrollment(adminSession, {
        enrollmentId: bobClaimed.enrollment.enrollmentId,
        verificationCode: bobClaimed.enrollment.verificationCode,
      })
      await publishStore.completeCloudInvite(bobClaimed.enrollment.enrollmentId)

      const releaseFiles = await publishStore.listWorkspaceReleaseFiles(bobWsDir)
      const toReviewedFiles = (files: typeof releaseFiles.files) => files.map((f) => {
        if (f.sha256 === null) throw new Error(`Missing sha256 for ${f.relativePath}`)
        return { relativePath: f.relativePath, bytes: f.bytes, sha256: f.sha256 }
      })
      const alphaReviewed = toReviewedFiles(releaseFiles.files.filter(f => f.relativePath === 'alpha-members.md'))
      const bothReviewed = toReviewedFiles(releaseFiles.files.filter(
        f => f.relativePath === 'clean-guidelines.md' || f.relativePath === 'alpha-members.md',
      ))

      const submitPubSpy = vi.spyOn(RemoteResidentAdminClient.prototype, 'submitPublicationRequest')
      try {
        // Widening unchanged project_members -> organization_wide refused locally before HTTP!
        await expect(publishStore.submitPublicationRequest({
          sourceKind: 'employee',
          sourceId: 'emp-e2e',
          workspaceDir: bobWsDir,
          selectedRelativePaths: ['alpha-members.md'],
          guidelinesFile: 'alpha-members.md',
          reviewedFiles: alphaReviewed,
          projectCode: 'proj-alpha',
          defaultModelRoute: ROUTE,
          defaultModelCredentialRef: 'cred-1',
          audienceScope: 'organization_wide',
          organizationWideConfirmed: true,
        })).rejects.toMatchObject({ code: 'AUDIENCE_ESCALATION_BLOCKED' })

        // Cross-project employee attachment (proj-alpha file -> proj-beta employee) refused locally before HTTP!
        await expect(publishStore.submitPublicationRequest({
          sourceKind: 'employee',
          sourceId: 'emp-e2e',
          workspaceDir: bobWsDir,
          selectedRelativePaths: ['clean-guidelines.md', 'alpha-members.md'],
          guidelinesFile: 'clean-guidelines.md',
          reviewedFiles: bothReviewed,
          projectCode: 'proj-beta',
          defaultModelRoute: ROUTE,
          defaultModelCredentialRef: 'cred-1',
          audienceScope: 'project_members',
          organizationWideConfirmed: false,
        })).rejects.toMatchObject({ code: 'AUDIENCE_ESCALATION_BLOCKED' })
        expect(submitPubSpy).not.toHaveBeenCalled()
      } finally {
        submitPubSpy.mockRestore()
      }

      // Multi-file same-project (clean-guidelines.md + unchanged proj-alpha alpha-members.md -> proj-alpha project_members) SUCCEEDS!
      const sameProjMultiOk = await publishStore.submitPublicationRequest({
        sourceKind: 'employee',
        sourceId: 'emp-e2e',
        workspaceDir: bobWsDir,
        selectedRelativePaths: ['clean-guidelines.md', 'alpha-members.md'],
        guidelinesFile: 'clean-guidelines.md',
        reviewedFiles: bothReviewed,
        projectCode: 'proj-alpha',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-1',
        audienceScope: 'project_members',
        organizationWideConfirmed: false,
      })
      expect(sameProjMultiOk.request.status).toBe('pending')

      // 2B: Private cloud task deliverable imported through real DesktopIm.importCloudArtifact preserves 'narrow' scope!
      const empAuthorDir = join(root, 'emp-author-clean')
      await mkdir(empAuthorDir, { recursive: true })
      await writeFile(join(empAuthorDir, 'guidelines.md'), '# Guidelines\n')
      const derivedEmp = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: 'emp-alpha-priv',
            name: 'Alpha Private Assistant',
            responsibility: 'Assist project members',
            instructions: 'Follow project rules',
            defaultModel: ROUTE,
            capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
            revision: 1,
          },
        },
        workspaceDir: empAuthorDir,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        tenantId,
        projectCode: 'proj-alpha',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-1',
        inventory,
      })
      const empSub = await client.submitPublicationRequest(bob.deviceToken, {
        submissionRequestId: 'sub-emp-alpha-priv',
        manifest: derivedEmp.manifest,
        files: derivedEmp.files,
        audienceScope: 'project_members',
        includeProjectDetails: true,
      })
      const empApproved = await client.decidePublicationRequest(adminSession, {
        requestId: empSub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: empSub.request.candidateRevisionId,
        expectedManifestDigest: empSub.request.manifestDigest,
        expectedAudienceDigest: empSub.request.requestedAudienceDigest,
        expectedAudienceScope: 'project_members',
        includeProjectDetails: true,
        autoActivate: true,
      })
      const activeRev = empApproved.revision!
      const adminActor = store.authenticateAdminSessionToken(adminSession)
      const pBegin = await store.beginParticipantVerification(adminActor, {
        appId: APP_ID,
        projectCode: 'proj-alpha',
        label: 'Bob Dual Member',
        memberId: 'bob',
      })
      await store.consumeParticipantVerificationChallenge({
        appId: APP_ID,
        tenantId: FEISHU_TENANT,
        chatId: 'oc_dm_bob_e2e',
        chatType: 'p2p',
        sender: BOB_PERSON,
        text: pBegin.code,
        eventId: 'evt_verify_bob_e2e',
      })
      await store.confirmParticipantGrant(adminActor, { challengeId: pBegin.challenge.challengeId })

      const bobPersonKey = personKey(BOB_PERSON)
      await artifactStore.recordTaskAdmitted({
        tenantId,
        projectCode: 'proj-alpha',
        taskId: 'priv-task-e2e-1',
        deliveryKey: 'priv-delivery-e2e-1',
        employeeId: 'emp-alpha-priv',
        revisionId: activeRev.revisionId,
        generation: activeRev.generation,
        snapshotVersion: activeRev.snapshotVersion ?? 'snap-1',
        ownerPersonKey: bobPersonKey,
        ownerMemberId: 'bob',
        originAudience: 'private',
        recipientPolicy: 'dm_only',
        boundGroupChatId: null,
        title: 'Private Compensation Draft',
      })
      await artifactStore.recordTaskExecutionOutcome('priv-delivery-e2e-1', {
        executionStatus: 'completed',
        resultText: 'Private compensation draft prepared for Bob.',
      })
      await artifactStore.recordTaskDeliverySettlement('priv-delivery-e2e-1', {
        deliveryStatus: 'sent',
        deliveryMessageId: 'om_dm_bob_e2e',
        deliveryDestination: 'oc_dm_bob_e2e',
      })
      const privDeliverableBuf = Buffer.from('# Private Deliverable E2E\nStrictly Bob only.\n', 'utf8')
      const privDeliverableSha = sha256Hex(privDeliverableBuf)
      const sealedPrivate = await artifactStore.sealArtifactVersion({
        tenantId,
        projectCode: 'proj-alpha',
        taskId: 'priv-task-e2e-1',
        deliveryKey: 'priv-delivery-e2e-1',
        employeeId: 'emp-alpha-priv',
        revisionId: activeRev.revisionId,
        generation: activeRev.generation,
        snapshotVersion: activeRev.snapshotVersion ?? 'snap-1',
        kind: 'report',
        title: 'Private Compensation Draft',
        fileName: 'private-memo.md',
        mimeType: 'text/markdown',
        content: privDeliverableBuf,
        ownerPersonKey: bobPersonKey,
        ownerMemberId: 'bob',
        originAudience: 'private',
        boundGroupChatId: null,
        sourceRefs: [],
      })

      // Enroll DesktopIm service on Bob's Desktop Host and import via real DesktopIm.importCloudArtifact!
      const bobImInv = await client.createInvitation(adminSession, {
        intendedMemberId: 'bob',
        intendedDisplayName: 'Bob Dual Member',
        authorizedProjects,
        intendedFeishuPerson: BOB_PERSON,
      })
      const claimedIm = await desktopCtx.desktopIm.claimCloudInvite({
        endpointUrl,
        caCertPem: cert.caPem,
        serverCertSha256: cert.sha256,
        inviteCode: bobImInv.inviteCode,
        deviceLabel: 'Bob DesktopIm Mac',
      })
      await client.confirmMemberEnrollment(adminSession, {
        enrollmentId: claimedIm.enrollment.enrollmentId,
        verificationCode: claimedIm.enrollment.verificationCode,
      })
      await desktopCtx.desktopIm.completeCloudInvite(claimedIm.enrollment.enrollmentId)

      const importDir = join(root, 'bob-imported')
      await mkdir(importDir, { recursive: true })
      const imported = await desktopCtx.desktopIm.importCloudArtifact({
        taskId: 'priv-task-e2e-1',
        artifactId: sealedPrivate.artifactId,
        version: sealedPrivate.version,
        expectedSha256: privDeliverableSha,
        targetDirectory: importDir,
        collisionPolicy: 'fail',
      })
      expect(imported.sourceAudienceScope).toBe('narrow')

      const conts = await desktopCtx.desktopProjectWorkspace.listDownloadedCloudContinuations()
      const importedView = conts.find(c => c.localPath === imported.importedPath)
      expect(importedView?.sourceAudienceScope).toBe('narrow')

      // Uploading unchanged private deliverable into shared proj-alpha vault MUST FAIL CLOSED before HTTP!
      await expect(desktopCtx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'shared/leaked-private.md',
        contentType: 'text/markdown',
        contentBase64: '',
        expectedBaseDigest: null,
        operationId: 'e2e-priv-blocked',
        sourceLocalPath: imported.importedPath,
        expectedContinuationDigest: privDeliverableSha,
        destinationAudienceScope: 'project_members',
      })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

      // 3. Multi-file direct publication & decidePublicationRequest live manager revocation recheck:
      //    Carol approves proj-alpha -> proj-beta (project_members) release for alphaMembersSha; Bob submits a
      //    proj-beta publication request attaching clean-guidelines.md + alpha-members.md; then Carol is revoked
      //    as proj-alpha manager BEFORE decidePublicationRequest -> MUST FAIL CLOSED at final approval!
      const carolBetaPubRel = await client.requestRenewedDisclosureReview(bob.deviceToken, {
        projectCode: 'proj-alpha',
        destinationProjectCode: 'proj-beta',
        boundDigest: alphaMembersSha,
        destinationAudienceScope: 'project_members',
        sourcePath: 'vault/alpha-members.md',
        reason: 'Cross-project employee attachment release',
      })
      await approveInSingleInbox(carol, carolBetaPubRel.publicationId!)

      const crossBetaSub = await publishStore.submitPublicationRequest({
        sourceKind: 'employee',
        sourceId: 'emp-e2e',
        workspaceDir: bobWsDir,
        selectedRelativePaths: ['clean-guidelines.md', 'alpha-members.md'],
        guidelinesFile: 'clean-guidelines.md',
        reviewedFiles: bothReviewed,
        projectCode: 'proj-beta',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-1',
        audienceScope: 'project_members',
        organizationWideConfirmed: false,
        fileDisclosures: {
          'alpha-members.md': {
            explicitReleaseApprovalId: carolBetaPubRel.approval.approvalId,
          },
        },
      })
      expect(crossBetaSub.request.status).toBe('pending')

      await client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'revoked' })
      await expect(client.decidePublicationRequest(adminSession, {
        requestId: crossBetaSub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: crossBetaSub.request.candidateRevisionId,
        expectedManifestDigest: crossBetaSub.request.manifestDigest,
        expectedAudienceDigest: crossBetaSub.request.requestedAudienceDigest,
        expectedAudienceScope: 'project_members',
        includeProjectDetails: true,
      })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

      // Re-activating Carol allows final approval cleanly!
      await client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })
      const crossBetaApproved = await client.decidePublicationRequest(adminSession, {
        requestId: crossBetaSub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: crossBetaSub.request.candidateRevisionId,
        expectedManifestDigest: crossBetaSub.request.manifestDigest,
        expectedAudienceDigest: crossBetaSub.request.requestedAudienceDigest,
        expectedAudienceScope: 'project_members',
        includeProjectDetails: true,
      })
      expect(crossBetaApproved.request.status).toBe('activated')
    } finally {
      await desktopCtx?.fiber.dispose().catch(() => undefined)
      await server?.close().catch(() => undefined)
      await facility?.closeAll().catch(() => undefined)
      await sqlite?.close().catch(() => undefined)
      unreg?.()
      await serverCtx.fiber.dispose().catch(() => undefined)
    }
  }, 60_000)
})
