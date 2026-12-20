/**
 * Core P1 Commit 1 verification suite:
 * - Negotiated strict v6 project grants, v1-v5 interoperability, mixed-store filtering,
 *   readiness combinations without Phase C/D, and legacy v5 rejection even with guessed IDs.
 * - Independent SQLite v6 migration, fresh and upgraded populated v5 -> v6 fail-closed
 *   downgrade protection, verified backup, operator v6 -> v5 rollback recovery, idempotent
 *   repeat recovery, and v5 -> v6 re-upgrade without reviving revoked access.
 * - Shared server-side CloudAuthorizationResolver & all Acceptance Group 1 negative cases:
 *   forged requesterMemberId, copied taskId, mismatched identity family, valid binding lacking
 *   active project participant grant, revoked device on active member, narrow-audience denial
 *   on empty & nonmatching allowlists without static TaskAuthority, removed-member re-enrollment
 *   in Project B denied on Project A, revocation between reservation and transmission,
 *   stale-approval activation/rollback denial, restart restoration only via newly approved
 *   revision with explicit restore, cached-history reuse denial, and undesignated host admin
 *   rejected on project publication approval.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility, defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { z } from 'zod'
import {
  orgInvitationRecordSchema,
  pendingDeviceEnrollmentRecordSchema,
} from '../src/cloud-org-schema.ts'
import {
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_SCHEMA_V5,
  CLOUD_DEPLOYMENT_SCHEMA_V6,
  CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  CLOUD_RELEASE_MANIFEST_V3,
  CLOUD_RELEASE_MANIFEST_V4,
  CLOUD_RELEASE_MANIFEST_V5,
  CLOUD_RELEASE_MANIFEST_V6,
  CLOUD_RELEASE_MANIFEST_VERSION,
  CloudDeploymentStore,
  FEISHU_BASE_GET_RECORD_TOOL,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  PRIVATE_PILOT_TOOLS,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  SUPPORTED_CLOUD_WORKFLOWS,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  createLinuxCapabilityInventory,
  decideTaskTool,
  deriveCloudReleaseFromLocalAuthoring,
  ensureCloudDeploymentStoreUpgraded,
  generateDeviceKeyPair,
  initAdminRegister,
  isUnrepresentableForLegacyV5Manifest,
  manifestRequestsProjectGrants,
  recoverStoreForBinaryRollback,
  resolveEffectiveSeatCapabilities,
  signDeviceProof,
  validateCloudReleaseManifest,
  type CloudPhaseDReadinessSnapshot,
  type CloudProjectWorkspaceReadinessSnapshot,
  type CloudReleaseManifest,
  type CloudWebReadinessSnapshot,
  type VerifiedPerson,
} from '../src/index.ts'
import {
  capabilityAuthStateRecordSchema,
  cloudDeploymentDomainSpec,
  pinnedDeliveryRecordSchema,
} from '../src/cloud-deployment-store.ts'
import {
  orgDeviceRecordSchema,
  orgStateRecordSchema,
  publicationRequestRecordSchema,
} from '../src/cloud-org-schema.ts'
import { CloudConversationStore, cloudConversationsDomainSpec } from '../src/cloud-conversation-store.ts'
import { CloudArtifactStore, cloudArtifactsDomainSpec } from '../src/cloud-artifact-store.ts'
import { CloudProjectPublicationService, cloudProjectPublicationsDomainSpec } from '../src/cloud-project-publication.ts'
import { personKey } from '../src/person-identity.ts'

const execFile = promisify(execFileCb)

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' } as const
const EMPLOYEE = {
  id: 'emp-project-v6',
  name: 'Project Workspace Employee',
  responsibility: 'Assist project members with bounded project workspace tools',
  instructions: 'Use only approved project workspace tools.',
  revision: 1,
} as const

const BOB_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_p1',
  tenantId: 'org_p1',
  family: 'open_id',
  value: 'ou_bob_p1',
}
const CAROL_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_p1',
  tenantId: 'org_p1',
  family: 'open_id',
  value: 'ou_carol_p1',
}

function makeProjectReadiness(
  tenantId: string,
  overrides?: Partial<CloudProjectWorkspaceReadinessSnapshot>,
): CloudProjectWorkspaceReadinessSnapshot {
  return {
    version: 1,
    tenantId,
    planServiceMounted: true,
    vaultServiceMounted: true,
    kbProviderReady: true,
    confinedWorkerReady: true,
    standingTeamsQualified: false,
    supportedStandingTeams: [],
    tools: {
      planQueryRegistered: true,
      planMutateRegistered: true,
      kbRetrieveRegistered: true,
      kbReadRegistered: true,
      assetPullRegistered: true,
      assetPushRegistered: true,
    },
    disabledCapabilities: [],
    ...overrides,
  }
}

const FULL_PROJECT_READINESS = makeProjectReadiness('tenant-p1')

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      // Best-effort fixture teardown.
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
  const { readFile } = await import('node:fs/promises')
  const { X509Certificate } = await import('node:crypto')
  const caPem = await readFile(certPath, 'utf8')
  const sha256 = new X509Certificate(caPem).fingerprint256.replaceAll(':', '').toLowerCase()
  return { certPath, keyPath, caPem, sha256 }
}

async function makeWorkspace(root: string, content: string): Promise<string> {
  const dir = join(root, `ws-${randomUUID().slice(0, 8)}`)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'guidelines.md'), content, 'utf8')
  return dir
}

async function createLiveHarness(options?: {
  readonly tenantId?: string
  readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-v6-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const tenantId = options?.tenantId ?? 'tenant-p1'
  const sqlitePath = join(root, 'tenant-runtime.sqlite')
  const publishRoot = join(root, 'publish')
  const registerPath = join(root, 'admin-register.json')
  await mkdir(publishRoot, { recursive: true, mode: 0o700 })
  const cert = await generateTestCert(root)

  await initAdminRegister({
    registerPath,
    tenantId,
    organizationName: 'P1 Org',
    firstAdmin: {
      memberId: 'alice',
      displayName: 'Alice Host Admin',
      sshPrincipal: 'alice@host',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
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
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    authorizedProjects: ['proj-alpha', 'proj-beta'],
    manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
    projectsQualified: options?.projectReadiness !== undefined
      ? (options.projectReadiness.planServiceMounted || options.projectReadiness.vaultServiceMounted)
      : true,
  })

  let currentProjectReadiness = options?.projectReadiness ?? makeProjectReadiness(tenantId)
  const syntheticIngressCoordinator = {
    async prepareRoute(cmd: { readonly generation: number }) {
      return { prepared: true as const, generation: cmd.generation }
    },
    async commitRoute(cmd: { readonly generation: number }) {
      return { committed: true as const, activeGeneration: cmd.generation }
    },
    async inspectRequest() {
      return { prepared: false, committed: false }
    },
    async activateParticipantDmBinding(cmd: {
      readonly appId: string
      readonly feishuTenantId: string
      readonly dmChatId: string
      readonly senderId: string
    }) {
      return {
        status: 'activated' as const,
        bindingKey: `feishu:${cmd.appId}:${cmd.feishuTenantId}:${cmd.dmChatId}:${cmd.senderId}`,
      }
    },
    async revokeParticipantDmBinding() {
      return { revoked: true as const }
    },
  }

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
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-alpha', ingressEnabled: false },
      ingressCoordinator: syntheticIngressCoordinator,
      adminRegisterPath: registerPath,
      enforceRegisterPermissions: false,
      organizationName: 'P1 Org',
    })
    store.attachProjectReadinessHook(() => currentProjectReadiness)
    const artifactStore = new CloudArtifactStore(await facility.open(cloudArtifactsDomainSpec), publishRoot)
    store.attachDurableTaskOwnershipResolver((taskId) => {
      const task = artifactStore.getTask(taskId)
      if (!task) return undefined
      const pin = store.findPinnedDeliveryByTaskId(taskId)
      return {
        taskId: task.taskId,
        deliveryKey: task.deliveryKey,
        tenantId: task.tenantId,
        projectCode: task.projectCode,
        revisionId: task.revisionId,
        ownerMemberId: task.ownerMemberId ?? pin?.ownerMemberId ?? null,
        ownerPersonKey: task.ownerPersonKey,
        pinnedAuthorizationSeq: pin?.pinnedAuthorizationSeq,
        pinnedMembershipAuthSeq: pin?.pinnedMembershipAuthSeq,
        capabilityRevoked: pin?.webCapabilityRevoked === true || pin?.projectCapabilityRevoked === true,
      }
    })
    const publicationService = new CloudProjectPublicationService(
      await facility.open(cloudProjectPublicationsDomainSpec),
      store,
      artifactStore,
    )
    const server = new ResidentAdminTlsServer(
      {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
      },
      store,
      undefined,
      undefined,
      publicationService,
    )
    const addr = await server.listen()
    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${addr.port}`,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
    })
    const close = async () => {
      await server.close()
      await facility.closeAll()
      await sqlite.close()
      unreg()
      await ctx.fiber.dispose()
    }
    return { ctx, sqlite, facility, store, artifactStore, publicationService, server, client, close }
  }

  let runtime = await openRuntime()
  cleanups.push(async () => {
    try { await runtime.close() } catch { /* already closed */ }
  })

  const enrollFirstAdmin = async () => {
    const keys = generateDeviceKeyPair()
    const begun = await runtime.client.beginFirstAdminEnrollment({
      memberId: 'alice',
      deviceLabel: 'Alice Mac',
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
    const completed = await runtime.client.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
    })
    return { keys, ...completed }
  }

  const enrollMember = async (
    adminSession: string,
    memberId: string,
    displayName: string,
    authorizedProjects: readonly string[],
  ) => {
    const inv = await runtime.client.createInvitation(adminSession, {
      intendedMemberId: memberId,
      intendedDisplayName: displayName,
      authorizedProjects,
    })
    const keys = generateDeviceKeyPair()
    const claim = await runtime.client.claimInvitation({
      inviteCode: inv.inviteCode,
      publicKeyPem: keys.publicKeyPem,
    })
    await runtime.client.confirmMemberEnrollment(adminSession, {
      enrollmentId: claim.enrollmentId,
      verificationCode: claim.verificationCode,
    })
    const completed = await runtime.client.completeMemberEnrollment({
      enrollmentId: claim.enrollmentId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
    })
    return { keys, ...completed }
  }

  const grantFeishuParticipant = async (
    adminSession: string,
    input: {
      readonly projectCode: string
      readonly person: VerifiedPerson
      readonly memberId: string
      readonly displayName: string
    },
  ) => {
    const ch = await runtime.client.beginParticipantVerification(adminSession, {
      appId: input.person.appId,
      projectCode: input.projectCode,
      label: input.displayName,
      memberId: input.memberId,
    })
    await runtime.store.consumeParticipantVerificationChallenge({
      appId: input.person.appId,
      tenantId: input.person.tenantId,
      chatId: `oc_dm_${input.memberId}`,
      chatType: 'p2p',
      sender: input.person,
      text: ch.code,
      eventId: `evt_verify_${input.memberId}_${randomUUID().slice(0, 6)}`,
    })
    return runtime.client.confirmParticipantGrant(adminSession, { challengeId: ch.challenge.challengeId })
  }

  return {
    root,
    tenantId,
    sqlitePath,
    publishRoot,
    inventory,
    get runtime() { return runtime },
    setProjectReadiness(next: CloudProjectWorkspaceReadinessSnapshot) {
      currentProjectReadiness = next
    },
    async restart() {
      await runtime.close()
      runtime = await openRuntime()
      return runtime
    },
    enrollFirstAdmin,
    enrollMember,
    grantFeishuParticipant,
  }
}

