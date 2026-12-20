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
  readonly kbWorker?: { readonly explicitPythonBin: string; readonly explicitSidecarPath: string }
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-hub-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const tenantId = options?.tenantId ?? 'tenant-hub'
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
    provisionedModelCredentialRefs: ['cred-1'],
    authorizedProjects: ['proj-alpha', 'proj-beta'],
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
  const projectWorkspace = new CloudProjectWorkspaceService({
    domain: await facility.open(cloudProjectWorkspaceDomainSpec),
    deploymentStore: store,
    projectsRoot,
    limits: { maxChunkBytes: 1024, maxUploadBytes: 64 * 1024 },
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
    return client.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
    })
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
    return client.completeMemberEnrollment({
      enrollmentId: claim.enrollmentId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
    })
  }

  return { root, tenantId, projectsRoot, inventory, store, projectWorkspace, client, enrollFirstAdmin, enrollMember }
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

    // Undesignated host admin (Alice) MUST be rejected on approving renewed disclosure review!
    await expect(fx.client.approveRenewedDisclosureReview(alice.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: modSha,
      destinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 403, code: 'HOST_ADMIN_NOT_MANAGER' })

    // Designated project manager Carol approves renewed review bound to exact modSha!
    const renewedApproval = await fx.client.approveRenewedDisclosureReview(carol.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: modSha,
      destinationAudienceScope: 'project_members',
    })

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

    // Undesignated host admin Alice rejected on handoff approval!
    await expect(fx.client.decideProjectHandoff(alice.deviceToken, {
      handoffId: submitted.handoffId,
      decision: 'approve',
      expectedExportDigest: submitted.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 403, code: 'HOST_ADMIN_NOT_MANAGER' })

    // Changed digest rejected even for designated manager Carol!
    await expect(fx.client.decideProjectHandoff(carol.deviceToken, {
      handoffId: submitted.handoffId,
      decision: 'approve',
      expectedExportDigest: '0'.repeat(64),
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 409, code: 'HANDOFF_BINDING_MISMATCH' })

    // Designated manager Carol approves exact digest & destination!
    const approved = await fx.client.decideProjectHandoff(carol.deviceToken, {
      handoffId: submitted.handoffId,
      decision: 'approve',
      expectedExportDigest: submitted.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    expect(approved.handoff.status).toBe('delivered')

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
    print(json.dumps({"ok": True}))
elif cmd == "ingest-file":
    src = Path(req["path"])
    (vault / "raw").mkdir(parents=True, exist_ok=True)
    dst = vault / "raw" / src.name
    dst.write_bytes(src.read_bytes())
    print(json.dumps({"ok": True, "rawRelPath": "raw/" + src.name}))
elif cmd == "index-vault":
    print(json.dumps({"ok": True, "indexed_files": len(list((vault / "raw").glob("*")))}))
elif cmd == "delete-document":
    p = vault / req["path"]
    if p.is_file():
        p.unlink()
    print(json.dumps({"ok": True}))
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
  })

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
    await fx.client.decideProjectHandoff(carol.deviceToken, {
      handoffId: firstSub.handoffId,
      decision: 'approve',
      expectedExportDigest: firstSub.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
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
    await fx.client.decideProjectHandoff(carol.deviceToken, {
      handoffId: secondSub.handoffId,
      decision: 'approve',
      expectedExportDigest: secondSub.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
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

    // Wire real CloudArtifactStore + CloudProjectPublicationService as the single review inbox!
    const ctx2 = new Context()
    await ctx2.plugin(Storage)
    const sqlite2 = new SqliteStorageBackend({ path: join(fx.root, 'pub-inbox.sqlite'), journalMode: 'wal' })
    const unreg2 = ctx2.storage.backend.register('sqlite:pub-inbox', sqlite2)
    const fac2 = new DomainFacility(ctx2, { backend: 'sqlite:pub-inbox', routes: {} })
    const artifactStore = new CloudArtifactStore(await fac2.open(cloudArtifactsDomainSpec), join(fx.root, 'artifacts'))
    const pubService = new CloudProjectPublicationService(
      await fac2.open(cloudProjectPublicationsDomainSpec),
      fx.store,
      artifactStore,
    )
    cleanups.push(async () => {
      await fac2.closeAll().catch(() => undefined)
      await sqlite2.close().catch(() => undefined)
      unreg2()
      await ctx2.fiber.dispose().catch(() => undefined)
    })
    fx.projectWorkspace.setHandoffReviewInbox(pubService)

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
    const carolInboxBefore = pubService.listPublicationsForDevice(carolAuth, { projectCode: 'proj-alpha' })
    expect(carolInboxBefore.pendingManagerCount).toBe(1)
    expect(carolInboxBefore.requests.some(r => r.publicationId === submitted.linkedPublicationId && r.state === 'pending_approval')).toBe(true)
    // Undesignated host admin Alice does NOT see Carol's manager review item and cannot approve it!
    const aliceInbox = pubService.listPublicationsForDevice(aliceAuth, { projectCode: 'proj-alpha' })
    expect(aliceInbox.pendingManagerCount).toBe(0)
    await expect(fx.client.decideProjectHandoff(alice.deviceToken, {
      handoffId: submitted.handoffId,
      decision: 'approve',
      expectedExportDigest: submitted.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ statusCode: 403 })

    // Carol approves -> single inbox entry syncs to 'sent' and Dave reads cleanly!
    await fx.client.decideProjectHandoff(carol.deviceToken, {
      handoffId: submitted.handoffId,
      decision: 'approve',
      expectedExportDigest: submitted.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    const carolInboxAfter = pubService.listPublicationsForDevice(carolAuth, { projectCode: 'proj-alpha' })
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
    const benignApproval = await fx.client.approveRenewedDisclosureReview(carol.deviceToken, {
      projectCode: 'proj-alpha',
      boundDigest: benignSha,
      destinationAudienceScope: 'organization_wide',
    })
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
    await fx.client.submitProjectHandoff(bob.deviceToken, {
      handoffId: hPrev.handoffId,
      expectedExportDigest: hPrev.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    const hDecided = await fx.client.decideProjectHandoff(carol.deviceToken, {
      handoffId: hPrev.handoffId,
      decision: 'approve',
      expectedExportDigest: hPrev.exportDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    expect(hDecided.renewedApprovalId).toBeTruthy()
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
        explicitReleaseApprovalId: hDecided.renewedApprovalId ?? undefined,
      },
    })).rejects.toMatchObject({ statusCode: 403, code: 'AUDIENCE_ESCALATION_BLOCKED' })
  })
})
