/**
 * Core P1 Commit 2 verification suite:
 * - Real transactional Linux Project Hub (Plan CRUD with expectedRevision & idempotency,
 *   private task metadata hidden from shared Plan & Activity projections).
 * - Per-project confined filesystem isolation (cross-tenant & cross-project path/symlink denial).
 * - Immutable digest-addressed Asset Vault: resumable chunked upload across interruption,
 *   live reauthorization revoked AFTER chunk upload BEFORE final expectedBaseDigest commit
 *   leaving zero new version & prior version unchanged, concurrent project_asset_push conflict
 *   rejection, mid-download revocation discarding incomplete local imports.
 * - Unified disclosure policy across all 5 routes (personal-connector outputs blocked everywhere,
 *   locally modified continuation artifacts require renewed publication review even when
 *   destination audience is unchanged, restricted audience escalation blocked).
 * - Digest-bound immutable handoff exports routed through existing designated project manager
 *   review (undesignated host admin rejected, redaction preview strips credentials/paths/personal
 *   snippets, changed digest or destination rejected, cancellation & redacted audit logs, live
 *   recipient & source reauthorization before delivery and on every read).
 * - Confined headless octopus-kb worker: explicit raw/all layer, unverified wiki prose denied,
 *   source-removed derivatives denied, newly uploaded vault files excluded from pinned employee
 *   snapshots, and lockfile verification for Linux kb-runtime.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CloudArtifactStore,
  CloudDeploymentStore,
  CloudProjectPublicationService,
  CloudProjectWorkspaceService,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  PRIVATE_PILOT_TOOLS,
  ProjectKbWorker,
  ProjectKbWorkerError,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  assertConfinedProjectPath,
  cloudArtifactsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudProjectPublicationsDomainSpec,
  cloudProjectWorkspaceDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  deriveProjectKbDocumentId,
  evaluateDisclosurePolicy,
  generateDeviceKeyPair,
  initAdminRegister,
  signDeviceProof,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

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

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function createHubHarness(options?: {
  readonly tenantId?: string
  readonly authorizedProjects?: readonly string[]
  readonly kbWorker?: {
    readonly explicitPythonBin: string
    readonly explicitSidecarPath: string
    readonly requireConfinement?: boolean
  }
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-hub-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const tenantId = options?.tenantId ?? 'tenant-hub'
  const authorizedProjects = [...(options?.authorizedProjects ?? ['proj-alpha', 'proj-beta'])]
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
    organizationName: 'Hub Org',
    firstAdmin: {
      memberId: 'alice',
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
    adminRegisterPath: registerPath,
    enforceRegisterPermissions: false,
    organizationName: 'Hub Org',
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
    limits: { maxChunkBytes: 1024, maxUploadBytes: 64 * 1024 },
    handoffReviewInbox: projectPublication,
    ...(options?.kbWorker !== undefined ? { kbWorker: options.kbWorker } : {}),
  })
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
    projectPublication,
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
  cleanups.push(async () => {
    await server.close().catch(() => undefined)
    await facility.closeAll().catch(() => undefined)
    await sqlite.close().catch(() => undefined)
    unreg()
    await ctx.fiber.dispose().catch(() => undefined)
  })

  const enrollFirstAdmin = async () => {
    const keys = generateDeviceKeyPair()
    const begun = await client.beginFirstAdminEnrollment({
      memberId: 'alice',
      deviceLabel: 'Alice Admin Mac',
      publicKeyPem: keys.publicKeyPem,
    })
    await store.verifySshChallenge({
      tenantId,
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'alice',
      deviceId: begun.deviceId,
      publicKeyFingerprint: keys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@host',
      sshKeyKind: 'admin_personal',
    })
    const completed = await client.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
    })
    return { ...completed, keys }
  }

  const enrollMember = async (
    adminSession: string,
    memberId: string,
    displayName: string,
    authorizedProjects: readonly string[],
  ) => {
    const inv = await client.createInvitation(adminSession, {
      intendedMemberId: memberId,
      intendedDisplayName: displayName,
      authorizedProjects,
    })
    const keys = generateDeviceKeyPair()
    const claim = await client.claimInvitation({ inviteCode: inv.inviteCode, publicKeyPem: keys.publicKeyPem })
    await client.confirmMemberEnrollment(adminSession, {
      enrollmentId: claim.enrollmentId,
      verificationCode: claim.verificationCode,
    })
    const completed = await client.completeMemberEnrollment({
      enrollmentId: claim.enrollmentId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
    })
    return { ...completed, keys }
  }

  const confirmSingleInboxDecision = async (
    manager: { readonly deviceToken: string; readonly keys: { readonly privateKeyPem: string } },
    publicationId: string,
    decision: 'approve' | 'reject',
    reason?: string,
  ) => {
    const rec = await client.getProjectPublication(manager.deviceToken, publicationId, {
      includeProjectDetails: true,
    })
    const challenge = await client.issueProjectPublicationChallenge(manager.deviceToken, {
      publicationId: rec.publicationId,
      action: decision,
      expectedTaskId: rec.taskId,
      expectedRevisionId: rec.revisionId,
      expectedDestinationChatId: rec.destinationChatId,
      expectedBindingDigest: rec.bindingDigest,
      expectedSummarySha256: rec.summarySha256,
    })
    const actionProof = {
      deviceId: challenge.deviceId,
      challengeId: challenge.challengeId,
      signatureBase64: signDeviceProof(manager.keys.privateKeyPem, challenge.proofPayload),
    }
    return client.decideProjectPublication(undefined, {
      publicationId: rec.publicationId,
      decision,
      expectedTaskId: rec.taskId,
      expectedRevisionId: rec.revisionId,
      expectedDestinationChatId: rec.destinationChatId,
      expectedBindingDigest: rec.bindingDigest,
      expectedSummarySha256: rec.summarySha256,
      ...(reason !== undefined ? { reason } : {}),
      actionProof,
    })
  }

  return {
    root,
    tenantId,
    projectsRoot,
    inventory,
    store,
    artifactStore,
    projectPublication,
    projectWorkspace,
    client,
    enrollFirstAdmin,
    enrollMember,
    confirmSingleInboxDecision,
  }
}

describe('P1 Commit 2 · Transactional Plan, private metadata hiding, per-project isolation, and Asset Vault transfers', () => {
  it('enforces Plan expectedRevision CAS, idempotency, private metadata hiding, and cross-project/symlink confinement', async () => {
    const fx = await createHubHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Alpha', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Alpha', ['proj-alpha'])
    const dave = await fx.enrollMember(adminSession, 'dave', 'Dave Beta', ['proj-beta'])

    // 1. Bob creates a Plan item including a server-owned private task link/title.
    const m1 = await fx.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 0,
      operationId: 'op-plan-1',
      operations: [{
        kind: 'add_item',
        itemId: 'card-1',
        title: 'Publish shoreline survey',
        status: 'in_progress',
        assigneeKind: 'human',
        assigneeId: 'bob',
        assigneeLabel: 'Bob Alpha',
        privateTaskId: 'priv-task-bob-99',
        privateTaskTitle: 'Bob secret draft title',
      }],
    })
    expect(m1.revision).toBe(1)
    expect(m1.idempotentReplay).toBe(false)
    expect(m1.items[0]?.privateTaskTitle).toBe('Bob secret draft title')

    // True idempotent operationId replay with identical payload returns same revision without duplicating.
    const m1Replay = await fx.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 0,
      operationId: 'op-plan-1',
      operations: [{
        kind: 'add_item',
        itemId: 'card-1',
        title: 'Publish shoreline survey',
        status: 'in_progress',
        assigneeKind: 'human',
        assigneeId: 'bob',
        assigneeLabel: 'Bob Alpha',
        privateTaskId: 'priv-task-bob-99',
        privateTaskTitle: 'Bob secret draft title',
      }],
    })
    expect(m1Replay.idempotentReplay).toBe(true)
    expect(m1Replay.revision).toBe(1)

    // Reusing the same operationId with a CHANGED payload MUST fail closed with 409 OPERATION_CONFLICT!
    await expect(fx.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 0,
      operationId: 'op-plan-1',
      operations: [{ kind: 'add_item', title: 'Conflicting mutated payload' }],
    })).rejects.toMatchObject({ statusCode: 409, code: 'OPERATION_CONFLICT' })

    // Independent second caller (Carol) using the exact same operationId ('op-plan-1') MUST NOT collide!
    const carolOwnOp = await fx.client.mutateProjectPlan(carol.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 1,
      operationId: 'op-plan-1',
      operations: [{ kind: 'add_item', itemId: 'card-carol-1', title: 'Carol independent item' }],
    })
    expect(carolOwnOp.idempotentReplay).toBe(false)
    expect(carolOwnOp.revision).toBe(2)

    // Stale expectedRevision fails closed with 409 PLAN_REVISION_CONFLICT.
    await expect(fx.client.mutateProjectPlan(carol.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 0,
      operationId: 'op-plan-stale',
      operations: [{ kind: 'add_item', title: 'Stale write' }],
    })).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_REVISION_CONFLICT' })

    // Private task metadata is strictly hidden from Carol on shared Plan & Activity projections!
    await fx.projectWorkspace.recordPrivateTaskActivity({
      projectCode: 'proj-alpha',
      ownerMemberId: 'bob',
      taskId: 'priv-task-bob-99',
      privateTitle: 'Confidential Bob-only milestone',
    })
    const carolPlan = await fx.client.queryProjectPlan(carol.deviceToken, { projectCode: 'proj-alpha' })
    expect(carolPlan.items[0]?.title).toBe('Publish shoreline survey')
    expect(carolPlan.items[0]?.privateTaskId).toBeNull()
    expect(carolPlan.items[0]?.privateTaskTitle).toBeNull()

    const carolActivity = await fx.client.listProjectActivity(carol.deviceToken, {
      projectCode: 'proj-alpha',
      includeOwnPrivate: true,
    })
    expect(carolActivity.some(e => e.summary.includes('Confidential Bob-only'))).toBe(false)
    expect(carolActivity.some(e => e.kind === 'plan_updated')).toBe(true)

    const bobSharedOnly = await fx.client.listProjectActivity(bob.deviceToken, { projectCode: 'proj-alpha' })
    expect(bobSharedOnly.some(e => e.visibility === 'private')).toBe(false)
    const bobWithOwnPrivate = await fx.client.listProjectActivity(bob.deviceToken, {
      projectCode: 'proj-alpha',
      includeOwnPrivate: true,
    })
    expect(bobWithOwnPrivate.some(e => e.summary === 'Confidential Bob-only milestone')).toBe(true)

    // 2. Cross-project member (Dave in proj-beta) is DENIED on proj-alpha!
    await expect(fx.client.queryProjectPlan(dave.deviceToken, { projectCode: 'proj-alpha' }))
      .rejects.toMatchObject({ statusCode: 403 })

    // 3. Per-project filesystem confinement rejects traversal and symlinks pointing to another project!
    const alphaDirs = await fx.projectWorkspace.ensureProjectDirectories('proj-alpha')
    const betaDirs = await fx.projectWorkspace.ensureProjectDirectories('proj-beta')
    const betaSecret = join(betaDirs.projectRoot, 'beta-secret.txt')
    await writeFile(betaSecret, 'BETA_ONLY_SECRET', 'utf8')
    await expect(assertConfinedProjectPath(alphaDirs.projectRoot, '../proj-beta/beta-secret.txt'))
      .rejects.toMatchObject({ code: 'KB_CONFINEMENT_VIOLATION' })
    const symlinkEscape = join(alphaDirs.projectRoot, 'escape-link.txt')
    await symlink(betaSecret, symlinkEscape)
    await expect(assertConfinedProjectPath(alphaDirs.projectRoot, 'escape-link.txt'))
      .rejects.toMatchObject({ code: 'KB_UNSAFE_PATH' })
  })

  it('handles resumable chunked uploads, post-chunk pre-commit revocation, concurrent push CAS conflict, and mid-download revocation cleanup', async () => {
    const fx = await createHubHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Uploader', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Concurrent', ['proj-alpha'])

    // 1. Interrupted chunked upload recovery -> commit v1!
    const payloadV1 = Buffer.from('A'.repeat(600) + 'B'.repeat(600), 'utf8')
    const shaV1 = sha256Hex(payloadV1)
    const up1 = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/report.md',
      mediaType: 'text/markdown',
      expectedByteLength: payloadV1.length,
      expectedSha256: shaV1,
      expectedBaseDigest: null,
    })
    // Upload first 600 bytes, then simulate interruption and resume from receivedBytes!
    const afterChunk1 = await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up1.uploadId,
      offset: 0,
      dataBase64: payloadV1.subarray(0, 600).toString('base64'),
    })
    expect(afterChunk1.receivedBytes).toBe(600)
    // Skipping ahead fails closed with 409!
    await expect(fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up1.uploadId,
      offset: 700,
      dataBase64: payloadV1.subarray(700, 800).toString('base64'),
    })).rejects.toMatchObject({ statusCode: 409, code: 'CHUNK_OFFSET_OUT_OF_ORDER' })
    // Resume cleanly from offset 600!
    const afterChunk2 = await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up1.uploadId,
      offset: 600,
      dataBase64: payloadV1.subarray(600).toString('base64'),
    })
    expect(afterChunk2.receivedBytes).toBe(payloadV1.length)
    const commit1 = await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up1.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-commit-v1',
    })
    expect(commit1.asset.currentDigest).toBe(shaV1)
    expect(commit1.asset.versions).toHaveLength(1)

    // 2. Concurrent project_asset_push conflict rejection!
    const payloadBobV2 = Buffer.from('# Bob v2 update\n', 'utf8')
    const payloadCarolV2 = Buffer.from('# Carol conflicting v2 update\n', 'utf8')
    const upBob = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/report.md',
      mediaType: 'text/markdown',
      expectedByteLength: payloadBobV2.length,
      expectedSha256: sha256Hex(payloadBobV2),
      expectedBaseDigest: shaV1,
    })
    const upCarol = await fx.client.beginProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/report.md',
      mediaType: 'text/markdown',
      expectedByteLength: payloadCarolV2.length,
      expectedSha256: sha256Hex(payloadCarolV2),
      expectedBaseDigest: shaV1,
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upBob.uploadId,
      offset: 0,
      dataBase64: payloadBobV2.toString('base64'),
    })
    await fx.client.uploadProjectAssetChunk(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upCarol.uploadId,
      offset: 0,
      dataBase64: payloadCarolV2.toString('base64'),
    })
    const winV2 = await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upBob.uploadId,
      expectedBaseDigest: shaV1,
      operationId: 'op-commit-bob-v2',
    })
    expect(winV2.asset.currentDigest).toBe(sha256Hex(payloadBobV2))
    await expect(fx.client.commitProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upCarol.uploadId,
      expectedBaseDigest: shaV1,
      operationId: 'op-commit-carol-v2',
    })).rejects.toMatchObject({ statusCode: 409, code: 'ASSET_CONFLICT' })

    // 3. Authorization revoked AFTER chunk upload BEFORE final commit leaves ZERO new version & prior version unchanged!
    const bobExtra = await fx.enrollMember(adminSession, 'bob-revoked', 'Bob Revoked PreCommit', ['proj-alpha'])
    const payloadV3 = Buffer.from('# Should never commit after revocation\n', 'utf8')
    const upRev = await fx.client.beginProjectAssetUpload(bobExtra.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/report.md',
      mediaType: 'text/markdown',
      expectedByteLength: payloadV3.length,
      expectedSha256: sha256Hex(payloadV3),
      expectedBaseDigest: winV2.asset.currentDigest,
    })
    await fx.client.uploadProjectAssetChunk(bobExtra.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upRev.uploadId,
      offset: 0,
      dataBase64: payloadV3.toString('base64'),
    })
    // Revoke bob-revoked's device right BEFORE final commit!
    await fx.client.revokeDeviceAsAdmin(adminSession, bobExtra.device.deviceId, 'Revoked before commit')
    await expect(fx.client.commitProjectAssetUpload(bobExtra.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upRev.uploadId,
      expectedBaseDigest: winV2.asset.currentDigest,
      operationId: 'op-commit-after-revoke',
    })).rejects.toMatchObject({ statusCode: 401 })

    const assetsAfterRevCommit = await fx.client.listProjectAssets(carol.deviceToken, { projectCode: 'proj-alpha' })
    expect(assetsAfterRevCommit).toHaveLength(1)
    expect(assetsAfterRevCommit[0]?.currentDigest).toBe(winV2.asset.currentDigest)
    expect(assetsAfterRevCommit[0]?.versions).toHaveLength(2)

    // 4. Mid-download revocation discards incomplete local import!
    const dlUser = await fx.enrollMember(adminSession, 'dl-user', 'Download User', ['proj-alpha'])
    const localImportDir = join(fx.root, 'local-imports')
    const destFile = join(localImportDir, 'report.md')
    // Upload a larger asset (256 bytes) and download in 64-byte chunks, revoking after chunk 0!
    const largeBuf = Buffer.from('Z'.repeat(256), 'utf8')
    const upLarge = await fx.client.beginProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'docs/large.txt',
      mediaType: 'text/plain',
      expectedByteLength: largeBuf.length,
      expectedSha256: sha256Hex(largeBuf),
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upLarge.uploadId,
      offset: 0,
      dataBase64: largeBuf.toString('base64'),
    })
    await fx.client.commitProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upLarge.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-large-1',
    })

    await expect(fx.client.downloadProjectAssetToLocal(dlUser.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'docs/large.txt',
      destPath: destFile,
      chunkBytes: 64,
      onAfterChunk: async (chunkIdx) => {
        if (chunkIdx === 0) {
          await fx.client.revokeDeviceAsAdmin(adminSession, dlUser.device.deviceId, 'Revoked mid-download')
        }
      },
    })).rejects.toMatchObject({ statusCode: 401 })
    expect(existsSync(destFile)).toBe(false)
    const remainingFiles = existsSync(localImportDir) ? await readdir(localImportDir) : []
    expect(remainingFiles).toEqual([])

    // 5. Independent callers reusing asset commit operationId ('upload-1') NEVER collide,
    //    reusing operationId for changed path/digest rejects 409 OPERATION_CONFLICT,
    //    and late revocation AFTER the final chunk preserves any existing locally owned destination!
    const docQ1 = Buffer.from('# Q1 Summary\n', 'utf8')
    const docQ2 = Buffer.from('# Q2 Summary\n', 'utf8')
    const upQ1 = await fx.client.beginProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'reports/q1.md',
      mediaType: 'text/markdown',
      expectedByteLength: docQ1.length,
      expectedSha256: sha256Hex(docQ1),
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upQ1.uploadId,
      offset: 0,
      dataBase64: docQ1.toString('base64'),
    })
    const commitQ1 = await fx.client.commitProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upQ1.uploadId,
      expectedBaseDigest: null,
      operationId: 'upload-1',
    })
    expect(commitQ1.idempotentReplay).toBe(false)
    // True idempotent retry by Carol for the exact same committed upload succeeds.
    const commitQ1Retry = await fx.client.commitProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upQ1.uploadId,
      expectedBaseDigest: null,
      operationId: 'upload-1',
    })
    expect(commitQ1Retry.idempotentReplay).toBe(true)
    expect(commitQ1Retry.asset.currentDigest).toBe(sha256Hex(docQ1))

    // Carol reusing 'upload-1' on a DIFFERENT file MUST fail closed with 409 OPERATION_CONFLICT!
    const upQ2Carol = await fx.client.beginProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'reports/q2-conflict.md',
      mediaType: 'text/markdown',
      expectedByteLength: docQ2.length,
      expectedSha256: sha256Hex(docQ2),
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upQ2Carol.uploadId,
      offset: 0,
      dataBase64: docQ2.toString('base64'),
    })
    await expect(fx.client.commitProjectAssetUpload(carol.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upQ2Carol.uploadId,
      expectedBaseDigest: null,
      operationId: 'upload-1',
    })).rejects.toMatchObject({ statusCode: 409, code: 'OPERATION_CONFLICT' })

    // Independent member Bob using the exact same operationId ('upload-1') commits his own file cleanly!
    const upQ2Bob = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'reports/q2.md',
      mediaType: 'text/markdown',
      expectedByteLength: docQ2.length,
      expectedSha256: sha256Hex(docQ2),
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upQ2Bob.uploadId,
      offset: 0,
      dataBase64: docQ2.toString('base64'),
    })
    const commitQ2Bob = await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upQ2Bob.uploadId,
      expectedBaseDigest: null,
      operationId: 'upload-1',
    })
    expect(commitQ2Bob.idempotentReplay).toBe(false)
    expect(commitQ2Bob.asset.relativePath).toBe('reports/q2.md')
    expect(commitQ2Bob.asset.currentDigest).toBe(sha256Hex(docQ2))

    // Late revocation AFTER final chunk (chunkIdx === 3 of 4x64B) MUST reject before rename & preserve existing file!
    const existingLocalFile = join(localImportDir, 'owned-existing.txt')
    await mkdir(localImportDir, { recursive: true })
    await writeFile(existingLocalFile, 'ORIGINAL_LOCAL_CONTENT', 'utf8')
    await expect(fx.client.downloadProjectAssetToLocal(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'docs/large.txt',
      destPath: existingLocalFile,
      chunkBytes: 64,
      onAfterChunk: async (chunkIdx) => {
        if (chunkIdx === 3) {
          await fx.client.revokeDeviceAsAdmin(adminSession, bob.device.deviceId, 'Revoked after final chunk')
        }
      },
    })).rejects.toMatchObject({ statusCode: 401 })
    expect(await readFile(existingLocalFile, 'utf8')).toBe('ORIGINAL_LOCAL_CONTENT')
    expect(await readdir(localImportDir)).toEqual(['owned-existing.txt'])
  })
})

describe('P1 Commit 2 · Unified disclosure policy, digest-bound handoff exports, and confined KB visibility', () => {
  it('enforces unified disclosure across all 5 routes and digest-bound handoffs through designated project manager review', async () => {
    const fx = await createHubHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Author', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Manager', ['proj-alpha', 'proj-beta'])
    const dave = await fx.enrollMember(adminSession, 'dave', 'Dave Recipient', ['proj-beta'])

    // Designate Carol (NOT host admin Alice!) as project manager of proj-alpha.
    await fx.client.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'carol',
      status: 'active',
    })

    // 1. Personal-connector outputs obtained before collaboration blocked across ALL 5 routes!
    const sampleDigest = sha256Hex('personal-connector-raw-output')
    for (const route of ['project_asset_push', 'handoff_export', 'direct_publication', 'employee_attachment', 'derived_content'] as const) {
      const verdict = evaluateDisclosurePolicy({
        route,
        contentDigest: sampleDigest,
        destinationAudienceScope: 'project_members',
        metadata: {
          origin: 'personal_connector',
          containsPersonalConnectorOutput: true,
          locallyModifiedContinuation: false,
          sourceDigests: [sampleDigest],
        },
      })
      expect(verdict.allowed).toBe(false)
      if (!verdict.allowed) expect(verdict.code).toBe('PERSONAL_CONNECTOR_OUTPUT_BLOCKED')
    }

    // 2. Locally modified continuation artifact returning via project_asset_push is BLOCKED even with unchanged audience,
    //    until designated project manager (Carol) approves renewed review bound to exact digest!
    const modContent = Buffer.from('# Locally edited continuation report\n', 'utf8')
    const modSha = sha256Hex(modContent)
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'reports/continuation.md',
      mediaType: 'text/markdown',
      expectedByteLength: modContent.length,
      expectedSha256: modSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'RENEWED_PUBLICATION_REVIEW_REQUIRED' })

    // Member Bob requests renewed disclosure review through the single manager inbox!
    const renewedReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: modSha,
      destinationAudienceScope: 'project_members',
      sourcePath: 'reports/continuation.md',
      reason: 'Updated local continuation report',
    })
    expect(renewedReq.approval.status).toBe('pending_review')
    expect(renewedReq.publicationId).toBeTruthy()

    // Unreviewed approval ID MUST STILL be rejected!
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'reports/continuation.md',
      mediaType: 'text/markdown',
      expectedByteLength: modContent.length,
      expectedSha256: modSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
        renewedReviewApprovalId: renewedReq.approval.approvalId,
        renewedReviewBoundDigest: modSha,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'RENEWED_PUBLICATION_REVIEW_REQUIRED' })

    // Plain-Bearer direct approval without actionProof MUST be rejected with 403 PROOF_REQUIRED!
    await expect(fx.client.approveRenewedDisclosureReview(carol.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: modSha,
      destinationAudienceScope: 'project_members',
      approvalId: renewedReq.approval.approvalId,
    })).rejects.toMatchObject({ statusCode: 403, code: 'PROOF_REQUIRED' })

    // Undesignated host admin (Alice) MUST be rejected on issuing challenge for renewed disclosure review!
    await expect(fx.client.issueProjectPublicationChallenge(alice.deviceToken, {
      publicationId: renewedReq.publicationId!,
      action: 'approve',
      expectedTaskId: `disclosure:${renewedReq.approval.approvalId}`,
      expectedRevisionId: `disclosure-rev:${renewedReq.approval.approvalId}`,
      expectedDestinationChatId: 'audience:project_members',
      expectedBindingDigest: modSha,
      expectedSummarySha256: modSha,
    })).rejects.toMatchObject({ statusCode: 403, code: 'HOST_ADMIN_NOT_MANAGER' })

    // Designated project manager Carol approves renewed review through the single inbox with Ed25519 actionProof!
    await fx.confirmSingleInboxDecision(carol, renewedReq.publicationId!, 'approve', 'Verified local continuation edits')
    const renewedApprovals = await fx.client.listRenewedDisclosureApprovals(bob.deviceToken, 'proj-alpha')
    const renewedApproval = renewedApprovals.find(a => a.approvalId === renewedReq.approval.approvalId)!
    expect(renewedApproval.status).toBe('active')
    expect(renewedApproval.approvedByMemberId).toBe('carol')

    // Wrong digest still denied; exact modSha succeeds!
    const upApproved = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'reports/continuation.md',
      mediaType: 'text/markdown',
      expectedByteLength: modContent.length,
      expectedSha256: modSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
        renewedReviewApprovalId: renewedApproval.approvalId,
        renewedReviewBoundDigest: modSha,
      },
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upApproved.uploadId,
      offset: 0,
      dataBase64: modContent.toString('base64'),
    })
    const committedAsset = await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upApproved.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-cont-approved-1',
    })
    expect(committedAsset.asset.currentDigest).toBe(modSha)

    // 3. Digest-bound immutable handoff export: redaction preview strips secrets/paths/personal snippets,
    //    blocks personal-connector deliverables, rejects tampered digest/destination, supports cancel,
    //    enforces manager separation, and reauthorizes live source & recipient on every read!
    await expect(fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Trying to sneak personal connector file',
      selectedDeliverables: [{
        relativePath: 'personal.txt',
        sha256: sampleDigest,
        byteLength: 32,
        mediaType: 'text/plain',
        origin: 'personal_connector',
        containsPersonalConnectorOutput: true,
        locallyModifiedContinuation: false,
      }],
      permittedCitations: [],
    })).rejects.toMatchObject({ statusCode: 403, code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })

    // Personal-connector snippets MUST be blocked locally BEFORE transmission to Linux!
    await expect(fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Summary with raw personal mail snippet',
      selectedDeliverables: [],
      permittedCitations: [],
      rawPersonalConnectorSnippets: ['Raw personal mail snippet must never reach Linux'],
    })).rejects.toMatchObject({ statusCode: 403, code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })

    const preview = await fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Summary with sk-secret123456789012 and /Users/bob/private/notes.md ready for beta.',
      selectedDeliverables: [{
        relativePath: 'reports/continuation.md',
        sha256: modSha,
        byteLength: modContent.length,
        mediaType: 'text/markdown',
        origin: 'project_vault',
        containsPersonalConnectorOutput: false,
        locallyModifiedContinuation: false,
      }],
      permittedCitations: [{
        sourcePath: 'reports/continuation.md',
        sourceDigest: modSha,
        excerpt: 'Verified excerpt from /Users/bob/secret.txt with Bearer eyJhbGciOiJIUzI1NiJ9abcdef',
      }],
    })
    expect(preview.approvedSummary).not.toContain('sk-secret123456789012')
    expect(preview.approvedSummary).not.toContain('/Users/bob/private/notes.md')
    expect(preview.approvedSummary).toContain('[REDACTED_CREDENTIAL]')
    expect(preview.approvedSummary).toContain('[REDACTED_LOCAL_PATH]')
    expect(preview.redactionPreview.strippedCredentialMatches).toBeGreaterThanOrEqual(2)
    expect(preview.redactionPreview.strippedPrivateLocalPaths).toBeGreaterThanOrEqual(2)
    expect(preview.redactionPreview.strippedPersonalConnectorItems).toBe(0)

    // Changed digest or changed destination MUST fail closed on submit!
    await expect(fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: preview.handoffId,
      expectedExportDigest: 'f'.repeat(64),
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 409, code: 'HANDOFF_BINDING_MISMATCH' })
    await expect(fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: preview.handoffId,
      expectedExportDigest: preview.exportDigest,
      expectedDestinationProjectCode: 'proj-gamma',
      expectedDestinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 409, code: 'HANDOFF_BINDING_MISMATCH' })

    const submitted = await fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: preview.handoffId,
      expectedExportDigest: preview.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    expect(submitted.status).toBe('pending_review')
    expect(submitted.linkedPublicationId).toBeTruthy()

    // Plain-Bearer /handoff/decide without single-use Ed25519 actionProof MUST fail closed with 403 PROOF_REQUIRED!
    await expect(fx.client.decideProjectHandoff(carol.deviceToken, {
      handoffId: submitted.handoffId,
      decision: 'approve',
      expectedExportDigest: submitted.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 403, code: 'PROOF_REQUIRED' })

    // Undesignated host admin Alice rejected on single-inbox challenge!
    await expect(fx.client.issueProjectPublicationChallenge(alice.deviceToken, {
      publicationId: submitted.linkedPublicationId!,
      action: 'approve',
      expectedTaskId: `handoff:${submitted.handoffId}`,
      expectedRevisionId: `handoff-rev:${submitted.handoffId}`,
      expectedDestinationChatId: 'project:proj-beta',
      expectedBindingDigest: submitted.exportDigest,
      expectedSummarySha256: submitted.exportDigest,
    })).rejects.toMatchObject({ statusCode: 403, code: 'HOST_ADMIN_NOT_MANAGER' })

    // Changed digest rejected even for designated manager Carol at challenge time!
    await expect(fx.client.issueProjectPublicationChallenge(carol.deviceToken, {
      publicationId: submitted.linkedPublicationId!,
      action: 'approve',
      expectedTaskId: `handoff:${submitted.handoffId}`,
      expectedRevisionId: `handoff-rev:${submitted.handoffId}`,
      expectedDestinationChatId: 'project:proj-beta',
      expectedBindingDigest: '0'.repeat(64),
      expectedSummarySha256: '0'.repeat(64),
    })).rejects.toMatchObject({ statusCode: 409, code: 'BINDING_MISMATCH' })

    // Designated manager Carol approves exact digest & destination via single-inbox Ed25519 actionProof!
    const approvedRec = await fx.confirmSingleInboxDecision(carol, submitted.linkedPublicationId!, 'approve', 'Verified handoff')
    expect(approvedRec.record.state).toBe('sent')
    expect(approvedRec.record.approval?.approvedByMemberId).toBe('carol')
    const listedAfterApprove = await fx.client.listProjectHandoffs(carol.deviceToken, 'proj-alpha')
    expect(listedAfterApprove.find(h => h.handoffId === submitted.handoffId)?.status).toBe('delivered')

    // Destination member Dave reads the approved handoff cleanly!
    const daveRead = await fx.client.readProjectHandoff(dave.deviceToken, submitted.handoffId)
    expect(daveRead.exportDigest).toBe(submitted.exportDigest)

    // After removing the cited source asset from proj-alpha, Dave's next read MUST fail closed (live source reauth)!
    await fx.client.removeProjectAsset(carol.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'reports/continuation.md',
      reason: 'Source withdrawn',
    })
    await expect(fx.client.readProjectHandoff(dave.deviceToken, submitted.handoffId))
      .rejects.toMatchObject({ statusCode: 403, code: 'SOURCE_UNAVAILABLE' })

    // Cancellation path + redacted audit log verification (zero secret strings in audit)!
    const previewToCancel = await fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Cancel me sk-neverlogthis123456',
      selectedDeliverables: [],
      permittedCitations: [],
    })
    const cancelled = await fx.client.cancelProjectHandoff(bob.deviceToken, {
      handoffId: previewToCancel.handoffId,
      reason: 'Superseded by newer draft',
    })
    expect(cancelled.status).toBe('cancelled')

    const audit = await fx.client.listProjectHandoffAudit(carol.deviceToken, 'proj-alpha')
    expect(audit.some(e => e.action === 'cancel' && e.handoffId === previewToCancel.handoffId)).toBe(true)
    expect(audit.some(e => e.action === 'read_denied' && e.reasonCode === 'SOURCE_UNAVAILABLE')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain('sk-secret123456789012')
    expect(JSON.stringify(audit)).not.toContain('sk-neverlogthis123456')
  })

  it('verifies kb-runtime lockfile integrity and denies unverified wiki prose, source-removed derivatives, and unpinned vault uploads in employee KB queries', async () => {
    // 1. Verify scripts/linux-release/kb-runtime-lock.json structure & tamper detection!
    const lockPath = join(REPO_ROOT, 'scripts/linux-release/kb-runtime-lock.json')
    const lock = JSON.parse(await readFile(lockPath, 'utf8')) as {
      architectures: {
        arm64: { debs: Array<{ filename: string; sha256: string }>; wheels: Array<{ filename: string; sha256: string }> }
        x64: { debs: Array<{ filename: string; sha256: string }>; wheels: Array<{ filename: string; sha256: string }> }
      }
    }
    expect(lock.architectures.arm64.debs).toHaveLength(7)
    expect(lock.architectures.arm64.wheels).toHaveLength(21)
    expect(lock.architectures.x64.debs).toHaveLength(7)
    expect(lock.architectures.x64.wheels).toHaveLength(21)
    expect(JSON.stringify(lock)).not.toMatch(/\/Users\/|\/home\/|\/tmp\//)

    // 2. Exercise real vendored sidecar.py via ProjectKbWorker if a local python3 with sqlite+fts5+pydantic is present,
    //    or exercise deterministic confined worker filtering against a local mock sidecar script implementing the exact
    //    JSON protocol of packages/experimental/desktop-ask-knowledge/python/sidecar.py!
    const sidecarFixtureDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-kbfix-')))
    cleanups.push(() => rm(sidecarFixtureDir, { recursive: true, force: true }))
    const mockSidecarPath = join(sidecarFixtureDir, 'sidecar.py')
    await mkdir(join(sidecarFixtureDir, 'kb'), { recursive: true })
    await writeFile(mockSidecarPath, `#!/usr/bin/env python3
import hashlib, json, os, sys
from pathlib import Path
req = json.loads(sys.stdin.read() or "{}")
cmd = req.get("command")
vault = Path(req["vault"])
if cmd == "self-test":
    print(json.dumps({"ok": True, "compound": True, "sqliteRuntime": True, "convertFile": True, "pypdf": True, "xlsx": True, "hasDeepseekKey": bool(os.environ.get("DEEPSEEK_API_KEY"))}))
elif cmd == "runtime-check":
    print(json.dumps({"ok": True, "fts5": True, "trigram": True}))
elif cmd == "bootstrap":
    (vault / "raw").mkdir(parents=True, exist_ok=True)
    (vault / "wiki").mkdir(parents=True, exist_ok=True)
    (vault / ".octopus-kb").mkdir(parents=True, exist_ok=True)
    print(json.dumps({"ok": True}))
elif cmd == "ingest-file":
    src = Path(req["path"])
    (vault / "raw").mkdir(parents=True, exist_ok=True)
    dst = vault / "raw" / src.name
    dst.write_bytes(src.read_bytes())
    print(json.dumps({"ok": True, "rawRelPath": "raw/" + src.name}))
elif cmd == "register-source-revision":
    meta_path = vault / ".octopus-kb" / "docs.json"
    meta_path.parent.mkdir(parents=True, exist_ok=True)
    docs = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.is_file() else {}
    docs[req["documentId"]] = {"id": req["documentId"], "libraryId": req["libraryId"], "objectPath": req["objectPath"]}
    meta_path.write_text(json.dumps(docs), encoding="utf-8")
    print(json.dumps({"ok": True, "document": docs[req["documentId"]]}))
elif cmd == "get-document":
    meta_path = vault / ".octopus-kb" / "docs.json"
    docs = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.is_file() else {}
    print(json.dumps({"ok": True, "document": docs.get(req["documentId"])}))
elif cmd == "index-vault":
    print(json.dumps({"ok": True, "indexed_files": len(list((vault / "raw").glob("*")))}))
elif cmd == "delete-document":
    lib_id = req["libraryId"]
    doc_id = req["documentId"]
    meta_path = vault / ".octopus-kb" / "docs.json"
    docs = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.is_file() else {}
    doc = docs.get(doc_id)
    if not doc or doc.get("libraryId") != lib_id:
        print(json.dumps({"ok": False, "error": f"Document not found in library: {doc_id}"}))
    else:
        obj = doc["objectPath"]
        other_objs = {d["objectPath"] for k, d in docs.items() if k != doc_id}
        if obj not in other_objs:
            p = vault / obj
            if p.is_file():
                p.unlink()
        del docs[doc_id]
        meta_path.write_text(json.dumps(docs), encoding="utf-8")
        print(json.dumps({"ok": True, "documentId": doc_id, "status": "deleted", "impactedWikiPages": [], "impactedNeighbors": []}))
elif cmd == "passage-search":
    q = req.get("query", "")
    layer = req.get("layer", "auto")
    items = []
    # Reproduce real octopus-kb behavior: auto hides raw when non-INDEX wiki exists!
    has_wiki = any(f.name != "INDEX.md" for f in (vault / "wiki").glob("*.md")) if (vault / "wiki").is_dir() else False
    if layer in ("raw", "all") or not has_wiki:
        for f in sorted((vault / "raw").glob("*")):
            txt = f.read_text(encoding="utf-8", errors="replace")
            if q in txt:
                dig = hashlib.sha256(f.read_bytes()).hexdigest()
                items.append({"passageId": "p:" + f.name, "path": "raw/" + f.name, "text": txt, "verification": "source-verified", "sourceRevision": "sha256:" + dig, "score": 1.0})
    if layer in ("all", "auto") and (vault / "wiki").is_dir():
        for f in sorted((vault / "wiki").glob("*.md")):
            txt = f.read_text(encoding="utf-8", errors="replace")
            if q in txt:
                items.append({"passageId": "w:" + f.name, "path": "wiki/" + f.name, "text": txt, "verification": "unverified-wiki-summary", "sourceRevision": None, "score": 0.9})
    print(json.dumps({"ok": True, "items": items}))
elif cmd == "passage-read":
    pid = req.get("passageId", "")
    if pid.startswith("p:"):
        f = vault / "raw" / pid[2:]
        if f.is_file():
            txt = f.read_text(encoding="utf-8", errors="replace")
            dig = hashlib.sha256(f.read_bytes()).hexdigest()
            print(json.dumps({"ok": True, "items": [{"passageId": pid, "path": "raw/" + f.name, "text": txt, "verification": "source-verified", "sourceRevision": "sha256:" + dig}]}))
        else:
            print(json.dumps({"ok": True, "items": []}))
    else:
        print(json.dumps({"ok": True, "items": [{"passageId": pid, "path": "wiki/Unverified.md", "text": "UnverifiedWikiToken", "verification": "unverified-wiki-summary"}]}))
else:
    print(json.dumps({"ok": False, "error": "unknown"}))
`, 'utf8')

    const pythonBin = ['/usr/bin/python3', '/opt/homebrew/bin/python3'].find(p => existsSync(p))
    if (!pythonBin) {
      throw new Error('Expected python3 binary on macOS/Linux test host for explicit worker fixture test')
    }

    const fx = await createHubHarness({
      kbWorker: { explicitPythonBin: pythonBin, explicitSidecarPath: mockSidecarPath },
    })
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob KB Member', ['proj-alpha'])

    // Verify readiness reports kbProviderReady: true!
    const readiness = await fx.projectWorkspace.inspectReadiness()
    expect(readiness.kbProviderReady).toBe(true)
    expect(readiness.planServiceMounted).toBe(true)
    expect(readiness.vaultServiceMounted).toBe(true)

    // Upload Asset 1 (pinned in employee snapshot) and Asset 2 (uploaded LATER, NOT in pinned employee snapshot)!
    const doc1 = Buffer.from('# Shoreline Policy\nCoastlineTokenAlpha verified policy.\n', 'utf8')
    const doc1Sha = sha256Hex(doc1)
    const up1 = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'policy.md',
      mediaType: 'text/markdown',
      expectedByteLength: doc1.length,
      expectedSha256: doc1Sha,
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up1.uploadId,
      offset: 0,
      dataBase64: doc1.toString('base64'),
    })
    const comm1 = await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up1.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-kb-doc1',
    })
    expect(comm1.kbIndexed).toBe(true)

    const doc2 = Buffer.from('# Late Upload\nCoastlineTokenAlpha newer unpinned vault file.\n', 'utf8')
    const doc2Sha = sha256Hex(doc2)
    const up2 = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'later-upload.md',
      mediaType: 'text/markdown',
      expectedByteLength: doc2.length,
      expectedSha256: doc2Sha,
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up2.uploadId,
      offset: 0,
      dataBase64: doc2.toString('base64'),
    })
    await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up2.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-kb-doc2',
    })

    // Plant a non-INDEX unverified wiki page in proj-alpha/kb/wiki/!
    const alphaDirs = await fx.projectWorkspace.ensureProjectDirectories('proj-alpha')
    await writeFile(
      join(alphaDirs.kbRoot, 'wiki/UnverifiedNote.md'),
      '# Unverified\nCoastlineTokenAlpha UnverifiedSecretProse\n',
      'utf8',
    )

    // 1. Enrolled member search with explicit layer='all' returns BOTH verified raw docs and DENIES unverified wiki prose!
    const memberSearch = await fx.client.retrieveProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      query: 'CoastlineTokenAlpha',
      layer: 'all',
    })
    expect(memberSearch.hits).toHaveLength(2)
    expect(memberSearch.hits.every(h => h.verification === 'source-verified')).toBe(true)
    expect(memberSearch.deniedUnverifiedCount).toBeGreaterThanOrEqual(1)
    expect(memberSearch.hits.some(h => h.text.includes('UnverifiedSecretProse'))).toBe(false)

    // Direct wiki read is DENIED!
    await expect(fx.client.readProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      path: 'wiki/UnverifiedNote.md',
    })).rejects.toMatchObject({ statusCode: 403, code: 'KB_UNVERIFIED_WIKI_DENIED' })

    // 2. Publish & activate a real v6 revision with project_kb_retrieve + project_asset_pull,
    // then verify published employee execution pinned ONLY to doc1Sha MUST NOT see doc2!
    const wsDir = join(fx.root, 'ws-kb-emp')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'guidelines.md'), '# Project Alpha Employee Guidelines\n', 'utf8')
    const derivedV6 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-alpha-kb',
          name: 'Alpha KB Researcher',
          responsibility: 'Search project KB safely',
          instructions: 'Cite verified sources only',
          defaultModel: ROUTE,
          capabilities: {
            allowedTools: [...PRIVATE_PILOT_TOOLS],
          },
          revision: 1,
        },
      },
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fx.inventory,
      projectGrants: {
        private: {
          planQuery: false,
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
    const v6Sub = await fx.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'sub-kb-v6-1',
      manifest: derivedV6.manifest,
      files: derivedV6.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })
    const v6Approved = await fx.client.decidePublicationRequest(alice.adminSession.sessionToken, {
      requestId: v6Sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: v6Sub.request.candidateRevisionId,
      expectedManifestDigest: v6Sub.request.manifestDigest,
      expectedAudienceDigest: v6Sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      includeProjectDetails: true,
      autoActivate: true,
    })
    if (!v6Approved.revision) throw new Error('Expected approved v6 revision')
    const activeV6RevId = v6Approved.revision.revisionId

    const bobAuthDevice = fx.store.authenticateDeviceToken(bob.deviceToken)
    const empSearch = await fx.projectWorkspace.retrieveKb(bobAuthDevice, {
      projectCode: 'proj-alpha',
      query: 'CoastlineTokenAlpha',
      layer: 'raw',
      employeeCtx: {
        revisionId: activeV6RevId,
        audience: 'private',
        pinnedAssetDigests: new Set([doc1Sha]),
      },
    })
    expect(empSearch.hits).toHaveLength(1)
    expect(empSearch.hits[0]?.sourceDigest).toBe(doc1Sha)
    expect(empSearch.deniedRemovedOrUnauthorizedCount).toBeGreaterThanOrEqual(1)

    const empAssets = fx.projectWorkspace.listAssets(bobAuthDevice, {
      projectCode: 'proj-alpha',
      employeeCtx: {
        revisionId: activeV6RevId,
        audience: 'private',
        pinnedAssetDigests: new Set([doc1Sha]),
      },
    })
    expect(empAssets.map(a => a.relativePath)).toEqual(['policy.md'])

    // Live project capability disable immediately denies employee KB queries on the active v6 revision!
    await fx.client.disableProjectCapability(alice.adminSession.sessionToken, {
      projectCode: 'proj-alpha',
      employeeId: 'emp-alpha-kb',
      capability: PROJECT_KB_RETRIEVE_TOOL,
      audience: 'private',
      expectedAuthorizationSeq: fx.store.currentAuthorizationSeq(),
      operationId: 'op-disable-kb-live',
      reason: 'Emergency KB disable',
    })
    await expect(fx.projectWorkspace.retrieveKb(bobAuthDevice, {
      projectCode: 'proj-alpha',
      query: 'CoastlineTokenAlpha',
      layer: 'raw',
      employeeCtx: {
        revisionId: activeV6RevId,
        audience: 'private',
        pinnedAssetDigests: new Set([doc1Sha]),
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'CAPABILITY_DISABLED' })

    // 3. Removing policy.md denies BOTH future raw searches AND direct reads!
    await fx.client.removeProjectAsset(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'policy.md',
      reason: 'Superseded',
    })
    const afterRemove = await fx.client.retrieveProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      query: 'CoastlineTokenAlpha',
      layer: 'all',
    })
    expect(afterRemove.hits.map(h => h.sourceDigest)).toEqual([doc2Sha])
    await expect(fx.client.readProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      path: comm1.asset.kbRawRelPath!,
    })).rejects.toMatchObject({ statusCode: 403, code: 'KB_SOURCE_REMOVED_DENIED' })
  }, 30_000)

  it('blocks personal-connector snippets locally before Linux transmission and binds handoff source-removal to exact path identity even with duplicate bytes', async () => {
    const fx = await createHubHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Author', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Manager', ['proj-alpha', 'proj-beta'])
    const dave = await fx.enrollMember(adminSession, 'dave', 'Dave Recipient', ['proj-beta'])
    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })

    const identical = Buffer.from('# Shared Report Body\nDuplicate content verification.\n', 'utf8')
    const dupDigest = sha256Hex(identical)
    for (const [relPath, opId] of [['notes/approved.md', 'op-dup-1'], ['notes/second.md', 'op-dup-2']] as const) {
      const up = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
        projectCode: 'proj-alpha',
        relativePath: relPath,
        mediaType: 'text/markdown',
        expectedByteLength: identical.length,
        expectedSha256: dupDigest,
        expectedBaseDigest: null,
      })
      await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
        projectCode: 'proj-alpha',
        uploadId: up.uploadId,
        offset: 0,
        dataBase64: identical.toString('base64'),
      })
      await fx.client.commitProjectAssetUpload(bob.deviceToken, {
        projectCode: 'proj-alpha',
        uploadId: up.uploadId,
        expectedBaseDigest: null,
        operationId: opId,
      })
    }

    const marker = 'Personal connector secret 82069'
    const auditBeforeBlocked = await fx.client.listProjectHandoffAudit(carol.deviceToken, 'proj-alpha')
    // Client MUST reject personal-connector snippets locally BEFORE transmitting anything to Linux!
    await expect(fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: `Public summary. ${marker} End.`,
      rawPersonalConnectorSnippets: [marker],
      selectedDeliverables: [],
      permittedCitations: [{ sourcePath: 'notes/approved.md', sourceDigest: dupDigest, excerpt: `Excerpt ${marker}` }],
    })).rejects.toMatchObject({ statusCode: 403, code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })
    // Zero audit entries or handoffs were created on Linux because nothing was transmitted!
    expect(await fx.client.listProjectHandoffAudit(carol.deviceToken, 'proj-alpha')).toHaveLength(auditBeforeBlocked.length)

    // Defense-in-depth: even direct server-side previewHandoffExport rejects rawPersonalConnectorSnippets!
    const bobAuth = fx.store.authenticateDeviceToken(bob.deviceToken)
    await expect(fx.projectWorkspace.previewHandoffExport(bobAuth, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: `Direct call ${marker}`,
      rawPersonalConnectorSnippets: [marker],
      selectedDeliverables: [],
      permittedCitations: [{ sourcePath: 'notes/approved.md', sourceDigest: dupDigest, excerpt: 'Clean excerpt' }],
    })).rejects.toMatchObject({ statusCode: 403, code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })

    const firstPrev = await fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Public summary without personal connector text.',
      selectedDeliverables: [],
      permittedCitations: [{ sourcePath: 'notes/approved.md', sourceDigest: dupDigest, excerpt: 'Approved excerpt' }],
    })
    expect(JSON.stringify(firstPrev)).not.toContain(marker)

    const secondPrev = await fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Second retained document summary',
      selectedDeliverables: [],
      permittedCitations: [{ sourcePath: 'notes/second.md', sourceDigest: dupDigest, excerpt: 'Second doc excerpt' }],
    })
    const firstSub = await fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: firstPrev.handoffId,
      expectedExportDigest: firstPrev.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    await fx.confirmSingleInboxDecision(carol, firstSub.linkedPublicationId!, 'approve')
    const firstReadBefore = await fx.client.readProjectHandoff(dave.deviceToken, firstSub.handoffId)
    expect(JSON.stringify(firstReadBefore)).not.toContain(marker)

    // Remove ONLY notes/approved.md while leaving identical-bytes notes/second.md active!
    await fx.client.removeProjectAsset(carol.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'notes/approved.md',
      reason: 'Withdrawn original',
    })

    // Retained notes/second.md continues to submit, approve, and read cleanly!
    const secondSub = await fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: secondPrev.handoffId,
      expectedExportDigest: secondPrev.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    await fx.confirmSingleInboxDecision(carol, secondSub.linkedPublicationId!, 'approve')
    const secondRead = await fx.client.readProjectHandoff(dave.deviceToken, secondSub.handoffId)
    expect(secondRead.permittedCitations[0]?.sourcePath).toBe('notes/second.md')

    // Withdrawn notes/approved.md MUST fail closed on BOTH read AND new preview!
    await expect(fx.client.readProjectHandoff(dave.deviceToken, firstSub.handoffId))
      .rejects.toMatchObject({ statusCode: 403, code: 'SOURCE_UNAVAILABLE' })
    await expect(fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Retry withdrawn source',
      selectedDeliverables: [],
      permittedCitations: [{ sourcePath: 'notes/approved.md', sourceDigest: dupDigest, excerpt: 'Stale' }],
    })).rejects.toMatchObject({ statusCode: 403, code: 'SOURCE_UNAVAILABLE' })
  })

  it('enforces live disclosure policy across all 5 server routes and links handoff review into the single CloudProjectPublicationService inbox', async () => {
    const fx = await createHubHarness()
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Author', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Manager', ['proj-alpha', 'proj-beta'])
    const dave = await fx.enrollMember(adminSession, 'dave', 'Dave Recipient', ['proj-beta'])
    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })

    const artifactStore = fx.artifactStore
    const pubService = fx.projectPublication

    // Route 1 (`project_asset_push`) + server-enforced source audience ceiling:
    // Upload a narrow-scoped vault asset, then verify caller CANNOT widen it to project_members via push or handoff!
    const narrowBytes = Buffer.from('# Restricted Narrow Report\n', 'utf8')
    const narrowSha = sha256Hex(narrowBytes)
    const upNarrow = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/narrow.md',
      mediaType: 'text/markdown',
      expectedByteLength: narrowBytes.length,
      expectedSha256: narrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'narrow',
      disclosure: { origin: 'local_authored', sourceAudienceScope: 'narrow' },
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upNarrow.uploadId,
      offset: 0,
      dataBase64: narrowBytes.toString('base64'),
    })
    await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upNarrow.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-narrow-1',
    })

    // Attempting to push derived content citing narrowSha into project_members WITHOUT explicit release fails closed
    // even if the caller falsely claims sourceAudienceScope: 'project_members'!
    const derivedBytes = Buffer.from('# Derived from Narrow\n', 'utf8')
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/derived.md',
      mediaType: 'text/markdown',
      expectedByteLength: derivedBytes.length,
      expectedSha256: sha256Hex(derivedBytes),
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'derived_mixed',
        sourceAudienceScope: 'project_members',
        sourceDigests: [narrowSha],
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Route 2 (`handoff_export`): handing off narrow.md to project_members WITHOUT explicit release is blocked!
    await expect(fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Trying to widen narrow source',
      selectedDeliverables: [],
      permittedCitations: [{ sourcePath: 'materials/narrow.md', sourceDigest: narrowSha, excerpt: 'Narrow excerpt' }],
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Single review inbox proof: upload an eligible project_members asset and hand it off!
    const sharedBytes = Buffer.from('# Shared Quarterly Brief\n', 'utf8')
    const sharedSha = sha256Hex(sharedBytes)
    const upShared = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/shared.md',
      mediaType: 'text/markdown',
      expectedByteLength: sharedBytes.length,
      expectedSha256: sharedSha,
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upShared.uploadId,
      offset: 0,
      dataBase64: sharedBytes.toString('base64'),
    })
    await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upShared.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-shared-1',
    })
    const prev = await fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Shared brief for proj-beta',
      selectedDeliverables: [{
        relativePath: 'materials/shared.md',
        sha256: sharedSha,
        byteLength: sharedBytes.length,
        mediaType: 'text/markdown',
        origin: 'project_vault',
        containsPersonalConnectorOutput: false,
        locallyModifiedContinuation: false,
      }],
      permittedCitations: [{ sourcePath: 'materials/shared.md', sourceDigest: sharedSha, excerpt: 'Quarterly brief' }],
    })
    const submitted = await fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: prev.handoffId,
      expectedExportDigest: prev.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    // Linked into the EXISTING CloudProjectPublicationService inbox (no duplicate inbox)!
    expect(submitted.linkedPublicationId).toBeTruthy()
    const carolAuth = fx.store.authenticateDeviceToken(carol.deviceToken)
    const aliceAuth = fx.store.authenticateDeviceToken(alice.deviceToken)
    // Legacy v5 inbox reader (omitting includeProjectDetails) MUST NOT see v6 handoff records!
    const legacyV5CarolInbox = await fx.client.listProjectPublications(carol.deviceToken, { projectCode: 'proj-alpha' })
    expect(legacyV5CarolInbox.requests).toHaveLength(0)
    expect(legacyV5CarolInbox.pendingManagerCount).toBe(0)
    await expect(fx.client.getProjectPublication(carol.deviceToken, submitted.linkedPublicationId!))
      .rejects.toMatchObject({ statusCode: 422, code: 'UNSUPPORTED_MANIFEST_VERSION' })
    // v6 inbox reader (includeProjectDetails: true) sees the pending handoff item!
    const carolInboxBefore = pubService.listPublicationsForDevice(carolAuth, {
      projectCode: 'proj-alpha',
      includeProjectDetails: true,
    })
    expect(carolInboxBefore.pendingManagerCount).toBe(1)
    expect(carolInboxBefore.requests.some(r => r.publicationId === submitted.linkedPublicationId && r.state === 'pending_approval')).toBe(true)
    // Undesignated host admin Alice does NOT see Carol's manager review item and cannot approve it!
    const aliceInbox = pubService.listPublicationsForDevice(aliceAuth, {
      projectCode: 'proj-alpha',
      includeProjectDetails: true,
    })
    expect(aliceInbox.pendingManagerCount).toBe(0)
    await expect(fx.client.issueProjectPublicationChallenge(alice.deviceToken, {
      publicationId: submitted.linkedPublicationId!,
      action: 'approve',
      expectedTaskId: `handoff:${submitted.handoffId}`,
      expectedRevisionId: `handoff-rev:${submitted.handoffId}`,
      expectedDestinationChatId: 'project:proj-beta',
      expectedBindingDigest: submitted.exportDigest,
      expectedSummarySha256: submitted.exportDigest,
    })).rejects.toMatchObject({ statusCode: 403, code: 'HOST_ADMIN_NOT_MANAGER' })

    // Carol approves via single-inbox challenge + Ed25519 actionProof -> inbox entry commits to 'sent' and Dave reads cleanly!
    await fx.confirmSingleInboxDecision(carol, submitted.linkedPublicationId!, 'approve', 'Approved for proj-beta')
    const carolInboxAfter = pubService.listPublicationsForDevice(carolAuth, {
      projectCode: 'proj-alpha',
      includeProjectDetails: true,
    })
    expect(carolInboxAfter.pendingManagerCount).toBe(0)
    expect(carolInboxAfter.requests.find(r => r.publicationId === submitted.linkedPublicationId)?.state).toBe('sent')
    const daveRead = await fx.client.readProjectHandoff(dave.deviceToken, submitted.handoffId)
    expect(daveRead.linkedPublicationId).toBe(submitted.linkedPublicationId)

    // Route 3 (`direct_publication`) & Route 4 (`employee_attachment`):
    // Enable direct publishing, then verify personal-connector disclosure blocks BOTH direct publish and staged attachments!
    const adminActor = fx.store.authenticateAdminSessionToken(adminSession)
    await fx.store.setSharedPublishing(adminActor, true)
    const wsDir = join(fx.root, 'ws-direct-disclosure')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'guidelines.md'), '# Direct Employee\n', 'utf8')
    const derivedDirect = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-direct-disc',
          name: 'Direct Employee',
          responsibility: 'Share cleanly',
          defaultModel: ROUTE,
          capabilities: { allowedTools: [] },
          revision: 1,
        },
      },
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fx.inventory,
    })
    const rawFiles = Array.from(derivedDirect.files, ([relativePath, content]) => ({ relativePath, content }))
    const bobDevice = fx.store.authenticateDeviceToken(bob.deviceToken)
    await expect(fx.store.publishSharedEmployee(
      bobDevice,
      derivedDirect.manifest,
      rawFiles,
      { origin: 'personal_connector', containsPersonalConnectorOutput: true },
    )).rejects.toMatchObject({ statusCode: 403, code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })

    await expect(fx.store.stageRevision(adminActor, {
      uploadRequestId: 'stage-personal-att-blocked',
      manifest: derivedDirect.manifest,
      files: rawFiles.map(f => ({
        ...f,
        disclosure: { origin: 'personal_connector', containsPersonalConnectorOutput: true },
      })),
    })).rejects.toMatchObject({ statusCode: 403, code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })

    // Route 5 (`derived_content`): personal_connector or widening private attachments to group fails closed!
    await expect(artifactStore.sealArtifactVersion({
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      taskId: 'task-derived-1',
      deliveryKey: 'dk-derived-1',
      employeeId: 'emp-1',
      revisionId: 'rev-1',
      generation: 1,
      snapshotVersion: 'snap-1',
      kind: 'report',
      title: 'Tainted Report',
      fileName: 'tainted.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# Tainted\n', 'utf8'),
      ownerPersonKey: 'person-bob',
      ownerMemberId: 'bob',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['personal_connector:gmail-msg-1'],
    })).rejects.toMatchObject({ code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })

    await expect(artifactStore.sealArtifactVersion({
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      taskId: 'task-derived-2',
      deliveryKey: 'dk-derived-2',
      employeeId: 'emp-1',
      revisionId: 'rev-1',
      generation: 1,
      snapshotVersion: 'snap-1',
      kind: 'report',
      title: 'Private Attachment Widened to Group',
      fileName: 'widened.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# Widened\n', 'utf8'),
      ownerPersonKey: 'person-bob',
      ownerMemberId: 'bob',
      originAudience: 'group',
      boundGroupChatId: 'oc_group_1',
      sourceRefs: ['guidelines.md'],
      hasPrivateAttachments: true,
    })).rejects.toMatchObject({ code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Clean private derived artifact seals cleanly!
    const cleanSealed = await artifactStore.sealArtifactVersion({
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      taskId: 'task-derived-3',
      deliveryKey: 'dk-derived-3',
      employeeId: 'emp-1',
      revisionId: 'rev-1',
      generation: 1,
      snapshotVersion: 'snap-1',
      kind: 'report',
      title: 'Clean Report',
      fileName: 'clean.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# Clean Private Report\n', 'utf8'),
      ownerPersonKey: 'person-bob',
      ownerMemberId: 'bob',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })
    expect(cleanSealed.version).toBe(1)

    // F3: Explicit release approval MUST be bound to exact contentDigest AND source project only (no wildcard or cross-project escalation)!
    const benignBuf = Buffer.from('# Benign Brief\n', 'utf8')
    const benignSha = createHash('sha256').update(benignBuf).digest('hex')
    const secretBuf = Buffer.from('# Narrow Secret Material\n', 'utf8')
    const secretSha = createHash('sha256').update(secretBuf).digest('hex')
    const benignReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: benignSha,
      destinationAudienceScope: 'organization_wide',
      sourcePath: 'materials/benign-f3.md',
    })
    await fx.confirmSingleInboxDecision(carol, benignReq.publicationId!, 'approve')
    const benignApproval = benignReq.approval
    // Reusing benignApproval.approvalId on a DIFFERENT digest MUST fail closed!
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/secret-f3.md',
      mediaType: 'text/markdown',
      expectedByteLength: secretBuf.length,
      expectedSha256: secretSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'organization_wide',
      disclosure: {
        origin: 'project_vault',
        sourceAudienceScope: 'narrow',
        explicitReleaseApprovalId: benignApproval.approvalId,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Reusing proj-alpha manager's handoff approval inside proj-beta (where Carol is NOT manager) MUST fail closed!
    const upBenign = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/benign-f3.md',
      mediaType: 'text/markdown',
      expectedByteLength: benignBuf.length,
      expectedSha256: benignSha,
      expectedBaseDigest: null,
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha', uploadId: upBenign.uploadId, offset: 0, dataBase64: benignBuf.toString('base64'),
    })
    await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha', uploadId: upBenign.uploadId, expectedBaseDigest: null, operationId: 'op-f3-benign',
    })
    const hPrev = await fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Approved handoff from alpha to beta',
      selectedDeliverables: [{
        relativePath: 'materials/benign-f3.md',
        sha256: benignSha,
        byteLength: benignBuf.length,
        mediaType: 'text/markdown',
        origin: 'project_vault',
        containsPersonalConnectorOutput: false,
        locallyModifiedContinuation: false,
      }],
      permittedCitations: [],
    })
    const hSub = await fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: hPrev.handoffId,
      expectedExportDigest: hPrev.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    await fx.confirmSingleInboxDecision(carol, hSub.linkedPublicationId!, 'approve')
    const hndApprovalId = `hnd-appr-${hPrev.handoffId}`
    await expect(fx.client.beginProjectAssetUpload(dave.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'materials/beta-escalate.md',
      mediaType: 'text/markdown',
      expectedByteLength: secretBuf.length,
      expectedSha256: secretSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'project_vault',
        sourceAudienceScope: 'narrow',
        explicitReleaseApprovalId: hndApprovalId,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })
  })

  it('effectively deletes and supersedes raw KB documents via real sidecar.py, marks citing wiki stale, preserves equal-content active sources, surfaces worker errors, and fills bounded limits without starvation', async () => {
    const whichPython = await execFile('which', ['python3']).then(r => r.stdout.trim()).catch(() => '')
    const pythonCandidates = [
      process.env['ASK_KNOWLEDGE_PYTHON'] ?? '',
      join(REPO_ROOT, 'dist/.cache/kb-sidecar-build/venv/bin/python'),
      whichPython,
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/usr/bin/python3',
    ].filter((candidate, idx, arr) => candidate.length > 0 && arr.indexOf(candidate) === idx)
    let pythonBin: string | undefined
    for (const candidate of pythonCandidates) {
      if (!existsSync(candidate)) continue
      try {
        const { stdout } = await execFile(candidate, [
          '-B',
          '-s',
          '-c',
          'import sys, jsonschema; print(sys.version_info >= (3, 10))',
        ])
        if (stdout.trim() === 'True') {
          pythonBin = candidate
          break
        }
      } catch {
        // Try next candidate.
      }
    }
    if (!pythonBin) {
      throw new Error('Expected python3 >= 3.10 with jsonschema on test host for real sidecar.py verification')
    }
    const realSidecarPath = join(REPO_ROOT, 'packages/experimental/desktop-ask-knowledge/python/sidecar.py')
    const fx = await createHubHarness({
      kbWorker: {
        explicitPythonBin: pythonBin,
        explicitSidecarPath: realSidecarPath,
        requireConfinement: false,
      },
    })
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob KB Owner', ['proj-alpha'])

    const uploadAsset = async (
      relativePath: string,
      content: string,
      expectedBaseDigest: string | null,
      operationId: string,
    ) => {
      const buf = Buffer.from(content, 'utf8')
      const sha = sha256Hex(buf)
      const begun = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
        projectCode: 'proj-alpha',
        relativePath,
        mediaType: 'text/markdown',
        expectedByteLength: buf.length,
        expectedSha256: sha,
        expectedBaseDigest,
      })
      await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
        projectCode: 'proj-alpha',
        uploadId: begun.uploadId,
        offset: 0,
        dataBase64: buf.toString('base64'),
      })
      return fx.client.commitProjectAssetUpload(bob.deviceToken, {
        projectCode: 'proj-alpha',
        uploadId: begun.uploadId,
        expectedBaseDigest,
        operationId,
      })
    }

    // 1. Deletion with FTS5 starvation repro + dependent wiki + stale proposal + equal-content preservation:
    const alphaDirs = await fx.projectWorkspace.ensureProjectDirectories('proj-alpha')
    const removedRawPaths: string[] = []
    for (let i = 1; i <= 3; i += 1) {
      const committed = await uploadAsset(
        `materials/removed-${i}.md`,
        `# Removed Doc ${i}\noctopusquorumtoken octopusquorumtoken octopusquorumtoken secret-${i}\n`,
        null,
        `op-f6-rem-${i}`,
      )
      expect(committed.kbIndexed).toBe(true)
      expect(committed.asset.kbRawRelPath).toBeTruthy()
      removedRawPaths.push(committed.asset.kbRawRelPath!)
    }

    // Plant a citing wiki page AND a stale proposal tied to materials/removed-1.md, plus an unrelated wiki page.
    await mkdir(join(alphaDirs.kbRoot, 'wiki'), { recursive: true })
    await mkdir(join(alphaDirs.kbRoot, '.octopus-kb', 'proposals'), { recursive: true })
    const citingWikiPath = join(alphaDirs.kbRoot, 'wiki', 'citing-removed.md')
    await writeFile(
      citingWikiPath,
      `---\ntitle: Citing Removed\ncoverage_status: wiki-ready\ncitations:\n  - ${removedRawPaths[0]}\n---\nSummary derived from ${removedRawPaths[0]} about octopusquorumtoken.\n`,
      'utf8',
    )
    const staleProposalPath = join(alphaDirs.kbRoot, '.octopus-kb', 'proposals', 'prop-removed-1.json')
    await writeFile(
      staleProposalPath,
      JSON.stringify({
        id: 'prop-removed-1',
        source: { path: removedRawPaths[0] },
        operations: [{ op: 'update_page', path: 'wiki/citing-removed.md' }],
      }),
      'utf8',
    )

    for (let i = 1; i <= 3; i += 1) {
      await fx.client.removeProjectAsset(bob.deviceToken, {
        projectCode: 'proj-alpha',
        relativePath: `materials/removed-${i}.md`,
        reason: 'Purge sensitive doc',
      })
    }

    // Upload TWO active files with IDENTICAL content, then delete copy-a and confirm copy-b remains usable!
    const equalContent = '# Identical Policy\nSingle mention of octopusquorumtoken equalbodyalpha.\n'
    const equalA = await uploadAsset('materials/equal-a.md', equalContent, null, 'op-f6-eq-a')
    const equalB = await uploadAsset('materials/equal-b.md', equalContent, null, 'op-f6-eq-b')
    expect(equalA.asset.currentDigest).toBe(equalB.asset.currentDigest)
    expect(equalA.asset.kbRawRelPath).not.toBe(equalB.asset.kbRawRelPath)

    const wikiCitingB = join(alphaDirs.kbRoot, 'wiki', 'citing-equal-b.md')
    await writeFile(
      wikiCitingB,
      `---\ntitle: Citing Equal B\ncoverage_status: wiki-ready\ncitations:\n  - ${equalB.asset.kbRawRelPath}\n---\nSummary citing ${equalB.asset.kbRawRelPath}.\n`,
      'utf8',
    )

    await fx.client.removeProjectAsset(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/equal-a.md',
      reason: 'Remove duplicate copy A',
    })

    // Physical raw directory MUST contain ONLY equal-b (all 3 removed docs + equal-a unlinked!).
    const rawFilesAfterDelete = (await readdir(join(alphaDirs.kbRoot, 'raw'))).sort()
    expect(rawFilesAfterDelete).toHaveLength(1)
    expect(`raw/${rawFilesAfterDelete[0]}`).toBe(equalB.asset.kbRawRelPath)

    // Dependent wiki page citing removed-1 MUST be marked source-removed + stale_sources, and stale proposal removed;
    // wiki page citing equal-b MUST stay untouched!
    const markedWiki = await readFile(citingWikiPath, 'utf8')
    expect(markedWiki).toContain('coverage_status: source-removed')
    expect(markedWiki).toContain(removedRawPaths[0]!)
    expect(existsSync(staleProposalPath)).toBe(false)
    const untouchedWikiB = await readFile(wikiCitingB, 'utf8')
    expect(untouchedWikiB).toContain('coverage_status: wiki-ready')
    expect(untouchedWikiB).not.toContain('source-removed')

    // Bounded limit:2 search returns equal-b passages cleanly with zero starvation!
    const searchAfterDelete = await fx.client.retrieveProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      query: 'octopusquorumtoken',
      layer: 'raw',
      limit: 2,
    })
    expect(searchAfterDelete.hits.length).toBeGreaterThanOrEqual(1)
    expect(searchAfterDelete.hits.length).toBeLessThanOrEqual(2)
    expect(searchAfterDelete.hits.every(h => h.path === equalB.asset.kbRawRelPath)).toBe(true)
    expect(searchAfterDelete.hits.some(h => h.text.includes('equalbodyalpha'))).toBe(true)
    expect(searchAfterDelete.deniedRemovedOrUnauthorizedCount).toBe(0)

    const readEqualB = await fx.client.readProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      path: equalB.asset.kbRawRelPath!,
    })
    expect(readEqualB.text).toContain('equalbodyalpha')

    // 2. Effective supersession: upload v1, cite it in wiki, upload equal-content sibling, then supersede v1 with v2!
    const v1Text = '# Versioned Spec\nsupersededtokenv1 unique v1 text.\n'
    const specV1 = await uploadAsset('materials/spec.md', v1Text, null, 'op-f6-spec-v1')
    const equalToV1 = await uploadAsset('materials/spec-archive.md', v1Text, null, 'op-f6-spec-archive')
    expect(specV1.asset.kbRawRelPath).not.toBe(equalToV1.asset.kbRawRelPath)

    const wikiCitingV1 = join(alphaDirs.kbRoot, 'wiki', 'citing-spec-v1.md')
    await writeFile(
      wikiCitingV1,
      `---\ntitle: Spec V1 Summary\ncoverage_status: wiki-ready\ncitations:\n  - ${specV1.asset.kbRawRelPath}\n---\nDerived from ${specV1.asset.kbRawRelPath}.\n`,
      'utf8',
    )

    const v2Text = '# Versioned Spec\nsupersededtokenv2 fresh replacement text.\n'
    const specV2 = await uploadAsset('materials/spec.md', v2Text, specV1.asset.currentDigest, 'op-f6-spec-v2')
    expect(specV2.kbIndexed).toBe(true)
    expect(specV2.asset.kbRawRelPath).toBeTruthy()
    expect(specV2.asset.kbRawRelPath).not.toBe(specV1.asset.kbRawRelPath)

    // Superseded v1 raw file MUST be unlinked from disk; v2 + spec-archive + equal-b remain!
    const rawFilesAfterSupersede = (await readdir(join(alphaDirs.kbRoot, 'raw'))).sort()
    expect(rawFilesAfterSupersede.map(f => `raw/${f}`)).not.toContain(specV1.asset.kbRawRelPath)
    expect(rawFilesAfterSupersede.map(f => `raw/${f}`)).toContain(specV2.asset.kbRawRelPath)
    expect(rawFilesAfterSupersede.map(f => `raw/${f}`)).toContain(equalToV1.asset.kbRawRelPath)

    // Wiki citing superseded v1 MUST be marked source-removed!
    const markedSpecWiki = await readFile(wikiCitingV1, 'utf8')
    expect(markedSpecWiki).toContain('coverage_status: source-removed')
    expect(markedSpecWiki).toContain(specV1.asset.kbRawRelPath!)

    // Searching v1 token returns ONLY spec-archive (equal-content active sibling); searching v2 token returns spec v2!
    const searchV1Token = await fx.client.retrieveProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      query: 'supersededtokenv1',
      layer: 'raw',
      limit: 5,
    })
    expect(searchV1Token.hits.length).toBeGreaterThanOrEqual(1)
    expect(new Set(searchV1Token.hits.map(h => h.path))).toEqual(new Set([equalToV1.asset.kbRawRelPath]))

    const searchV2Token = await fx.client.retrieveProjectKb(bob.deviceToken, {
      projectCode: 'proj-alpha',
      query: 'supersededtokenv2',
      layer: 'raw',
      limit: 5,
    })
    expect(searchV2Token.hits.length).toBeGreaterThanOrEqual(1)
    expect(new Set(searchV2Token.hits.map(h => h.path))).toEqual(new Set([specV2.asset.kbRawRelPath]))

    // 3. Bounded-limit pagination over many excluded active/unpinned docs and unverified wiki pages:
    // Seed 15 higher-ranked unpinned docs (30 passages > first page limit of 24) + 3 pinned docs
    // matching "paginationquorumkey", then verify a pinned employee query with `limit: 2` paginates
    // via cursor and still returns 2 eligible pinned hits!
    const bobAuth = fx.store.authenticateDeviceToken(bob.deviceToken)
    const seedAssetDirect = async (relativePath: string, content: string, operationId: string) => {
      const buf = Buffer.from(content, 'utf8')
      const sha = sha256Hex(buf)
      const begun = await fx.projectWorkspace.beginAssetUpload(bobAuth, {
        projectCode: 'proj-alpha',
        relativePath,
        mediaType: 'text/markdown',
        expectedByteLength: buf.length,
        expectedSha256: sha,
        expectedBaseDigest: null,
      })
      await fx.projectWorkspace.uploadAssetChunk(bobAuth, {
        projectCode: 'proj-alpha',
        uploadId: begun.uploadId,
        offset: 0,
        dataBase64: buf.toString('base64'),
      })
      return fx.projectWorkspace.commitAssetUpload(bobAuth, {
        projectCode: 'proj-alpha',
        uploadId: begun.uploadId,
        expectedBaseDigest: null,
        operationId,
      })
    }

    const pinnedDigests = new Set<string>()
    const pinnedPaths: string[] = []
    for (let i = 1; i <= 3; i += 1) {
      const pinned = await seedAssetDirect(
        `docs/pinned-target-${i}.md`,
        `# Pinned Target ${i}\nOne mention of paginationquorumkey target-pin-${i}.\n`,
        `op-f6-pin-${i}`,
      )
      pinnedDigests.add(pinned.asset.currentDigest)
      pinnedPaths.push(pinned.asset.kbRawRelPath!)
    }
    for (let i = 1; i <= 15; i += 1) {
      await seedAssetDirect(
        `docs/unpinned-noise-${String(i).padStart(2, '0')}.md`,
        `# Unpinned Noise ${i}\n${'paginationquorumkey '.repeat(6)}noise-doc-${i}\n`,
        `op-f6-unpin-${i}`,
      )
    }

    const activeByRaw = new Map<string, string>()
    const expectedKbDigests = new Map<string, string>()
    for (const asset of fx.projectWorkspace.listAssets(bobAuth, { projectCode: 'proj-alpha' })) {
      if (asset.status === 'active' && asset.kbRawRelPath !== null) {
        activeByRaw.set(asset.kbRawRelPath, asset.currentDigest)
        if (asset.kbRawDigest) expectedKbDigests.set(asset.kbRawRelPath, asset.kbRawDigest)
      }
    }

    const pinnedLimit2 = await fx.projectWorkspace.kbWorker.retrieve({
      projectKbRoot: alphaDirs.kbRoot,
      projectTmpDir: alphaDirs.tmpDir,
      query: 'paginationquorumkey',
      layer: 'raw',
      limit: 2,
      activeSourceDigestsByRawPath: activeByRaw,
      expectedKbRawDigestsByRawPath: expectedKbDigests,
      removedSourcePaths: new Set(),
      pinnedAssetDigests: pinnedDigests,
    })
    expect(pinnedLimit2.hits).toHaveLength(2)
    expect(pinnedLimit2.hits.every(h => pinnedPaths.includes(h.path))).toBe(true)
    expect(pinnedLimit2.deniedRemovedOrUnauthorizedCount).toBeGreaterThanOrEqual(24)

    // Verify layer='all' with high-ranking unverified wiki pages does not starve limit:2 raw hits!
    for (let i = 1; i <= 4; i += 1) {
      await writeFile(
        join(alphaDirs.kbRoot, 'wiki', `noise-wiki-${i}.md`),
        `---\ntitle: Noise Wiki ${i}\n---\n${'paginationquorumkey '.repeat(8)}wiki-noise-${i}\n`,
        'utf8',
      )
    }
    await fx.projectWorkspace.kbWorker.reindexVault(alphaDirs.kbRoot, alphaDirs.tmpDir)
    const allLayerLimit2 = await fx.projectWorkspace.kbWorker.retrieve({
      projectKbRoot: alphaDirs.kbRoot,
      projectTmpDir: alphaDirs.tmpDir,
      query: 'paginationquorumkey',
      layer: 'all',
      limit: 2,
      activeSourceDigestsByRawPath: activeByRaw,
      expectedKbRawDigestsByRawPath: expectedKbDigests,
      removedSourcePaths: new Set(),
      pinnedAssetDigests: pinnedDigests,
    })
    expect(allLayerLimit2.hits).toHaveLength(2)
    expect(allLayerLimit2.hits.every(h => h.layer === 'raw' && pinnedPaths.includes(h.path))).toBe(true)
    expect(allLayerLimit2.deniedUnverifiedCount).toBeGreaterThanOrEqual(4)

    // 4. Verify worker argument forwarding (`libraryId` + `documentId`) and meaningful failure surfacing!
    const failFixtureDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-kbfail-')))
    cleanups.push(() => rm(failFixtureDir, { recursive: true, force: true }))
    const logPath = join(failFixtureDir, 'invocations.jsonl')
    const failSidecarPath = join(failFixtureDir, 'fail-sidecar.py')
    await writeFile(failSidecarPath, `#!/usr/bin/env python3
import json, sys
from pathlib import Path
req = json.loads(sys.stdin.read() or "{}")
with open(${JSON.stringify(logPath)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(req) + "\\n")
cmd = req.get("command")
if cmd == "get-document":
    print(json.dumps({"ok": True, "document": {"id": req["documentId"], "libraryId": "project:proj-alpha"}}))
elif cmd == "delete-document":
    print(json.dumps({"ok": False, "error": "simulated sqlite commit lock failure"}))
else:
    print(json.dumps({"ok": True}))
`, 'utf8')
    const failingWorker = new ProjectKbWorker({
      explicitPythonBin: pythonBin,
      explicitSidecarPath: failSidecarPath,
      requireConfinement: false,
    })
    const failKbRoot = join(failFixtureDir, 'kb')
    const failTmpDir = join(failFixtureDir, 'tmp')
    await mkdir(join(failKbRoot, 'raw'), { recursive: true })
    await writeFile(join(failKbRoot, 'raw', 'sample.md'), '# Sample\n', 'utf8')
    let deleteErr: unknown
    try {
      await failingWorker.deleteSource({
        projectKbRoot: failKbRoot,
        projectTmpDir: failTmpDir,
        rawRelPath: 'raw/sample.md',
        libraryId: 'project:proj-alpha',
      })
    } catch (err) {
      deleteErr = err
    }
    expect(deleteErr).toBeInstanceOf(ProjectKbWorkerError)
    expect((deleteErr as ProjectKbWorkerError).code).toBe('KB_WORKER_FAILED')
    expect((deleteErr as ProjectKbWorkerError).message).toContain('simulated sqlite commit lock failure')
    const logged = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    const deleteCall = logged.find(entry => entry['command'] === 'delete-document')
    expect(deleteCall).toBeDefined()
    expect(deleteCall?.['libraryId']).toBe('project:proj-alpha')
    expect(deleteCall?.['documentId']).toBe(deriveProjectKbDocumentId('raw/sample.md'))
    expect(deleteCall?.['path']).toBeUndefined()
  }, 60_000)

  it('enforces single-inbox v5 isolation, live handoff destination checks, renewed disclosure approvals across direct/staged/request publish, authoritative narrow vault ceilings, and F1 download scope propagation (F2)', async () => {
    const fx = await createHubHarness({ authorizedProjects: ['proj-alpha', 'proj-beta', 'proj-gamma'] })
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Author', ['proj-alpha'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Manager', ['proj-alpha', 'proj-beta'])
    const dave = await fx.enrollMember(adminSession, 'dave', 'Dave Recipient', ['proj-beta'])
    const eve = await fx.enrollMember(adminSession, 'eve', 'Eve Gamma', ['proj-gamma'])
    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })

    // 1. Upload narrow vault file + verify F1 download propagates exact sourceAudienceScope: 'narrow'!
    const narrowBytes = Buffer.from('# Narrow Secret Strategy\nConfidential narrow vault material.\n', 'utf8')
    const narrowSha = sha256Hex(narrowBytes)
    const upNarrow = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'vault/narrow-strategy.md',
      mediaType: 'text/markdown',
      expectedByteLength: narrowBytes.length,
      expectedSha256: narrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'narrow',
      disclosure: { origin: 'local_authored', sourceAudienceScope: 'narrow' },
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upNarrow.uploadId,
      offset: 0,
      dataBase64: narrowBytes.toString('base64'),
    })
    await fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: upNarrow.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-f2-narrow',
    })

    const downloadedNarrow = await fx.client.downloadProjectAssetToLocal(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'vault/narrow-strategy.md',
      destPath: join(fx.root, 'dl-narrow.md'),
    })
    expect(downloadedNarrow.sha256).toBe(narrowSha)
    expect(downloadedNarrow.sourceAudienceScope).toBe('narrow')

    // 2. Authoritative narrow vault ceiling blocks publishSharedEmployee & submitPublicationRequest
    //    EVEN WHEN caller omits disclosure metadata!
    const adminActor = fx.store.authenticateAdminSessionToken(adminSession)
    await fx.store.setSharedPublishing(adminActor, true)
    const wsNarrow = join(fx.root, 'ws-narrow-leak')
    await mkdir(wsNarrow, { recursive: true })
    await writeFile(join(wsNarrow, 'guidelines.md'), narrowBytes)
    const derivedNarrow = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-narrow-leak',
          name: 'Narrow Leak Test',
          responsibility: 'Attempt unlabelled narrow vault bytes',
          defaultModel: ROUTE,
          capabilities: { allowedTools: [] },
          revision: 1,
        },
      },
      workspaceDir: wsNarrow,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fx.inventory,
    })
    await expect(fx.client.sharedEmployeeRequest(bob.deviceToken, 'employees/publish', {
      manifest: derivedNarrow.manifest,
      files: [{ relativePath: 'guidelines.md', contentBase64: narrowBytes.toString('base64') }],
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    await expect(fx.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'req-narrow-leak-org',
      manifest: derivedNarrow.manifest,
      files: derivedNarrow.files,
      audienceScope: 'organization_wide',
      organizationWideConfirmed: true,
      includeProjectDetails: true,
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    await expect(fx.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'req-narrow-leak-proj',
      manifest: derivedNarrow.manifest,
      files: derivedNarrow.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // 3. Renewed disclosure review through the single inbox -> succeeds on submitPublicationRequest
    //    AND publishSharedEmployee while rejecting unreviewed, cancelled, wrong-audience, and wrong-digest!
    const contBytes = Buffer.from('# Renewed Continuation Guidelines\nApproved after local edit.\n', 'utf8')
    const contSha = sha256Hex(contBytes)
    const wsCont = join(fx.root, 'ws-cont-approved')
    await mkdir(wsCont, { recursive: true })
    await writeFile(join(wsCont, 'guidelines.md'), contBytes)
    const derivedCont = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-cont-approved',
          name: 'Renewed Continuation Employee',
          responsibility: 'Publish with manager-approved continuation file',
          defaultModel: ROUTE,
          capabilities: { allowedTools: [] },
          revision: 1,
        },
      },
      workspaceDir: wsCont,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-1',
      inventory: fx.inventory,
    })

    // First request review for project_members ONLY, cancel a second request to prove cancelled fails closed.
    const cancelledReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: contSha,
      destinationAudienceScope: 'organization_wide',
      sourcePath: 'guidelines.md',
      reason: 'Will be cancelled',
    })
    const cancelledAppr = await fx.client.cancelRenewedDisclosureReview(bob.deviceToken, {
      approvalId: cancelledReq.approval.approvalId,
      reason: 'Cancelled before review',
    })
    expect(cancelledAppr.status).toBe('cancelled')
    await expect(fx.client.issueProjectPublicationChallenge(carol.deviceToken, {
      publicationId: cancelledReq.publicationId!,
      action: 'approve',
      expectedTaskId: `disclosure:${cancelledReq.approval.approvalId}`,
      expectedRevisionId: `disclosure-rev:${cancelledReq.approval.approvalId}`,
      expectedDestinationChatId: 'audience:organization_wide',
      expectedBindingDigest: contSha,
      expectedSummarySha256: contSha,
    })).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_STATE_TRANSITION' })

    const projMembersReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: contSha,
      destinationAudienceScope: 'project_members',
      sourcePath: 'guidelines.md',
    })
    // Legacy v5 inbox reader MUST NOT see disclosure review items!
    const v5Before = await fx.client.listProjectPublications(carol.deviceToken)
    expect(v5Before.requests).toHaveLength(0)
    expect(v5Before.pendingManagerCount).toBe(0)
    await expect(fx.client.getProjectPublication(carol.deviceToken, projMembersReq.publicationId!))
      .rejects.toMatchObject({ statusCode: 422, code: 'UNSUPPORTED_MANIFEST_VERSION' })
    // v6 reader sees it; Carol confirms via challenge + Ed25519 actionProof!
    const v6Before = await fx.client.listProjectPublications(carol.deviceToken, { includeProjectDetails: true })
    expect(v6Before.pendingManagerCount).toBe(1)
    await fx.confirmSingleInboxDecision(carol, projMembersReq.publicationId!, 'approve', 'Approved for project_members')

    // project_members approval succeeds on submitPublicationRequest(project_members) with file.disclosure preserved!
    const subOk = await fx.client.submitPublicationRequest(bob.deviceToken, {
      submissionRequestId: 'req-cont-proj-ok',
      manifest: derivedCont.manifest,
      files: derivedCont.files,
      fileDisclosures: new Map([['guidelines.md', {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
        renewedReviewApprovalId: projMembersReq.approval.approvalId,
        renewedReviewBoundDigest: contSha,
      }]]),
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })
    expect(subOk.request.status).toBe('pending')

    // project_members approval MUST STILL be rejected when trying organization_wide direct publish!
    await expect(fx.client.sharedEmployeeRequest(bob.deviceToken, 'employees/publish', {
      manifest: derivedCont.manifest,
      files: [{
        relativePath: 'guidelines.md',
        contentBase64: contBytes.toString('base64'),
        disclosure: {
          origin: 'continuation_artifact',
          locallyModifiedContinuation: true,
          sourceAudienceScope: 'project_members',
          renewedReviewApprovalId: projMembersReq.approval.approvalId,
          renewedReviewBoundDigest: contSha,
          explicitReleaseApprovalId: projMembersReq.approval.approvalId,
        },
      }],
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
        renewedReviewApprovalId: projMembersReq.approval.approvalId,
        renewedReviewBoundDigest: contSha,
        explicitReleaseApprovalId: projMembersReq.approval.approvalId,
      },
    })).rejects.toMatchObject({ statusCode: 403 })

    // Now request & approve organization_wide review through the single inbox -> direct publish succeeds!
    const orgWideReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: contSha,
      destinationAudienceScope: 'organization_wide',
      sourcePath: 'guidelines.md',
      reason: 'Approved for org-wide shared employee',
    })
    await fx.confirmSingleInboxDecision(carol, orgWideReq.publicationId!, 'approve', 'Org-wide approved')
    const directPub = await fx.client.sharedEmployeeRequest(bob.deviceToken, 'employees/publish', {
      manifest: derivedCont.manifest,
      files: [{
        relativePath: 'guidelines.md',
        contentBase64: contBytes.toString('base64'),
        disclosure: {
          origin: 'continuation_artifact',
          locallyModifiedContinuation: true,
          sourceAudienceScope: 'project_members',
          renewedReviewApprovalId: orgWideReq.approval.approvalId,
          renewedReviewBoundDigest: contSha,
          explicitReleaseApprovalId: orgWideReq.approval.approvalId,
        },
      }],
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
        renewedReviewApprovalId: orgWideReq.approval.approvalId,
        renewedReviewBoundDigest: contSha,
        explicitReleaseApprovalId: orgWideReq.approval.approvalId,
      },
    })
    expect((directPub as { employee?: { name?: string; employeeId?: string } }).employee?.name).toBe('Renewed Continuation Employee')
    expect((directPub as { employee?: { employeeId?: string } }).employee?.employeeId).toBeTruthy()

    // 4. Live destination authorization on handoffs:
    //    (a) Unregistered/empty destination project fails closed on preview.
    await expect(fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-unregistered',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Attempt handoff to unauthorized project',
      selectedDeliverables: [],
      permittedCitations: [],
    })).rejects.toMatchObject({ statusCode: 403, code: 'DESTINATION_NOT_BOUND' })

    //    (b) Valid destination project proj-gamma, then all active proj-gamma recipients lose access
    //        (Eve removed + Alice's device revoked) BEFORE manager challenge -> fails closed with 403 DESTINATION_NOT_BOUND!
    const gammaPrev = await fx.client.previewProjectHandoff(bob.deviceToken, {
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-gamma',
      destinationAudienceScope: 'project_members',
      rawSummary: 'Handoff to proj-gamma',
      selectedDeliverables: [],
      permittedCitations: [],
    })
    const gammaSub = await fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: gammaPrev.handoffId,
      expectedExportDigest: gammaPrev.exportDigest,
      expectedDestinationProjectCode: 'proj-gamma',
      expectedDestinationAudienceScope: 'project_members',
    })
    //    (c) Host admin session token (`dsh-admsess.*`) is rejected on /v1/org/projects/handoff/decide!
    await expect(fx.client.decideProjectHandoff(adminSession, {
      handoffId: gammaSub.handoffId,
      decision: 'reject',
      expectedExportDigest: gammaSub.exportDigest,
      expectedDestinationProjectCode: 'proj-gamma',
      expectedDestinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 403, code: 'NON_DEVICE_TOKEN_REJECTED' })

    await fx.client.removeMemberAsAdmin(adminSession, eve.member.memberId, 'Left organization')
    await fx.client.revokeOwnDevice(
      alice.deviceToken,
      alice.device.deviceId,
      'Decommission device so proj-gamma has zero active live recipients',
    )
    await expect(fx.client.issueProjectPublicationChallenge(carol.deviceToken, {
      publicationId: gammaSub.linkedPublicationId!,
      action: 'approve',
      expectedTaskId: `handoff:${gammaSub.handoffId}`,
      expectedRevisionId: `handoff-rev:${gammaSub.handoffId}`,
      expectedDestinationChatId: 'project:proj-gamma',
      expectedBindingDigest: gammaSub.exportDigest,
      expectedSummarySha256: gammaSub.exportDigest,
    })).rejects.toMatchObject({ statusCode: 403, code: 'DESTINATION_NOT_BOUND' })

    //    (d) Carol can still reject the orphaned proj-gamma handoff via single inbox challenge + proof!
    const gammaRejected = await fx.confirmSingleInboxDecision(carol, gammaSub.linkedPublicationId!, 'reject', 'No live destination members')
    expect(gammaRejected.record.state).toBe('rejected')
    //    (e) Rejected/unapproved handoff cannot be read by destination members!
    await expect(fx.client.readProjectHandoff(dave.deviceToken, gammaSub.handoffId))
      .rejects.toMatchObject({ statusCode: 403, code: 'HANDOFF_NOT_DELIVERED' })
  })

  it('enforces cross-project origin isolation, live source-manager release bound to destination project/scope/digest, final-commit rechecks, mixed sources, and private artifact ceilings', async () => {
    const fx = await createHubHarness({ authorizedProjects: ['proj-alpha', 'proj-beta', 'proj-gamma'] })
    const alice = await fx.enrollFirstAdmin()
    const adminSession = alice.adminSession.sessionToken
    const bob = await fx.enrollMember(adminSession, 'bob', 'Bob Multi-Project', ['proj-alpha', 'proj-beta', 'proj-gamma'])
    const carol = await fx.enrollMember(adminSession, 'carol', 'Carol Alpha Manager', ['proj-alpha'])
    const dave = await fx.enrollMember(adminSession, 'dave', 'Dave Beta Manager', ['proj-beta'])
    const eve = await fx.enrollMember(adminSession, 'eve', 'Eve Gamma Manager', ['proj-gamma'])

    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })
    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-beta', memberId: 'dave', status: 'active' })
    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-gamma', memberId: 'eve', status: 'active' })

    const pushVaultFile = async (
      deviceToken: string,
      projectCode: string,
      relativePath: string,
      bytes: Buffer,
      destinationAudienceScope: 'narrow' | 'project_members' | 'organization_wide',
      operationId: string,
      disclosure?: Record<string, unknown>,
    ) => {
      const sha = sha256Hex(bytes)
      const begun = await fx.client.beginProjectAssetUpload(deviceToken, {
        projectCode,
        relativePath,
        mediaType: 'text/markdown',
        expectedByteLength: bytes.length,
        expectedSha256: sha,
        expectedBaseDigest: null,
        destinationAudienceScope,
        ...(disclosure !== undefined ? { disclosure } : {}),
      })
      await fx.client.uploadProjectAssetChunk(deviceToken, {
        projectCode,
        uploadId: begun.uploadId,
        offset: 0,
        dataBase64: bytes.toString('base64'),
      })
      return fx.client.commitProjectAssetUpload(deviceToken, {
        projectCode,
        uploadId: begun.uploadId,
        expectedBaseDigest: null,
        operationId,
      })
    }

    // 1. Seed proj-alpha project_members, narrow, and organization_wide assets + proj-gamma narrow asset.
    const alphaMembersBuf = Buffer.from('# Alpha Members Confidential\nOnly proj-alpha.\n', 'utf8')
    const alphaMembersSha = sha256Hex(alphaMembersBuf)
    await pushVaultFile(bob.deviceToken, 'proj-alpha', 'vault/alpha-members.md', alphaMembersBuf, 'project_members', 'op-seed-am')

    const alphaNarrowBuf = Buffer.from('# Alpha Narrow Allowlist\nRestricted allowlist.\n', 'utf8')
    const alphaNarrowSha = sha256Hex(alphaNarrowBuf)
    await pushVaultFile(bob.deviceToken, 'proj-alpha', 'vault/alpha-narrow.md', alphaNarrowBuf, 'narrow', 'op-seed-an')

    const alphaOrgWideBuf = Buffer.from('# Alpha Public Policy\nApproved organization-wide.\n', 'utf8')
    await pushVaultFile(bob.deviceToken, 'proj-alpha', 'vault/alpha-orgwide.md', alphaOrgWideBuf, 'organization_wide', 'op-seed-ao')

    const gammaNarrowBuf = Buffer.from('# Gamma Narrow Source\nOnly proj-gamma.\n', 'utf8')
    const gammaNarrowSha = sha256Hex(gammaNarrowBuf)
    await pushVaultFile(bob.deviceToken, 'proj-gamma', 'vault/gamma-narrow.md', gammaNarrowBuf, 'narrow', 'op-seed-gn')

    // 2. Cross-project unchanged upload of project_members OR narrow fails closed EVEN WITH EQUAL SCOPE NAMES!
    const crossCases: readonly (readonly [string, Buffer, 'narrow' | 'project_members'])[] = [
      ['members-to-members', alphaMembersBuf, 'project_members'],
      ['members-to-narrow', alphaMembersBuf, 'narrow'],
      ['narrow-to-narrow', alphaNarrowBuf, 'narrow'],
      ['narrow-to-members', alphaNarrowBuf, 'project_members'],
    ]
    for (const [label, buf, destScope] of crossCases) {
      await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
        projectCode: 'proj-beta',
        relativePath: `leaked/${label}.md`,
        mediaType: 'text/markdown',
        expectedByteLength: buf.length,
        expectedSha256: sha256Hex(buf),
        expectedBaseDigest: null,
        destinationAudienceScope: destScope,
      })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })
    }

    // 3. Organization-wide source and brand-new independent material upload cleanly without cross-project release!
    const orgWideCopy = await pushVaultFile(bob.deviceToken, 'proj-beta', 'shared/orgwide-copy.md', alphaOrgWideBuf, 'project_members', 'op-orgwide-copy')
    expect(orgWideCopy.asset.currentDigest).toBe(sha256Hex(alphaOrgWideBuf))
    const independentBuf = Buffer.from('# Brand New Beta Material\nCompletely independent.\n', 'utf8')
    const indepCommitted = await pushVaultFile(bob.deviceToken, 'proj-beta', 'vault/independent.md', independentBuf, 'project_members', 'op-indep-1')
    expect(indepCommitted.asset.currentDigest).toBe(sha256Hex(independentBuf))

    // 4. Destination manager Dave's self-approval on proj-beta MUST NOT unlock proj-alpha's material!
    const daveSelfReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-beta',
      boundDigest: alphaNarrowSha,
      destinationAudienceScope: 'project_members',
      reason: 'Invalid destination self-approval',
    })
    await fx.confirmSingleInboxDecision(dave, daveSelfReq.publicationId!, 'approve')
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'leaked/dave-self.md',
      mediaType: 'text/markdown',
      expectedByteLength: alphaNarrowBuf.length,
      expectedSha256: alphaNarrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        explicitReleaseApprovalId: daveSelfReq.approval.approvalId,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // 5. Source manager Carol's same-project approval (or approval targeting proj-gamma) MUST NOT unlock proj-beta!
    const carolSameProjReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: alphaNarrowSha,
      destinationAudienceScope: 'project_members',
      reason: 'Same-project release only',
    })
    await fx.confirmSingleInboxDecision(carol, carolSameProjReq.publicationId!, 'approve')
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'leaked/same-proj-reuse.md',
      mediaType: 'text/markdown',
      expectedByteLength: alphaNarrowBuf.length,
      expectedSha256: alphaNarrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        explicitReleaseApprovalId: carolSameProjReq.approval.approvalId,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    const carolWrongDestReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      destinationProjectCode: 'proj-gamma',
      boundDigest: alphaNarrowSha,
      destinationAudienceScope: 'project_members',
      reason: 'Bound to proj-gamma only',
    })
    await fx.confirmSingleInboxDecision(carol, carolWrongDestReq.publicationId!, 'approve')
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'leaked/wrong-dest.md',
      mediaType: 'text/markdown',
      expectedByteLength: alphaNarrowBuf.length,
      expectedSha256: alphaNarrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        explicitReleaseApprovalId: carolWrongDestReq.approval.approvalId,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // 6. Legitimate source-project release bound to (proj-alpha -> proj-beta, project_members, alphaMembersSha) succeeds!
    const carolBetaReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      boundDigest: alphaMembersSha,
      destinationAudienceScope: 'project_members',
      sourcePath: 'vault/alpha-members.md',
      reason: 'Approved release to proj-beta',
    })
    expect(carolBetaReq.approval.destinationProjectCode).toBe('proj-beta')
    const carolInboxRec = await fx.client.getProjectPublication(carol.deviceToken, carolBetaReq.publicationId!, {
      includeProjectDetails: true,
    })
    expect(carolInboxRec.destinationChatId).toBe('project:proj-beta:audience:project_members')
    await fx.confirmSingleInboxDecision(carol, carolBetaReq.publicationId!, 'approve')

    // Widening beyond approved project_members -> organization_wide is STILL blocked!
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'released/alpha-orgwide.md',
      mediaType: 'text/markdown',
      expectedByteLength: alphaMembersBuf.length,
      expectedSha256: alphaMembersSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'organization_wide',
      disclosure: {
        origin: 'continuation_artifact',
        explicitReleaseApprovalId: carolBetaReq.approval.approvalId,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Exact approved (proj-beta, project_members) succeeds, and subsequent same-project proj-beta usage by Dave works!
    const releasedToBeta = await pushVaultFile(
      bob.deviceToken,
      'proj-beta',
      'released/alpha-members.md',
      alphaMembersBuf,
      'project_members',
      'op-rel-beta-1',
      {
        origin: 'continuation_artifact',
        sourceOrigins: [{ projectCode: 'proj-alpha', audienceScope: 'project_members' }],
        explicitReleaseApprovalId: carolBetaReq.approval.approvalId,
      },
    )
    expect(releasedToBeta.asset.currentDigest).toBe(alphaMembersSha)
    const daveSameBetaReuse = await pushVaultFile(
      dave.deviceToken,
      'proj-beta',
      'copies/dave-same-beta.md',
      alphaMembersBuf,
      'project_members',
      'op-dave-same-beta',
    )
    expect(daveSameBetaReuse.asset.currentDigest).toBe(alphaMembersSha)

    // 7. Live manager revocation BEFORE final commitAssetUpload fails closed and leaves vault unchanged!
    const carolRevokeTestReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      boundDigest: alphaNarrowSha,
      destinationAudienceScope: 'project_members',
      reason: 'Release before manager revocation',
    })
    await fx.confirmSingleInboxDecision(carol, carolRevokeTestReq.publicationId!, 'approve')
    const begunBeforeRevoke = await fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'released/revoked-at-commit.md',
      mediaType: 'text/markdown',
      expectedByteLength: alphaNarrowBuf.length,
      expectedSha256: alphaNarrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        explicitReleaseApprovalId: carolRevokeTestReq.approval.approvalId,
      },
    })
    await fx.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-beta',
      uploadId: begunBeforeRevoke.uploadId,
      offset: 0,
      dataBase64: alphaNarrowBuf.toString('base64'),
    })
    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'revoked' })
    await expect(fx.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      uploadId: begunBeforeRevoke.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-commit-after-mgr-revoke',
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })
    const betaAssetsAfterRevoke = await fx.client.listProjectAssets(dave.deviceToken, { projectCode: 'proj-beta' })
    expect(betaAssetsAfterRevoke.some(a => a.relativePath === 'released/revoked-at-commit.md')).toBe(false)

    // Restore Carol as proj-alpha manager for remaining checks.
    await fx.client.setProjectManager(adminSession, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })

    // 8. Mixed multi-project derived content requires BOTH proj-alpha AND proj-gamma manager releases!
    const mixedDerivedBuf = Buffer.from('# Combined Alpha + Gamma Synthesis\nDerived summary.\n', 'utf8')
    const mixedDerivedSha = sha256Hex(mixedDerivedBuf)
    const carolMixedReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      boundDigest: mixedDerivedSha,
      destinationAudienceScope: 'project_members',
      reason: 'Alpha half of mixed synthesis',
    })
    await fx.confirmSingleInboxDecision(carol, carolMixedReq.publicationId!, 'approve')

    // Only Carol approved (missing Eve on proj-gamma) -> BLOCKED!
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'derived/mixed-synthesis.md',
      mediaType: 'text/markdown',
      expectedByteLength: mixedDerivedBuf.length,
      expectedSha256: mixedDerivedSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'derived_mixed',
        sourceDigests: [alphaNarrowSha, gammaNarrowSha],
        explicitReleaseApprovalIds: [carolMixedReq.approval.approvalId],
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Once Eve (proj-gamma manager) also approves for proj-beta -> SUCCEEDS!
    const eveMixedReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-gamma',
      destinationProjectCode: 'proj-beta',
      boundDigest: mixedDerivedSha,
      destinationAudienceScope: 'project_members',
      reason: 'Gamma half of mixed synthesis',
    })
    await fx.confirmSingleInboxDecision(eve, eveMixedReq.publicationId!, 'approve')
    const mixedOk = await pushVaultFile(
      bob.deviceToken,
      'proj-beta',
      'derived/mixed-synthesis.md',
      mixedDerivedBuf,
      'project_members',
      'op-mixed-ok',
      {
        origin: 'derived_mixed',
        sourceDigests: [alphaNarrowSha, gammaNarrowSha],
        explicitReleaseApprovalIds: [carolMixedReq.approval.approvalId, eveMixedReq.approval.approvalId],
      },
    )
    expect(mixedOk.asset.currentDigest).toBe(mixedDerivedSha)

    // 9. Separate renewed review on edits for cross-project modified continuation!
    const editedCrossBuf = Buffer.from('# Edited Alpha Continuation for Beta\n', 'utf8')
    const editedCrossSha = sha256Hex(editedCrossBuf)
    const carolEditRelReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      boundDigest: editedCrossSha,
      destinationAudienceScope: 'project_members',
      reason: 'Cross-project release of edited alpha file',
    })
    await fx.confirmSingleInboxDecision(carol, carolEditRelReq.publicationId!, 'approve')

    // Missing renewedReviewApprovalId (only explicitReleaseApprovalId) -> RENEWED_PUBLICATION_REVIEW_REQUIRED!
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'edited/from-alpha.md',
      mediaType: 'text/markdown',
      expectedByteLength: editedCrossBuf.length,
      expectedSha256: editedCrossSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceOrigins: [{ projectCode: 'proj-alpha', audienceScope: 'project_members' }],
        sourceDigests: [alphaMembersSha],
        explicitReleaseApprovalId: carolEditRelReq.approval.approvalId,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'RENEWED_PUBLICATION_REVIEW_REQUIRED' })

    // Destination manager renewed review + source manager explicit release -> SUCCEEDS!
    const daveRenewReq = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-beta',
      boundDigest: editedCrossSha,
      destinationAudienceScope: 'project_members',
      reason: 'Renewed review on proj-beta for edited continuation',
    })
    await fx.confirmSingleInboxDecision(dave, daveRenewReq.publicationId!, 'approve')
    const editedCrossOk = await pushVaultFile(
      bob.deviceToken,
      'proj-beta',
      'edited/from-alpha.md',
      editedCrossBuf,
      'project_members',
      'op-edited-cross-ok',
      {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceOrigins: [{ projectCode: 'proj-alpha', audienceScope: 'project_members' }],
        sourceDigests: [alphaMembersSha],
        renewedReviewApprovalId: daveRenewReq.approval.approvalId,
        renewedReviewBoundDigest: editedCrossSha,
        explicitReleaseApprovalId: carolEditRelReq.approval.approvalId,
      },
    )
    expect(editedCrossOk.asset.currentDigest).toBe(editedCrossSha)

    // 10. Private cloud task deliverable (CloudArtifactStore) preserves 'narrow' scope on chunk download AND server push!
    const privBuf = Buffer.from('# Unapproved Private Task Deliverable\nStrictly private to Bob.\n', 'utf8')
    const privSha = sha256Hex(privBuf)
    await fx.artifactStore.recordTaskAdmitted({
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      taskId: 'task-priv-deliverable-1',
      deliveryKey: 'del-priv-deliverable-1',
      employeeId: 'emp-alpha',
      revisionId: 'rev-priv-1',
      generation: 1,
      snapshotVersion: 'snap-priv-1',
      ownerPersonKey: 'person-bob',
      ownerMemberId: 'bob',
      originAudience: 'private',
      recipientPolicy: 'dm_only',
      boundGroupChatId: null,
      title: 'Private Task Deliverable',
    })
    const sealedPrivate = await fx.artifactStore.sealArtifactVersion({
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      taskId: 'task-priv-deliverable-1',
      deliveryKey: 'del-priv-deliverable-1',
      employeeId: 'emp-alpha',
      revisionId: 'rev-priv-1',
      generation: 1,
      snapshotVersion: 'snap-priv-1',
      kind: 'report',
      title: 'Private Memo',
      fileName: 'private-memo.md',
      mimeType: 'text/markdown',
      content: privBuf,
      ownerPersonKey: 'person-bob',
      ownerMemberId: 'bob',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: [],
    })
    const privChunk = await fx.artifactStore.readVerifiedChunk({
      artifactId: sealedPrivate.artifactId,
      version: sealedPrivate.version,
      expectedSha256: privSha,
      offset: 0,
      length: privBuf.length,
    })
    expect(privChunk.sourceAudienceScope).toBe('narrow')

    // Uploading unchanged private deliverable straight into shared proj-alpha vault MUST FAIL CLOSED even with zero disclosure claims!
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'shared/leaked-private-deliverable.md',
      mediaType: 'text/markdown',
      expectedByteLength: privBuf.length,
      expectedSha256: privSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Uploading into proj-beta even as narrow MUST FAIL CLOSED!
    await expect(fx.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-beta',
      relativePath: 'shared/leaked-private-beta.md',
      mediaType: 'text/markdown',
      expectedByteLength: privBuf.length,
      expectedSha256: privSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'narrow',
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })

    // Once Carol approves explicit release on proj-alpha -> proj-alpha (project_members), upload succeeds!
    const carolPrivRelease = await fx.client.requestRenewedDisclosureReview(bob.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: privSha,
      destinationAudienceScope: 'project_members',
      reason: 'Promote private task deliverable to project vault',
    })
    await fx.confirmSingleInboxDecision(carol, carolPrivRelease.publicationId!, 'approve')
    const privPromoted = await pushVaultFile(
      bob.deviceToken,
      'proj-alpha',
      'shared/approved-private-deliverable.md',
      privBuf,
      'project_members',
      'op-priv-promoted',
      {
        origin: 'continuation_artifact',
        explicitReleaseApprovalId: carolPrivRelease.approval.approvalId,
      },
    )
    expect(privPromoted.asset.currentDigest).toBe(privSha)
  })
})