describe('P1 Commit 1 · Negotiated v6 project grants, v1-v5 interop, and readiness matrix', () => {
  it('validates strict v6 projectGrants, rejects projectGrants on v1-v5, keeps empty grants at zero tools, and handles v6 readiness without Phase C/D', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-manifest-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ws = await makeWorkspace(root, '# Project Guidelines\n')

    const v6InventoryNoCD = createLinuxCapabilityInventory({
      tenantId: 'tenant-matrix',
      installedTools: [
        ...PRIVATE_PILOT_TOOLS,
        ...PROJECT_MATERIAL_TOOLS,
        PROJECT_PLAN_QUERY_TOOL,
        PROJECT_PLAN_MUTATE_TOOL,
        PROJECT_KB_RETRIEVE_TOOL,
      ],
      supportedStandingTeams: [],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-1'],
      authorizedProjects: ['proj-alpha'],
      manifestVersions: [1, 2, 6],
      projectsQualified: true,
    })
    const partialProjectReadiness = makeProjectReadiness('tenant-matrix', {
      planServiceMounted: true,
      vaultServiceMounted: true,
      kbProviderReady: true,
      confinedWorkerReady: true,
      tools: {
        planQueryRegistered: true,
        planMutateRegistered: true,
        kbRetrieveRegistered: true,
        kbReadRegistered: false,
        assetPullRegistered: false,
        assetPushRegistered: false,
      },
    })

    // 1. v6 manifest with explicit projectGrants succeeds even WITHOUT Phase C (v4) or Phase D (v5) readiness.
    const derivedV6 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: v6InventoryNoCD,
      projectReadiness: partialProjectReadiness,
      projectGrants: {
        private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: false, assetPull: true, assetPush: false },
        group: { planQuery: true, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
      },
    })
    expect(derivedV6.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V6)
    expect(manifestRequestsProjectGrants(derivedV6.manifest)).toBe(true)
    expect(isUnrepresentableForLegacyV5Manifest(derivedV6.manifest)).toBe(true)

    // Partial readiness: plan + kbRetrieve ready, assetPull blocked (assetsReady: false) -> PROJECT_CAPABILITY_NOT_READY.
    const validationPartial = validateCloudReleaseManifest(derivedV6.manifest, {
      checkedBy: 'linux-runtime',
      inventory: v6InventoryNoCD,
      projectReadiness: partialProjectReadiness,
    })
    expect(validationPartial.ok).toBe(false)
    expect(validationPartial.issues.some(i => i.code === 'PROJECT_CAPABILITY_NOT_READY' && i.message.includes('project_asset_pull'))).toBe(true)

    const effective = resolveEffectiveSeatCapabilities({
      manifestVersion: CLOUD_RELEASE_MANIFEST_V6,
      sourceKind: 'employee',
      seat: derivedV6.manifest.seats[0]!,
      role: 'private',
      audience: 'private',
      projectReadiness: partialProjectReadiness,
    })
    expect(effective.effectiveProjectCapabilities).toEqual([PROJECT_PLAN_QUERY_TOOL, PROJECT_PLAN_MUTATE_TOOL, PROJECT_KB_RETRIEVE_TOOL])
    expect(effective.unavailableProjectCapabilities).toEqual([PROJECT_ASSET_PULL_TOOL])
    expect(effective.effectiveTools.has(PROJECT_PLAN_QUERY_TOOL)).toBe(true)
    expect(effective.effectiveTools.has(PROJECT_ASSET_PULL_TOOL)).toBe(false)

    // 2. Missing or all-false projectGrants adds ZERO optional project tools and stays on legacy v2 manifest.
    const derivedEmpty = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: v6InventoryNoCD,
    })
    expect(derivedEmpty.manifest.manifestVersion).toBe(1)
    expect(manifestRequestsProjectGrants(derivedEmpty.manifest)).toBe(false)
    expect(isUnrepresentableForLegacyV5Manifest(derivedEmpty.manifest)).toBe(false)
    const effectiveEmpty = resolveEffectiveSeatCapabilities({
      manifestVersion: derivedEmpty.manifest.manifestVersion,
      sourceKind: 'employee',
      seat: derivedEmpty.manifest.seats[0]!,
      role: 'private',
      audience: 'private',
      projectReadiness: FULL_PROJECT_READINESS,
    })
    expect(effectiveEmpty.effectiveProjectCapabilities).toEqual([])
    expect(effectiveEmpty.effectiveTools.has(PROJECT_PLAN_QUERY_TOOL)).toBe(false)

    // 3. Smuggling projectGrants onto a v1-v5 manifest MUST be rejected by validateCloudReleaseManifest!
    const smuggledV5: CloudReleaseManifest = {
      ...derivedV6.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_V5,
    }
    const smuggledReport = validateCloudReleaseManifest(smuggledV5, {
      checkedBy: 'linux-runtime',
      inventory: createLinuxCapabilityInventory({
        tenantId: 'tenant-matrix',
        installedTools: ['read', 'write', 'edit', PROJECT_PLAN_QUERY_TOOL],
        supportedStandingTeams: [],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-1'],
        authorizedProjects: ['proj-alpha'],
        manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
        projectsQualified: true,
      }),
      projectReadiness: FULL_PROJECT_READINESS,
    })
    expect(smuggledReport.ok).toBe(false)
    expect(smuggledReport.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toBe(true)

    // 4. decideTaskTool denies optional project tools unless explicitly in allowedOptionalTools!
    const snapDir = join(root, 'snap')
    const draftDir = join(root, 'draft')
    await mkdir(snapDir, { recursive: true })
    await mkdir(draftDir, { recursive: true })
    const deniedTool = await decideTaskTool(
      { snapshotPath: snapDir, draftPath: draftDir, cwd: draftDir, readableSnapshotFiles: [] },
      PROJECT_PLAN_QUERY_TOOL,
      { projectCode: 'proj-alpha' },
      'private',
      new Set(['read', 'write', 'edit']),
    )
    expect(deniedTool.kind).toBe('deny')
    const allowedTool = await decideTaskTool(
      { snapshotPath: snapDir, draftPath: draftDir, cwd: draftDir, readableSnapshotFiles: [] },
      PROJECT_PLAN_QUERY_TOOL,
      { projectCode: 'proj-alpha' },
      'private',
      new Set(['read', 'write', 'edit', PROJECT_PLAN_QUERY_TOOL]),
    )
    expect(allowedTool.kind).toBe('allow')
  })

  it('distinguishes unsupported manifestVersion from sparse newer inventories across v1-v6 without duplicate diagnostics or silent downgrades', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-manifest-matrix-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ws = await makeWorkspace(root, '# Matrix Guidelines\n')

    const allTools = [
      ...PRIVATE_PILOT_TOOLS,
      ...PROJECT_MATERIAL_TOOLS,
      'web_search',
      'web_fetch',
      FEISHU_BASE_GET_RECORD_TOOL,
      PROJECT_PLAN_QUERY_TOOL,
    ]
    const makeInv = (manifestVersions: readonly number[], installedTools: readonly string[] = allTools) =>
      createLinuxCapabilityInventory({
        tenantId: 'tenant-matrix',
        installedTools,
        supportedStandingTeams: [],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-1'],
        authorizedProjects: ['proj-alpha'],
        manifestVersions,
      })

    const readyWeb: CloudWebReadinessSnapshot = {
      search: {
        capability: 'search',
        toolRegistered: true,
        ready: true,
        providerId: 'deepseek-search-api',
        configuredProviderId: 'deepseek-search-api',
        registered: true,
        configured: true,
        credentialRequired: true,
        credentialPresent: true,
        credentialRef: 'DEEPSEEK_WEB_SEARCH_API_KEY',
        code: null,
        reason: null,
        lastProbe: null,
      },
      fetch: {
        capability: 'fetch',
        toolRegistered: true,
        ready: true,
        providerId: 'http',
        configuredProviderId: 'http',
        registered: true,
        configured: true,
        credentialRequired: false,
        credentialPresent: true,
        credentialRef: null,
        code: null,
        reason: null,
        lastProbe: null,
      },
      groupWebGrantsSupported: true,
    }
    const readyConn: CloudPhaseDReadinessSnapshot = {
      version: 1,
      tenantId: 'tenant-matrix',
      connectorAuthSeq: 0,
      providerCapabilities: {
        supportsIdempotencyKey: false,
        supportsCompareAndSet: false,
        supportsFieldSchemaVerification: true,
      },
      tools: { getRecordRegistered: true, prepareUpdateRegistered: true, qualified: true },
      resources: [{
        resourceId: 'res-matrix-1',
        connectorKind: 'feishu_base',
        label: 'Matrix Base',
        projectCode: 'proj-alpha',
        feishuAppId: 'cli_matrix_app',
        feishuTenantKey: 'tenant_matrix_feishu',
        appToken: 'app_matrix_01',
        tableId: 'tbl_matrix_01',
        recordId: 'rec_matrix_01',
        readProjectionFields: [{ fieldId: 'fld_key', fieldName: '记录编号' }],
        writableField: { fieldId: 'fld_note', fieldName: '备注', fieldType: 'text', maxLength: 500 },
        authMode: 'delegated_user_token',
        status: 'active',
        readEnabled: true,
        writeEnabled: false,
        allowedApproverMemberIds: ['admin-alice'],
        callerCredentialConfigured: true,
        callerCredentialExpired: false,
        callerHasReadScope: true,
        callerHasWriteScope: false,
      }],
      writeCounts: {
        prepared: 0,
        approved: 0,
        submitted: 0,
        settled: 0,
        uncertain: 0,
        failed: 0,
        rejected: 0,
        expired: 0,
        cancelled: 0,
      },
      disabledCapabilities: [],
    }
    const webGrants = { private: { search: true, fetch: false }, group: { search: false, fetch: false } } as const
    const connectorGrants = {
      private: { resources: [{ resourceId: 'res-matrix-1', connectorKind: 'feishu_base' as const, readRecord: true, updateField: false }] },
      group: { resources: [] },
    }
    const projectGrants = {
      private: { planQuery: true, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
      group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
    } as const
    const workflow = SUPPORTED_CLOUD_WORKFLOWS[0]!
    const fullInv = makeInv(V6_CLOUD_RELEASE_MANIFEST_VERSIONS)

    const derivedPlain = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fullInv,
    })
    const derivedV3 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fullInv,
      webReadiness: readyWeb,
      webGrants,
    })
    const derivedV4 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'workflow', profile: EMPLOYEE, workflowId: workflow.workflowId, workflowVersion: workflow.workflowVersion },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fullInv,
    })
    const derivedV5 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fullInv,
      connectorReadiness: readyConn,
      connectorGrants,
    })
    const derivedV6Only = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fullInv,
      projectReadiness: FULL_PROJECT_READINESS,
      projectGrants,
    })
    const derivedV6Combined = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fullInv,
      webReadiness: readyWeb,
      connectorReadiness: readyConn,
      projectReadiness: FULL_PROJECT_READINESS,
      webGrants,
      connectorGrants,
      projectGrants,
    })

    // 1. Already unsupported manifest versions report a single UNSUPPORTED_MANIFEST_VERSION on manifestVersion
    //    (no duplicate UNSUPPORTED_MANIFEST_VERSION on webGrants / workflow / connectorGrants), while keeping
    //    orthogonal missing-tool and malformed-grant diagnostics intact.
    const v3OnLegacy = validateCloudReleaseManifest(derivedV3.manifest, {
      checkedBy: 'desktop-preflight',
      inventory: makeInv([1, 2]),
      webReadiness: readyWeb,
    })
    expect(v3OnLegacy.ok).toBe(false)
    expect(v3OnLegacy.issues).toHaveLength(1)
    expect(v3OnLegacy.issues[0]).toMatchObject({ code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'manifestVersion' })

    const v3OnLegacyMissingTool = validateCloudReleaseManifest(derivedV3.manifest, {
      checkedBy: 'desktop-preflight',
      inventory: makeInv([1, 2], [...PRIVATE_PILOT_TOOLS]),
    })
    expect(v3OnLegacyMissingTool.ok).toBe(false)
    expect(v3OnLegacyMissingTool.issues.filter(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toHaveLength(1)
    expect(v3OnLegacyMissingTool.issues.some(i => i.code === 'WEB_CAPABILITY_NOT_READY')).toBe(true)

    const v3MalformedRestoreOnLegacy = validateCloudReleaseManifest({
      ...derivedV3.manifest,
      seats: [{
        ...derivedV3.manifest.seats[0]!,
        webGrants: {
          private: { search: false, fetch: false },
          group: { search: false, fetch: false },
          restore: { private: { search: true, fetch: false } },
        },
      }],
    }, {
      checkedBy: 'desktop-preflight',
      inventory: makeInv([1, 2]),
      webReadiness: readyWeb,
    })
    expect(v3MalformedRestoreOnLegacy.ok).toBe(false)
    expect(v3MalformedRestoreOnLegacy.issues.filter(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toHaveLength(1)
    expect(v3MalformedRestoreOnLegacy.issues.some(i => i.code === 'OPTIONAL_CAPABILITY_UNSUPPORTED' && i.field === 'webGrants.restore.private.search')).toBe(true)

    const v4OnLegacy = validateCloudReleaseManifest(derivedV4.manifest, {
      checkedBy: 'desktop-preflight',
      inventory: makeInv([1, 2, 3]),
    })
    expect(v4OnLegacy.ok).toBe(false)
    expect(v4OnLegacy.issues.filter(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toHaveLength(1)
    expect(v4OnLegacy.issues[0]).toMatchObject({ code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'manifestVersion' })

    const v5OnLegacy = validateCloudReleaseManifest(derivedV5.manifest, {
      checkedBy: 'desktop-preflight',
      inventory: makeInv([1, 2, 3, 4]),
      connectorReadiness: readyConn,
    })
    expect(v5OnLegacy.ok).toBe(false)
    expect(v5OnLegacy.issues).toHaveLength(1)
    expect(v5OnLegacy.issues[0]).toMatchObject({ code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'manifestVersion' })

    const v5OnLegacyMissingTool = validateCloudReleaseManifest(derivedV5.manifest, {
      checkedBy: 'desktop-preflight',
      inventory: makeInv([1, 2, 3, 4], [...PRIVATE_PILOT_TOOLS]),
    })
    expect(v5OnLegacyMissingTool.ok).toBe(false)
    expect(v5OnLegacyMissingTool.issues.filter(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toHaveLength(1)
    expect(v5OnLegacyMissingTool.issues.some(i => i.code === 'CONNECTOR_CAPABILITY_NOT_READY')).toBe(true)

    // 2. Supported newer manifest versions on sparse inventories explicitly refuse each missing older feature.
    const v4WebOnSparse = validateCloudReleaseManifest({
      ...derivedV3.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_V4,
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 4]),
      webReadiness: readyWeb,
    })
    expect(v4WebOnSparse.ok).toBe(false)
    expect(v4WebOnSparse.issues).toHaveLength(1)
    expect(v4WebOnSparse.issues[0]).toMatchObject({ code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'webGrants' })

    const v5WebOnSparse = validateCloudReleaseManifest({
      ...derivedV5.manifest,
      seats: [{ ...derivedV5.manifest.seats[0]!, webGrants }],
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 5]),
      webReadiness: readyWeb,
      connectorReadiness: readyConn,
    })
    expect(v5WebOnSparse.ok).toBe(false)
    expect(v5WebOnSparse.issues).toHaveLength(1)
    expect(v5WebOnSparse.issues[0]).toMatchObject({ code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'webGrants' })

    const v5WorkflowOnSparse = validateCloudReleaseManifest({
      ...derivedV4.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_V5,
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 5]),
    })
    expect(v5WorkflowOnSparse.ok).toBe(false)
    expect(v5WorkflowOnSparse.issues).toHaveLength(1)
    expect(v5WorkflowOnSparse.issues[0]).toMatchObject({ code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'manifestVersion' })
    expect(v5WorkflowOnSparse.issues[0]?.message).toContain('workflow manifestVersion 4')

    const v6WorkflowOnSparse = validateCloudReleaseManifest({
      ...derivedV4.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_V6,
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 6]),
    })
    expect(v6WorkflowOnSparse.ok).toBe(false)
    expect(v6WorkflowOnSparse.issues).toHaveLength(1)
    expect(v6WorkflowOnSparse.issues[0]).toMatchObject({ code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'manifestVersion' })
    expect(v6WorkflowOnSparse.issues[0]?.message).toContain('workflow manifestVersion 4')

    const v6CombinedOnSparse = validateCloudReleaseManifest(derivedV6Combined.manifest, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 6]),
      webReadiness: readyWeb,
      connectorReadiness: readyConn,
      projectReadiness: FULL_PROJECT_READINESS,
    })
    expect(v6CombinedOnSparse.ok).toBe(false)
    expect(v6CombinedOnSparse.issues.map(i => ({ code: i.code, field: i.field }))).toEqual([
      { code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'webGrants' },
      { code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'connectorGrants' },
    ])

    const v6ConnectorOnSparseV3V6 = validateCloudReleaseManifest(derivedV6Combined.manifest, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 6]),
      webReadiness: readyWeb,
      connectorReadiness: readyConn,
      projectReadiness: FULL_PROJECT_READINESS,
    })
    expect(v6ConnectorOnSparseV3V6.ok).toBe(false)
    expect(v6ConnectorOnSparseV3V6.issues.map(i => ({ code: i.code, field: i.field }))).toEqual([
      { code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'connectorGrants' },
    ])

    // Derivation against sparse [1, 2, 6] never silently downgrades or drops requested webGrants!
    const derivedSparseReject = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-matrix',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: makeInv([1, 2, 6]),
      webReadiness: readyWeb,
      projectReadiness: FULL_PROJECT_READINESS,
      webGrants,
      projectGrants,
    })
    expect(derivedSparseReject.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V6)
    expect(derivedSparseReject.manifest.seats[0]?.webGrants).toBeDefined()
    expect(derivedSparseReject.manifest.seats[0]?.projectGrants).toBeDefined()
    expect(derivedSparseReject.validation.ok).toBe(false)
    expect(derivedSparseReject.validation.issues.map(i => ({ code: i.code, field: i.field }))).toEqual([
      { code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'webGrants' },
    ])

    // 3. Unsupported v6 grants retain explicit per-feature refusal on projectGrants without silent downgrade.
    const v6OnLegacyV5 = validateCloudReleaseManifest(derivedV6Only.manifest, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 4, 5]),
      projectReadiness: FULL_PROJECT_READINESS,
    })
    expect(v6OnLegacyV5.ok).toBe(false)
    expect(v6OnLegacyV5.issues.map(i => ({ code: i.code, field: i.field }))).toEqual([
      { code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'manifestVersion' },
      { code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'projectGrants' },
    ])

    // 4. Malformed lower-version feature declarations are always rejected per feature.
    const smuggledV2Web = validateCloudReleaseManifest({
      ...derivedV3.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_VERSION,
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1]),
    })
    expect(smuggledV2Web.ok).toBe(false)
    expect(smuggledV2Web.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION' && i.field === 'manifestVersion')).toBe(true)
    expect(smuggledV2Web.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION' && i.field === 'webGrants')).toBe(true)

    const smuggledV3Workflow = validateCloudReleaseManifest({
      ...derivedV4.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_V3,
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 4]),
    })
    expect(smuggledV3Workflow.ok).toBe(false)
    expect(smuggledV3Workflow.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION' && i.message.includes('require manifestVersion 4'))).toBe(true)

    const smuggledV4Conn = validateCloudReleaseManifest({
      ...derivedV5.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_V4,
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 4, 5]),
    })
    expect(smuggledV4Conn.ok).toBe(false)
    expect(smuggledV4Conn.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION' && i.field === 'connectorGrants')).toBe(true)

    const smuggledV5Proj = validateCloudReleaseManifest({
      ...derivedV6Only.manifest,
      manifestVersion: CLOUD_RELEASE_MANIFEST_V5,
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 4, 5, 6]),
    })
    expect(smuggledV5Proj.ok).toBe(false)
    expect(smuggledV5Proj.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION' && i.field === 'projectGrants')).toBe(true)

    // 5. Positive controls: plain compatible requests and compatible sparse v6 combinations pass cleanly.
    expect(validateCloudReleaseManifest(derivedPlain.manifest, { checkedBy: 'linux-runtime', inventory: makeInv([1, 2]) }).ok).toBe(true)
    expect(validateCloudReleaseManifest(derivedV3.manifest, { checkedBy: 'linux-runtime', inventory: makeInv([1, 2, 3]), webReadiness: readyWeb }).ok).toBe(true)
    expect(validateCloudReleaseManifest(derivedV4.manifest, { checkedBy: 'linux-runtime', inventory: makeInv([1, 2, 3, 4]) }).ok).toBe(true)
    expect(validateCloudReleaseManifest(derivedV5.manifest, { checkedBy: 'linux-runtime', inventory: makeInv([1, 2, 3, 4, 5]), connectorReadiness: readyConn }).ok).toBe(true)
    expect(validateCloudReleaseManifest(derivedV6Only.manifest, { checkedBy: 'linux-runtime', inventory: makeInv([1, 2, 6]), projectReadiness: FULL_PROJECT_READINESS }).ok).toBe(true)
    expect(validateCloudReleaseManifest({
      ...derivedV6Only.manifest,
      seats: [{ ...derivedV6Only.manifest.seats[0]!, webGrants }],
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 6]),
      webReadiness: readyWeb,
      projectReadiness: FULL_PROJECT_READINESS,
    }).ok).toBe(true)
    expect(validateCloudReleaseManifest({
      ...derivedV6Only.manifest,
      seats: [{ ...derivedV6Only.manifest.seats[0]!, connectorGrants }],
    }, {
      checkedBy: 'linux-runtime',
      inventory: makeInv([1, 2, 3, 5, 6]),
      connectorReadiness: readyConn,
      projectReadiness: FULL_PROJECT_READINESS,
    }).ok).toBe(true)
    expect(validateCloudReleaseManifest(derivedV6Combined.manifest, {
      checkedBy: 'linux-runtime',
      inventory: fullInv,
      webReadiness: readyWeb,
      connectorReadiness: readyConn,
      projectReadiness: FULL_PROJECT_READINESS,
    }).ok).toBe(true)
  })

  it('enforces mixed-store v1-v5 vs v6 request/response negotiation and blocks legacy clients from reading, approving, activating, or rolling back v6 revisions even with guessed IDs', async () => {
    const fx = await createLiveHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Author', ['proj-alpha'])
    const ws = await makeWorkspace(fx.root, '# Guidelines\n')

    // Submit & activate a v2 legacy revision first.
    const derivedLegacy = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE, revision: 1 } },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
    })
    const legacySub = await fx.runtime.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'sub-legacy-1',
      manifest: derivedLegacy.manifest,
      files: derivedLegacy.files,
      audienceScope: 'project_members',
    })
    await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: legacySub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: legacySub.request.candidateRevisionId,
      expectedManifestDigest: legacySub.request.manifestDigest,
      expectedAudienceDigest: legacySub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
    })

    // Derive a strict v6 revision with projectGrants.
    const derivedV6 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE, revision: 2 } },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
      projectReadiness: FULL_PROJECT_READINESS,
      projectGrants: {
        private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: true, assetPull: false, assetPush: false },
        group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
      },
    })

    // Legacy client (includeProjectDetails omitted) MUST NOT submit v6 manifest.
    await expect(fx.runtime.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'sub-v6-legacy-rejected',
      manifest: derivedV6.manifest,
      files: derivedV6.files,
      audienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 422, code: 'UNSUPPORTED_MANIFEST_VERSION' })

    // Direct stageRevision & publishSharedEmployee reject v6 projectGrants!
    const aliceActor = fx.runtime.store.authenticateAdminSessionToken(adminSession)
    await expect(fx.runtime.store.stageRevision(aliceActor, {
      uploadRequestId: 'stage-v6-rejected',
      manifest: derivedV6.manifest,
      files: [...derivedV6.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
    })).rejects.toMatchObject({ statusCode: 422 })

    // v6 client submits with includeProjectDetails: true.
    const v6Sub = await fx.runtime.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'sub-v6-1',
      manifest: derivedV6.manifest,
      files: derivedV6.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })
    expect(v6Sub.request.diffSummary.projectCapabilityDiffs?.private.added).toContain(PROJECT_PLAN_MUTATE_TOOL)

    // Mixed store: legacy client (without includeProjectDetails) MUST NOT see v6 revision or v6 request!
    const legacyInspect = await fx.runtime.client.inspect(adminSession)
    expect(legacyInspect.revisions.some(r => r.revisionId === legacySub.revision.revisionId)).toBe(true)
    expect(legacyInspect.revisions.some(r => r.revisionId === v6Sub.revision.revisionId)).toBe(false)

    const legacyReqList = await fx.runtime.client.listPublicationRequests(bob.deviceToken)
    expect(legacyReqList.requests.some(r => r.requestId === legacySub.request.requestId)).toBe(true)
    expect(legacyReqList.requests.some(r => r.requestId === v6Sub.request.requestId)).toBe(false)

    // Legacy client with exact GUESSED requestId / revisionId MUST be rejected across get, decide, activate, rollback!
    await expect(fx.runtime.client.getPublicationRequest(bob.deviceToken, v6Sub.request.requestId)).rejects.toMatchObject({
      statusCode: 422,
      code: 'UNSUPPORTED_MANIFEST_VERSION',
    })
    await expect(fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: v6Sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: v6Sub.request.candidateRevisionId,
      expectedManifestDigest: v6Sub.request.manifestDigest,
      expectedAudienceDigest: v6Sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 422, code: 'UNSUPPORTED_MANIFEST_VERSION' })

    // Approve v6 request with v6 client (`autoActivate: false`), then verify legacy activateApprovedRequest fails even with guessed ID.
    const v6Approved = await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: v6Sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: v6Sub.request.candidateRevisionId,
      expectedManifestDigest: v6Sub.request.manifestDigest,
      expectedAudienceDigest: v6Sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      autoActivate: false,
      includeProjectDetails: true,
    })
    expect(v6Approved.request.status).toBe('approved')

    await expect(fx.runtime.client.activateApprovedRequest(adminSession, {
      requestId: v6Sub.request.requestId,
    })).rejects.toMatchObject({ statusCode: 422, code: 'UNSUPPORTED_MANIFEST_VERSION' })

    // Activate v6 request with v6 client, then verify legacy getCapabilityStatus omits project fields while v6 includes them.
    const v6Activated = await fx.runtime.client.activateApprovedRequest(adminSession, {
      requestId: v6Sub.request.requestId,
      includeProjectDetails: true,
    })
    expect(v6Activated.active?.activeRevisionId).toBe(v6Sub.revision.revisionId)

    const legacyCap = await fx.runtime.client.getCapabilityStatus(bob.deviceToken)
    expect(legacyCap?.projectReadiness).toBeUndefined()
    expect(legacyCap?.disabledProjectCapabilities).toBeUndefined()

    const v6Cap = await fx.runtime.client.getCapabilityStatus(bob.deviceToken, { includeProjectDetails: true })
    expect(v6Cap?.projectReadiness?.planServiceMounted).toBe(true)
    expect(v6Cap?.activeRevision.effectiveProjectCapabilities?.private.effective).toContain(PROJECT_PLAN_MUTATE_TOOL)

    // Roll back to legacy rev via v6 client, then verify legacy rollbackRevision CANNOT target the v6 revision by guessed ID!
    await fx.runtime.client.rollbackRevision(adminSession, {
      rollbackRequestId: 'rb-to-legacy',
      targetRevisionId: legacySub.revision.revisionId,
      expectedActiveRevisionId: v6Sub.revision.revisionId,
      includeProjectDetails: true,
    })
    await expect(fx.runtime.client.rollbackRevision(adminSession, {
      rollbackRequestId: 'rb-legacy-guessed-v6',
      targetRevisionId: v6Sub.revision.revisionId,
      expectedActiveRevisionId: legacySub.revision.revisionId,
    })).rejects.toMatchObject({ statusCode: 422, code: 'UNSUPPORTED_MANIFEST_VERSION' })
  })
})

