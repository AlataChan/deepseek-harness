/**
 * Standalone Host-side fixture process for Desktop Phase B full-stack inbox regressions.
 *
 * Boots a real SQLite `CloudProjectPublicationService`, real loopback TLS 1.3 `ResidentAdminTlsServer`,
 * and real `CloudPublishStore` instances (two enrolled manager devices + one private owner) on ephemeral
 * loopback ports, serving JSON RPC over `127.0.0.1` so the Client-face React test can exercise the
 * real Host + TLS stack without crossing the Host/Client compiler boundary.
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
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
  generateDeviceKeyPair,
  initAdminRegister,
  personKey,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type VerifiedPerson,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { CloudPublishStore, type CloudPublishStoreOwner } from '../../src/cloud-publish-store.ts'
import type { CloudOrgConnectionSummary } from '../../src/cloud-publish-schema.ts'
import type { ImSnapshot } from '../../src/schema.ts'

const APP_ID = 'cli_desk_fs'
const FEISHU_TENANT = 'org_desk_fs'
const GROUP_CHAT_ID = 'oc_group_desk_fs'
const PROJECT = 'proj-desk-fs'
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

const CAROL_ADMIN: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_carol_fs',
}
const ALICE: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_alice_fs',
}
const BOB_MANAGER: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_bob_fs',
}
const DAVE_PEER: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_dave_fs',
}

const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-desk-fs',
  name: 'Desktop Fullstack Assistant',
  responsibility: 'Prepare approved deliverables.',
  instructions: 'Cite guidelines.md.',
  revision: 1,
}

const EMPTY_IM_SNAPSHOT: ImSnapshot = {
  channel: 'feishu',
  enabled: false,
  phase: 'off',
  secretConfigured: false,
  config: null,
  error: null,
}

const publicationStateSchema = z.enum([
  'pending_approval',
  'approval_suspended',
  'approved_queued',
  'sending',
  'sent',
  'uncertain',
  'suspended',
  'suppressed',
  'rejected',
  'expired',
  'failed',
])

const prepareBrokerInputSchema = z.object({
  publicationId: z.string(),
  action: z.enum(['approve', 'reject', 'reconcile']),
  reconcileOutcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']).optional(),
  platformMessageId: z.string().optional(),
})

const listFilterSchema = z.object({
  projectCode: z.string().optional(),
  state: publicationStateSchema.optional(),
})

const rpcSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('callApi'),
    method: z.string(),
    args: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({
    op: z.literal('listPublications'),
    filter: listFilterSchema.optional(),
  }),
  z.object({ op: z.literal('getPublication'), publicationId: z.string() }),
  z.object({ op: z.literal('dispatchPublication'), publicationId: z.string() }),
  z.object({
    op: z.literal('prepareBroker'),
    input: prepareBrokerInputSchema,
  }),
  z.object({
    op: z.literal('brokerPost'),
    endpointUrl: z.string(),
    path: z.string(),
    body: z.record(z.string(), z.unknown()),
  }),
  z.object({ op: z.literal('createPending'), clientRequestId: z.string(), summaryText: z.string() }),
  z.object({ op: z.literal('createUncertain'), clientRequestId: z.string(), summaryText: z.string() }),
  z.object({ op: z.literal('advanceClock'), deltaMs: z.number().int() }),
  z.object({ op: z.literal('settleConcurrently'), publicationId: z.string(), reason: z.string() }),
  z.object({ op: z.literal('setAudienceComplete'), complete: z.boolean() }),
  z.object({ op: z.literal('sentCount') }),
  z.object({ op: z.literal('shutdown') }),
])

async function generateCert(dir: string) {
  const keyPath = join(dir, 'server.key')
  const certPath = join(dir, 'server.crt')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

function makeOwner(): CloudPublishStoreOwner {
  let orgDeviceToken: string | undefined
  let adminToken: string | undefined
  let deviceKey: string | undefined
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
  }
}

function postPinnedTls(
  endpointUrl: string,
  path: string,
  caCertPem: string,
  body: Record<string, unknown>,
): Promise<{ readonly statusCode: number; readonly body: unknown }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = JSON.stringify(body)
    const req = httpsRequest(`${endpointUrl}${path}`, {
      method: 'POST',
      ca: caCertPem,
      minVersion: 'TLSv1.3',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk as Buffer))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = raw
        try {
          parsed = JSON.parse(raw)
        } catch (_parseError) {
          // Preserve raw response body when the server returns non-JSON text.
        }
        resolveReq({ statusCode: res.statusCode ?? 0, body: parsed })
      })
    })
    req.on('error', rejectReq)
    req.end(payload)
  })
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('error', rejectBody)
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (err) {
        rejectBody(err instanceof Error ? err : new Error(String(err)))
      }
    })
  })
}

function serializeError(error: unknown): {
  readonly name: string
  readonly message: string
  readonly code?: string
  readonly details?: unknown
} {
  if (error instanceof RemoteError) {
    return {
      name: error.name,
      message: error.message,
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    }
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message }
  }
  return { name: 'Error', message: String(error) }
}

async function main(): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desk-fs-inbox-')))
  const stateDir = join(root, 'state')
  const publishRoot = join(root, 'publish')
  const wsDir = join(root, 'workspace')
  await Promise.all([
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(publishRoot, { recursive: true, mode: 0o700 }),
    mkdir(wsDir, { recursive: true, mode: 0o700 }),
  ])
  await writeFile(join(wsDir, 'guidelines.md'), '# Guidelines\nSafe pH 7.0-7.8.\n', 'utf8')

  let nowMs = Date.parse('2026-12-14T10:00:00.000Z')
  const nowDate = () => new Date(nowMs)

  const registerPath = join(stateDir, 'admin-register.json')
  await initAdminRegister({
    registerPath,
    tenantId: 'tenant-desk-fs',
    organizationName: 'Desktop Fullstack Org',
    firstAdmin: {
      memberId: 'carol-admin',
      displayName: 'Carol Admin',
      sshPrincipal: 'carol-admin@host',
      authorizedProjects: [PROJECT],
      feishuPerson: CAROL_ADMIN,
    },
    hostActor: 'it-root',
  })

  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'desk-fs.sqlite'), journalMode: 'wal' })
  const unreg = ctx.storage.backend.register('sqlite:desk-fs', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:desk-fs', routes: {} })
  const deployDomain = await facility.open(cloudDeploymentDomainSpec)
  const artifactDomain = await facility.open(cloudArtifactsDomainSpec)
  const pubDomain = await facility.open(cloudProjectPublicationsDomainSpec)
  const cert = await generateCert(root)

  const inventory = createLinuxCapabilityInventory({
    tenantId: 'tenant-desk-fs',
    authorizedProjects: [PROJECT],
    availableModelRoutes: [ROUTE],
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    installedTools: ['ask_user_question', 'read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS],
  })
  const deploymentStore = await CloudDeploymentStore.open({
    domain: deployDomain,
    stateDirectory: stateDir,
    publishRoot,
    adminRegisterPath: registerPath,
    organizationName: 'Desktop Fullstack Org',
    getInventory: () => inventory,
    initialSeed: { projectCode: PROJECT, ingressEnabled: true },
    now: () => nowMs,
    ingressCoordinator: {
      prepareRoute: async cmd => ({ prepared: true, generation: cmd.generation }),
      commitRoute: async cmd => ({ committed: true, activeGeneration: cmd.generation }),
      inspectRequest: async () => ({ prepared: false, committed: false }),
      inspectListenerStatus: async () => ({
        configuredAppId: APP_ID,
        botOpenId: 'ou_bot_fs',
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
  const artifactStore = new CloudArtifactStore(artifactDomain, publishRoot, { now: nowDate })
  const sentMessages: Array<{ readonly chatId: string; readonly text: string }> = []
  let nextSendMode: 'sent' | 'uncertain' = 'sent'
  const pubService = new CloudProjectPublicationService(pubDomain, deploymentStore, artifactStore, undefined, {
    now: nowDate,
    approvalTtlMs: 60_000,
  })
  pubService.attachOutboundSender({
    sendApprovedPublication: async (params) => {
      if (nextSendMode === 'uncertain') {
        nextSendMode = 'sent'
        return { kind: 'uncertain', error: 'Simulated timeout during group dispatch' }
      }
      sentMessages.push({ chatId: params.destinationChatId, text: params.text })
      return { kind: 'sent', platformMessageId: `om_fs_sent_${sentMessages.length}` }
    },
  })
  let liveGroupComplete = true
  pubService.attachAudienceRefresher({
    refreshGroupObservation: async () => ({
      complete: liveGroupComplete,
      members: liveGroupComplete ? [ALICE, BOB_MANAGER, DAVE_PEER].map(personKey) : [],
      observedAt: nowDate().toISOString(),
    }),
  })

  const tlsServer = new ResidentAdminTlsServer(
    { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
    deploymentStore,
    () => nowMs,
    undefined,
    pubService,
  )
  const addr = await tlsServer.listen()
  const endpointUrl = `https://${addr.host}:${addr.port}`

  const rawClient = new RemoteResidentAdminClient({ endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 })
  const carolKeys = generateDeviceKeyPair()
  const carolBegin = await rawClient.beginFirstAdminEnrollment({
    memberId: 'carol-admin',
    deviceLabel: 'Carol Admin Mac',
    publicKeyPem: carolKeys.publicKeyPem,
  })
  await deploymentStore.verifySshChallenge({
    tenantId: 'tenant-desk-fs',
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

  const enrollDesktopDevice = async (
    memberId: string,
    displayName: string,
    person: VerifiedPerson,
    dmChatId: string,
    deviceLabel: string,
    grantParticipant: boolean,
  ) => {
    const invite = await rawClient.createInvitation(adminSessionToken, {
      intendedMemberId: memberId,
      intendedDisplayName: displayName,
      authorizedProjects: [PROJECT],
      intendedFeishuPerson: person,
    })
    const storeDir = join(root, `desk-${deviceLabel}`)
    await mkdir(storeDir, { recursive: true, mode: 0o700 })
    const store = new CloudPublishStore(storeDir, makeOwner())
    await store.load()
    const claimed = await store.claimCloudInvite({
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      inviteCode: invite.inviteCode,
      deviceLabel,
    })
    await rawClient.confirmMemberEnrollment(adminSessionToken, {
      enrollmentId: claimed.enrollment.enrollmentId,
      verificationCode: claimed.enrollment.verificationCode,
    })
    await store.completeCloudInvite(claimed.enrollment.enrollmentId)
    if (grantParticipant) {
      const pBegin = await deploymentStore.beginParticipantVerification(adminActor, {
        appId: APP_ID, projectCode: PROJECT, label: displayName, memberId,
      })
      await deploymentStore.consumeParticipantVerificationChallenge({
        appId: APP_ID, tenantId: FEISHU_TENANT, chatId: dmChatId, chatType: 'p2p',
        sender: person, text: pBegin.code, eventId: `evt_dm_${memberId}`,
      })
      await deploymentStore.confirmParticipantGrant(adminActor, { challengeId: pBegin.challenge.challengeId })
    }
    return store
  }

  const aliceStore = await enrollDesktopDevice('alice-owner', 'Alice Owner', ALICE, 'oc_dm_alice', 'alice-1', true)
  const bobStore1 = await enrollDesktopDevice('bob-manager', 'Bob Manager', BOB_MANAGER, 'oc_dm_bob', 'bob-1', true)
  const bobStore2 = await enrollDesktopDevice('bob-manager', 'Bob Manager', BOB_MANAGER, 'oc_dm_bob', 'bob-2', false)
  await enrollDesktopDevice('dave-peer', 'Dave Peer', DAVE_PEER, 'oc_dm_dave', 'dave-1', true)
  const unconfiguredDir = join(root, 'desk-unconfigured')
  await mkdir(unconfiguredDir, { recursive: true, mode: 0o700 })
  const unconfiguredStore = new CloudPublishStore(unconfiguredDir, makeOwner())
  await unconfiguredStore.load()

  const derived = await deriveCloudReleaseFromLocalAuthoring({
    source: { kind: 'employee', profile: EMPLOYEE },
    tenantId: 'tenant-desk-fs',
    projectCode: PROJECT,
    workspaceDir: wsDir,
    selectedRelativePaths: ['guidelines.md'],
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
    uploadRequestId: 'fs-stage-1',
    manifest: derived.manifest,
    files: derived.files,
  })
  const activated = await rawClient.activateRevision(adminSessionToken, {
    activationRequestId: 'fs-act-1',
    revisionId: staged.revision.revisionId,
    expectedActiveRevisionId: deploymentStore.currentActiveState().activeRevisionId,
    enableIngress: true,
  })
  const rev = activated.revision

  const grpBegin = await rawClient.beginGroupBinding(adminSessionToken, {
    appId: APP_ID, projectCode: PROJECT, targetRevisionId: rev.revisionId, authorizedSender: BOB_MANAGER,
  })
  await deploymentStore.consumeGroupBindingChallenge({
    appId: APP_ID, tenantId: FEISHU_TENANT, chatId: GROUP_CHAT_ID, chatType: 'group',
    botMentioned: true, eventId: 'evt_grp_fs', sender: BOB_MANAGER, text: grpBegin.code,
  })
  await rawClient.confirmGroupBinding(adminSessionToken, {
    challengeId: grpBegin.challenge.challengeId,
    botOpenId: 'ou_bot_fs',
    recipientPolicy: 'approved_snapshot_to_group',
    groupReadable: true,
    approvers: [BOB_MANAGER],
  })

  const taskId = 'task-fs-1'
  const dk = 'dk-fs-1'
  await artifactStore.recordTaskAdmitted({
    taskId, deliveryKey: dk, tenantId: 'tenant-desk-fs', projectCode: PROJECT, employeeId: EMPLOYEE.id,
    revisionId: rev.revisionId, generation: rev.generation, snapshotVersion: rev.snapshotVersion!,
    title: 'Private Task FS', ownerPersonKey: personKey(ALICE), ownerMemberId: 'alice-owner',
    originAudience: 'private', boundGroupChatId: null, recipientPolicy: 'dm_only',
  })
  await artifactStore.recordTaskSourceCitations(taskId, ['guidelines.md'])
  await artifactStore.recordTaskExecutionOutcome(dk, { executionStatus: 'completed', resultText: 'Private result.' })
  await artifactStore.recordTaskDeliverySettlement(dk, {
    deliveryStatus: 'sent', deliveryMessageId: 'om_dm_fs_1', deliveryDestination: 'oc_dm_alice',
  })

  const orgStatus: CloudOrgConnectionSummary = {
    configured: true,
    connected: true,
    endpointUrl,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
    tenantId: 'tenant-desk-fs',
    organizationName: 'Desktop Fullstack Org',
    memberId: 'bob-manager',
    displayName: 'Bob Manager',
    role: 'member',
    deviceId: '11111111-1111-4111-8111-111111111111',
    deviceLabel: 'bob-1',
    publicKeyFingerprint: 'a'.repeat(64),
    authorizedProjects: [PROJECT],
    negotiatedProtocolVersion: 1,
    capabilities: null,
    pendingEnrollment: null,
    draft: null,
  }

  let shuttingDown = false
  let httpServer: ReturnType<typeof createServer> | null = null
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await new Promise<void>((resolveClose) => {
      if (httpServer === null) {
        resolveClose()
        return
      }
      httpServer.close(() => {
        resolveClose()
      })
    })
    await tlsServer.close().catch(() => undefined)
    await facility.closeAll().catch(() => undefined)
    await sqlite.close().catch(() => undefined)
    unreg()
    await ctx.fiber.dispose().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
    process.exit(0)
  }

  const sendJson = (res: ServerResponse, statusCode: number, body: unknown) => {
    const payload = JSON.stringify(body)
    res.writeHead(statusCode, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    })
    res.end(payload)
  }

  const invokeDesktopApi = async (method: string, args: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'desktopIm/list':
        return []
      case 'llm/listProviders':
        return [{ id: 'deepseek-official' }]
      case 'desktopIm/getParticipantRoomStatus':
        return { configured: false }
      case 'desktopIm/getResidentAdminStatus':
        return bobStore1.getStatus()
      case 'desktopIm/listPublishCandidates':
        return bobStore1.listPublishCandidates()
      case 'desktopIm/getCloudOrgConnectionStatus':
        return bobStore1.getOrgConnectionStatus()
      case 'desktopIm/listCloudPublicationRequests': {
        const filter = z.object({
          status: z.enum(['pending', 'approved', 'activated', 'rejected', 'activation_failed']).optional(),
          query: z.string().optional(),
        }).optional().parse(args.filter)
        return bobStore1.listPublicationRequests(filter)
      }
      case 'desktopIm/getCloudCapabilityStatus':
        return bobStore1.getCapabilityStatus()
      case 'desktopIm/listCloudProjectPublications': {
        const filter = listFilterSchema.optional().parse(args.filter)
        return bobStore1.listCloudProjectPublications(filter)
      }
      case 'desktopIm/getCloudProjectPublication': {
        const publicationId = z.string().parse(args.publicationId)
        return bobStore1.getCloudProjectPublication(publicationId)
      }
      case 'desktopIm/dispatchCloudProjectPublication': {
        const publicationId = z.string().parse(args.publicationId)
        return bobStore1.dispatchCloudProjectPublication(publicationId)
      }
      case 'desktopIm/prepareCloudProjectPublicationBroker': {
        const input = prepareBrokerInputSchema.parse(args.input)
        return bobStore1.prepareCloudProjectPublicationBroker(input)
      }
      case 'desktopIm/prepareCloudProjectPublicationBrokerUnconfigured': {
        const input = prepareBrokerInputSchema.parse(args.input)
        return unconfiguredStore.prepareCloudProjectPublicationBroker(input)
      }
      default:
        throw new RemoteError('desktopIm/cloud-invalid-input', `Unsupported desktopIm RPC method: ${method}`, {})
    }
  }

  httpServer = createServer((req, res) => {
    void (async () => {
      try {
        const parsed = rpcSchema.parse(await readJsonBody(req))
        switch (parsed.op) {
          case 'callApi': {
            try {
              const value = await invokeDesktopApi(parsed.method, parsed.args)
              sendJson(res, 200, { ok: true, result: { ok: true, value } })
            } catch (apiError) {
              if (apiError instanceof RemoteError) {
                const parsedDetails = z.record(z.string(), z.unknown()).safeParse(apiError.details)
                sendJson(res, 200, {
                  ok: true,
                  result: {
                    ok: false,
                    error: {
                      code: typeof apiError.code === 'string' ? apiError.code : 'internal',
                      message: apiError.message,
                      details: parsedDetails.success ? parsedDetails.data : {},
                    },
                  },
                })
                return
              }
              sendJson(res, 200, {
                ok: true,
                result: {
                  ok: false,
                  error: {
                    code: 'internal',
                    message: apiError instanceof Error ? apiError.message : String(apiError),
                    details: {},
                  },
                },
              })
            }
            return
          }
          case 'listPublications': {
            const result = await bobStore1.listCloudProjectPublications(parsed.filter)
            sendJson(res, 200, { ok: true, result })
            return
          }
          case 'getPublication': {
            const result = await bobStore1.getCloudProjectPublication(parsed.publicationId)
            sendJson(res, 200, { ok: true, result })
            return
          }
          case 'dispatchPublication': {
            const result = await bobStore1.dispatchCloudProjectPublication(parsed.publicationId)
            sendJson(res, 200, { ok: true, result })
            return
          }
          case 'prepareBroker': {
            const result = await bobStore1.prepareCloudProjectPublicationBroker(parsed.input)
            sendJson(res, 200, { ok: true, result })
            return
          }
          case 'brokerPost': {
            const result = await postPinnedTls(parsed.endpointUrl, parsed.path, cert.certPem, parsed.body)
            sendJson(res, 200, { ok: true, result })
            return
          }
          case 'createPending': {
            const created = await aliceStore.requestCloudProjectPublication({
              clientRequestId: parsed.clientRequestId,
              taskId,
              destinationChatId: GROUP_CHAT_ID,
              payloadKind: 'text_summary',
              summaryText: parsed.summaryText,
            })
            sendJson(res, 200, { ok: true, result: { publicationId: created.record.publicationId } })
            return
          }
          case 'createUncertain': {
            const created = (await aliceStore.requestCloudProjectPublication({
              clientRequestId: parsed.clientRequestId,
              taskId,
              destinationChatId: GROUP_CHAT_ID,
              payloadKind: 'text_summary',
              summaryText: parsed.summaryText,
            })).record
            const approveCtx = await bobStore2.prepareCloudProjectPublicationBroker({
              publicationId: created.publicationId,
              action: 'approve',
            })
            await rawClient.decideProjectPublication(undefined, {
              publicationId: created.publicationId,
              decision: 'approve',
              expectedTaskId: created.taskId,
              expectedRevisionId: created.revisionId,
              expectedDestinationChatId: created.destinationChatId,
              expectedBindingDigest: created.bindingDigest,
              expectedSummarySha256: created.summarySha256,
              actionProof: {
                challengeId: approveCtx.actionProof.challengeId,
                deviceId: approveCtx.actionProof.deviceId,
                signatureBase64: approveCtx.actionProof.signatureBase64,
              },
            })
            nextSendMode = 'uncertain'
            const dispatched = await bobStore2.dispatchCloudProjectPublication(created.publicationId)
            if (dispatched.record.state !== 'uncertain') {
              throw new Error(`Expected uncertain state, got ${dispatched.record.state}`)
            }
            sendJson(res, 200, { ok: true, result: { publicationId: created.publicationId } })
            return
          }
          case 'advanceClock': {
            nowMs += parsed.deltaMs
            sendJson(res, 200, { ok: true, result: { nowMs } })
            return
          }
          case 'settleConcurrently': {
            const current = await bobStore2.getCloudProjectPublication(parsed.publicationId)
            const reconcileCtx = await bobStore2.prepareCloudProjectPublicationBroker({
              publicationId: parsed.publicationId,
              action: 'reconcile',
              reconcileOutcome: 'confirmed_not_sent_cancel',
            })
            const settled = await rawClient.reconcileProjectPublication(undefined, {
              publicationId: parsed.publicationId,
              outcome: 'confirmed_not_sent_cancel',
              reason: parsed.reason,
              expectedTaskId: current.taskId,
              expectedRevisionId: current.revisionId,
              expectedDestinationChatId: current.destinationChatId,
              expectedBindingDigest: current.bindingDigest,
              actionProof: {
                challengeId: reconcileCtx.actionProof.challengeId,
                deviceId: reconcileCtx.actionProof.deviceId,
                signatureBase64: reconcileCtx.actionProof.signatureBase64,
              },
            })
            sendJson(res, 200, { ok: true, result: { state: settled.record.state } })
            return
          }
          case 'setAudienceComplete': {
            liveGroupComplete = parsed.complete
            sendJson(res, 200, { ok: true, result: { complete: liveGroupComplete } })
            return
          }
          case 'sentCount': {
            sendJson(res, 200, { ok: true, result: { count: sentMessages.length } })
            return
          }
          case 'shutdown': {
            sendJson(res, 200, { ok: true, result: { closing: true } })
            void shutdown()
            return
          }
        }
      } catch (error) {
        sendJson(res, 200, { ok: false, error: serializeError(error) })
      }
    })()
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen)
    httpServer.listen(0, '127.0.0.1', () => {
      resolveListen()
    })
  })
  const bound = httpServer.address()
  if (bound === null || typeof bound === 'string') {
    throw new Error('Failed to bind ephemeral loopback RPC port')
  }

  process.on('SIGTERM', () => { void shutdown() })
  process.on('SIGINT', () => { void shutdown() })
  process.stdin.resume()
  process.stdin.on('end', () => { void shutdown() })

  process.stdout.write(`${JSON.stringify({ ready: true, port: bound.port, orgStatus })}\n`)
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
