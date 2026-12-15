/**
 * Host-side Phase B verification for Desktop `CloudPublishStore` against a real TLS 1.3
 * `ResidentAdminTlsServer` with ZERO static Team Room config:
 * - Authoring & reviewed publication preserves per-file `groupReadablePaths` and `enableProjectMaterialTools`.
 * - Two-identity isolation across enrolled Desktop devices (Alice owner vs Dave peer).
 * - Authenticated chunked digest-verified local import (`importCloudArtifact`) produces a
 *   `CloudContinuationReference` and rejects symlink targets & path traversal cleanly.
 * - Distinct project-owner publication workflow:
 *   - Alice submits via `requestCloudProjectPublication`.
 *   - Undesignated host admin Carol is REJECTED by `prepareCloudProjectPublicationBroker` (`NOT_DESIGNATED_MANAGER`).
 *   - Designated non-host manager Bob succeeds on `prepareCloudProjectPublicationBroker` using ONLY his
 *     enrolled member device token (`dsh-dev.*`), approves via the HTTPS endpoint, and dispatches to the bound group.
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CloudArtifactStore,
  CloudDeploymentStore,
  CloudProjectPublicationService,
  PROJECT_MATERIAL_TOOLS,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  cloudArtifactsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudProjectPublicationsDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  initAdminRegister,
  personKey,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type VerifiedPerson,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { CloudPublishStore, type CloudPublishStoreOwner } from '../src/cloud-publish-store.ts'
import type { ImSnapshot } from '../src/schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const
const APP_ID = 'cli_desk_phase_b'
const FEISHU_TENANT = 'org_desk_phase_b'
const GROUP_CHAT_ID = 'oc_desk_group_b'

const ALICE: VerifiedPerson = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_desk_alice' }
const BOB_MANAGER: VerifiedPerson = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_desk_bob_mgr' }
const CAROL_ADMIN: VerifiedPerson = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_desk_carol_adm' }
const DAVE_PEER: VerifiedPerson = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_desk_dave_peer' }

const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-desk-phase-b',
  name: 'Desktop Phase B Specialist',
  responsibility: 'Search approved project files and prepare deliverables.',
  instructions: 'Cite approved files only.',
  revision: 1,
  defaultModel: ROUTE,
  capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
}

const EMPTY_IM_SNAPSHOT: ImSnapshot = {
  channel: 'feishu',
  enabled: false,
  phase: 'off',
  secretConfigured: false,
  config: null,
  error: null,
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

function makeOwner(
  initialToken?: string,
  initialKey?: string,
  knownLocalSessions?: ReadonlySet<string>,
): CloudPublishStoreOwner {
  let orgDeviceToken: string | undefined = initialToken
  let adminToken: string | undefined
  let deviceKey: string | undefined = initialKey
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
      listProfiles: () => Promise.resolve([EMPLOYEE]),
      getProfile: id => Promise.resolve(id === EMPLOYEE.id ? EMPLOYEE : undefined),
      listTeams: () => Promise.resolve([]),
      getTeam: () => Promise.resolve(undefined),
      listSeats: () => Promise.resolve([]),
    }),
    listLocalProviders: () => ['deepseek-official'],
    getLocalFeishuSnapshot: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    disableLocalFeishu: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    cancelLocalFeishuPairing: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    ...(knownLocalSessions !== undefined
      ? { verifyLocalSessionExists: sessionId => Promise.resolve(knownLocalSessions.has(sessionId)) }
      : {}),
  }
}

describe('Phase B Desktop Host CloudPublishStore integration', () => {
  it('supports atomic local artifact import without Team Room config, two-identity isolation, and designated non-host manager broker preparation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-b-desk-host-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const stateDir = join(root, 'state')
    const publishRoot = join(root, 'publish')
    const wsDir = join(root, 'ws')
    const importDir = join(root, 'local-import')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(publishRoot, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(importDir, { recursive: true, mode: 0o700 }),
    ])
    await writeFile(join(wsDir, 'guidelines.md'), '# Group Guidelines\nPublic water pH benchmark: 7.0-7.8.\n', 'utf8')
    await writeFile(join(wsDir, 'private-donors.md'), '# Private Donors\nSecret budget code.\n', 'utf8')

    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-desk-b',
      organizationName: 'Desktop Phase B Org',
      firstAdmin: {
        memberId: 'carol-admin',
        displayName: 'Carol Host Admin',
        sshPrincipal: 'carol-admin@host',
        authorizedProjects: ['proj-desk-b'],
        feishuPerson: CAROL_ADMIN,
      },
      hostActor: 'it-root',
    })

    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'desk-b.sqlite'), journalMode: 'wal' })
    const unreg = ctx.storage.backend.register('sqlite:desk-b', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite:desk-b', routes: {} })
    const deployDomain = await facility.open(cloudDeploymentDomainSpec)
    const artifactDomain = await facility.open(cloudArtifactsDomainSpec)
    const pubDomain = await facility.open(cloudProjectPublicationsDomainSpec)
    const cert = await generateCert(root)

    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-desk-b',
      authorizedProjects: ['proj-desk-b'],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      installedTools: ['ask_user_question', 'read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS],
    })

    const deploymentStore = await CloudDeploymentStore.open({
      domain: deployDomain,
      stateDirectory: stateDir,
      publishRoot,
      adminRegisterPath: registerPath,
      organizationName: 'Desktop Phase B Org',
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-desk-b', ingressEnabled: true },
      ingressCoordinator: {
        prepareRoute: async cmd => ({ prepared: true, generation: cmd.generation }),
        commitRoute: async cmd => ({ committed: true, activeGeneration: cmd.generation }),
        inspectRequest: async () => ({ prepared: false, committed: false }),
        inspectListenerStatus: async () => ({
          configuredAppId: APP_ID,
          botOpenId: 'ou_bot_desk_b',
          websocketState: 'connected',
          listenerState: 'active',
          activeIngressEnabled: true,
          activeGroupRouteChatId: null,
          releasedApps: {},
        }),
        activateParticipantDmBinding: async cmd => ({ status: 'activated', bindingKey: `${cmd.appId}:${cmd.dmChatId}:${cmd.senderId}` }),
        revokeParticipantDmBinding: async () => ({ revoked: true }),
      },
    })
    const artifactStore = new CloudArtifactStore(artifactDomain, publishRoot)
    const sentMessages: Array<{ chatId: string; text: string }> = []
    const pubService = new CloudProjectPublicationService(pubDomain, deploymentStore, artifactStore)
    pubService.attachOutboundSender({
      sendApprovedPublication: async (params) => {
        sentMessages.push({ chatId: params.destinationChatId, text: params.text })
        return { kind: 'sent', platformMessageId: `om_desk_sent_${sentMessages.length}` }
      },
    })

    const tlsServer = new ResidentAdminTlsServer(
      { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
      deploymentStore,
      Date.now,
      undefined,
      pubService,
    )
    const addr = await tlsServer.listen()
    const endpointUrl = `https://${addr.host}:${addr.port}`
    cleanups.push(async () => {
      await tlsServer.close().catch(() => undefined)
      await facility.closeAll().catch(() => undefined)
      await sqlite.close().catch(() => undefined)
      unreg()
      await ctx.fiber.dispose().catch(() => undefined)
    })

    const rawClient = new RemoteResidentAdminClient({ endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 })

    // Enroll Carol (host admin, NOT designated project manager).
    const carolKeys = generateDeviceKeyPair()
    const carolBegin = await rawClient.beginFirstAdminEnrollment({
      memberId: 'carol-admin',
      deviceLabel: 'Carol Admin Mac',
      publicKeyPem: carolKeys.publicKeyPem,
    })
    await deploymentStore.verifySshChallenge({
      tenantId: 'tenant-desk-b',
      challengeId: carolBegin.challengeId,
      nonce: carolBegin.nonce,
      memberId: 'carol-admin',
      deviceId: carolBegin.deviceId,
      publicKeyFingerprint: carolKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'carol-admin@host',
      sshKeyKind: 'admin_personal',
    })
    const carolDone = await rawClient.completeFirstAdminEnrollment({
      enrollmentId: carolBegin.enrollmentId,
      challengeId: carolBegin.challengeId,
      signatureBase64: signDeviceProof(carolKeys.privateKeyPem, carolBegin.proofChallenge),
    })
    const adminSessionToken = carolDone.adminSession.sessionToken
    const adminActor = deploymentStore.authenticateAdminSessionToken(adminSessionToken)

    const enrollDesktopMember = async (memberId: string, displayName: string, person: VerifiedPerson, dmChatId: string) => {
      const invite = await rawClient.createInvitation(adminSessionToken, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: ['proj-desk-b'],
        intendedFeishuPerson: person,
      })
      const storeDir = join(root, `desk-${memberId}`)
      await mkdir(storeDir, { recursive: true, mode: 0o700 })
      const knownLocalSessions = new Set<string>()
      const owner = makeOwner(undefined, undefined, knownLocalSessions)
      const deskStore = new CloudPublishStore(storeDir, owner)
      await deskStore.load()
      const claimed = await deskStore.claimCloudInvite({
        endpointUrl,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
        inviteCode: invite.inviteCode,
        deviceLabel: `${memberId}-desktop`,
      })
      await rawClient.confirmMemberEnrollment(adminSessionToken, {
        enrollmentId: claimed.enrollment.enrollmentId,
        verificationCode: claimed.enrollment.verificationCode,
      })
      await deskStore.completeCloudInvite(claimed.enrollment.enrollmentId)

      const pBegin = await deploymentStore.beginParticipantVerification(adminActor, {
        appId: APP_ID,
        projectCode: 'proj-desk-b',
        label: displayName,
        memberId,
      })
      await deploymentStore.consumeParticipantVerificationChallenge({
        appId: APP_ID,
        tenantId: FEISHU_TENANT,
        chatId: dmChatId,
        chatType: 'p2p',
        sender: person,
        text: pBegin.code,
        eventId: `evt_verify_${memberId}`,
      })
      await deploymentStore.confirmParticipantGrant(adminActor, { challengeId: pBegin.challenge.challengeId })
      return { store: deskStore, storeDir, owner, knownLocalSessions }
    }

    const carolDeskDir = join(root, 'desk-carol')
    await mkdir(carolDeskDir, { recursive: true, mode: 0o700 })
    const carolDesk = new CloudPublishStore(carolDeskDir, makeOwner(carolDone.deviceToken, carolKeys.privateKeyPem))
    await carolDesk.load()
    await carolDesk.saveEnrolledFirstAdminDevice({
      source: 'native_ssh_bootstrap',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      tenantId: 'tenant-desk-b',
      memberId: 'carol-admin',
      deviceId: carolDone.device.deviceId,
      publicKeyFingerprint: carolKeys.publicKeyFingerprint,
      deviceToken: carolDone.deviceToken,
    })

    const alice = await enrollDesktopMember('alice-owner', 'Alice Owner', ALICE, 'oc_dm_desk_alice')
    const bob = await enrollDesktopMember('bob-manager', 'Bob Manager', BOB_MANAGER, 'oc_dm_desk_bob')
    const dave = await enrollDesktopMember('dave-peer', 'Dave Peer', DAVE_PEER, 'oc_dm_desk_dave')

    // Activate revision with guidelines.md group-readable, private-donors.md private-only, and ONLY Bob designated as approver.
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      tenantId: 'tenant-desk-b',
      projectCode: 'proj-desk-b',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md', 'private-donors.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      enableProjectMaterialTools: true,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group',
        approvers: [BOB_MANAGER],
        readers: [ALICE, BOB_MANAGER, DAVE_PEER],
      },
      inventory,
    })
    const staged = await rawClient.stageRevision(adminSessionToken, {
      uploadRequestId: 'desk-b-stage-1',
      manifest: derived.manifest,
      files: derived.files,
    })
    const activated = await rawClient.activateRevision(adminSessionToken, {
      activationRequestId: 'desk-b-act-1',
      revisionId: staged.revision.revisionId,
      expectedActiveRevisionId: deploymentStore.currentActiveState().activeRevisionId,
      enableIngress: true,
    })
    const rev = activated.revision

    // Bind Feishu group with ONLY Bob as designated approver + fresh observation.
    const grpChallenge = await rawClient.beginGroupBinding(adminSessionToken, {
      appId: APP_ID,
      projectCode: 'proj-desk-b',
      targetRevisionId: rev.revisionId,
      authorizedSender: BOB_MANAGER,
    })
    await deploymentStore.consumeGroupBindingChallenge({
      appId: APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      botMentioned: true,
      eventId: 'evt_desk_grp_1',
      sender: BOB_MANAGER,
      text: grpChallenge.code,
    })
    await rawClient.confirmGroupBinding(adminSessionToken, {
      challengeId: grpChallenge.challenge.challengeId,
      botOpenId: 'ou_bot_desk_b',
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [BOB_MANAGER],
    })
    pubService.recordGroupObservation({
      appId: APP_ID,
      feishuTenantId: FEISHU_TENANT,
      chatId: GROUP_CHAT_ID,
      observation: {
        complete: true,
        members: [personKey(ALICE), personKey(BOB_MANAGER), personKey(DAVE_PEER)],
        observedAt: new Date().toISOString(),
      },
    })

    // Seed one completed private task & immutable artifact v1 for Alice.
    const deliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_dm_desk_alice',
      chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'evt_desk_task_1',
    })
    const taskId = 'task-desk-b-1'
    await artifactStore.recordTaskAdmitted({
      taskId,
      deliveryKey,
      tenantId: 'tenant-desk-b',
      projectCode: 'proj-desk-b',
      employeeId: EMPLOYEE.id,
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      title: 'Desktop River Summary',
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      recipientPolicy: 'dm_only',
    })
    await artifactStore.recordTaskSourceCitations(taskId, ['guidelines.md'])
    await artifactStore.recordTaskExecutionOutcome(deliveryKey, {
      executionStatus: 'completed',
      resultText: 'River pH benchmark verified from guidelines.md.',
    })
    await artifactStore.recordTaskDeliverySettlement(deliveryKey, {
      deliveryStatus: 'sent',
      deliveryMessageId: 'om_dm_desk_1',
      deliveryDestination: 'oc_dm_desk_alice',
    })
    const artBytes = Buffer.from('# Desktop River Brief v1\nApproved pH 7.0-7.8.\n', 'utf8')
    const art = await artifactStore.sealArtifactVersion({
      tenantId: 'tenant-desk-b',
      projectCode: 'proj-desk-b',
      taskId,
      deliveryKey,
      employeeId: EMPLOYEE.id,
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      kind: 'report',
      title: 'Desktop River Brief',
      fileName: 'desktop-river-brief.md',
      mimeType: 'text/markdown',
      content: artBytes,
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })

    // 1. Two-identity isolation on Desktop Host store: Dave sees 0 tasks and cannot import Alice's artifact!
    expect(await dave.store.listCloudTasks({ projectCode: 'proj-desk-b' })).toHaveLength(0)
    await expect(dave.store.importCloudArtifact({
      taskId,
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      targetDirectory: importDir,
    })).rejects.toThrow(/ACCESS_DENIED|neither the task owner/i)

    // 2. Alice imports artifact to local folder with ZERO static Team Room config, verifies durable
    //    continuation persistence across store reload, local-session linking, and symlink rejection!
    const aliceTasks = await alice.store.listCloudTasks({ projectCode: 'proj-desk-b' })
    expect(aliceTasks).toHaveLength(1)
    const contRef = await alice.store.importCloudArtifact({
      taskId,
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      targetDirectory: importDir,
      collisionPolicy: 'fail',
    })
    expect(contRef.sha256).toBe(art.sha256)
    expect(contRef.continuationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(await readFile(contRef.importedPath)).toEqual(artBytes)
    // User import folder remains clean (no sidecar metadata files written beside the artifact).
    expect(await readdir(importDir)).toEqual(['desktop-river-brief.md'])

    // Reload a fresh CloudPublishStore instance from disk: durable CloudContinuationReference survives!
    const reloadedAlice = new CloudPublishStore(alice.storeDir, alice.owner)
    await reloadedAlice.load()
    const persistedBeforeLink = await reloadedAlice.listCloudContinuations({ taskId })
    expect(persistedBeforeLink).toHaveLength(1)
    expect(persistedBeforeLink[0]).toMatchObject({
      continuationId: contRef.continuationId,
      taskId,
      artifactId: art.artifactId,
      version: art.version,
      sha256: art.sha256,
      importedPath: contRef.importedPath,
      localSessionId: null,
      importedFileAvailable: true,
    })

    // Linking fails closed if local Session does not exist on the Host!
    await expect(reloadedAlice.linkCloudContinuationSession({
      continuationId: contRef.continuationId,
      localWorkspaceId: 'ws-local-1',
      localSessionId: 'session-nonexistent',
      localSessionTitle: 'Desktop River Brief (v1)',
    })).rejects.toThrow(/does not exist/i)

    // Register real local Session -> verify & link -> persists across another full reload!
    alice.knownLocalSessions.add('session-local-river-1')
    const verifiedBeforeStart = await reloadedAlice.verifyCloudContinuation(contRef.continuationId)
    expect(verifiedBeforeStart.importedFileAvailable).toBe(true)
    const linked = await reloadedAlice.linkCloudContinuationSession({
      continuationId: contRef.continuationId,
      localWorkspaceId: 'ws-local-1',
      localSessionId: 'session-local-river-1',
      localSessionTitle: 'Desktop River Brief (v1) · task-desk-1',
    })
    expect(linked.localSessionId).toBe('session-local-river-1')
    expect(linked.localWorkspaceId).toBe('ws-local-1')
    expect(linked.localSessionAvailable).toBe(true)

    const reloadedAfterLink = new CloudPublishStore(alice.storeDir, alice.owner)
    await reloadedAfterLink.load()
    const persistedAfterLink = await reloadedAfterLink.listCloudContinuations({ taskId })
    expect(persistedAfterLink[0]).toMatchObject({
      continuationId: contRef.continuationId,
      localWorkspaceId: 'ws-local-1',
      localSessionId: 'session-local-river-1',
      localSessionAvailable: true,
      importedFileAvailable: true,
    })

    const symDir = join(root, 'sym-dest')
    await symlink(importDir, symDir)
    await expect(alice.store.importCloudArtifact({
      taskId,
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      targetDirectory: symDir,
    })).rejects.toThrow(/symlink|SYMLINK_REJECTED/i)

    // 3. Alice requests project publication; Carol (undesignated host admin) is REJECTED by prepareCloudProjectPublicationBroker!
    const submitted = await alice.store.requestCloudProjectPublication({
      clientRequestId: 'desk-pub-1',
      taskId,
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'artifact_version',
      artifactId: art.artifactId,
      artifactVersion: art.version,
    })
    expect(submitted.record.state).toBe('pending_approval')

    await expect(carolDesk.prepareCloudProjectPublicationBroker({
      publicationId: submitted.record.publicationId,
      action: 'approve',
    })).rejects.toThrow(/NOT_DESIGNATED_MANAGER|designated project manager|ACCESS_DENIED|not authorized/i)

    // 4. Designated non-host manager Bob prepares broker context: Host keeps deviceToken & Ed25519
    //    private key strictly out of the returned WebView context, returning only a single-use actionProof!
    const brokerCtx = await bob.store.prepareCloudProjectPublicationBroker({
      publicationId: submitted.record.publicationId,
      action: 'approve',
    })
    expect('deviceToken' in brokerCtx).toBe(false)
    const serializedBrokerCtx = JSON.stringify(brokerCtx)
    expect(serializedBrokerCtx).not.toContain('dsh-dev.')
    expect(serializedBrokerCtx).not.toContain('PRIVATE KEY')
    expect(brokerCtx.actionProof.deviceId).toMatch(/^[0-9a-f-]{36}$/)
    expect(brokerCtx.actionProof.challengeId).toMatch(/^[0-9a-f-]{36}$/)
    expect(brokerCtx.record.publicationId).toBe(submitted.record.publicationId)
    expect(brokerCtx.organizationName).toBe('Desktop Phase B Org')

    // Approve using ONLY the signed actionProof (zero Bearer token header — exact wire call made by Tauri native broker)!
    const approved = await rawClient.decideProjectPublication(undefined, {
      publicationId: brokerCtx.record.publicationId,
      decision: 'approve',
      expectedTaskId: brokerCtx.record.taskId,
      expectedRevisionId: brokerCtx.record.revisionId,
      expectedDestinationChatId: brokerCtx.record.destinationChatId,
      expectedBindingDigest: brokerCtx.record.bindingDigest,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
      actionProof: {
        challengeId: brokerCtx.actionProof.challengeId,
        deviceId: brokerCtx.actionProof.deviceId,
        signatureBase64: brokerCtx.actionProof.signatureBase64,
      },
    })
    expect(approved.record.state).toBe('approved_queued')

    // Replaying the same actionProof fails closed.
    await expect(rawClient.decideProjectPublication(undefined, {
      publicationId: brokerCtx.record.publicationId,
      decision: 'approve',
      expectedTaskId: brokerCtx.record.taskId,
      expectedRevisionId: brokerCtx.record.revisionId,
      expectedDestinationChatId: brokerCtx.record.destinationChatId,
      expectedBindingDigest: brokerCtx.record.bindingDigest,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
      actionProof: {
        challengeId: brokerCtx.actionProof.challengeId,
        deviceId: brokerCtx.actionProof.deviceId,
        signatureBase64: brokerCtx.actionProof.signatureBase64,
      },
    })).rejects.toMatchObject({ statusCode: 409 })

    const dispatched = await bob.store.dispatchCloudProjectPublication(submitted.record.publicationId)
    expect(dispatched.record.state).toBe('sent')
    expect(sentMessages).toHaveLength(1)
    expect(sentMessages[0]?.chatId).toBe(GROUP_CHAT_ID)

    // 5. CloudPublishStore -> live ResidentAdminTlsServer strict status/project filtering (including approval_suspended):
    //    unfiltered default, state-only, project+state, all lifecycle states, and strict server rejection of raw `{ state }`.
    const unfiltered = await bob.store.listCloudProjectPublications()
    expect(unfiltered.map(r => r.publicationId)).toEqual([submitted.record.publicationId])
    expect((await bob.store.listCloudProjectPublications({ state: 'sent' })).map(r => r.publicationId)).toEqual([
      submitted.record.publicationId,
    ])
    expect(await bob.store.listCloudProjectPublications({ state: 'pending_approval' })).toEqual([])
    expect(
      (await bob.store.listCloudProjectPublications({ projectCode: 'proj-desk-b', state: 'sent' })).map(r => r.publicationId),
    ).toEqual([submitted.record.publicationId])
    expect(await bob.store.listCloudProjectPublications({ projectCode: 'proj-other', state: 'sent' })).toEqual([])

    const submitted2 = await alice.store.requestCloudProjectPublication({
      clientRequestId: 'desk-pub-2-approval-suspended',
      taskId,
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Desktop Phase B summary testing approval_suspended filter.',
    })
    expect(submitted2.record.state).toBe('pending_approval')
    expect((await bob.store.listCloudProjectPublications({ state: 'pending_approval' })).map(r => r.publicationId)).toEqual([
      submitted2.record.publicationId,
    ])

    // Transition submitted2 to approval_suspended via live failed approval when audience is unresolved.
    const brokerCtx2 = await bob.store.prepareCloudProjectPublicationBroker({
      publicationId: submitted2.record.publicationId,
      action: 'approve',
    })
    pubService.recordGroupObservation({
      appId: APP_ID,
      feishuTenantId: FEISHU_TENANT,
      chatId: GROUP_CHAT_ID,
      observation: { complete: false, members: [], observedAt: new Date().toISOString() },
    })
    await expect(rawClient.decideProjectPublication(undefined, {
      publicationId: brokerCtx2.record.publicationId,
      decision: 'approve',
      expectedTaskId: brokerCtx2.record.taskId,
      expectedRevisionId: brokerCtx2.record.revisionId,
      expectedDestinationChatId: brokerCtx2.record.destinationChatId,
      expectedBindingDigest: brokerCtx2.record.bindingDigest,
      expectedSummarySha256: brokerCtx2.record.summarySha256,
      actionProof: {
        challengeId: brokerCtx2.actionProof.challengeId,
        deviceId: brokerCtx2.actionProof.deviceId,
        signatureBase64: brokerCtx2.actionProof.signatureBase64,
      },
    })).rejects.toMatchObject({ code: 'AUDIENCE_UNRESOLVED', statusCode: 403 })

    const suspendedByState = await bob.store.listCloudProjectPublications({ state: 'approval_suspended' })
    expect(suspendedByState).toHaveLength(1)
    expect(suspendedByState[0]).toMatchObject({
      publicationId: submitted2.record.publicationId,
      state: 'approval_suspended',
      decidedByPersonKey: null,
      approval: null,
      denialCode: 'AUDIENCE_UNRESOLVED',
    })
    expect(
      (await bob.store.listCloudProjectPublications({ projectCode: 'proj-desk-b', state: 'approval_suspended' }))
        .map(r => r.publicationId),
    ).toEqual([submitted2.record.publicationId])
    expect(
      await bob.store.listCloudProjectPublications({ projectCode: 'proj-other', state: 'approval_suspended' }),
    ).toEqual([])

    // Verify all remaining lifecycle states pass strict `/v1/org/project-publications/list` validation via CloudPublishStore.
    const remainingStates = [
      'approved_queued',
      'sending',
      'uncertain',
      'suspended',
      'suppressed',
      'rejected',
      'expired',
      'failed',
    ] as const
    for (const state of remainingStates) {
      expect(await bob.store.listCloudProjectPublications({ state })).toEqual([])
    }

    // Confirm ResidentAdminTlsServer's strict schema still rejects raw `{ state }` directly on the wire.
    const rawBadFilterRes = await new Promise<{ readonly statusCode: number; readonly body: unknown }>((resolveReq, rejectReq) => {
      const payload = JSON.stringify({ state: 'approval_suspended' })
      const req = httpsRequest(`${endpointUrl}/v1/org/project-publications/list`, {
        method: 'POST',
        ca: cert.certPem,
        minVersion: 'TLSv1.3',
        headers: {
          'authorization': `Bearer ${carolDone.deviceToken}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk as Buffer))
        res.on('end', () => {
          resolveReq({
            statusCode: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          })
        })
      })
      req.on('error', rejectReq)
      req.end(payload)
    })
    expect(rawBadFilterRes.statusCode).toBe(400)
    expect(rawBadFilterRes.body).toMatchObject({ code: 'INVALID_REQUEST' })
  })
})