describe('P1 Commit 1 · Independent SQLite v6 migration, downgrade protection, and v6 -> v5 -> v6 rollback recovery', () => {
  // Strict v5 domain schema matching the prior v5 deployment binary.
  const strictV5OrgStateSchema = orgStateRecordSchema.omit({
    revokedMemberSequences: true,
    revokedMemberProjectFences: true,
  }).strict()
  const strictV5AuthStateSchema = capabilityAuthStateRecordSchema.omit({
    membershipAuthSeq: true,
  }).strict()
  const strictV5MemberSchema = z.object({
    memberId: z.string().trim().min(1).max(128),
    tenantId: z.string().trim().min(1).max(128),
    organizationName: z.string().trim().min(1).max(128),
    displayName: z.string().trim().min(1).max(128),
    role: z.enum(['member', 'admin']),
    authorizedProjects: z.array(z.string().trim().min(1).max(128)).min(1),
    status: z.enum(['active', 'removed']),
    feishuPerson: z.unknown().nullable().optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    removedAt: z.iso.datetime().nullable(),
    removedByMemberId: z.string().min(1).nullable(),
    removedReason: z.string().max(256).nullable(),
  }).strict()
  const strictV5PinnedSchema = pinnedDeliveryRecordSchema.omit({
    projectCapabilityRevoked: true,
    pinnedAuthorizationSeq: true,
    pinnedMembershipAuthSeq: true,
    ownerMemberId: true,
    ownerPersonKey: true,
  }).strict()
  const strictV5DomainSpec = defineDomain({
    name: CLOUD_DEPLOYMENT_DOMAIN_NAME,
    version: CLOUD_DEPLOYMENT_SCHEMA_V5,
    compatibleVersions: [1, 2, 3, 4],
    tables: {
      org_state: domainTable(strictV5OrgStateSchema),
      org_members: domainTable(strictV5MemberSchema),
      org_devices: domainTable(orgDeviceRecordSchema),
      org_invitations: domainTable(orgInvitationRecordSchema),
      pending_enrollments: domainTable(pendingDeviceEnrollmentRecordSchema),
      capability_auth_state: domainTable(strictV5AuthStateSchema),
      pinned_deliveries: domainTable(strictV5PinnedSchema),
      publication_requests: domainTable(publicationRequestRecordSchema),
    },
  })

  const tryOpenStrictV5 = async (dbPath: string): Promise<{ ok: true } | { ok: false; error: unknown }> => {
    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
    const unreg = ctx.storage.backend.register('sqlite:strict-v5', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite:strict-v5', routes: {} })
    try {
      const dom = await facility.open(strictV5DomainSpec)
      for (const row of dom.table('org_state').entries()) expect(row[1]).toBeDefined()
      for (const row of dom.table('org_members').entries()) expect(row[1]).toBeDefined()
      for (const row of dom.table('org_devices').entries()) expect(row[1]).toBeDefined()
      for (const row of dom.table('org_invitations').entries()) expect(row[1]).toBeDefined()
      for (const row of dom.table('pending_enrollments').entries()) expect(row[1]).toBeDefined()
      for (const row of dom.table('capability_auth_state').entries()) expect(row[1]).toBeDefined()
      for (const row of dom.table('pinned_deliveries').entries()) expect(row[1]).toBeDefined()
      for (const row of dom.table('publication_requests').entries()) expect(row[1]).toBeDefined()
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    } finally {
      await facility.closeAll().catch(() => undefined)
      await sqlite.close().catch(() => undefined)
      unreg()
      await ctx.fiber.dispose().catch(() => undefined)
    }
  }

  it('blocks strict v5 binary on both fresh v6 and upgraded populated v5 -> v6 stores, recovers v6 -> v5 preserving revocations, and re-upgrades v5 -> v6 without reviving access', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-mig-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    // 1. Fresh v6 store fails closed under strict v5 binary!
    const freshHarness = await createLiveHarness({ tenantId: 'tenant-fresh-v6' })
    await freshHarness.runtime.close()
    {
      const db = new DatabaseSync(freshHarness.sqlitePath, { readOnly: true })
      const row = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_DEPLOYMENT_DOMAIN_NAME) as { version: number }
      db.close()
      expect(row.version).toBe(CLOUD_DEPLOYMENT_SCHEMA_V6)
      expect(CLOUD_DEPLOYMENT_SCHEMA_VERSION).toBe(6)
    }
    const freshV5Attempt = await tryOpenStrictV5(freshHarness.sqlitePath)
    expect(freshV5Attempt.ok).toBe(false)

    // 2. Seed a populated strict v5 store, upgrade v5 -> v6, apply v6 revocations/disables/member removal!
    const popHarness = await createLiveHarness({ tenantId: 'tenant-pop-v5' })
    const alice = await popHarness.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await popHarness.enrollMember(adminSession, 'bob', 'Bob Member', ['proj-alpha', 'proj-beta'])
    await popHarness.grantFeishuParticipant(adminSession, {
      projectCode: 'proj-alpha',
      person: BOB_PERSON,
      memberId: 'bob',
      displayName: 'Bob Member',
    })
    await popHarness.runtime.close()

    // Stamp the populated store back to clean v5 (simulating an installed pre-P1 v5 store).
    {
      const raw = new DatabaseSync(popHarness.sqlitePath)
      raw.exec(`UPDATE units SET version = ${CLOUD_DEPLOYMENT_SCHEMA_V5} WHERE name = '${CLOUD_DEPLOYMENT_DOMAIN_NAME}'`)
      // Strip v6-only columns from org_state, capability_auth_state, org_members so strict v5 opens it cleanly before upgrade.
      const orgRow = raw.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" WHERE key = 'current'`).get() as { value: string }
      const orgObj = JSON.parse(orgRow.value) as Record<string, unknown>
      delete orgObj.revokedMemberSequences
      delete orgObj.revokedMemberProjectFences
      raw.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" SET value = ? WHERE key = 'current'`).run(JSON.stringify(orgObj))
      const memRows = raw.prepare(`SELECT key, value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members"`).all() as Array<{ key: string; value: string }>
      for (const mr of memRows) {
        const obj = JSON.parse(mr.value) as Record<string, unknown>
        delete obj.membershipUpdatedAtSeq
        raw.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members" SET value = ? WHERE key = ?`).run(JSON.stringify(obj), mr.key)
      }
      const authRows = raw.prepare(`SELECT key, value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state"`).all() as Array<{ key: string; value: string }>
      for (const ar of authRows) {
        const obj = JSON.parse(ar.value) as Record<string, unknown>
        delete obj.membershipAuthSeq
        raw.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state" SET value = ? WHERE key = ?`).run(JSON.stringify(obj), ar.key)
      }
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_capability_disables"`)
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_capability_disable_ops"`)
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_managers"`)
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_targets"`)
      raw.exec('DROP TABLE IF EXISTS octopus_store_recovery_lineage')
      raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      raw.close()
    }
    expect((await tryOpenStrictV5(popHarness.sqlitePath)).ok).toBe(true)

    // Upgrade v5 -> v6 with verified backup!
    const backupParent = join(root, 'backups-v5')
    const upgraded = await ensureCloudDeploymentStoreUpgraded({
      sqlitePath: popHarness.sqlitePath,
      backupParentDir: backupParent,
      expectedTenantId: 'tenant-pop-v5',
    })
    expect(upgraded.migrated).toBe(true)
    if (!upgraded.migrated) throw new Error('expected migration')
    expect(upgraded.previousSchemaVersion).toBe(5)
    expect(upgraded.newSchemaVersion).toBe(6)
    const v5BackupDir = upgraded.backupDir

    // Strict v5 binary MUST fail closed on the upgraded populated v6 store!
    expect((await tryOpenStrictV5(popHarness.sqlitePath)).ok).toBe(false)

    // Boot v6, commit live project capability disablement, project manager grant + revocation, and remove Bob!
    await popHarness.restart()
    const disRes = await popHarness.runtime.client.disableProjectCapability(adminSession, {
      employeeId: EMPLOYEE.id,
      projectCode: 'proj-alpha',
      capability: PROJECT_PLAN_MUTATE_TOOL,
      audience: 'private',
      expectedAuthorizationSeq: popHarness.runtime.store.currentAuthorizationSeq(),
      operationId: 'op-p1-disable-plan-mutate-1',
      reason: 'Emergency project capability stop',
    })
    expect(disRes.record.capability).toBe(PROJECT_PLAN_MUTATE_TOOL)

    await popHarness.runtime.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'bob',
      status: 'active',
    })
    await popHarness.runtime.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'bob',
      status: 'revoked',
      reason: 'Manager role revoked',
    })
    await popHarness.runtime.client.removeMemberAsAdmin(adminSession, 'bob', 'Offboarded from org')
    const seqFloor = popHarness.runtime.store.currentAuthorizationSeq()
    const memSeqFloor = popHarness.runtime.store.currentMembershipAuthSeq()
    expect(memSeqFloor).toBeGreaterThan(0)
    await popHarness.runtime.close()

    // 3. Explicit operator rollback v6 -> v5 + idempotent repeat!
    const rb1 = await recoverStoreForBinaryRollback({
      backupDir: v5BackupDir,
      newerSqlitePath: popHarness.sqlitePath,
      outputSqlitePath: popHarness.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_V5,
      expectedTenantId: 'tenant-pop-v5',
    })
    expect(rb1.restoredSchemaVersion).toBe(CLOUD_DEPLOYMENT_SCHEMA_V5)
    expect(rb1.preservedRevocations.projectCapabilityDisables?.map(d => d.operationId)).toEqual(['op-p1-disable-plan-mutate-1'])
    expect(rb1.preservedRevocations.removedMemberIds).toContain('bob')
    expect(rb1.preservedRevocations.revokedMemberProjectFences?.bob).toEqual(['proj-alpha', 'proj-beta'])
    expect(rb1.preservedRevocations.highestMembershipAuthSeq).toBeGreaterThanOrEqual(memSeqFloor)

    // Strict v5 binary opens the recovered store cleanly!
    const strictV5AfterRb = await tryOpenStrictV5(popHarness.sqlitePath)
    expect(strictV5AfterRb).toEqual({ ok: true })

    // Idempotent repeat recovery succeeds deterministically!
    const rb2 = await recoverStoreForBinaryRollback({
      backupDir: v5BackupDir,
      newerSqlitePath: popHarness.sqlitePath,
      outputSqlitePath: popHarness.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_V5,
      expectedTenantId: 'tenant-pop-v5',
    })
    expect(rb2.preservedRevocations.projectCapabilityDisables?.map(d => d.operationId)).toEqual(['op-p1-disable-plan-mutate-1'])

    // 4. Re-upgrade v5 -> v6 MUST preserve ALL revocations, disabled project capabilities, sequences, and Bob's fence!
    const reUpgraded = await ensureCloudDeploymentStoreUpgraded({
      sqlitePath: popHarness.sqlitePath,
      backupParentDir: join(root, 'backups-reupgrade'),
      expectedTenantId: 'tenant-pop-v5',
    })
    expect(reUpgraded.migrated).toBe(true)
    await popHarness.restart()
    expect(popHarness.runtime.store.currentAuthorizationSeq()).toBeGreaterThanOrEqual(seqFloor)
    expect(popHarness.runtime.store.currentMembershipAuthSeq()).toBeGreaterThanOrEqual(memSeqFloor)
    expect(popHarness.runtime.store.listDisabledProjectCapabilities(EMPLOYEE.id, 'proj-alpha').map(d => d.operationId))
      .toEqual(['op-p1-disable-plan-mutate-1'])

    // Bob's old device MUST stay revoked and Bob remains removed with empty authorizedProjects!
    await expect(popHarness.runtime.client.getCapabilityStatus(bob.deviceToken, { includeProjectDetails: true }))
      .rejects.toMatchObject({ statusCode: 403 })

    // Re-enroll Bob ONLY in proj-beta -> Bob MUST NEVER revive access to proj-alpha!
    const bobReEnrolled = await popHarness.enrollMember(adminSession, 'bob', 'Bob Reenrolled', ['proj-beta'])
    expect(bobReEnrolled.member.authorizedProjects).toEqual(['proj-beta'])
    const authResolver = popHarness.runtime.store.getAuthorizationResolver()
    const bobRevivedCheck = authResolver.authorizeAccess({
      point: 'cached_view',
      caller: { kind: 'device', tenantId: 'tenant-pop-v5', memberId: 'bob', deviceId: bobReEnrolled.device.deviceId },
      projectCode: 'proj-alpha',
      revisionId: popHarness.runtime.store.currentActiveState().activeRevisionId,
      audience: 'private',
    })
    expect(bobRevivedCheck.allowed).toBe(false)
    if (!bobRevivedCheck.allowed) {
      expect(['PARTICIPANT_GRANT_REVOKED', 'PROJECT_NOT_AUTHORIZED']).toContain(bobRevivedCheck.code)
    }
  })

  it('fences revoked member projects across both re-enrollment orderings, preserves pending invite/enrollment/publication revocations, and never emits synthetic placeholder projects on v5', async () => {
    const stampPopulatedStoreBackToV5 = (sqlitePath: string) => {
      const raw = new DatabaseSync(sqlitePath)
      raw.exec(`UPDATE units SET version = ${CLOUD_DEPLOYMENT_SCHEMA_V5} WHERE name = '${CLOUD_DEPLOYMENT_DOMAIN_NAME}'`)
      const orgRow = raw.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" WHERE key = 'current'`).get() as { value: string }
      const orgObj = JSON.parse(orgRow.value) as Record<string, unknown>
      delete orgObj.revokedMemberSequences
      delete orgObj.revokedMemberProjectFences
      raw.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" SET value = ? WHERE key = 'current'`).run(JSON.stringify(orgObj))
      const memRows = raw.prepare(`SELECT key, value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members"`).all() as Array<{ key: string; value: string }>
      for (const mr of memRows) {
        const obj = JSON.parse(mr.value) as Record<string, unknown>
        delete obj.membershipUpdatedAtSeq
        raw.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members" SET value = ? WHERE key = ?`).run(JSON.stringify(obj), mr.key)
      }
      const authRows = raw.prepare(`SELECT key, value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state"`).all() as Array<{ key: string; value: string }>
      for (const ar of authRows) {
        const obj = JSON.parse(ar.value) as Record<string, unknown>
        delete obj.membershipAuthSeq
        raw.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state" SET value = ? WHERE key = ?`).run(JSON.stringify(obj), ar.key)
      }
      const reqRows = raw.prepare(`SELECT key, value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_publication_requests"`).all() as Array<{ key: string; value: string }>
      for (const rr of reqRows) {
        const obj = JSON.parse(rr.value) as Record<string, unknown>
        if (typeof obj.diffSummary === 'object' && obj.diffSummary !== null && !Array.isArray(obj.diffSummary)) {
          delete (obj.diffSummary as Record<string, unknown>).projectCapabilityDiffs
        }
        if (typeof obj.decision === 'object' && obj.decision !== null && !Array.isArray(obj.decision)) {
          delete (obj.decision as Record<string, unknown>).approvedAtMembershipSeq
        }
        raw.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_publication_requests" SET value = ? WHERE key = ?`).run(JSON.stringify(obj), rr.key)
      }
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_capability_disables"`)
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_capability_disable_ops"`)
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_managers"`)
      raw.exec(`DROP TABLE IF EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_project_targets"`)
      raw.exec('DROP TABLE IF EXISTS octopus_store_recovery_lineage')
      raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      raw.close()
    }

    const readJsonTable = (sqlitePath: string, table: string): Map<string, Record<string, unknown>> => {
      const raw = new DatabaseSync(sqlitePath, { readOnly: true })
      try {
        const rows = raw.prepare(`SELECT key, value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_${table}"`).all() as Array<{ key: string; value: string }>
        return new Map(rows.map(r => [r.key, JSON.parse(r.value) as Record<string, unknown>]))
      } finally {
        raw.close()
      }
    }

    // Simulates the exact prior v5 binary's completeMemberEnrollment project-union semantics directly on recovered v5 SQLite.
    const simulatePriorV5EnrollmentUnion = (sqlitePath: string, memberId: string, projects: readonly string[]): string[] => {
      const raw = new DatabaseSync(sqlitePath)
      try {
        const existingRow = raw.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members" WHERE key = ?`).get(memberId) as
          | { value: string }
          | undefined
        const existingObj = existingRow ? JSON.parse(existingRow.value) as Record<string, unknown> : undefined
        const existingProjects = Array.isArray(existingObj?.authorizedProjects)
          ? existingObj.authorizedProjects.filter((p): p is string => typeof p === 'string')
          : []
        const unioned = [...new Set([...existingProjects, ...projects])]
        const nowIso = new Date().toISOString()
        const nextRow = {
          memberId,
          tenantId: (existingObj?.tenantId as string | undefined) ?? 'tenant-rollback-orderings',
          organizationName: 'P1 Org',
          displayName: 'Bob Returned On V5',
          role: 'member',
          authorizedProjects: unioned,
          status: 'active',
          createdAt: (existingObj?.createdAt as string | undefined) ?? nowIso,
          updatedAt: nowIso,
          removedAt: null,
          removedByMemberId: null,
          removedReason: null,
        }
        raw.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(memberId, JSON.stringify(nextRow))
        raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return unioned
      } finally {
        raw.close()
      }
    }

    const runScenario = async (mode: 'standard_reenroll_on_v5' | 'reenroll_b_before_rollback_then_v6' | 'reenroll_b_before_rollback_then_v5') => {
      const tenantId = `tenant-rb-${mode}`
      const fx = await createLiveHarness({ tenantId })
      const alice = await fx.enrollFirstAdmin()
      const adminSession = alice.adminSession.sessionToken
      const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Member', ['proj-alpha'])
      const dave = await fx.enrollMember(adminSession, 'dave', 'Dave MultiProject', ['proj-alpha', 'proj-beta'])

      // Seed 3 pending Bob invitations, 1 confirmed Bob enrollment, 1 awaiting_confirmation Bob enrollment,
      // 1 pending publication request authored by Bob, and 1 unrelated pending Carol invitation BEFORE v5 backup!
      const bobInv1 = await fx.runtime.client.createInvitation(adminSession, {
        intendedMemberId: 'bob',
        intendedDisplayName: 'Bob Inv 1',
        authorizedProjects: ['proj-alpha'],
      })
      const bobInv2 = await fx.runtime.client.createInvitation(adminSession, {
        intendedMemberId: 'bob',
        intendedDisplayName: 'Bob Inv 2',
        authorizedProjects: ['proj-alpha'],
      })
      const bobInv3 = await fx.runtime.client.createInvitation(adminSession, {
        intendedMemberId: 'bob',
        intendedDisplayName: 'Bob Inv 3',
        authorizedProjects: ['proj-alpha'],
      })
      const bobKey1 = generateDeviceKeyPair()
      const bobEnrConfirmed = await fx.runtime.client.claimInvitation({
        inviteCode: bobInv1.inviteCode,
        publicKeyPem: bobKey1.publicKeyPem,
      })
      await fx.runtime.client.confirmMemberEnrollment(adminSession, {
        enrollmentId: bobEnrConfirmed.enrollmentId,
        verificationCode: bobEnrConfirmed.verificationCode,
      })
      const bobKey2 = generateDeviceKeyPair()
      const bobEnrAwaiting = await fx.runtime.client.claimInvitation({
        inviteCode: bobInv2.inviteCode,
        publicKeyPem: bobKey2.publicKeyPem,
      })
      const carolInv = await fx.runtime.client.createInvitation(adminSession, {
        intendedMemberId: 'carol',
        intendedDisplayName: 'Carol Unrelated',
        authorizedProjects: ['proj-alpha'],
      })
      const wsDir = await makeWorkspace(fx.root, '# Bob pending v5 publication\n')
      const derivedLegacy = await deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile: { ...EMPLOYEE, revision: 1 } },
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        tenantId,
        projectCode: 'proj-alpha',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-prod',
        inventory: fx.inventory,
      })
      const bobPendingPub = await fx.runtime.client.submitPublicationRequest(bob.deviceToken, {
        submissionRequestId: `sub-bob-pending-${mode}`,
        manifest: derivedLegacy.manifest,
        files: derivedLegacy.files,
        audienceScope: 'project_members',
      })
      expect(bobPendingPub.request.status).toBe('pending')
      await fx.runtime.close()

      // Stamp populated store as authentic v5, then upgrade v5 -> v6 with verified backup.
      stampPopulatedStoreBackToV5(fx.sqlitePath)
      expect((await tryOpenStrictV5(fx.sqlitePath)).ok).toBe(true)
      const upgraded = await ensureCloudDeploymentStoreUpgraded({
        sqlitePath: fx.sqlitePath,
        backupParentDir: join(fx.root, 'backups-v5'),
        expectedTenantId: tenantId,
      })
      expect(upgraded.migrated).toBe(true)
      if (!upgraded.migrated) throw new Error('expected migration')
      const v5BackupDir = upgraded.backupDir
      await fx.restart()

      // Remove Bob on v6 -> revokes all 3 Bob invites, rejects both Bob enrollments, rejects Bob's pending pub request;
      // Carol's unrelated invite stays pending; also fence ONLY proj-alpha on Dave while keeping Dave's proj-beta valid!
      await fx.runtime.client.removeMemberAsAdmin(adminSession, 'bob', 'Offboarded from proj-alpha')
      const rawFence = new DatabaseSync(fx.sqlitePath)
      const orgRow = rawFence.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" WHERE key = 'current'`).get() as { value: string }
      const orgObj = JSON.parse(orgRow.value) as Record<string, unknown>
      const existingFences = (orgObj.revokedMemberProjectFences ?? {}) as Record<string, string[]>
      orgObj.revokedMemberProjectFences = { ...existingFences, dave: ['proj-alpha'] }
      rawFence.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" SET value = ? WHERE key = 'current'`).run(JSON.stringify(orgObj))
      rawFence.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      rawFence.close()
      await fx.restart()

      // In the two pre-rollback re-enrollment modes, Bob is legitimately enrolled ONLY in proj-beta BEFORE rollback!
      if (mode !== 'standard_reenroll_on_v5') {
        const bobPreRollbackB = await fx.enrollMember(adminSession, 'bob', 'Bob Beta PreRollback', ['proj-beta'])
        expect(bobPreRollbackB.member.authorizedProjects).toEqual(['proj-beta'])
      }
      await fx.runtime.close()

      // Run operator rollback recovery v6 -> v5 AND repeat recovery!
      const rb1 = await recoverStoreForBinaryRollback({
        backupDir: v5BackupDir,
        newerSqlitePath: fx.sqlitePath,
        outputSqlitePath: fx.sqlitePath,
        targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_V5,
        expectedTenantId: tenantId,
      })
      expect(rb1.preservedRevocations.revokedMemberProjectFences?.bob).toEqual(['proj-alpha'])
      expect(rb1.preservedRevocations.revokedInvitationIds).toEqual(
        expect.arrayContaining([bobInv1.invitation.inviteId, bobInv2.invitation.inviteId, bobInv3.invitation.inviteId]),
      )
      expect(rb1.preservedRevocations.rejectedEnrollmentIds).toEqual(
        expect.arrayContaining([bobEnrConfirmed.enrollmentId, bobEnrAwaiting.enrollmentId]),
      )
      expect(rb1.preservedRevocations.rejectedPublicationRequestIds).toContain(bobPendingPub.request.requestId)
      if (mode !== 'standard_reenroll_on_v5') {
        expect(rb1.preservedRevocations.removedMemberIds).toEqual([])
        expect(rb1.reconciliation.changedMemberIds).toContain('bob')
        expect((rb1.reconciliation.newerDeviceIds ?? []).length).toBeGreaterThanOrEqual(1)
      }

      // Strict v5 startup accepts recovered store cleanly!
      expect((await tryOpenStrictV5(fx.sqlitePath)).ok).toBe(true)

      // Repeat recovery MUST stay identical and preserve all statuses!
      const rb2 = await recoverStoreForBinaryRollback({
        backupDir: v5BackupDir,
        newerSqlitePath: fx.sqlitePath,
        outputSqlitePath: fx.sqlitePath,
        targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_V5,
        expectedTenantId: tenantId,
      })
      expect(rb2.preservedRevocations.revokedMemberProjectFences?.bob).toEqual(['proj-alpha'])

      // Inspect recovered v5 SQLite tables directly:
      // - Bob is ABSENT from org_members (NO proj-alpha, NO __removed_before_rollback__!)
      // - Dave retains ONLY unrelated valid ['proj-beta'] (proj-alpha stripped!)
      // - All 3 Bob invites are 'revoked', Carol's invite stays 'pending'
      // - Both Bob enrollments are 'rejected'
      // - Bob's pending publication request is 'rejected'
      // - Bob's old device is 'revoked'
      const v5Members = readJsonTable(fx.sqlitePath, 'org_members')
      expect(v5Members.has('bob')).toBe(false)
      expect(v5Members.get('dave')?.authorizedProjects).toEqual(['proj-beta'])
      expect(JSON.stringify([...v5Members.values()])).not.toContain('__removed_before_rollback__')
      const v5Invites = readJsonTable(fx.sqlitePath, 'org_invitations')
      expect(v5Invites.get(bobInv1.invitation.inviteId)?.status).toBe('revoked')
      expect(v5Invites.get(bobInv2.invitation.inviteId)?.status).toBe('revoked')
      expect(v5Invites.get(bobInv3.invitation.inviteId)?.status).toBe('revoked')
      expect(v5Invites.get(carolInv.invitation.inviteId)?.status).toBe('pending')
      const v5Enrollments = readJsonTable(fx.sqlitePath, 'pending_enrollments')
      expect(v5Enrollments.get(bobEnrConfirmed.enrollmentId)?.status).toBe('rejected')
      expect(v5Enrollments.get(bobEnrAwaiting.enrollmentId)?.status).toBe('rejected')
      const v5Requests = readJsonTable(fx.sqlitePath, 'publication_requests')
      expect(v5Requests.get(bobPendingPub.request.requestId)?.status).toBe('rejected')
      const v5Devices = readJsonTable(fx.sqlitePath, 'org_devices')
      expect(v5Devices.get(bob.device.deviceId)?.status).toBe('revoked')
      expect(v5Devices.get(dave.device.deviceId)?.status).toBe('active')

      if (mode === 'standard_reenroll_on_v5' || mode === 'reenroll_b_before_rollback_then_v5') {
        // Enroll Bob into proj-beta on the recovered prior v5 binary (which unions existingMember.authorizedProjects)!
        const v5UnionedProjects = simulatePriorV5EnrollmentUnion(fx.sqlitePath, 'bob', ['proj-beta'])
        expect(v5UnionedProjects).toEqual(['proj-beta'])
      }

      // Re-upgrade v5 -> v6 and verify ALL invariants survive cleanly!
      const reUp = await ensureCloudDeploymentStoreUpgraded({
        sqlitePath: fx.sqlitePath,
        backupParentDir: join(fx.root, 'backups-reupgrade'),
        expectedTenantId: tenantId,
      })
      expect(reUp.migrated).toBe(true)
      await fx.restart()

      // Old device stays denied!
      expect(() => fx.runtime.store.authenticateDeviceToken(bob.deviceToken)).toThrow()

      // Check preserved invitation, enrollment, publication request, and unrelated Carol & Dave states on v6!
      const v6Invites = readJsonTable(fx.sqlitePath, 'org_invitations')
      expect(v6Invites.get(bobInv1.invitation.inviteId)?.status).toBe('revoked')
      expect(v6Invites.get(bobInv2.invitation.inviteId)?.status).toBe('revoked')
      expect(v6Invites.get(bobInv3.invitation.inviteId)?.status).toBe('revoked')
      expect(v6Invites.get(carolInv.invitation.inviteId)?.status).toBe('pending')
      const v6Enrollments = readJsonTable(fx.sqlitePath, 'pending_enrollments')
      expect(v6Enrollments.get(bobEnrConfirmed.enrollmentId)?.status).toBe('rejected')
      expect(v6Enrollments.get(bobEnrAwaiting.enrollmentId)?.status).toBe('rejected')
      const v6Requests = readJsonTable(fx.sqlitePath, 'publication_requests')
      expect(v6Requests.get(bobPendingPub.request.requestId)?.status).toBe('rejected')
      expect(fx.runtime.store.getOrgMember('dave')?.authorizedProjects).toEqual(['proj-beta'])

      if (mode === 'reenroll_b_before_rollback_then_v6') {
        const bobBeforeReturn = fx.runtime.store.getOrgMember('bob')
        expect(bobBeforeReturn?.status).toBe('removed')
        expect(bobBeforeReturn?.authorizedProjects).toEqual([])
        const bobReturnedV6 = await fx.enrollMember(adminSession, 'bob', 'Bob Returned On V6', ['proj-beta'])
        expect(bobReturnedV6.member.authorizedProjects).toEqual(['proj-beta'])
        expect(fx.runtime.store.authenticateDeviceToken(bobReturnedV6.deviceToken).authorizedProjects).toEqual(['proj-beta'])
      } else {
        const bobAfterV5Return = fx.runtime.store.getOrgMember('bob')
        expect(bobAfterV5Return?.status).toBe('active')
        expect(bobAfterV5Return?.authorizedProjects).toEqual(['proj-beta'])
        const bobFinalDevice = await fx.enrollMember(adminSession, 'bob', 'Bob Second Device', ['proj-beta'])
        expect(fx.runtime.store.authenticateDeviceToken(bobFinalDevice.deviceToken).authorizedProjects).toEqual(['proj-beta'])
      }
      await fx.runtime.close()
    }

    await runScenario('standard_reenroll_on_v5')
    await runScenario('reenroll_b_before_rollback_then_v6')
    await runScenario('reenroll_b_before_rollback_then_v5')
  }, 60_000)
})

