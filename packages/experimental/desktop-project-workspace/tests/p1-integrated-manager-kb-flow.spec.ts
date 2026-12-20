/**
 * Integrated Core P1 Desktop + Linux Hub + genuine local `octopus-kb` (`sidecar.py`) +
 * loopback fake Messages model server verification:
 * - Real `LlmDeepSeekApiKey` configured with case-sensitive `baseURL` bound to `127.0.0.1`,
 *   verifying the loopback fake provider actually handled the request, a real reply arrived in
 *   the persisted session log, and ordinary host model auth left zero personal taint.
 * - Real supported Desktop device (`CloudPublishStore` + `createCloudProjectHubBridge` +
 *   `DesktopProjectWorkspaceProvider`) driving the single enrolled-manager Project Review Inbox
 *   (`listCloudProjectPublications`, `prepareCloudProjectPublicationBroker`, Ed25519 `actionProof`),
 *   v5 inbox isolation, and undesignated host-admin rejection (`HOST_ADMIN_NOT_MANAGER`).
 * - Downloaded vault asset with a restricted (`narrow`) audience persisting `sourceAudienceScope`
 *   durably across cold store reopen and blocking audience escalation on upload, handoff, and publish.
 * - Renewed publication of a locally changed downloaded continuation artifact via Carol's real
 *   Desktop single-inbox Ed25519 confirmation.
 * - Genuine local KB provider (`packages/experimental/desktop-ask-knowledge/python/sidecar.py`)
 *   exercising deletion and supersession both WITH and WITHOUT identical-content active siblings.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import * as LlmDeepSeekApiKey from '@deepseek-ai/dsh-llm-deepseek-api-key'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import LocalCredentialProvider from '../../../credentials/credentials-local/src/index.ts'
import { createCloudProjectHubBridge } from '../../desktop-im/src/cloud-project-bridge.ts'
import { CloudPublishStore, type CloudPublishStoreOwner } from '../../desktop-im/src/cloud-publish-store.ts'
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
  generateDeviceKeyPair,
  initAdminRegister,
  signDeviceProof,
} from '../../im-feishu/src/index.ts'
import DesktopProjectWorkspaceProvider from '../src/index.ts'
import { ProjectWorkspaceSqliteStore } from '../src/sqlite-store.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' } as const
const SYNTHETIC_MODEL_KEY = 'sk-local-synthetic-p1-integrated-key-987654'

const EMPTY_IM_SNAPSHOT: ImSnapshot = {
  channel: 'feishu',
  enabled: false,
  phase: 'off',
  secretConfigured: false,
  config: null,
  error: null,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      // Best-effort cleanup across synthetic fixtures.
    }
  }
})

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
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

async function resolveRealSidecarPython(): Promise<string> {
  const whichPython = await execFile('which', ['python3']).then(r => r.stdout.trim()).catch(() => '')
  const candidates = [
    process.env['ASK_KNOWLEDGE_PYTHON'] ?? '',
    join(REPO_ROOT, 'dist/.cache/kb-sidecar-build/venv/bin/python'),
    whichPython,
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
  ].filter((c, idx, arr) => c.length > 0 && arr.indexOf(c) === idx)
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const { stdout } = await execFile(candidate, [
        '-B',
        '-s',
        '-c',
        'import sys, jsonschema; print(sys.version_info >= (3, 10))',
      ])
      if (stdout.trim() === 'True') return candidate
    } catch {
      // Try next Python binary candidate.
    }
  }
  throw new Error('Expected python3 >= 3.10 with jsonschema on test host for genuine octopus-kb sidecar.py test')
}

function makeDesktopDeviceOwner(initialToken?: string, initialPrivateKeyPem?: string): CloudPublishStoreOwner {
  let orgDeviceToken: string | undefined = initialToken
  let adminToken: string | undefined
  let deviceKey: string | undefined = initialPrivateKeyPem
  let pendingKey: string | undefined
  return {
    getAdminToken: () => Promise.resolve(adminToken),
    setAdminToken: (t) => { adminToken = t; return Promise.resolve() },
    clearAdminToken: () => { adminToken = undefined; return Promise.resolve() },
    getOrgDeviceToken: () => Promise.resolve(orgDeviceToken),
    setOrgDeviceToken: (t) => { orgDeviceToken = t; return Promise.resolve() },
    clearOrgDeviceToken: () => { orgDeviceToken = undefined; return Promise.resolve() },
    getOrgDevicePrivateKey: () => Promise.resolve(deviceKey),
    setOrgDevicePrivateKey: (k) => { deviceKey = k; return Promise.resolve() },
    clearOrgDevicePrivateKey: () => { deviceKey = undefined; return Promise.resolve() },
    getPendingEnrollmentPrivateKey: () => Promise.resolve(pendingKey),
    setPendingEnrollmentPrivateKey: (k) => { pendingKey = k; return Promise.resolve() },
    clearPendingEnrollmentPrivateKey: () => { pendingKey = undefined; return Promise.resolve() },
    getAssistants: () => ({
      listProfiles: () => Promise.resolve([]),
      getProfile: () => Promise.resolve(undefined),
      listTeams: () => Promise.resolve([]),
      getTeam: () => Promise.resolve(undefined),
      listSeats: () => Promise.resolve([]),
    }),
    listLocalProviders: () => ['deepseek-official'],
    getLocalFeishuSnapshot: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    disableLocalFeishu: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    cancelLocalFeishuPairing: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
  }
}

describe('Core P1 integrated Desktop device, single-inbox manager workflow, loopback model, and genuine local KB provider', { timeout: 90_000 }, () => {
  it('runs loopback baseURL model turn, Desktop manager single-inbox renewed review & handoff, narrow download audience enforcement, and genuine KB deletion/supersession with and without identical content', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-integrated-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const pythonBin = await resolveRealSidecarPython()
    const realSidecarPath = join(REPO_ROOT, 'packages/experimental/desktop-ask-knowledge/python/sidecar.py')

    // 1. Start synthetic loopback-only Anthropic Messages SSE provider (zero outbound network).
    const modelHits: Array<{ readonly url: string; readonly hasKey: boolean }> = []
    let modelCallCount = 0
    const sseServer = createHttpServer((req, res) => {
      req.on('data', () => { /* drain synthetic request payload */ })
      req.on('end', () => {
        const hasKey = req.headers['x-api-key'] === SYNTHETIC_MODEL_KEY
        modelHits.push({ url: req.url ?? '', hasKey })
        if (!hasKey) {
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'bad key' }))
          return
        }
        modelCallCount += 1
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (payload: Record<string, unknown>) => {
          res.write(`event: ${String(payload['type'])}\ndata: ${JSON.stringify(payload)}\n\n`)
        }
        send({
          type: 'message_start',
          message: {
            type: 'message',
            id: `msg-loopback-${modelCallCount}`,
            role: 'assistant',
            model: 'deepseek-chat',
            content: [],
            usage: { input_tokens: 6, output_tokens: 0 },
          },
        })
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        send({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: `Synthetic loopback reply ${modelCallCount}` },
        })
        send({ type: 'content_block_stop', index: 0 })
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
        send({ type: 'message_stop' })
        res.end()
      })
    })
    await new Promise<void>((resolveListen) => { sseServer.listen(0, '127.0.0.1', () => { resolveListen() }) })
    cleanups.push(() => new Promise<void>((resolveClose) => { sseServer.close(() => { resolveClose() }) }))
    const ssePort = (sseServer.address() as { port: number }).port

    // 2. Boot real Linux Hub with genuine local KB provider (`sidecar.py`) + TLS 1.3 Admin/Org server.
    const hubDir = join(root, 'hub')
    const publishRoot = join(hubDir, 'publish')
    const projectsRoot = join(hubDir, 'projects')
    const registerPath = join(hubDir, 'admin-register.json')
    await mkdir(publishRoot, { recursive: true, mode: 0o700 })
    await mkdir(projectsRoot, { recursive: true, mode: 0o700 })
    const cert = await generateLoopbackCert(hubDir)
    const tenantId = 'tenant-integrated-p1'

    await initAdminRegister({
      registerPath,
      tenantId,
      organizationName: 'Integrated Coastal Org',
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

    const hubCtx = new Context()
    await hubCtx.plugin(Storage)
    const hubSqlite = new SqliteStorageBackend({ path: join(hubDir, 'tenant.sqlite'), journalMode: 'wal' })
    const unregHub = hubCtx.storage.backend.register(`sqlite:${tenantId}`, hubSqlite)
    const hubFacility = new DomainFacility(hubCtx, { backend: `sqlite:${tenantId}`, routes: {} })
    const deploymentStore = await CloudDeploymentStore.open({
      domain: await hubFacility.open(cloudDeploymentDomainSpec),
      stateDirectory: hubDir,
      publishRoot,
      sqlitePath: join(hubDir, 'tenant.sqlite'),
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-alpha', ingressEnabled: false },
      adminRegisterPath: registerPath,
      enforceRegisterPermissions: false,
      organizationName: 'Integrated Coastal Org',
    })
    const artifacts = new CloudArtifactStore(await hubFacility.open(cloudArtifactsDomainSpec), publishRoot)
    const publications = new CloudProjectPublicationService(
      await hubFacility.open(cloudProjectPublicationsDomainSpec),
      deploymentStore,
      artifacts,
    )
    const projectWorkspace = new CloudProjectWorkspaceService({
      domain: await hubFacility.open(cloudProjectWorkspaceDomainSpec),
      deploymentStore,
      projectsRoot,
      handoffReviewInbox: publications,
      limits: { maxChunkBytes: 4096, maxUploadBytes: 128 * 1024 },
      kbWorker: {
        explicitPythonBin: pythonBin,
        explicitSidecarPath: realSidecarPath,
        requireConfinement: false,
      },
    })
    const tlsServer = new ResidentAdminTlsServer(
      { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
      deploymentStore,
      undefined,
      undefined,
      publications,
      undefined,
      undefined,
      projectWorkspace,
    )
    const hubAddr = await tlsServer.listen()
    const endpointUrl = `https://127.0.0.1:${hubAddr.port}`
    cleanups.push(async () => {
      await tlsServer.close().catch(() => undefined)
      await hubFacility.closeAll().catch(() => undefined)
      await hubSqlite.close().catch(() => undefined)
      unregHub()
      await hubCtx.fiber.dispose().catch(() => undefined)
    })

    const rawClient = new RemoteResidentAdminClient({
      endpointUrl,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
    })

    // Enroll Alice (host admin), Bob (member), Carol (designated project manager), Dave (proj-beta recipient).
    const aliceKeys = generateDeviceKeyPair()
    const aliceBegin = await rawClient.beginFirstAdminEnrollment({
      memberId: 'alice',
      deviceLabel: 'Alice Admin Host',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await deploymentStore.verifySshChallenge({
      tenantId,
      challengeId: aliceBegin.challengeId,
      nonce: aliceBegin.nonce,
      memberId: 'alice',
      deviceId: aliceBegin.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@host',
      sshKeyKind: 'admin_personal',
    })
    const aliceSess = await rawClient.completeFirstAdminEnrollment({
      enrollmentId: aliceBegin.enrollmentId,
      challengeId: aliceBegin.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, aliceBegin.proofChallenge),
    })
    const adminSession = aliceSess.adminSession.sessionToken

    const enrollMember = async (memberId: string, displayName: string, authorizedProjects: readonly string[]) => {
      const inv = await rawClient.createInvitation(adminSession, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects,
      })
      const keys = generateDeviceKeyPair()
      const claim = await rawClient.claimInvitation({ inviteCode: inv.inviteCode, publicKeyPem: keys.publicKeyPem })
      await rawClient.confirmMemberEnrollment(adminSession, {
        enrollmentId: claim.enrollmentId,
        verificationCode: claim.verificationCode,
      })
      const done = await rawClient.completeMemberEnrollment({
        enrollmentId: claim.enrollmentId,
        signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
      })
      return { ...done, keys }
    }

    const bob = await enrollMember('bob', 'Bob Author', ['proj-alpha'])
    const dave = await enrollMember('dave', 'Dave Beta Recipient', ['proj-beta'])

    // 3. Enroll Carol (designated project manager) via the REAL Desktop CloudPublishStore invite flow,
    //    and configure Alice (undesignated host admin) via saveEnrolledFirstAdminDevice.
    const carolInv = await rawClient.createInvitation(adminSession, {
      intendedMemberId: 'carol',
      intendedDisplayName: 'Carol Manager',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
    })
    const carolStoreDir = join(root, 'desktop-im-carol')
    await mkdir(carolStoreDir, { recursive: true, mode: 0o700 })
    const carolOwner = makeDesktopDeviceOwner()
    const carolDesktopStore = new CloudPublishStore(carolStoreDir, carolOwner)
    await carolDesktopStore.load()
    const carolClaimed = await carolDesktopStore.claimCloudInvite({
      endpointUrl,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
      inviteCode: carolInv.inviteCode,
      deviceLabel: 'Carol Manager Desktop',
    })
    await rawClient.confirmMemberEnrollment(adminSession, {
      enrollmentId: carolClaimed.enrollment.enrollmentId,
      verificationCode: carolClaimed.enrollment.verificationCode,
    })
    await carolDesktopStore.completeCloudInvite(carolClaimed.enrollment.enrollmentId)
    const carolDeviceToken = (await carolOwner.getOrgDeviceToken?.())!
    await rawClient.setProjectManager(adminSession, {
      projectCode: 'proj-alpha',
      memberId: 'carol',
      status: 'active',
    })

    const aliceStoreDir = join(root, 'desktop-im-alice')
    await mkdir(aliceStoreDir, { recursive: true, mode: 0o700 })
    const aliceDesktopStore = new CloudPublishStore(
      aliceStoreDir,
      makeDesktopDeviceOwner(aliceSess.deviceToken, aliceKeys.privateKeyPem),
    )
    await aliceDesktopStore.load()
    await aliceDesktopStore.saveEnrolledFirstAdminDevice({
      source: 'native_ssh_bootstrap',
      endpointUrl,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
      tenantId,
      memberId: 'alice',
      deviceId: aliceSess.device.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      deviceToken: aliceSess.deviceToken,
    })

    // Helper executing the exact Tauri native broker single-use Ed25519 actionProof dispatch flow via CloudPublishStore.
    const approveViaRealDesktopDevice = async (
      managerStore: CloudPublishStore,
      publicationId: string,
      reason: string,
    ) => {
      const brokerCtx = await managerStore.prepareCloudProjectPublicationBroker({
        publicationId,
        action: 'approve',
      })
      expect(brokerCtx.actionProof.challengeId).toBeTruthy()
      expect(brokerCtx.actionProof.signatureBase64).toBeTruthy()
      return rawClient.decideProjectPublication(undefined, {
        publicationId: brokerCtx.record.publicationId,
        decision: 'approve',
        expectedTaskId: brokerCtx.record.taskId,
        expectedRevisionId: brokerCtx.record.revisionId,
        expectedDestinationChatId: brokerCtx.record.destinationChatId,
        expectedBindingDigest: brokerCtx.record.bindingDigest,
        ...(brokerCtx.record.summarySha256 !== null ? { expectedSummarySha256: brokerCtx.record.summarySha256 } : {}),
        reason,
        actionProof: {
          challengeId: brokerCtx.actionProof.challengeId,
          deviceId: brokerCtx.actionProof.deviceId,
          signatureBase64: brokerCtx.actionProof.signatureBase64,
        },
      })
    }

    // 4. Boot Bob's real Desktop Host runtime with loopback `LlmDeepSeekApiKey` (`baseURL` case-sensitive!)
    //    and real `DesktopProjectWorkspaceProvider` bridged via `createCloudProjectHubBridge`.
    const bobHome = join(root, 'bob-dsh-home')
    const bobWsDir = join(root, 'bob-workspace')
    const bobDownloadsDir = join(root, 'bob-downloads')
    await mkdir(join(bobHome, 'credentials'), { recursive: true })
    await mkdir(bobWsDir, { recursive: true })
    await mkdir(bobDownloadsDir, { recursive: true })

    const bobCtx = new Context()
    cleanups.push(() => bobCtx.fiber.dispose().catch(() => undefined))
    await mountAgentLoopTestDependencies(bobCtx)
    await bobCtx.plugin(Storage)
    await bobCtx.plugin(StorageSqlite, { path: join(bobHome, 'storage.sqlite') })
    await bobCtx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
    await bobCtx.plugin(JsonlSessionPersistence, { root: join(bobHome, 'sessions') })
    await bobCtx.plugin(WorkspaceRegistry)
    await bobCtx.plugin(TypertRegistry)
    await bobCtx.plugin(LocalCredentialProvider, {
      path: join(bobHome, 'credentials', 'credentials.yaml'),
      dshHome: bobHome,
      watch: false,
    })
    await bobCtx.credentials.set(credentialRef('DEEPSEEK_API_KEY'), SYNTHETIC_MODEL_KEY)
    await bobCtx.plugin(LlmDeepSeekApiKey, {
      baseURL: `http://127.0.0.1:${ssePort}`,
      thinking: 'disabled',
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    })
    await bobCtx.plugin(AgentDefaultModelConfig, { provider: 'deepseek-official', model: 'deepseek-chat' })
    await bobCtx.plugin(AgentLoop, { agents: [] })
    const bobProjectsRoot = join(bobHome, 'project-workspaces')
    await bobCtx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: bobProjectsRoot })

    const bobBridge = createCloudProjectHubBridge(async () => ({
      client: rawClient,
      deviceToken: bob.deviceToken,
      memberId: 'bob',
      organizationName: 'Integrated Coastal Org',
    }))
    bobCtx.projectWorkspaces.registerCloudBridge(bobBridge)

    // 4a. Execute an ordinary local model turn -> confirm loopback fake provider handled it, reply persisted, zero taint!
    const bobWs = await bobCtx.workspaceRegistry.create(bobWsDir, 'Bob Local Project')
    const localTurn = await bobCtx.projectWorkspaces.submitComposer({
      workspaceId: bobWs.id,
      prompt: 'Draft coastal monitoring summary',
      isPrivate: true,
    })
    const localAgent = bobCtx.agents.get(localTurn.sessionId)
    expect(localAgent).toBeDefined()
    await localAgent!.whenIdle()
    await bobCtx.sessions.flush(localAgent!.session)
    const sessionHandle = await bobCtx.sessionPersistence.open(localTurn.sessionId, 'read')
    let sessionJson = ''
    try {
      sessionJson = JSON.stringify((await sessionHandle.read()).events)
    } finally {
      await sessionHandle.close()
    }
    expect(modelCallCount).toBeGreaterThan(0)
    expect(modelHits.every(hit => hit.hasKey)).toBe(true)
    expect(sessionJson).toContain('Synthetic loopback reply 1')
    const credStatus = await bobCtx.projectWorkspaces.getSessionCredentialStatus({
      workspaceId: bobWs.id,
      sessionId: localTurn.sessionId,
    })
    expect(credStatus?.personalCredentialTainted).toBe(false)

    // 5. Downloaded object with a restricted (`narrow`) audience:
    //    Upload narrow asset -> download via real Desktop `downloadCloudAssetToLocal` -> verify
    //    `sourceAudienceScope: 'narrow'` persisted durably across cold reopen & blocks audience escalation!
    const narrowContent = '# Restricted Narrow Brief\nStrictly narrow-audience coastal baseline.\n'
    const narrowBuf = Buffer.from(narrowContent, 'utf8')
    const narrowSha = sha256Hex(narrowBuf)
    await rawClient.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'vault/narrow-brief.md',
      mediaType: 'text/markdown',
      expectedByteLength: narrowBuf.length,
      expectedSha256: narrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'narrow',
      disclosure: { origin: 'local_authored', sourceAudienceScope: 'narrow' },
    }).then(async (up) => {
      await rawClient.uploadProjectAssetChunk(bob.deviceToken, {
        projectCode: 'proj-alpha',
        uploadId: up.uploadId,
        offset: 0,
        dataBase64: narrowBuf.toString('base64'),
      })
      await rawClient.commitProjectAssetUpload(bob.deviceToken, {
        projectCode: 'proj-alpha',
        uploadId: up.uploadId,
        expectedBaseDigest: null,
        operationId: 'op-int-narrow-seed',
      })
    })

    const downloadedNarrow = await bobCtx.desktopProjectWorkspace.downloadCloudAssetToLocal({
      projectCode: 'proj-alpha',
      relativePath: 'vault/narrow-brief.md',
      destinationDir: bobDownloadsDir,
    })
    expect(downloadedNarrow.digest).toBe(narrowSha)
    expect(downloadedNarrow.sourceAudienceScope).toBe('narrow')

    // Cold reopen of Desktop's `_meta/cloud-disclosure.sqlite` proves `sourceAudienceScope: 'narrow'` is durable!
    const reopenedStore = new ProjectWorkspaceSqliteStore(bobProjectsRoot)
    try {
      const persisted = reopenedStore.getDownloadedCloudAsset(await realpath(downloadedNarrow.localPath))
      expect(persisted?.sourceAudienceScope).toBe('narrow')
      expect(persisted?.downloadedDigest).toBe(narrowSha)
    } finally {
      reopenedStore.close()
    }

    // Uploading unmodified downloaded narrow object to `project_members` fails closed with AUDIENCE_ESCALATION_BLOCKED!
    await expect(bobCtx.desktopProjectWorkspace.uploadCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'reports/escalated-narrow.md',
      contentType: 'text/markdown',
      contentBase64: narrowBuf.toString('base64'),
      expectedBaseDigest: null,
      operationId: 'op-int-narrow-escalate',
      sourceLocalPath: downloadedNarrow.localPath,
      destinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ details: { code: 'AUDIENCE_ESCALATION_BLOCKED' } })

    // 6. Renewed publication of a locally changed downloaded artifact through Carol's REAL Desktop single inbox:
    const draftV1 = '# Coastal Plan Draft v1\nOriginal baseline text.\n'
    const draftV1Uploaded = await bobCtx.desktopProjectWorkspace.uploadCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'reports/plan-draft.md',
      contentType: 'text/markdown',
      contentBase64: Buffer.from(draftV1, 'utf8').toString('base64'),
      expectedBaseDigest: null,
      operationId: 'op-int-draft-v1',
      sourceWorkspaceId: bobWs.id,
    })
    const draftDownloaded = await bobCtx.desktopProjectWorkspace.downloadCloudAssetToLocal({
      projectCode: 'proj-alpha',
      relativePath: 'reports/plan-draft.md',
      destinationDir: bobDownloadsDir,
    })
    expect(draftDownloaded.sourceAudienceScope).toBe('project_members')

    // Locally edit the downloaded continuation file -> unreviewed upload MUST fail closed!
    const draftV2 = '# Coastal Plan Draft v2\nLocally revised continuation artifact.\n'
    const draftV2Buf = Buffer.from(draftV2, 'utf8')
    const draftV2Sha = sha256Hex(draftV2Buf)
    await writeFile(draftDownloaded.localPath, draftV2Buf)

    await expect(bobCtx.desktopProjectWorkspace.uploadCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'reports/plan-draft.md',
      contentType: 'text/markdown',
      contentBase64: draftV2Buf.toString('base64'),
      expectedBaseDigest: draftV1Uploaded.asset.currentDigest,
      operationId: 'op-int-draft-v2-unreviewed',
      sourceLocalPath: draftDownloaded.localPath,
      sourceWorkspaceId: bobWs.id,
      destinationAudienceScope: 'project_members',
    })).rejects.toMatchObject({ details: { code: 'RENEWED_PUBLICATION_REVIEW_REQUIRED' } })

    // Bob requests renewed disclosure review -> hidden from legacy v5 inbox, visible to Carol's real Desktop device!
    const reviewReq = await bobCtx.desktopProjectWorkspace.requestCloudDisclosureReview({
      projectCode: 'proj-alpha',
      boundDigest: draftV2Sha,
      destinationAudienceScope: 'project_members',
      sourcePath: 'reports/plan-draft.md',
      reason: 'Approve locally revised continuation draft',
    })
    expect(reviewReq.publicationId).toBeTruthy()
    const v5Hidden = await rawClient.listProjectPublications(carolDeviceToken, { projectCode: 'proj-alpha' })
    expect(v5Hidden.requests.some(r => r.publicationId === reviewReq.publicationId)).toBe(false)

    const carolInbox = await carolDesktopStore.listCloudProjectPublications({ projectCode: 'proj-alpha' })
    expect(carolInbox.some(r => r.publicationId === reviewReq.publicationId)).toBe(true)

    // Undesignated host admin Alice is rejected on Desktop manager broker preparation!
    await expect(aliceDesktopStore.prepareCloudProjectPublicationBroker({
      publicationId: reviewReq.publicationId!,
      action: 'approve',
    })).rejects.toThrow(/manager|NOT_DESIGNATED_MANAGER|HOST_ADMIN_NOT_MANAGER/i)

    // Designated manager Carol approves via real Desktop CloudPublishStore + single-use Ed25519 actionProof!
    const approvedDisclosure = await approveViaRealDesktopDevice(
      carolDesktopStore,
      reviewReq.publicationId!,
      'Approved renewed continuation draft',
    )
    expect(approvedDisclosure.record.state).toBe('sent')

    // Renewed upload of the changed artifact now succeeds and is indexed by genuine sidecar.py!
    const draftV2Uploaded = await bobCtx.desktopProjectWorkspace.uploadCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'reports/plan-draft.md',
      contentType: 'text/markdown',
      contentBase64: draftV2Buf.toString('base64'),
      expectedBaseDigest: draftV1Uploaded.asset.currentDigest,
      operationId: 'op-int-draft-v2-approved',
      sourceLocalPath: draftDownloaded.localPath,
      sourceWorkspaceId: bobWs.id,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
        renewedReviewApprovalId: reviewReq.approval.approvalId,
        renewedReviewBoundDigest: draftV2Sha,
      },
    })
    expect(draftV2Uploaded.idempotentReplay).toBe(false)
    expect(draftV2Uploaded.asset.currentDigest).toBe(draftV2Sha)
    expect(draftV2Uploaded.asset.kbRawRelPath).toBeTruthy()

    // Cross-project handoff preview -> submit -> Carol's real Desktop device approves -> Dave reads!
    const hPreview = await bobCtx.desktopProjectWorkspace.previewCloudHandoff({
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      summary: 'Deliver revised plan draft to proj-beta',
      deliverables: [{
        relativePath: 'reports/plan-draft.md',
        sha256: draftV2Sha,
        byteLength: draftV2Buf.length,
        mediaType: 'text/markdown',
        origin: 'project_vault',
      }],
      citations: [],
      sourceWorkspaceId: bobWs.id,
    })
    const hSubmitted = await bobCtx.desktopProjectWorkspace.submitCloudHandoff({
      handoffId: hPreview.handoffId,
      expectedHandoffDigest: hPreview.handoffDigest,
      expectedDestinationProjectCode: 'proj-beta',
      expectedDestinationAudienceScope: 'project_members',
    })
    const carolHandoffInbox = await carolDesktopStore.listCloudProjectPublications({
      projectCode: 'proj-alpha',
      state: 'pending_approval',
    })
    const linkedHandoffPub = carolHandoffInbox.find(r => r.taskId === `handoff:${hSubmitted.handoffId}`)
    expect(linkedHandoffPub).toBeDefined()
    const approvedHandoff = await approveViaRealDesktopDevice(
      carolDesktopStore,
      linkedHandoffPub!.publicationId,
      'Approved cross-project handoff',
    )
    expect(approvedHandoff.record.state).toBe('sent')
    const daveRead = await rawClient.readProjectHandoff(dave.deviceToken, hSubmitted.handoffId)
    expect(daveRead.exportDigest).toBe(hPreview.handoffDigest)

    // 7. Genuine local KB provider (`sidecar.py`) deletion & supersession WITH and WITHOUT identical content:
    const alphaDirs = await projectWorkspace.ensureProjectDirectories('proj-alpha')
    const pushKbMd = async (relativePath: string, text: string, baseDigest: string | null, opId: string) =>
      bobCtx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath,
        contentType: 'text/markdown',
        contentBase64: Buffer.from(text, 'utf8').toString('base64'),
        expectedBaseDigest: baseDigest,
        operationId: opId,
        sourceWorkspaceId: bobWs.id,
      })

    // 7a. Deletion WITHOUT identical-content sibling:
    const uniqDel = await pushKbMd('kb/unique-delete.md', '# Unique\nuniqdeltoken771 unique doc.\n', null, 'op-kb-uniq-del')
    expect(uniqDel.asset.kbRawRelPath).toBeTruthy()
    const beforeUniqDel = await bobCtx.desktopProjectWorkspace.retrieveCloudKb({
      projectCode: 'proj-alpha',
      query: 'uniqdeltoken771',
      layer: 'raw',
    })
    expect(beforeUniqDel.hits.length).toBeGreaterThanOrEqual(1)
    expect(new Set(beforeUniqDel.hits.map(h => h.path))).toEqual(new Set([uniqDel.asset.kbRawRelPath]))
    await bobCtx.desktopProjectWorkspace.removeCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'kb/unique-delete.md',
      reason: 'Remove unique KB doc',
    })
    const afterUniqDel = await bobCtx.desktopProjectWorkspace.retrieveCloudKb({
      projectCode: 'proj-alpha',
      query: 'uniqdeltoken771',
      layer: 'raw',
    })
    expect(afterUniqDel.hits).toHaveLength(0)

    // 7b. Deletion WITH identical-content sibling:
    const dupDelBody = '# Identical Delete\ndupdeltoken882 shared identical bytes.\n'
    await pushKbMd('kb/dup-delete-a.md', dupDelBody, null, 'op-kb-dup-del-a')
    const dupDelB = await pushKbMd('kb/dup-delete-b.md', dupDelBody, null, 'op-kb-dup-del-b')
    await bobCtx.desktopProjectWorkspace.removeCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'kb/dup-delete-a.md',
      reason: 'Remove duplicate copy A only',
    })
    const afterDupDel = await bobCtx.desktopProjectWorkspace.retrieveCloudKb({
      projectCode: 'proj-alpha',
      query: 'dupdeltoken882',
      layer: 'raw',
    })
    expect(afterDupDel.hits.length).toBeGreaterThanOrEqual(1)
    expect(new Set(afterDupDel.hits.map(h => h.path))).toEqual(new Set([dupDelB.asset.kbRawRelPath]))
    expect(afterDupDel.hits.every(h => h.sourceDigest === dupDelB.asset.currentDigest)).toBe(true)
    const readDupDelB = await bobCtx.desktopProjectWorkspace.readCloudKb({
      projectCode: 'proj-alpha',
      path: afterDupDel.hits[0]!.path,
    })
    expect(readDupDelB.text).toContain('dupdeltoken882')

    // 7c. Supersession WITHOUT identical-content sibling:
    const uniqSupV1 = await pushKbMd('kb/unique-supersede.md', '# Uniq Sup\nuniqsupv1token old version.\n', null, 'op-kb-uniq-sup-1')
    const uniqSupV2 = await pushKbMd(
      'kb/unique-supersede.md',
      '# Uniq Sup\nuniqsupv2token new version.\n',
      uniqSupV1.asset.currentDigest,
      'op-kb-uniq-sup-2',
    )
    expect(uniqSupV2.asset.kbRawRelPath).toBeTruthy()
    expect(uniqSupV2.asset.kbRawRelPath).not.toBe(uniqSupV1.asset.kbRawRelPath)
    const searchUniqSupV1 = await bobCtx.desktopProjectWorkspace.retrieveCloudKb({
      projectCode: 'proj-alpha',
      query: 'uniqsupv1token',
      layer: 'raw',
    })
    expect(searchUniqSupV1.hits).toHaveLength(0)
    const searchUniqSupV2 = await bobCtx.desktopProjectWorkspace.retrieveCloudKb({
      projectCode: 'proj-alpha',
      query: 'uniqsupv2token',
      layer: 'raw',
    })
    expect(searchUniqSupV2.hits.length).toBeGreaterThanOrEqual(1)
    expect(new Set(searchUniqSupV2.hits.map(h => h.path))).toEqual(new Set([uniqSupV2.asset.kbRawRelPath]))
    expect(searchUniqSupV2.hits.some(h => h.text.includes('uniqsupv2token'))).toBe(true)

    // 7d. Supersession WITH identical-content sibling:
    const dupSupV1Body = '# Dup Sup\ndupsupv1token identical v1 bytes.\n'
    const dupSupV1 = await pushKbMd('kb/dup-supersede.md', dupSupV1Body, null, 'op-kb-dup-sup-1')
    const dupSupCopy = await pushKbMd('kb/dup-supersede-copy.md', dupSupV1Body, null, 'op-kb-dup-sup-copy')
    const dupSupV2 = await pushKbMd(
      'kb/dup-supersede.md',
      '# Dup Sup\ndupsupv2token replaced bytes.\n',
      dupSupV1.asset.currentDigest,
      'op-kb-dup-sup-2',
    )
    expect(dupSupV2.asset.kbRawRelPath).toBeTruthy()
    expect(dupSupV2.asset.kbRawRelPath).not.toBe(dupSupV1.asset.kbRawRelPath)
    const searchDupSupV1 = await bobCtx.desktopProjectWorkspace.retrieveCloudKb({
      projectCode: 'proj-alpha',
      query: 'dupsupv1token',
      layer: 'raw',
    })
    expect(searchDupSupV1.hits.length).toBeGreaterThanOrEqual(1)
    expect(new Set(searchDupSupV1.hits.map(h => h.path))).toEqual(new Set([dupSupCopy.asset.kbRawRelPath]))
    expect(searchDupSupV1.hits.every(h => h.sourceDigest === dupSupCopy.asset.currentDigest)).toBe(true)
    const searchDupSupV2 = await bobCtx.desktopProjectWorkspace.retrieveCloudKb({
      projectCode: 'proj-alpha',
      query: 'dupsupv2token',
      layer: 'raw',
    })
    expect(searchDupSupV2.hits.length).toBeGreaterThanOrEqual(1)
    expect(new Set(searchDupSupV2.hits.map(h => h.path))).toEqual(new Set([dupSupV2.asset.kbRawRelPath]))
    expect(searchDupSupV2.hits.every(h => h.sourceDigest === dupSupV2.asset.currentDigest)).toBe(true)

    // Verify raw/ on disk contains zero leftover unlinked deleted or superseded raw files!
    const rawFilesOnDisk = (await readdir(join(alphaDirs.kbRoot, 'raw'))).sort()
    expect(rawFilesOnDisk.some(f => f.includes('unique-delete'))).toBe(false)
    expect(rawFilesOnDisk.some(f => f.includes('dup-delete-a'))).toBe(false)
    expect(rawFilesOnDisk.some(f => f.includes('dup-delete-b'))).toBe(true)
    expect(rawFilesOnDisk.some(f => f.includes('dup-supersede-copy'))).toBe(true)
  })
})
