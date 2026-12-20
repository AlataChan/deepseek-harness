/**
 * Core P1 Milestone 3 verification suite (Linux runtime & HTTPS):
 * - Real multi-project active target pointers `(tenantId, projectCode, publishedTargetId)`
 *   independent across projects and separate from legacy IM single active state.
 * - Supersession keeping previously admitted runs pinned while new assignments route to successor.
 * - Withdrawal immediately blocking new assignments & suppressing pinned runs.
 * - Rollback revalidating verified prior revisions without lifting active revocations or disables.
 * - Idempotent content-bound `(projectCode, assignmentId)` private task admission separate from
 *   IM delivery keys and tool-free shared chat, plus `409 ASSIGNMENT_PAYLOAD_CONFLICT` on mismatch.
 * - Deterministic two-phase crash recovery (`pending_admission` -> `admitted` or `suppressed`).
 * - Server-derived ownership & `FORGED_OWNERSHIP_REJECTED` rejection; private task isolation.
 * - Standing-team (`document` / `case` / `comms`) execution strictly gated on qualified live
 *   provisioner readiness with immutable seat + modelRoute pins and collaboration credential scope.
 * - Joined cloud project discovery returning strictly authorized projects without SSH or host admin UI.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CredentialAccessDeniedError, assertActiveCredentialScopeAllows } from '@deepseek-ai/dsh-credentials'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CloudDeploymentStore,
  CloudProjectWorkspaceService,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  PRIVATE_PILOT_TOOLS,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
  RemoteResidentAdminClient,
  ResidentAdminClientError,
  ResidentAdminTlsServer,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  cloudDeploymentDomainSpec,
  cloudProjectWorkspaceDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  initAdminRegister,
  signDeviceProof,
  type StandingTeamReadiness,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const ROUTE_A = { provider: 'deepseek-official', model: 'deepseek-chat' } as const
const ROUTE_B = { provider: 'deepseek-official', model: 'deepseek-reasoner' } as const

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      // Best-effort fixture cleanup.
    }
  }
})

async function generateTestCert(dir: string): Promise<{ certPath: string; keyPath: string; caPem: string; sha256: string }> {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  await chmod(keyPath, 0o600)
  const caPem = await readFile(certPath, 'utf8')
  const sha256 = new X509Certificate(caPem).fingerprint256.replaceAll(':', '').toLowerCase()
  return { certPath, keyPath, caPem, sha256 }
}

async function createMultiProjectHarness(options?: {
  readonly tenantId?: string
  readonly initialStandingTeams?: StandingTeamReadiness
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-m3-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const tenantId = options?.tenantId ?? 'tenant-m3'
  const sqlitePath = join(root, 'tenant-runtime.sqlite')
  const publishRoot = join(root, 'publish')
  const projectsRoot = join(root, 'projects')
  const registerPath = join(root, 'admin-register.json')
  await mkdir(publishRoot, { recursive: true, mode: 0o700 })
  await mkdir(projectsRoot, { recursive: true, mode: 0o700 })
  const cert = await generateTestCert(root)

  await initAdminRegister({
    registerPath,
    tenantId,
    organizationName: 'Multi-Project Org',
    firstAdmin: {
      memberId: 'alice',
      displayName: 'Alice Host Admin',
      sshPrincipal: 'alice@host',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
    },
    hostActor: 'it-root',
  })

  let standingReadiness: StandingTeamReadiness = options?.initialStandingTeams ?? {
    qualified: false,
    supportedTemplates: [],
  }

  const getInventory = () => createLinuxCapabilityInventory({
    tenantId,
    installedTools: [
      ...PRIVATE_PILOT_TOOLS,
      ...TEAM_LEAD_PILOT_TOOLS,
      ...TEAM_SEAT_PILOT_TOOLS,
      ...PROJECT_MATERIAL_TOOLS,
      PROJECT_PLAN_QUERY_TOOL,
      PROJECT_PLAN_MUTATE_TOOL,
      PROJECT_KB_RETRIEVE_TOOL,
      PROJECT_KB_READ_TOOL,
      PROJECT_ASSET_PULL_TOOL,
      PROJECT_ASSET_PUSH_TOOL,
    ],
    supportedStandingTeams: standingReadiness.qualified ? [...standingReadiness.supportedTemplates] : [],
    availableModelRoutes: [ROUTE_A, ROUTE_B],
    provisionedModelCredentialRefs: ['cred-1'],
    authorizedProjects: ['proj-alpha', 'proj-beta'],
    manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
    projectsQualified: true,
  })

  const openRuntime = async () => {
    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
    const unreg = ctx.storage.backend.register(`sqlite:${tenantId}`, sqlite)
    const facility = new DomainFacility(ctx, { backend: `sqlite:${tenantId}`, routes: {} })
    const store = await CloudDeploymentStore.open({
      domain: await facility.open(cloudDeploymentDomainSpec),
      stateDirectory: root,
      publishRoot,
      sqlitePath,
      getInventory,
      initialSeed: { projectCode: 'proj-alpha', ingressEnabled: false },
      adminRegisterPath: registerPath,
      enforceRegisterPermissions: false,
      organizationName: 'Multi-Project Org',
    })
    const projectWorkspace = new CloudProjectWorkspaceService({
      domain: await facility.open(cloudProjectWorkspaceDomainSpec),
      deploymentStore: store,
      projectsRoot,
      getStandingTeamReadiness: () => standingReadiness,
      allowAdmissionOnlyForTest: true,
    })
    store.attachProjectReadinessHook(() => Promise.resolve({
      version: 1,
      tenantId,
      planServiceMounted: true,
      vaultServiceMounted: true,
      kbProviderReady: true,
      confinedWorkerReady: true,
      standingTeamsQualified: standingReadiness.qualified,
      supportedStandingTeams: standingReadiness.qualified ? [...standingReadiness.supportedTemplates] : [],
      tools: {
        planQueryRegistered: true,
        planMutateRegistered: true,
        kbRetrieveRegistered: true,
        kbReadRegistered: true,
        assetPullRegistered: true,
        assetPushRegistered: true,
      },
      disabledCapabilities: [...store.listDisabledProjectCapabilities()],
    }))
    const server = new ResidentAdminTlsServer(
      { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      projectWorkspace,
    )
    const addr = await server.listen()
    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${addr.port}`,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
    })
    const close = async () => {
      await server.close().catch(() => undefined)
      await facility.closeAll().catch(() => undefined)
      await sqlite.close().catch(() => undefined)
      unreg()
      await ctx.fiber.dispose().catch(() => undefined)
    }
    return { store, projectWorkspace, server, client, close }
  }

  let runtime = await openRuntime()
  cleanups.push(() => runtime.close())

  const restart = async () => {
    await runtime.close()
    runtime = await openRuntime()
    await runtime.projectWorkspace.reconcilePendingAssignments()
    return runtime
  }

  const enrollFirstAdmin = async () => {
    const keys = generateDeviceKeyPair()
    const begun = await runtime.client.beginFirstAdminEnrollment({
      memberId: 'alice',
      deviceLabel: 'Alice Admin',
      publicKeyPem: keys.publicKeyPem,
    })
    await runtime.store.verifySshChallenge({
      tenantId,
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'alice',
      deviceId: begun.deviceId,
      publicKeyFingerprint: keys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@host',
      sshKeyKind: 'admin_personal',
    })
    return runtime.client.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
    })
  }

  const enrollMember = async (adminSession: string, memberId: string, displayName: string, authorizedProjects: readonly string[]) => {
    const inv = await runtime.client.createInvitation(adminSession, {
      intendedMemberId: memberId,
      intendedDisplayName: displayName,
      authorizedProjects,
    })
    const keys = generateDeviceKeyPair()
    const claim = await runtime.client.claimInvitation({ inviteCode: inv.inviteCode, publicKeyPem: keys.publicKeyPem })
    await runtime.client.confirmMemberEnrollment(adminSession, {
      enrollmentId: claim.enrollmentId,
      verificationCode: claim.verificationCode,
    })
    return runtime.client.completeMemberEnrollment({
      enrollmentId: claim.enrollmentId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
    })
  }

  const publishEmployee = async (params: {
    readonly authorToken: string
    readonly adminSession: string
    readonly projectCode: string
    readonly employeeId: string
    readonly name: string
    readonly revision: number
    readonly submissionId: string
    readonly content: string
  }) => {
    const ws = join(root, `ws-${params.submissionId}`)
    await mkdir(ws, { recursive: true })
    await writeFile(join(ws, 'guidelines.md'), params.content, 'utf8')
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: params.employeeId,
          name: params.name,
          responsibility: `Run ${params.name}`,
          instructions: `Prompt for ${params.name} r${params.revision}`,
          defaultModel: ROUTE_A,
          capabilities: {
            allowedTools: [...PRIVATE_PILOT_TOOLS],
          },
          revision: params.revision,
        },
      },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId,
      projectCode: params.projectCode,
      defaultModelRoute: ROUTE_A,
      defaultModelCredentialRef: 'cred-1',
      inventory: getInventory(),
      projectGrants: {
        private: {
          planQuery: true,
          planMutate: true,
          kbRetrieve: true,
          kbRead: true,
          assetPull: true,
          assetPush: false,
        },
        group: {
          planQuery: false,
          planMutate: false,
          kbRetrieve: false,
          kbRead: false,
          assetPull: false,
          assetPush: false,
        },
      },
    })
    const sub = await runtime.client.submitPublicationRequest(params.authorToken, {
      submissionRequestId: params.submissionId,
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })
    return runtime.client.decidePublicationRequest(params.adminSession, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      includeProjectDetails: true,
      autoActivate: true,
    })
  }

  return {
    root,
    tenantId,
    get runtime() { return runtime },
    getInventory,
    setStandingReadiness(next: StandingTeamReadiness) { standingReadiness = next },
    restart,
    enrollFirstAdmin,
    enrollMember,
    publishEmployee,
  }
}

describe('P1 Milestone 3 · Multi-project active target lifecycle, idempotent assignments, crash recovery, and standing teams', () => {
  it('isolates multi-project active target pointers across projects, enforces idempotent/conflicting assignments, crash recovery, withdrawal, and rollback preserving disables', async () => {
    const fx = await createMultiProjectHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Alpha', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Alpha Manager', ['proj-alpha'])
    const dave = await fx.enrollMember(adminSession, 'dave', 'Dave Beta', ['proj-beta'])

    // Designate Carol (NOT host admin Alice) as project manager for proj-alpha!
    await fx.runtime.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'carol',
      status: 'active',
    })

    // 1. Activate emp-alpha on proj-alpha (rev1) AND emp-beta on proj-beta (rev2) independently!
    const alphaV1 = await fx.publishEmployee({
      authorToken: bob.deviceToken,
      adminSession,
      projectCode: 'proj-alpha',
      employeeId: 'emp-alpha',
      name: 'Alpha Analyst',
      revision: 1,
      submissionId: 'sub-alpha-v1',
      content: '# Alpha v1\n',
    })
    const alphaRev1 = alphaV1.revision!.revisionId

    const betaV1 = await fx.publishEmployee({
      authorToken: dave.deviceToken,
      adminSession,
      projectCode: 'proj-beta',
      employeeId: 'emp-beta',
      name: 'Beta Analyst',
      revision: 1,
      submissionId: 'sub-beta-v1',
      content: '# Beta v1\n',
    })
    const betaRev1 = betaV1.revision!.revisionId

    // Both projects independently list ONLY their own active targets (no cross-project overwrite or leak!).
    const bobJoined = await fx.runtime.client.listJoinedCloudProjects(bob.deviceToken)
    expect(bobJoined.map(p => p.projectCode)).toEqual(['proj-alpha'])
    expect(bobJoined[0]?.isDesignatedManager).toBe(false)
    expect(bobJoined[0]?.targets.map(t => [t.publishedTargetId, t.activeRevisionId, t.status])).toEqual([
      ['emp-alpha', alphaRev1, 'active'],
    ])
    const carolJoined = await fx.runtime.client.listJoinedCloudProjects(carol.deviceToken)
    expect(carolJoined[0]?.isDesignatedManager).toBe(true)

    const daveJoined = await fx.runtime.client.listJoinedCloudProjects(dave.deviceToken)
    expect(daveJoined.map(p => p.projectCode)).toEqual(['proj-beta'])
    expect(daveJoined[0]?.targets.map(t => [t.publishedTargetId, t.activeRevisionId, t.status])).toEqual([
      ['emp-beta', betaRev1, 'active'],
    ])
    expect(fx.runtime.store.getRevision(alphaRev1)?.status).toBe('active')
    expect(fx.runtime.store.getRevision(betaRev1)?.status).toBe('active')

    // 2. Bob submits a private assignment pinned to alphaRev1; forged ownership rejected!
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-forged',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Forged owner attempt',
      requesterMemberId: 'carol',
    })).rejects.toMatchObject({ statusCode: 403, code: 'FORGED_OWNERSHIP_REJECTED' })

    const planM = await fx.runtime.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 0,
      operationId: 'op-plan-card-1',
      operations: [{ kind: 'add_item', itemId: 'card-alpha-1', title: 'Draft survey report' }],
    })
    expect(planM.revision).toBe(1)

    const a1 = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-1',
      planItemId: 'card-alpha-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Summarize coastline stations for private review',
    })
    expect(a1.idempotentReplay).toBe(false)
    expect(a1.assignment.pinnedRevisionId).toBe(alphaRev1)
    expect(a1.assignment.ownerMemberId).toBe('bob')
    expect(a1.assignment.status).toBe('admitted')

    // Carol (even as designated project manager!) CANNOT read or cancel Bob's private assignment or see private title in Plan!
    await expect(fx.runtime.client.getProjectAssignment(carol.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-1',
    })).rejects.toMatchObject({ statusCode: 403, code: 'NOT_PRIVATE_TASK_OWNER' })
    expect(await fx.runtime.client.listProjectAssignments(carol.deviceToken, 'proj-alpha')).toEqual([])
    const carolPlan = await fx.runtime.client.queryProjectPlan(carol.deviceToken, { projectCode: 'proj-alpha' })
    expect(carolPlan.items[0]?.privateTaskTitle).toBeNull()
    expect(carolPlan.items[0]?.privateTaskId).toBeNull()

    // 3. Supersede emp-alpha to v2 -> Beta stays untouched, new assignments route to v2,
    // while idempotent retry of assign-1 stays pinned to alphaRev1, and conflicting payload returns 409!
    const alphaV2 = await fx.publishEmployee({
      authorToken: bob.deviceToken,
      adminSession,
      projectCode: 'proj-alpha',
      employeeId: 'emp-alpha',
      name: 'Alpha Analyst',
      revision: 2,
      submissionId: 'sub-alpha-v2',
      content: '# Alpha v2\n',
    })
    const alphaRev2 = alphaV2.revision!.revisionId
    expect(fx.runtime.store.getRevision(betaRev1)?.status).toBe('active')

    const a1Replay = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-1',
      planItemId: 'card-alpha-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Summarize coastline stations for private review',
    })
    expect(a1Replay.idempotentReplay).toBe(true)
    expect(a1Replay.assignment.taskId).toBe(a1.assignment.taskId)
    expect(a1Replay.assignment.pinnedRevisionId).toBe(alphaRev1)

    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-1',
      planItemId: 'card-alpha-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Changed prompt with same assignmentId',
    })).rejects.toMatchObject({ statusCode: 409, code: 'ASSIGNMENT_PAYLOAD_CONFLICT' })

    const a2 = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-2',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Fresh task routed to successor v2',
    })
    expect(a2.assignment.pinnedRevisionId).toBe(alphaRev2)

    // 4. Crash recovery: crash between durable `pending_admission` and commit -> startup reconciles cleanly once!
    const bobDevice = fx.runtime.store.authenticateDeviceToken(bob.deviceToken)
    await expect(fx.runtime.projectWorkspace.submitProjectAssignment(
      bobDevice,
      {
        projectCode: 'proj-alpha',
        assignmentId: 'assign-crash-1',
        targetKind: 'employee',
        targetId: 'emp-alpha',
        prompt: 'Survive crash during admission',
      },
      {
        onAfterPendingBeforeAdmit: () => {
          throw new Error('SIMULATED_CRASH_BEFORE_ADMIT')
        },
      },
    )).rejects.toThrow('SIMULATED_CRASH_BEFORE_ADMIT')

    await fx.restart()
    const recovered = await fx.runtime.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-crash-1',
    })
    expect(recovered.status).toBe('admitted')
    expect(recovered.pinnedRevisionId).toBe(alphaRev2)

    // 5. Undesignated host admin Alice CANNOT roll back or withdraw proj-alpha targets!
    await expect(fx.runtime.client.rollbackProjectTarget(alice.deviceToken, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'emp-alpha',
      targetRevisionId: alphaRev1,
      expectedActiveRevisionId: alphaRev2,
      reason: 'Unauthorized host admin rollback',
    })).rejects.toMatchObject({ statusCode: 403 })

    // Live capability disable on emp-alpha MUST survive Carol's target rollback back to alphaRev1!
    await fx.runtime.client.disableProjectCapability(adminSession, {
      employeeId: 'emp-alpha',
      projectCode: 'proj-alpha',
      capability: PROJECT_PLAN_MUTATE_TOOL,
      audience: 'private',
      expectedAuthorizationSeq: fx.runtime.store.currentAuthorizationSeq(),
      operationId: 'op-disable-before-target-rollback',
      reason: 'Stop plan mutations',
    })
    const rolled = await fx.runtime.client.rollbackProjectTarget(carol.deviceToken, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'emp-alpha',
      targetRevisionId: alphaRev1,
      expectedActiveRevisionId: alphaRev2,
      reason: 'Revert to verified v1',
    })
    expect(rolled.activeRevisionId).toBe(alphaRev1)
    expect(fx.runtime.store.listDisabledProjectCapabilities('emp-alpha', 'proj-alpha')).toHaveLength(1)
    // Pinned assign-2 remains pinned to alphaRev2!
    const a2AfterRollback = await fx.runtime.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-2',
    })
    expect(a2AfterRollback.pinnedRevisionId).toBe(alphaRev2)

    // 6. Withdrawal by designated project manager Carol immediately blocks new assignments AND suppresses pinned reads,
    // without touching proj-beta!
    const withdrawn = await fx.runtime.client.withdrawProjectTarget(carol.deviceToken, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'emp-alpha',
      reason: 'Withdrawn for audit',
    })
    expect(withdrawn.status).toBe('withdrawn')
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-after-withdraw',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Should be blocked',
    })).rejects.toMatchObject({ statusCode: 403, code: 'TARGET_WITHDRAWN' })
    await expect(fx.runtime.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-1',
    })).rejects.toMatchObject({ statusCode: 403 })
    // proj-beta remains completely operational!
    const betaAssign = await fx.runtime.client.submitProjectAssignment(dave.deviceToken, {
      projectCode: 'proj-beta',
      assignmentId: 'beta-assign-1',
      targetKind: 'employee',
      targetId: 'emp-beta',
      prompt: 'Beta continues uninterrupted',
    })
    expect(betaAssign.assignment.pinnedRevisionId).toBe(betaRev1)
  })

  it('gates approved standing-team (document/case/comms) execution on qualified provisioner readiness, pins seat models, and blocks personal credentials during execution', async () => {
    const fx = await createMultiProjectHarness({
      tenantId: 'tenant-m3-teams',
      initialStandingTeams: { qualified: true, supportedTemplates: ['document', 'case', 'comms'] },
    })
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Team Member', ['proj-alpha'])

    // Publish & activate an approved v6 standing_team ('document') with immutable multi-seat model pins!
    const ws = join(fx.root, 'ws-doc-team')
    await mkdir(ws, { recursive: true })
    await writeFile(join(ws, 'guidelines.md'), '# Document Standing Team Guidelines\n', 'utf8')
    const derivedTeam = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'standing_team',
        team: {
          id: 'document',
          name: '公文与材料班子',
          coordinatorProfileId: 'doc-lead',
          templateOrigin: 'document',
          revision: 1,
        },
        seats: [
          {
            id: 'seat-doc-lead',
            teamId: 'document',
            profileId: 'doc-lead',
            role: 'coordinator',
            name: '总审校',
            duty: '统筹与终审',
            routeMode: 'fixed',
            modelOverride: ROUTE_B,
          },
          {
            id: 'seat-doc-archivist',
            teamId: 'document',
            profileId: 'doc-worker',
            role: 'teammate',
            name: 'archivist',
            duty: '档案整理',
            routeMode: 'fixed',
            modelOverride: ROUTE_A,
          },
          {
            id: 'seat-doc-drafter',
            teamId: 'document',
            profileId: 'doc-worker',
            role: 'teammate',
            name: 'drafter',
            duty: '初稿撰写',
            routeMode: 'fixed',
            modelOverride: ROUTE_A,
          },
          {
            id: 'seat-doc-metric',
            teamId: 'document',
            profileId: 'doc-worker',
            role: 'teammate',
            name: 'metric-checker',
            duty: '数据校对',
            routeMode: 'fixed',
            modelOverride: ROUTE_A,
          },
          {
            id: 'seat-doc-reviewer',
            teamId: 'document',
            profileId: 'doc-worker',
            role: 'teammate',
            name: 'reviewer',
            duty: '终审复核',
            routeMode: 'fixed',
            modelOverride: ROUTE_B,
          },
        ],
        profiles: [
          {
            id: 'doc-lead',
            name: '总审校',
            responsibility: '统筹与终审',
            instructions: 'Coordinate document drafting',
            defaultModel: ROUTE_B,
            capabilities: {
              allowedTools: [...TEAM_LEAD_PILOT_TOOLS],
            },
            revision: 1,
          },
          {
            id: 'doc-worker',
            name: '文书席位',
            responsibility: '执行文书分工',
            instructions: 'Draft and review structured policy documents',
            defaultModel: ROUTE_A,
            capabilities: {
              allowedTools: [...TEAM_SEAT_PILOT_TOOLS],
            },
            revision: 1,
          },
        ],
      },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE_A,
      defaultModelCredentialRef: 'cred-1',
      inventory: fx.getInventory(),
      projectGrants: {
        private: {
          planQuery: true,
          planMutate: false,
          kbRetrieve: true,
          kbRead: true,
          assetPull: true,
          assetPush: false,
        },
        group: {
          planQuery: false,
          planMutate: false,
          kbRetrieve: false,
          kbRead: false,
          assetPull: false,
          assetPush: false,
        },
      },
    })
    const subTeam = await fx.runtime.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'sub-team-doc-1',
      manifest: derivedTeam.manifest,
      files: derivedTeam.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })
    const approvedTeam = await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: subTeam.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subTeam.request.candidateRevisionId,
      expectedManifestDigest: subTeam.request.manifestDigest,
      expectedAudienceDigest: subTeam.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      includeProjectDetails: true,
      autoActivate: true,
    })
    const teamRevId = approvedTeam.revision!.revisionId

    // 1. If local provisioner qualification drops to FALSE, standing-team assignment MUST fail closed!
    fx.setStandingReadiness({ qualified: false, supportedTemplates: [] })
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'team-blocked-unqualified',
      targetKind: 'standing_team',
      targetId: 'document',
      standingTeamTemplate: 'document',
      prompt: 'Draft report while unqualified',
    })).rejects.toMatchObject({ statusCode: 422, code: 'STANDING_TEAM_NOT_QUALIFIED' })

    // 2. Restore live qualification and attach a synthetic runner that proves personal credentials are blocked
    //    inside the execution scope before resolution!
    fx.setStandingReadiness({ qualified: true, supportedTemplates: ['document', 'case', 'comms'] })
    let personalCredentialDeniedInsideRunner = false
    fx.runtime.projectWorkspace.setAssignmentRunner(async (assignment) => {
      try {
        assertActiveCredentialScopeAllows('resolve', 'PERSONAL_GITHUB_TOKEN')
      } catch (error) {
        if (error instanceof CredentialAccessDeniedError) {
          personalCredentialDeniedInsideRunner = true
        }
      }
      const seatSummary = assignment.pinnedSeats.map(s => `${s.seatId}:${s.modelRoute.model}`).join(',')
      return { resultSummary: `Synthetic standing-team result (${seatSummary})` }
    })

    const admittedTeam = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'team-doc-run-1',
      targetKind: 'standing_team',
      targetId: 'document',
      standingTeamTemplate: 'document',
      prompt: 'Draft clean coastline policy brief',
    })
    expect(['admitted', 'running', 'completed']).toContain(admittedTeam.assignment.status)
    let settledTeam = admittedTeam.assignment
    for (
      let i = 0;
      (settledTeam.status === 'pending_admission' || settledTeam.status === 'admitted' || settledTeam.status === 'running')
      && i < 60;
      i += 1
    ) {
      await new Promise(resolveWait => setTimeout(resolveWait, 25))
      settledTeam = await fx.runtime.client.getProjectAssignment(bob.deviceToken, {
        projectCode: 'proj-alpha',
        assignmentId: 'team-doc-run-1',
      })
    }
    expect(personalCredentialDeniedInsideRunner).toBe(true)
    expect(settledTeam.status).toBe('completed')
    expect(settledTeam.pinnedRevisionId).toBe(teamRevId)
    expect(settledTeam.standingTeamTemplate).toBe('document')
    expect(settledTeam.pinnedSeats.map(s => [s.seatId, s.modelRoute.model])).toEqual([
      ['lead', 'deepseek-reasoner'],
      ['archivist', 'deepseek-chat'],
      ['drafter', 'deepseek-chat'],
      ['metric-checker', 'deepseek-chat'],
      ['reviewer', 'deepseek-reasoner'],
    ])
    expect(settledTeam.resultSummary).toContain('lead:deepseek-reasoner,archivist:deepseek-chat')
    expect(createHash('sha256').update(settledTeam.taskId).digest('hex')).toHaveLength(64)

    // F2: Withdrawing a project target marks matching pinned_deliveries suppressed and denies live participant auth immediately!
    const pinBefore = await fx.runtime.store.pinProjectAssignmentDelivery({
      deliveryKey: 'dk-f2-withdraw-check',
      taskId: 'task-f2-withdraw-check',
      revisionId: teamRevId,
      targetGeneration: 1,
      ownerMemberId: 'bob',
      ownerPersonKey: null,
    })
    expect(pinBefore.projectCapabilityRevoked).toBe(false)
    await fx.runtime.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'bob',
      status: 'active',
    })
    await fx.runtime.client.withdrawProjectTarget(bob.deviceToken, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'document',
      reason: 'F2 withdrawal suppression regression',
    })
    expect(fx.runtime.store.getPinnedDelivery('dk-f2-withdraw-check')?.projectCapabilityRevoked).toBe(true)
    const authAfterWithdraw = fx.runtime.store.evaluateLivePublishedParticipantAuthorization({
      revisionId: teamRevId,
      projectCode: 'proj-alpha',
      audienceScope: 'project_members',
      audience: 'private',
      publishedAllowlist: [],
      boundGroupChatId: null,
      identity: {
        provider: 'feishu',
        appId: 'app-f2',
        tenantId: fx.tenantId,
        chatId: 'dm-f2',
        chatType: 'p2p',
        senderId: 'ou_bob_f2',
      },
    })
    expect(authAfterWithdraw).toMatchObject({ allowed: false, kind: 'revoked' })
  })

  it('protects idempotent assignment replay against changed Plan cards and retracted authorization, and preserves meaningful client timeout semantics', async () => {
    const fx = await createMultiProjectHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Replay Owner', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Manager', ['proj-alpha'])
    await fx.runtime.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'carol',
      status: 'active',
    })

    const pub = await fx.publishEmployee({
      authorToken: bob.deviceToken,
      adminSession,
      projectCode: 'proj-alpha',
      employeeId: 'emp-guard',
      name: 'Replay Guard Bot',
      revision: 1,
      submissionId: 'sub-guard-1',
      content: '# Replay Guard Guidelines\n',
    })
    const revId = pub.revision!.revisionId

    // 1. Bind an assignment to a real Plan card and verify legitimate progress status updates
    //    (e.g. todo -> review by the employee itself) still allow idempotent replay.
    const planAdd = await fx.runtime.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 0,
      operationId: 'op-guard-add-card',
      operations: [{
        kind: 'add_item',
        itemId: 'card-guard-1',
        title: 'Original card title',
        description: 'Original card description',
      }],
    })
    const initial = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-card-guard',
      planItemId: 'card-guard-1',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Execute original card scope',
    })
    expect(initial.idempotentReplay).toBe(false)

    // Updating card status (todo -> review) does not invalidate an identical idempotent replay.
    const planAfterLink = await fx.runtime.client.queryProjectPlan(bob.deviceToken, { projectCode: 'proj-alpha' })
    expect(planAfterLink.revision).toBeGreaterThan(planAdd.revision)
    const statusUpdate = await fx.runtime.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: planAfterLink.revision,
      operationId: 'op-guard-status-review',
      operations: [{ kind: 'update_item', itemId: 'card-guard-1', status: 'review' }],
    })
    const statusReplay = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-card-guard',
      planItemId: 'card-guard-1',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Execute original card scope',
    })
    expect(statusReplay.idempotentReplay).toBe(true)
    expect(statusReplay.assignment.taskId).toBe(initial.assignment.taskId)

    // 2. Mutating card title, description, assignee, or deleting the card rejects idempotent replay with 409!
    const titleChange = await fx.runtime.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: statusUpdate.revision,
      operationId: 'op-guard-title-edit',
      operations: [{ kind: 'update_item', itemId: 'card-guard-1', title: 'Mutated card title' }],
    })
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-card-guard',
      planItemId: 'card-guard-1',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Execute original card scope',
    })).rejects.toMatchObject({ statusCode: 409, code: 'ASSIGNMENT_PAYLOAD_CONFLICT' })

    const descChange = await fx.runtime.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: titleChange.revision,
      operationId: 'op-guard-desc-edit',
      operations: [{
        kind: 'update_item',
        itemId: 'card-guard-1',
        title: 'Original card title',
        description: 'Mutated card description',
      }],
    })
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-card-guard',
      planItemId: 'card-guard-1',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Execute original card scope',
    })).rejects.toMatchObject({ statusCode: 409, code: 'ASSIGNMENT_PAYLOAD_CONFLICT' })

    const reassignChange = await fx.runtime.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: descChange.revision,
      operationId: 'op-guard-reassign',
      operations: [{
        kind: 'update_item',
        itemId: 'card-guard-1',
        description: 'Original card description',
        assigneeKind: 'human',
        assigneeId: 'carol',
        assigneeLabel: 'Carol Manager',
      }],
    })
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-card-guard',
      planItemId: 'card-guard-1',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Execute original card scope',
    })).rejects.toMatchObject({ statusCode: 409, code: 'ASSIGNMENT_PAYLOAD_CONFLICT' })

    await fx.runtime.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: reassignChange.revision,
      operationId: 'op-guard-delete',
      operations: [{ kind: 'remove_item', itemId: 'card-guard-1' }],
    })
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-card-guard',
      planItemId: 'card-guard-1',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Execute original card scope',
    })).rejects.toMatchObject({ statusCode: 409, code: 'ASSIGNMENT_PAYLOAD_CONFLICT' })

    // 3. Retracted authorization on idempotent replay:
    //    (a) Disabling a granted private project capability on the pinned revision rejects replay with 403!
    const capAssign = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-cap-retract',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Run before capability disable',
    })
    expect(capAssign.assignment.pinnedRevisionId).toBe(revId)
    await fx.runtime.client.disableProjectCapability(adminSession, {
      employeeId: 'emp-guard',
      projectCode: 'proj-alpha',
      capability: PROJECT_PLAN_MUTATE_TOOL,
      audience: 'private',
      expectedAuthorizationSeq: fx.runtime.store.currentAuthorizationSeq(),
      operationId: 'op-disable-replay-guard',
      reason: 'Retract plan mutation capability',
    })
    await expect(fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-cap-retract',
      targetKind: 'employee',
      targetId: 'emp-guard',
      prompt: 'Run before capability disable',
    })).rejects.toMatchObject({ statusCode: 403, code: 'CAPABILITY_DISABLED' })

    //    (b) Publish a second target, submit assignment, then remove Bob AND re-enroll Bob on proj-alpha:
    //        replaying the pre-removal assignment MUST still fail closed (`MEMBER_REMOVED`) via pinnedMembershipAuthSeq!
    const pub2 = await fx.publishEmployee({
      authorToken: bob.deviceToken,
      adminSession,
      projectCode: 'proj-alpha',
      employeeId: 'emp-rejoin',
      name: 'Rejoin Fence Bot',
      revision: 1,
      submissionId: 'sub-rejoin-1',
      content: '# Rejoin Fence Guidelines\n',
    })
    expect(pub2.revision).toBeTruthy()
    const preRemove = await fx.runtime.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-member-fence',
      targetKind: 'employee',
      targetId: 'emp-rejoin',
      prompt: 'Run before member removal',
    })
    expect(preRemove.idempotentReplay).toBe(false)
    await fx.runtime.client.removeMemberAsAdmin(adminSession, 'bob', 'Temporarily removed')
    const bobRejoined = await fx.enrollMember(adminSession, 'bob', 'Bob Rejoined', ['proj-alpha'])
    await expect(fx.runtime.client.submitProjectAssignment(bobRejoined.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-member-fence',
      targetKind: 'employee',
      targetId: 'emp-rejoin',
      prompt: 'Run before member removal',
    })).rejects.toMatchObject({ statusCode: 403, code: 'MEMBER_REMOVED' })

    //    (c) Target withdrawal suppresses and rejects idempotent replay with 403 TARGET_WITHDRAWN!
    const preWithdraw = await fx.runtime.client.submitProjectAssignment(bobRejoined.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-withdraw-guard',
      targetKind: 'employee',
      targetId: 'emp-rejoin',
      prompt: 'Run before target withdrawal',
    })
    expect(preWithdraw.idempotentReplay).toBe(false)
    await fx.runtime.client.withdrawProjectTarget(carol.deviceToken, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'emp-rejoin',
      reason: 'Retracted before replay',
    })
    await expect(fx.runtime.client.submitProjectAssignment(bobRejoined.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-withdraw-guard',
      targetKind: 'employee',
      targetId: 'emp-rejoin',
      prompt: 'Run before target withdrawal',
    })).rejects.toMatchObject({ statusCode: 403, code: 'TARGET_WITHDRAWN' })

    // 4. Meaningful service timeout behavior: RemoteResidentAdminClient enforces configured timeoutMs
    //    and fails closed with ResidentAdminClientError(code='TIMEOUT') when an endpoint stalls.
    const stallSockets = new Set<import('node:stream').Duplex>()
    const certDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-timeout-cert-')))
    cleanups.push(() => rm(certDir, { recursive: true, force: true }))
    const stallCert = await generateTestCert(certDir)
    const stallServer = createHttpsServer(
      { cert: stallCert.caPem, key: await readFile(stallCert.keyPath, 'utf8') },
      (_req, _res) => {
        // Intentionally never respond so the client timeout path fires deterministically.
      },
    )
    stallServer.on('connection', (sock) => {
      stallSockets.add(sock)
      sock.once('close', () => { stallSockets.delete(sock) })
    })
    await new Promise<void>((resolveListen) => { stallServer.listen(0, '127.0.0.1', () => { resolveListen() }) })
    cleanups.push(async () => {
      for (const sock of stallSockets) sock.destroy()
      await new Promise<void>((resolveClose) => { stallServer.close(() => { resolveClose() }) })
    })
    const stallAddr = stallServer.address() as { port: number }
    const tightClient = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${stallAddr.port}`,
      caCertPem: stallCert.caPem,
      serverCertSha256: stallCert.sha256,
      timeoutMs: 150,
    })
    let timeoutErr: unknown
    try {
      await tightClient.getProjectCapabilities(bobRejoined.deviceToken)
    } catch (err) {
      timeoutErr = err
    }
    expect(timeoutErr).toBeInstanceOf(ResidentAdminClientError)
    expect((timeoutErr as ResidentAdminClientError).code).toBe('TIMEOUT')
    expect((timeoutErr as ResidentAdminClientError).statusCode).toBe(0)
  })
})