describe('P1 Commit 1 · Shared CloudAuthorizationResolver and complete Acceptance Group 1 negative cases', () => {
  it('enforces all Group 1 authorization, revocation, stale-approval, restart-restoration, cached-history, and project-manager separation invariants', async () => {
    const fx = await createLiveHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Member', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Member', ['proj-alpha'])
    await fx.enrollMember(adminSession, 'dave', 'Dave Other Project', ['proj-beta'])

    // Grant Feishu participant grants for Bob and Carol on proj-alpha (NO static TaskAuthority!).
    await fx.grantFeishuParticipant(adminSession, {
      projectCode: 'proj-alpha',
      person: BOB_PERSON,
      memberId: 'bob',
      displayName: 'Bob Member',
    })
    await fx.grantFeishuParticipant(adminSession, {
      projectCode: 'proj-alpha',
      person: CAROL_PERSON,
      memberId: 'carol',
      displayName: 'Carol Member',
    })

    const ws = await makeWorkspace(fx.root, '# Workspace Guidelines v1\n')
    const deriveV6 = async (
      revision: number,
      desiredReaders: readonly VerifiedPerson[],
      projectGrants: {
        readonly private: {
          readonly planQuery: boolean
          readonly planMutate: boolean
          readonly kbRetrieve: boolean
          readonly kbRead: boolean
          readonly assetPull: boolean
          readonly assetPush: boolean
        }
        readonly group: {
          readonly planQuery: boolean
          readonly planMutate: boolean
          readonly kbRetrieve: boolean
          readonly kbRead: boolean
          readonly assetPull: boolean
          readonly assetPush: boolean
        }
        readonly restore?: {
          readonly private?: {
            readonly planQuery: boolean
            readonly planMutate: boolean
            readonly kbRetrieve: boolean
            readonly kbRead: boolean
            readonly assetPull: boolean
            readonly assetPush: boolean
          }
        }
      },
    ) => deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE, revision } },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
      projectReadiness: FULL_PROJECT_READINESS,
      projectGrants,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        readers: desiredReaders.map(p => ({ ...p, label: p.value })),
      },
    })

    const baseGrants = {
      private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: false, assetPull: false, assetPush: false },
      group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
    }

    // Publish rev-1: narrow audience = [CAROL_PERSON] (excludes Bob despite Bob's valid participant grant!).
    const d1 = await deriveV6(1, [CAROL_PERSON], baseGrants)
    const sub1 = await fx.runtime.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-g1-1',
      manifest: d1.manifest,
      files: d1.files,
      audienceScope: 'narrow',
      includeProjectDetails: true,
    })
    await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: sub1.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub1.request.candidateRevisionId,
      expectedManifestDigest: sub1.request.manifestDigest,
      expectedAudienceDigest: sub1.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      includeProjectDetails: true,
    })
    const rev1Id = sub1.revision.revisionId
    const resolver = () => fx.runtime.store.getAuthorizationResolver()

    // 1. Forged requesterMemberId MUST fail closed!
    await expect(fx.runtime.client.checkRevisionAccess(bob.deviceToken, { requesterMemberId: 'carol' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'FORGED_OWNERSHIP_REJECTED' })
    const forgedDirect = resolver().authorizeAccess({
      point: 'cached_view',
      caller: { kind: 'device', tenantId: fx.tenantId, memberId: 'bob', deviceId: bob.device.deviceId },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      audience: 'private',
      callerSuppliedRequesterMemberId: 'carol',
    })
    expect(forgedDirect.allowed).toBe(false)
    if (!forgedDirect.allowed) expect(forgedDirect.code).toBe('FORGED_OWNERSHIP_REJECTED')

    // 2. Copied taskId owned by Carol is allowed ONLY for Carol, denied for Bob and Alice!
    await fx.runtime.artifactStore.recordTaskAdmitted({
      taskId: 'task-carol-private-1',
      deliveryKey: 'deliv-carol-1',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      generation: fx.runtime.store.currentActiveState().generation,
      snapshotVersion: fx.runtime.store.getRevision(rev1Id)?.snapshotVersion ?? 'v1',
      employeeId: EMPLOYEE.id,
      title: 'Confidential private plan',
      ownerPersonKey: personKey(CAROL_PERSON),
      ownerMemberId: 'carol',
      originAudience: 'private',
      boundGroupChatId: null,
      recipientPolicy: 'dm_only',
    })
    expect((await fx.runtime.client.checkRevisionAccess(carol.deviceToken, { taskId: 'task-carol-private-1' })).allowed).toBe(true)
    await expect(fx.runtime.client.checkRevisionAccess(bob.deviceToken, { taskId: 'task-carol-private-1' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'NOT_PRIVATE_TASK_OWNER' })
    await expect(fx.runtime.client.checkRevisionAccess(alice.deviceToken, { taskId: 'task-carol-private-1' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'NOT_PRIVATE_TASK_OWNER' })

    // 3. Mismatched identity family (user_id with same value as CAROL_PERSON's open_id) MUST fail closed!
    const familyMismatch = resolver().authorizeAccess({
      point: 'admission',
      caller: {
        kind: 'channel_person',
        tenantId: fx.tenantId,
        person: { ...CAROL_PERSON, family: 'user_id' },
      },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      audience: 'private',
    })
    expect(familyMismatch.allowed).toBe(false)
    if (!familyMismatch.allowed) expect(familyMismatch.code).toBe('IDENTITY_FAMILY_MISMATCH')

    // 4. Valid binding lacking an active project participant grant (Dave is in proj-beta, has no proj-alpha grant!) -> DENIED!
    const lackingGrant = resolver().authorizeAccess({
      point: 'admission',
      caller: {
        kind: 'channel_person',
        tenantId: fx.tenantId,
        person: { provider: 'feishu', appId: 'cli_p1', tenantId: 'org_p1', family: 'open_id', value: 'ou_dave_unbound' },
        linkedMemberId: 'dave',
      },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      audience: 'private',
    })
    expect(lackingGrant.allowed).toBe(false)
    if (!lackingGrant.allowed) expect(lackingGrant.code).toBe('PARTICIPANT_GRANT_REQUIRED')

    // 5. Narrow-audience denial on NONMATCHING allowlist ([CAROL_PERSON]) for Bob (valid participant grant, NO static TaskAuthority)!
    const nonMatchingNarrow = resolver().authorizeAccess({
      point: 'admission',
      caller: { kind: 'channel_person', tenantId: fx.tenantId, person: BOB_PERSON, linkedMemberId: 'bob' },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      audience: 'private',
    })
    expect(nonMatchingNarrow.allowed).toBe(false)
    if (!nonMatchingNarrow.allowed) expect(nonMatchingNarrow.code).toBe('AUDIENCE_DENIED')

    // Also verify EMPTY narrow allowlist fails closed for Carol (valid participant grant, NO static TaskAuthority)!
    const dEmptyNarrow = await deriveV6(2, [], baseGrants)
    const subEmptyNarrow = await fx.runtime.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-g1-empty-narrow',
      manifest: dEmptyNarrow.manifest,
      files: dEmptyNarrow.files,
      audienceScope: 'narrow',
      includeProjectDetails: true,
    })
    await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: subEmptyNarrow.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subEmptyNarrow.request.candidateRevisionId,
      expectedManifestDigest: subEmptyNarrow.request.manifestDigest,
      expectedAudienceDigest: subEmptyNarrow.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      includeProjectDetails: true,
    })
    const emptyNarrowCheck = resolver().authorizeAccess({
      point: 'admission',
      caller: { kind: 'channel_person', tenantId: fx.tenantId, person: CAROL_PERSON, linkedMemberId: 'carol' },
      projectCode: 'proj-alpha',
      revisionId: subEmptyNarrow.revision.revisionId,
      audience: 'private',
    })
    expect(emptyNarrowCheck.allowed).toBe(false)
    if (!emptyNarrowCheck.allowed) expect(emptyNarrowCheck.code).toBe('NARROW_ALLOWLIST_EMPTY')
    const liveEvalEmpty = fx.runtime.store.evaluateLivePublishedParticipantAuthorization({
      revisionId: subEmptyNarrow.revision.revisionId,
      projectCode: 'proj-alpha',
      audienceScope: 'narrow',
      audience: 'private',
      publishedAllowlist: [],
      boundGroupChatId: null,
      identity: {
        provider: 'feishu',
        appId: CAROL_PERSON.appId,
        tenantId: CAROL_PERSON.tenantId,
        chatId: 'oc_dm_carol',
        chatType: 'p2p',
        senderId: CAROL_PERSON.value,
        senderFamily: CAROL_PERSON.family,
      },
    })
    expect(liveEvalEmpty.allowed).toBe(false)

    // Roll back to rev-1 (carol allowed).
    await fx.runtime.client.rollbackRevision(adminSession, {
      rollbackRequestId: 'rb-back-to-rev1',
      targetRevisionId: rev1Id,
      expectedActiveRevisionId: subEmptyNarrow.revision.revisionId,
      includeProjectDetails: true,
    })

    // 6. Revoked device on an active member: enroll 2nd device, revoke 1st -> 1st denied, 2nd allowed.
    const carolDev2 = await fx.enrollMember(adminSession, 'carol', 'Carol Member', ['proj-alpha'])
    await fx.runtime.client.revokeDeviceAsAdmin(adminSession, carol.device.deviceId, 'Lost laptop')
    const revokedDevCheck = resolver().authorizeAccess({
      point: 'download',
      caller: { kind: 'device', tenantId: fx.tenantId, memberId: 'carol', deviceId: carol.device.deviceId },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      audience: 'private',
    })
    expect(revokedDevCheck.allowed).toBe(false)
    if (!revokedDevCheck.allowed) expect(revokedDevCheck.code).toBe('DEVICE_REVOKED')
    // Active second device still works!
    expect((await fx.runtime.client.checkRevisionAccess(carolDev2.deviceToken)).allowed).toBe(true)
    // CloudProjectPublicationService also rejects the revoked device over real authenticated task read!
    await expect(fx.runtime.publicationService.getAuthorizedTask({
      tenantId: fx.tenantId,
      organizationName: 'P1 Org',
      memberId: 'carol',
      displayName: 'Carol Member',
      deviceId: carol.device.deviceId,
      deviceLabel: 'Carol Mac',
      publicKeyFingerprint: carol.device.publicKeyFingerprint,
      authorizedProjects: ['proj-alpha'],
      role: 'member',
      feishuPerson: CAROL_PERSON,
    }, 'task-carol-private-1')).rejects.toThrow()

    // 7. Undesignated host admin (Alice) rejected on project approval; designated manager Bob allowed until revoked.
    const undesignatedAdmin = resolver().authorizeProjectManager({
      caller: { kind: 'device', tenantId: fx.tenantId, memberId: 'alice', deviceId: alice.device.deviceId, isHostAdmin: true },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
    })
    expect(undesignatedAdmin.allowed).toBe(false)
    if (!undesignatedAdmin.allowed) expect(undesignatedAdmin.code).toBe('HOST_ADMIN_NOT_MANAGER')

    await fx.runtime.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'bob',
      status: 'active',
    })
    const designatedBob = resolver().authorizeProjectManager({
      caller: { kind: 'device', tenantId: fx.tenantId, memberId: 'bob', deviceId: bob.device.deviceId },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
    })
    expect(designatedBob.allowed).toBe(true)

    await fx.runtime.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'bob',
      status: 'revoked',
      reason: 'Rotated out',
    })
    const revokedMgrBob = resolver().authorizeProjectManager({
      caller: { kind: 'device', tenantId: fx.tenantId, memberId: 'bob', deviceId: bob.device.deviceId },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
    })
    expect(revokedMgrBob.allowed).toBe(false)
    if (!revokedMgrBob.allowed) expect(revokedMgrBob.code).toBe('NOT_DESIGNATED_MANAGER')

    // 8. Stale-approval activation/rollback masking, reservation-to-transmission revocation,
    //    and restart restoration only via newly approved revision with explicit restore.
    const d3 = await deriveV6(3, [CAROL_PERSON], baseGrants)
    const sub3 = await fx.runtime.client.submitPublicationRequest(carolDev2.deviceToken, {
      submissionRequestId: 'sub-g1-3',
      manifest: d3.manifest,
      files: d3.files,
      audienceScope: 'narrow',
      includeProjectDetails: true,
    })
    await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: sub3.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub3.request.candidateRevisionId,
      expectedManifestDigest: sub3.request.manifestDigest,
      expectedAudienceDigest: sub3.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      autoActivate: false,
      includeProjectDetails: true,
    })

    // Pin a delivery BEFORE disabling project_plan_mutate (simulating reservation before transmission).
    const preRevokeSeq = fx.runtime.store.currentAuthorizationSeq()
    await fx.runtime.store.pinDeliveryForAdmission(
      'deliv-pre-revoke-1',
      fx.runtime.store.currentActiveState().generation,
      {
        taskId: 'task-pre-revoke-1',
        requesterDmChatId: 'oc_dm_carol',
        ownerMemberId: 'carol',
        ownerPersonKey: personKey(CAROL_PERSON),
      },
    )

    // Now disable project_plan_mutate BEFORE activating sub3 and BEFORE transmitting deliv-pre-revoke-1!
    const disabledMutate = await fx.runtime.client.disableProjectCapability(adminSession, {
      employeeId: EMPLOYEE.id,
      projectCode: 'proj-alpha',
      capability: PROJECT_PLAN_MUTATE_TOOL,
      audience: 'private',
      expectedAuthorizationSeq: fx.runtime.store.currentAuthorizationSeq(),
      operationId: 'op-g1-disable-mutate',
      reason: 'Stop mutations immediately',
    })
    expect(disabledMutate.record.disabledAtSeq).toBeGreaterThan(preRevokeSeq)

    // Pre-transmission check for deliv-pre-revoke-1 MUST DENY (revocation between reservation and transmission)!
    const rev1Record = fx.runtime.store.getRevision(rev1Id)
    const rev1Seat = rev1Record?.manifest?.seats[0]
    if (!rev1Seat) throw new Error('Expected rev1 seat')
    const preTransmitDenied = resolver().authorizeAccess({
      point: 'pre_transmit',
      caller: { kind: 'channel_person', tenantId: fx.tenantId, person: CAROL_PERSON, linkedMemberId: 'carol' },
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      audience: 'private',
      seatCheck: {
        seat: rev1Seat,
        role: 'private',
        requiredTools: [PROJECT_PLAN_MUTATE_TOOL],
        projectReadiness: FULL_PROJECT_READINESS,
      },
      serverOwnedTask: {
        taskId: 'task-pre-revoke-1',
        deliveryKey: 'deliv-pre-revoke-1',
        tenantId: fx.tenantId,
        projectCode: 'proj-alpha',
        revisionId: rev1Id,
        ownerMemberId: 'carol',
        ownerPersonKey: personKey(CAROL_PERSON),
        pinnedAuthorizationSeq: preRevokeSeq,
        capabilityRevoked: fx.runtime.store.getPinnedDelivery('deliv-pre-revoke-1')?.projectCapabilityRevoked === true,
      },
    })
    expect(preTransmitDenied.allowed).toBe(false)

    // Activating stale pre-disable approval (sub3) MUST keep project_plan_mutate MASKED!
    await fx.runtime.client.activateApprovedRequest(adminSession, {
      requestId: sub3.request.requestId,
      includeProjectDetails: true,
    })
    const capAfterStaleAct = await fx.runtime.client.getCapabilityStatus(carolDev2.deviceToken, { includeProjectDetails: true })
    expect(capAfterStaleAct?.activeRevision.effectiveProjectCapabilities?.private.masked).toContain(PROJECT_PLAN_MUTATE_TOOL)
    expect(capAfterStaleAct?.activeRevision.effectiveProjectCapabilities?.private.effective).not.toContain(PROJECT_PLAN_MUTATE_TOOL)

    // Rolling back to rev-1 MUST ALSO keep project_plan_mutate MASKED!
    await fx.runtime.client.rollbackRevision(adminSession, {
      rollbackRequestId: 'rb-stale-keep-masked',
      targetRevisionId: rev1Id,
      expectedActiveRevisionId: sub3.revision.revisionId,
      includeProjectDetails: true,
    })
    const capAfterRollback = await fx.runtime.client.getCapabilityStatus(carolDev2.deviceToken, { includeProjectDetails: true })
    expect(capAfterRollback?.activeRevision.effectiveProjectCapabilities?.private.masked).toContain(PROJECT_PLAN_MUTATE_TOOL)

    // Restarting the store MUST keep project_plan_mutate MASKED!
    await fx.restart()
    const capAfterRestart = await fx.runtime.client.getCapabilityStatus(carolDev2.deviceToken, { includeProjectDetails: true })
    expect(capAfterRestart?.activeRevision.effectiveProjectCapabilities?.private.masked).toContain(PROJECT_PLAN_MUTATE_TOOL)

    // Routine newly approved revision WITHOUT explicit restore STILL keeps project_plan_mutate MASKED!
    const d4NoRestore = await deriveV6(4, [CAROL_PERSON], baseGrants)
    const sub4 = await fx.runtime.client.submitPublicationRequest(carolDev2.deviceToken, {
      submissionRequestId: 'sub-g1-4-no-restore',
      manifest: d4NoRestore.manifest,
      files: d4NoRestore.files,
      audienceScope: 'narrow',
      includeProjectDetails: true,
    })
    await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: sub4.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub4.request.candidateRevisionId,
      expectedManifestDigest: sub4.request.manifestDigest,
      expectedAudienceDigest: sub4.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      includeProjectDetails: true,
    })
    const capNoRestore = await fx.runtime.client.getCapabilityStatus(carolDev2.deviceToken, { includeProjectDetails: true })
    expect(capNoRestore?.activeRevision.effectiveProjectCapabilities?.private.masked).toContain(PROJECT_PLAN_MUTATE_TOOL)

    // ONLY a newly submitted & approved revision WITH explicit restore (`approvedAtSeq > disabledAtSeq`) restores it!
    const d5Restore = await deriveV6(5, [CAROL_PERSON], {
      ...baseGrants,
      restore: {
        private: { planQuery: false, planMutate: true, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
      },
    })
    const sub5 = await fx.runtime.client.submitPublicationRequest(carolDev2.deviceToken, {
      submissionRequestId: 'sub-g1-5-restore',
      manifest: d5Restore.manifest,
      files: d5Restore.files,
      audienceScope: 'narrow',
      includeProjectDetails: true,
    })
    expect(sub5.request.diffSummary.projectCapabilityDiffs?.private.restoreRequested).toContain(PROJECT_PLAN_MUTATE_TOOL)
    await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: sub5.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub5.request.candidateRevisionId,
      expectedManifestDigest: sub5.request.manifestDigest,
      expectedAudienceDigest: sub5.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      includeProjectDetails: true,
    })
    const capRestored = await fx.runtime.client.getCapabilityStatus(carolDev2.deviceToken, { includeProjectDetails: true })
    expect(capRestored?.activeRevision.effectiveProjectCapabilities?.private.effective).toContain(PROJECT_PLAN_MUTATE_TOOL)
    expect(capRestored?.activeRevision.effectiveProjectCapabilities?.private.masked).not.toContain(PROJECT_PLAN_MUTATE_TOOL)

    // 9. Revoking a candidate revision before activation MUST reject activateApprovedRequest!
    const d6 = await deriveV6(6, [CAROL_PERSON], baseGrants)
    const sub6 = await fx.runtime.client.submitPublicationRequest(carolDev2.deviceToken, {
      submissionRequestId: 'sub-g1-6-revoke',
      manifest: d6.manifest,
      files: d6.files,
      audienceScope: 'narrow',
      includeProjectDetails: true,
    })
    await fx.runtime.client.decidePublicationRequest(adminSession, {
      requestId: sub6.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub6.request.candidateRevisionId,
      expectedManifestDigest: sub6.request.manifestDigest,
      expectedAudienceDigest: sub6.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      autoActivate: false,
      includeProjectDetails: true,
    })
    const aliceActor = fx.runtime.store.authenticateAdminSessionToken(adminSession)
    await fx.runtime.store.revokeRevision(aliceActor, sub6.revision.revisionId, 'Revoked before activation')
    await expect(fx.runtime.client.activateApprovedRequest(adminSession, {
      requestId: sub6.request.requestId,
      includeProjectDetails: true,
    })).rejects.toMatchObject({ statusCode: 403, code: 'GRANT_REVOKED' })

    // 10. Cached-history reuse denial: settled turn on rev-1 is excluded by reauthorization after rev-1 is revoked!
    const convStore = new CloudConversationStore(await fx.runtime.facility.open(cloudConversationsDomainSpec))
    const scope = {
      tenantId: fx.tenantId,
      enterpriseId: fx.tenantId,
      projectCode: 'proj-alpha',
      employeeId: EMPLOYEE.id,
      channel: 'feishu' as const,
      appId: CAROL_PERSON.appId,
      chatType: 'p2p' as const,
      chatId: 'oc_dm_carol',
      personKey: personKey(CAROL_PERSON),
    }
    await convStore.recordSettledTurn({
      scope,
      deliveryKey: 'deliv-cached-1',
      taskId: 'task-cached-1',
      sessionId: 'sess-cached-1',
      projectCode: 'proj-alpha',
      revisionId: rev1Id,
      generation: 1,
      snapshotVersion: 'snap-1',
      question: 'What is in the project plan?',
      reply: 'Project plan item 1.',
      sourceRefs: ['project:plan/item-1'],
      hasPrivateMaterial: false,
      topicEpoch: 0,
      parentDeliveryKey: null,
      groupAudienceDigest: null,
      replyMessageId: 'om_cached_1',
    })
    // Before revoking rev-1, cached turn is eligible when authorized.
    const selBefore = convStore.selectContinuationTurns({
      scope,
      currentDeliveryKey: 'deliv-cached-2',
      currentRevisionId: rev1Id,
      currentGroupAudienceDigest: null,
      reauthorizeTurn: (turn) => {
        const rev = fx.runtime.store.getRevision(turn.revisionId)
        if (!rev || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
          return { allowed: false, reason: 'revoked' }
        }
        return { allowed: true }
      },
    })
    expect(selBefore.turns).toHaveLength(1)

    // After revoking rev-1, cached turn MUST be excluded by live reauthorization!
    await fx.runtime.store.revokeRevision(aliceActor, rev1Id, 'Revoked rev-1')
    const selAfter = convStore.selectContinuationTurns({
      scope,
      currentDeliveryKey: 'deliv-cached-3',
      currentRevisionId: sub5.revision.revisionId,
      currentGroupAudienceDigest: null,
      reauthorizeTurn: (turn) => {
        const rev = fx.runtime.store.getRevision(turn.revisionId)
        if (!rev || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
          return { allowed: false, reason: 'revoked' }
        }
        return { allowed: true }
      },
    })
    expect(selAfter.turns).toHaveLength(0)

    // 11. Removed member re-enrollment in Project B is DENIED on Project A!
    await fx.runtime.client.removeMemberAsAdmin(adminSession, 'bob', 'Left proj-alpha')
    const bobProjectB = await fx.enrollMember(adminSession, 'bob', 'Bob In Beta', ['proj-beta'])
    expect(bobProjectB.member.authorizedProjects).toEqual(['proj-beta'])
    const deniedOnAlpha = resolver().authorizeAccess({
      point: 'cached_view',
      caller: { kind: 'device', tenantId: fx.tenantId, memberId: 'bob', deviceId: bobProjectB.device.deviceId },
      projectCode: 'proj-alpha',
      revisionId: sub5.revision.revisionId,
      audience: 'private',
    })
    expect(deniedOnAlpha.allowed).toBe(false)
    if (!deniedOnAlpha.allowed) {
      expect(['PARTICIPANT_GRANT_REVOKED', 'PROJECT_NOT_AUTHORIZED']).toContain(deniedOnAlpha.code)
    }
    expect(createHash('sha256').update('commit1').digest('hex')).toHaveLength(64)
  }, 60_000)

  it('preserves strict v5 wire compatibility on /v1/org/directory, /v1/org/invites/complete, /v1/org/members/remove, and /v1/org/status pendingCount while rejecting unmigrated v5 direct open', async () => {
    const fx = await createLiveHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const adminDeviceToken = alice.deviceToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Member', ['proj-alpha'])

    // Exact legacy v5 strict OrgMemberRecord schema (no membershipUpdatedAtSeq; authorizedProjects min(1)).
    const legacyV5MemberSchema = z.object({
      memberId: z.string().min(1),
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      displayName: z.string().min(1),
      role: z.enum(['admin', 'member']),
      authorizedProjects: z.array(z.string().min(1)).min(1),
      status: z.enum(['active', 'removed']),
      feishuPerson: z.unknown().optional(),
      createdAt: z.string().min(1),
      updatedAt: z.string().min(1),
      removedAt: z.string().nullable(),
      removedByMemberId: z.string().nullable(),
      removedReason: z.string().nullable(),
    }).strict()

    // Seed 1 pending v5 request AND 1 pending v6 request (unrepresentable to v5 clients).
    const ws = join(fx.root, 'ws-f6-compat')
    await mkdir(ws, { recursive: true })
    await writeFile(join(ws, 'guidelines.md'), '# F6 Legacy Compat\n', 'utf8')
    const caps = (await fx.runtime.client.probeCapabilities()).capabilities
    const invV5 = createLinuxCapabilityInventory({
      tenantId: fx.tenantId,
      installedTools: [...PRIVATE_PILOT_TOOLS],
      supportedStandingTeams: [],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      authorizedProjects: ['proj-alpha'],
      manifestVersions: [1, 2, 3, 4, 5],
    })
    const dV5 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-f6-v5',
          name: 'F6 V5',
          responsibility: 'Compat',
          defaultModel: ROUTE,
          capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
          revision: 1,
        },
      },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: invV5,
    })
    await fx.runtime.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'sub-f6-v5',
      manifest: dV5.manifest,
      files: dV5.files,
      audienceScope: 'project_members',
    })
    const invV6 = createLinuxCapabilityInventory({
      tenantId: fx.tenantId,
      installedTools: [...PRIVATE_PILOT_TOOLS, PROJECT_PLAN_QUERY_TOOL],
      supportedStandingTeams: [],
      availableModelRoutes: [...caps.availableModelRoutes],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      authorizedProjects: ['proj-alpha'],
      manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
      projectsQualified: true,
    })
    const dV6 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-f6-v6',
          name: 'F6 V6',
          responsibility: 'V6 Only',
          defaultModel: ROUTE,
          capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
          revision: 1,
        },
      },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: invV6,
      projectGrants: {
        private: { planQuery: true, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
        group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
      },
    })
    await fx.runtime.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'sub-f6-v6',
      manifest: dV6.manifest,
      files: dV6.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })

    // 1. Legacy v5 /v1/org/status pendingCount MUST match legacy /v1/org/requests/list (1, NOT 2) for both host & member!
    for (const token of [adminDeviceToken, bob.deviceToken]) {
      const legacyStatus = await fx.runtime.client.getOrgStatus(token)
      const legacyList = await fx.runtime.client.listPublicationRequests(token)
      expect(legacyStatus.pendingCount).toBe(1)
      expect(legacyList.pendingCount).toBe(1)
      const legacyDir = await fx.runtime.client.listOrgDirectory(token)
      for (const m of legacyDir.members) {
        expect(() => legacyV5MemberSchema.parse(m)).not.toThrow()
      }
    }

    // 2. Legacy v5 invite complete + member removal responses MUST pass strict v5 OrgMemberRecord schema!
    const carolKeys = generateDeviceKeyPair()
    const inv = await fx.runtime.client.createInvitation(adminSession, {
      intendedMemberId: 'carol-f6',
      intendedDisplayName: 'Carol F6',
      authorizedProjects: ['proj-alpha'],
    })
    const claimed = await fx.runtime.client.claimInvitation({
      inviteCode: inv.inviteCode,
      deviceLabel: 'Carol V5 Device',
      publicKeyPem: carolKeys.publicKeyPem,
    })
    await fx.runtime.client.confirmMemberEnrollment(adminSession, {
      enrollmentId: claimed.enrollmentId,
      verificationCode: claimed.verificationCode,
    })
    const completed = await fx.runtime.client.completeMemberEnrollment({
      enrollmentId: claimed.enrollmentId,
      signatureBase64: signDeviceProof(carolKeys.privateKeyPem, claimed.proofChallenge),
    })
    expect(() => legacyV5MemberSchema.parse(completed.member)).not.toThrow()

    const removed = await fx.runtime.client.removeMemberAsAdmin(adminSession, 'carol-f6', 'Offboarded')
    expect(() => legacyV5MemberSchema.parse(removed.member)).not.toThrow()
    expect(removed.member.status).toBe('removed')
    // Stored authoritative v6 member record still has empty authorizedProjects!
    expect(fx.runtime.store.getOrgMember('carol-f6')?.authorizedProjects).toEqual([])

    const dirAfterRemoval = await fx.runtime.client.listOrgDirectory(adminDeviceToken)
    for (const m of dirAfterRemoval.members) {
      expect(() => legacyV5MemberSchema.parse(m)).not.toThrow()
    }

    // 3. F8: Direct unmigrated CloudDeploymentStore.open on a v5-stamped SQLite DB MUST fail closed before any write!
    const v5Dir = join(fx.root, 'f8-v5-direct')
    await mkdir(v5Dir, { recursive: true })
    const v5Sqlite = join(v5Dir, 'v5-store.sqlite')
    const seedCtx = new Context()
    await seedCtx.plugin(Storage)
    const seedBackend = new SqliteStorageBackend({ path: v5Sqlite, journalMode: 'wal' })
    const unregSeed = seedCtx.storage.backend.register('sqlite:f8-seed', seedBackend)
    try {
      const seedFacility = new DomainFacility(seedCtx, { backend: 'sqlite:f8-seed', routes: {} })
      await seedFacility.open(cloudDeploymentDomainSpec)
    } finally {
      unregSeed()
      await seedBackend.close()
      await seedCtx.fiber.dispose()
    }
    const stampDb = new DatabaseSync(v5Sqlite)
    try {
      stampDb.prepare('UPDATE units SET version = 5 WHERE name = ?').run(CLOUD_DEPLOYMENT_DOMAIN_NAME)
    } finally {
      stampDb.close()
    }
    const reopenCtx = new Context()
    await reopenCtx.plugin(Storage)
    const reopenedBackend = new SqliteStorageBackend({ path: v5Sqlite, journalMode: 'wal' })
    const unregReopen = reopenCtx.storage.backend.register('sqlite:f8-reopen', reopenedBackend)
    try {
      const reopenedFacility = new DomainFacility(reopenCtx, { backend: 'sqlite:f8-reopen', routes: {} })
      const domain = await reopenedFacility.open(cloudDeploymentDomainSpec)
      await expect(CloudDeploymentStore.open({
        domain,
        stateDirectory: join(v5Dir, 'state'),
        publishRoot: join(v5Dir, 'publish'),
        sqlitePath: v5Sqlite,
        getInventory: () => createLinuxCapabilityInventory({
          tenantId: fx.tenantId,
          installedTools: [...PRIVATE_PILOT_TOOLS],
          supportedStandingTeams: [],
          availableModelRoutes: [ROUTE],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
          authorizedProjects: ['proj-alpha'],
        }),
        initialSeed: { projectCode: 'proj-alpha' },
      })).rejects.toMatchObject({ code: 'STORE_MIGRATION_REQUIRED' })
    } finally {
      unregReopen()
      await reopenedBackend.close()
      await reopenCtx.fiber.dispose()
    }
    const verifyDb = new DatabaseSync(v5Sqlite, { readOnly: true })
    try {
      const unitRow = verifyDb.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_DEPLOYMENT_DOMAIN_NAME) as { version: number }
      expect(unitRow.version).toBe(5)
    } finally {
      verifyDb.close()
    }
  }, 60_000)
})
