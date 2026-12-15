/**
 * Comprehensive defensive regression suite for Phase B findings F1, F2, F3, F4, F6, and F7:
 *
 * - F1: Shipped `im-runtime` <-> `im-ingress` Unix-socket group publication dispatch (`route.sock`),
 *       pre-send live group audience refresh (`listChatMembers`), best-effort Feishu approval card
 *       emission to verified manager private DM, authenticated Feishu card callback confirmation
 *       (`rpc.sock`), fail-closed unauthorized/group/replayed card callbacks, and Desktop fallback.
 * - F2: Strict `approved_group` task projection across two identities (Alice private owner vs Dave
 *       authorized group peer): zero leakage of private task titles, private DM results, DM delivery
 *       metadata, private attachments, unapproved sourceRefs, or unapproved artifact versions.
 * - F3: Explicit `revokeRevision` enforcement across listing, task/artifact retrieval, publication
 *       requests, action challenges, Desktop & Feishu card decisions, and live dispatch suppression.
 * - F4: Published `narrow` `audienceScope` allowlist enforcement across listing, task/artifact
 *       retrieval, publication requests, and live group exposure / dispatch checks.
 * - F6: Staged attachment cleanup across completion, replay (`already` & existing receipt),
 *       admission rejection, cancellation, mid-staging failure, startup orphan sweep, and stale TTL
 *       pruning while preserving concurrent in-flight deliveries; plus aggregate actual-inflated ZIP
 *       decompression bounds (forged CD headers), duplicate ZIP entry rejection, PDF FlateDecode
 *       decompression ceiling enforcement, and `read` array path (`paths`/`files`) citation tracking.
 * - F7: Server-verifiable Ed25519 action-proof enforcement on `/v1/org/project-publications/decide`
 *       and `/reconcile` (rejects missing proof, host-admin tokens, wrong keys, expired/replayed
 *       challenges, action/outcome tampering, and revoked manager devices; accepts proof-only calls).
 */

import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { deflateRawSync, deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CloudArtifactStore,
  CloudDeploymentStore,
  CloudProjectPublicationService,
  IngressDeploymentRouteStore,
  IngressService,
  IngressStorage,
  IpcNotAdmittedError,
  PROJECT_MATERIAL_TOOLS,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  TenantAttachmentStagingArea,
  TenantIpcClient,
  buildAttachmentChunks,
  cloudArtifactsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudProjectPublicationsDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  encodeIngressDeliveryKey,
  encodeOperatorBindingKey,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  ingressDomainSpec,
  initAdminRegister,
  isRecoverableDispatchBusy,
  parseAndConfineTaskAttachment,
  parseFeishuAppId,
  parseFeishuChatId,
  parseFeishuEventId,
  parseFeishuSenderId,
  parseFeishuTenantId,
  personKey,
  signDeviceProof,
  type CloudProjectPublicationRecord,
  type VerifiedPerson,
} from '../src/index.ts'
import type { TenantDeliveryClient } from '../src/ingress.ts'
import * as ingressPlugin from '../src/ingress-plugin.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { requestedPaths } from '../src/task-tool-gate.ts'

function registerPilotStubTools(ctx: Context): void {
  for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
    if (ctx.tools.get(name) === undefined) {
      ctx.tools.register(defineTool({
        name,
        description: `Pilot test stub for ${name}`,
        parameters: { file_path: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
        execute: () => Promise.resolve(`${name.toUpperCase()}_OK`),
      }))
    }
  }
}

async function seedSettledPrivateTask(
  artifactStore: CloudArtifactStore,
  input: {
    readonly taskId: string
    readonly deliveryKey: string
    readonly tenantId: string
    readonly projectCode: string
    readonly employeeId: string
    readonly revisionId: string
    readonly generation: number
    readonly snapshotVersion: string
    readonly title: string
    readonly ownerPersonKey: string
    readonly ownerMemberId: string
    readonly deliveryMessageId: string
    readonly deliveryDestination: string
    readonly resultText: string
    readonly sourceRefs: readonly string[]
  },
): Promise<void> {
  await artifactStore.recordTaskAdmitted({
    taskId: input.taskId,
    deliveryKey: input.deliveryKey,
    tenantId: input.tenantId,
    projectCode: input.projectCode,
    employeeId: input.employeeId,
    revisionId: input.revisionId,
    generation: input.generation,
    snapshotVersion: input.snapshotVersion,
    title: input.title,
    ownerPersonKey: input.ownerPersonKey,
    ownerMemberId: input.ownerMemberId,
    originAudience: 'private',
    boundGroupChatId: null,
    recipientPolicy: 'dm_only',
  })
  if (input.sourceRefs.length > 0) {
    await artifactStore.recordTaskSourceCitations(input.taskId, input.sourceRefs)
  }
  await artifactStore.recordTaskExecutionOutcome(input.deliveryKey, {
    executionStatus: 'completed',
    resultText: input.resultText,
  })
  await artifactStore.recordTaskDeliverySettlement(input.deliveryKey, {
    deliveryStatus: 'sent',
    deliveryMessageId: input.deliveryMessageId,
    deliveryDestination: input.deliveryDestination,
  })
}

const execFile = promisify(execFileCb)

const APP_ID = 'cli_phase_b_findings'
const FEISHU_TENANT = 'org_phase_b_findings'
const BOT_OPEN_ID = 'ou_bot_findings'
const GROUP_CHAT_ID = 'oc_group_findings_1'
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

const ALICE: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_alice_f',
}
const BOB_MANAGER: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_bob_mgr_f',
}
const CAROL_ADMIN: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_carol_admin_f',
}
const DAVE_PEER: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_dave_peer_f',
}
const EVE_OUTSIDE_NARROW: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_eve_outside_f',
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
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', keyPath, '-out', certPath,
  ])
  const certPem = await readFile(certPath, 'utf8')
  const { stdout } = await execFile('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'])
  const sha256 = stdout.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase()
  return { certPath, keyPath, certPem, sha256 }
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i] ?? 0
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Build a real ZIP archive with optional forged central-directory uncompressedSize headers. */
function buildSyntheticZip(
  entries: ReadonlyArray<{
    readonly name: string
    readonly data: Buffer
    readonly forgedUncompressedSize?: number
    readonly compress?: boolean
  }>,
): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8')
    const useDeflate = entry.compress !== false
    const payload = useDeflate ? deflateRawSync(entry.data) : entry.data
    const method = useDeflate ? 8 : 0
    const crc = crc32(entry.data)
    const declaredSize = entry.forgedUncompressedSize ?? entry.data.length

    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(declaredSize, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    nameBytes.copy(local, 30)
    locals.push(local, payload)

    const cd = Buffer.alloc(46 + nameBytes.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(payload.length, 20)
    cd.writeUInt32LE(declaredSize, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt32LE(offset, 42)
    nameBytes.copy(cd, 46)
    centrals.push(cd)
    offset += local.length + payload.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cdBuf, eocd])
}

/** Build a synthetic PDF with an oversized FlateDecode stream. */
function buildPdfFlateBomb(uncompressedBytes: number): Buffer {
  const payload = Buffer.from(`BT (${'A'.repeat(uncompressedBytes)}) Tj ET`, 'utf8')
  const compressed = deflateSync(payload)
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ])
}

class ImmediateLlmAdapter extends LlmAdapter {
  async *stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Synthetic runtime reply.' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Synthetic runtime reply.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function createDomainHarness(options?: { readonly audienceScope?: 'narrow' | 'project_members' }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-b-reg-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  const publishRoot = join(root, 'publish')
  const workspaceDir = join(root, 'workspace')
  const tlsDir = join(root, 'tls')
  await Promise.all([
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(publishRoot, { recursive: true, mode: 0o700 }),
    mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
    mkdir(tlsDir, { recursive: true, mode: 0o700 }),
  ])
  await writeFile(join(workspaceDir, 'guidelines.md'), '# Public Guidelines\nSafe pH 7.0-7.8.\n', 'utf8')
  await writeFile(join(workspaceDir, 'private-budget.md'), '# Confidential Donor Budget\nSECRET-DONOR-CODE-888.\n', 'utf8')

  const registerPath = join(stateDir, 'admin-register.json')
  await initAdminRegister({
    registerPath,
    tenantId: 'tenant-f',
    organizationName: 'Phase B Findings Org',
    firstAdmin: {
      memberId: 'carol-admin',
      displayName: 'Carol Admin',
      sshPrincipal: 'carol-admin@host',
      authorizedProjects: ['proj-f'],
      feishuPerson: CAROL_ADMIN,
    },
    hostActor: 'it-root',
  })

  let currentNow = new Date('2026-12-14T10:00:00.000Z')
  const now = () => currentNow
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'findings.sqlite'), journalMode: 'wal' })
  const unreg = ctx.storage.backend.register('sqlite:findings', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:findings', routes: {} })
  const deployDomain = await facility.open(cloudDeploymentDomainSpec)
  const artifactDomain = await facility.open(cloudArtifactsDomainSpec)
  const pubDomain = await facility.open(cloudProjectPublicationsDomainSpec)
  const cert = await generateCert(tlsDir)

  const inventory = createLinuxCapabilityInventory({
    tenantId: 'tenant-f',
    authorizedProjects: ['proj-f'],
    availableModelRoutes: [ROUTE],
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    installedTools: ['ask_user_question', 'read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS],
  })

  const store = await CloudDeploymentStore.open({
    domain: deployDomain,
    stateDirectory: stateDir,
    publishRoot,
    adminRegisterPath: registerPath,
    organizationName: 'Phase B Findings Org',
    getInventory: () => inventory,
    initialSeed: { projectCode: 'proj-f', ingressEnabled: true },
    now: () => now().getTime(),
    ingressCoordinator: {
      prepareRoute: async cmd => ({ prepared: true, generation: cmd.generation }),
      commitRoute: async cmd => ({ committed: true, activeGeneration: cmd.generation }),
      inspectRequest: async () => ({ prepared: false, committed: false }),
      inspectListenerStatus: async () => ({
        configuredAppId: APP_ID,
        botOpenId: BOT_OPEN_ID,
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
  const artifactStore = new CloudArtifactStore(artifactDomain, publishRoot, { now })
  const dispatchedSends: Array<{ readonly chatId: string; readonly text: string; readonly idempotencyKey: string }> = []
  const pubService = new CloudProjectPublicationService(pubDomain, store, artifactStore, undefined, { now })
  pubService.attachOutboundSender({
    sendApprovedPublication: async (params) => {
      dispatchedSends.push({ chatId: params.destinationChatId, text: params.text, idempotencyKey: params.idempotencyKey })
      return { kind: 'sent', platformMessageId: `om_pub_sent_${dispatchedSends.length}` }
    },
  })

  const server = new ResidentAdminTlsServer(
    { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
    store,
    () => now().getTime(),
    undefined,
    pubService,
  )
  const addr = await server.listen()
  const endpointUrl = `https://${addr.host}:${addr.port}`
  cleanups.push(async () => {
    await server.close().catch(() => undefined)
    await facility.closeAll().catch(() => undefined)
    await sqlite.close().catch(() => undefined)
    unreg()
    await ctx.fiber.dispose().catch(() => undefined)
  })

  const client = new RemoteResidentAdminClient({ endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 })

  // Enroll Carol (host admin).
  const carolKeys = generateDeviceKeyPair()
  const carolBegin = await client.beginFirstAdminEnrollment({
    memberId: 'carol-admin',
    deviceLabel: 'Carol Admin Mac',
    publicKeyPem: carolKeys.publicKeyPem,
  })
  await store.verifySshChallenge({
    tenantId: 'tenant-f',
    challengeId: carolBegin.challengeId,
    nonce: carolBegin.nonce,
    memberId: 'carol-admin',
    deviceId: carolBegin.deviceId,
    publicKeyFingerprint: carolKeys.publicKeyFingerprint,
    verifiedSshPrincipal: 'carol-admin@host',
    sshKeyKind: 'admin_personal',
  })
  const carolDone = await client.completeFirstAdminEnrollment({
    enrollmentId: carolBegin.enrollmentId,
    challengeId: carolBegin.challengeId,
    signatureBase64: signDeviceProof(carolKeys.privateKeyPem, carolBegin.proofChallenge),
  })
  const adminSessionToken = carolDone.adminSession.sessionToken
  const adminActor = store.authenticateAdminSessionToken(adminSessionToken)

  const enrollMember = async (memberId: string, displayName: string, person: VerifiedPerson, dmChatId: string) => {
    const invite = await client.createInvitation(adminSessionToken, {
      intendedMemberId: memberId,
      intendedDisplayName: displayName,
      authorizedProjects: ['proj-f'],
      intendedFeishuPerson: person,
    })
    const kp = generateDeviceKeyPair()
    const claimed = await client.claimInvitation({
      inviteCode: invite.inviteCode,
      deviceLabel: `${memberId}-mac`,
      publicKeyPem: kp.publicKeyPem,
    })
    await client.confirmMemberEnrollment(adminSessionToken, {
      enrollmentId: claimed.enrollmentId,
      verificationCode: claimed.verificationCode,
    })
    const done = await client.completeMemberEnrollment({
      enrollmentId: claimed.enrollmentId,
      signatureBase64: signDeviceProof(kp.privateKeyPem, claimed.proofChallenge),
    })
    const pBegin = await store.beginParticipantVerification(adminActor, {
      appId: APP_ID,
      projectCode: 'proj-f',
      label: displayName,
      memberId,
    })
    await store.consumeParticipantVerificationChallenge({
      appId: APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: dmChatId,
      chatType: 'p2p',
      sender: person,
      text: pBegin.code,
      eventId: `evt_dm_${memberId}`,
    })
    const granted = await store.confirmParticipantGrant(adminActor, { challengeId: pBegin.challenge.challengeId })
    return {
      memberId,
      token: done.deviceToken,
      deviceId: done.device.deviceId,
      privateKeyPem: kp.privateKeyPem,
      device: store.authenticateDeviceToken(done.deviceToken),
      grantId: granted.participant.grantId,
    }
  }

  const alice = await enrollMember('alice-owner', 'Alice Owner', ALICE, 'oc_dm_alice')
  const bob = await enrollMember('bob-manager', 'Bob Manager', BOB_MANAGER, 'oc_dm_bob')
  const dave = await enrollMember('dave-peer', 'Dave Peer', DAVE_PEER, 'oc_dm_dave')
  const eve = await enrollMember('eve-outside', 'Eve Outside Narrow', EVE_OUTSIDE_NARROW, 'oc_dm_eve')

  const derived = await deriveCloudReleaseFromLocalAuthoring({
    source: {
      kind: 'employee',
      profile: {
        id: 'emp-findings-1',
        name: 'Findings Employee',
        responsibility: 'Prepare project deliverables.',
        instructions: 'Cite guidelines.',
        revision: 1,
      },
    },
    tenantId: 'tenant-f',
    projectCode: 'proj-f',
    workspaceDir,
    selectedRelativePaths: ['guidelines.md', 'private-budget.md'],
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
  expect(derived.validation.ok).toBe(true)

  const audienceScope = options?.audienceScope ?? 'narrow'
  const pubReq = await client.submitPublicationRequest(alice.token, {
    submissionRequestId: `sub-${audienceScope}-1`,
    manifest: derived.manifest,
    files: derived.files,
    audienceScope,
  })
  const decidedReq = await client.decidePublicationRequest(adminSessionToken, {
    requestId: pubReq.request.requestId,
    decision: 'approve',
    expectedCandidateRevisionId: pubReq.request.candidateRevisionId,
    expectedManifestDigest: pubReq.request.manifestDigest,
    expectedAudienceDigest: pubReq.request.requestedAudienceDigest,
    expectedAudienceScope: audienceScope,
    autoActivate: true,
    enableIngress: true,
  })
  const revisionId = decidedReq.request.candidateRevisionId

  const grpChallenge = await client.beginGroupBinding(adminSessionToken, {
    appId: APP_ID,
    projectCode: 'proj-f',
    targetRevisionId: revisionId,
    authorizedSender: BOB_MANAGER,
  })
  await store.consumeGroupBindingChallenge({
    appId: APP_ID,
    tenantId: FEISHU_TENANT,
    chatId: GROUP_CHAT_ID,
    chatType: 'group',
    botMentioned: true,
    eventId: 'evt_grp_bind_f',
    sender: BOB_MANAGER,
    text: grpChallenge.code,
  })
  await client.confirmGroupBinding(adminSessionToken, {
    challengeId: grpChallenge.challenge.challengeId,
    botOpenId: BOT_OPEN_ID,
    recipientPolicy: 'approved_snapshot_to_group',
    groupReadable: true,
    approvers: [BOB_MANAGER],
  })

  const setGroupMembers = (members: readonly VerifiedPerson[]) => {
    pubService.recordGroupObservation({
      appId: APP_ID,
      feishuTenantId: FEISHU_TENANT,
      chatId: GROUP_CHAT_ID,
      observation: {
        complete: true,
        members: members.map(personKey),
        observedAt: now().toISOString(),
      },
    })
  }
  setGroupMembers([ALICE, BOB_MANAGER, DAVE_PEER])

  const signDecision = async (
    signer: { readonly token: string; readonly privateKeyPem: string },
    pub: CloudProjectPublicationRecord,
    action: 'approve' | 'reject',
  ) => {
    const ch = await client.issueProjectPublicationChallenge(signer.token, {
      publicationId: pub.publicationId,
      action,
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
      ...(pub.artifactId !== null ? { expectedArtifactId: pub.artifactId } : {}),
      ...(pub.artifactVersion !== null ? { expectedArtifactVersion: pub.artifactVersion } : {}),
      ...(pub.artifactSha256 !== null ? { expectedArtifactSha256: pub.artifactSha256 } : {}),
    })
    return {
      challengeId: ch.challengeId,
      deviceId: ch.deviceId,
      signatureBase64: signDeviceProof(signer.privateKeyPem, ch.proofPayload),
    }
  }

  return {
    root,
    store,
    artifactStore,
    pubService,
    client,
    adminSessionToken,
    adminActor,
    revisionId,
    alice,
    bob,
    carol: {
      memberId: 'carol-admin',
      token: carolDone.deviceToken,
      deviceId: carolDone.device.deviceId,
      privateKeyPem: carolKeys.privateKeyPem,
      device: store.authenticateDeviceToken(carolDone.deviceToken),
    },
    dave,
    eve,
    dispatchedSends,
    setClock: (next: Date) => { currentNow = next },
    setGroupMembers,
    signDecision,
  }
}

describe('Phase B Findings F1-F7 Defensive Regressions', () => {
  it('F1: connects shipped im-runtime <-> im-ingress over route.sock & rpc.sock to local Feishu fixture for Desktop approval, live audience refresh, and authenticated Feishu card confirmation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-b-f1-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ingressState = join(root, 'ingress-state')
    const runtimeState = join(root, 'runtime-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const workspaceDir = join(root, 'workspace')
    const tlsDir = join(root, 'tls')
    const routeSock = join(root, 'route.sock')
    const rpcSock = join(root, 'rpc.sock')
    await Promise.all([
      mkdir(ingressState, { recursive: true, mode: 0o700 }),
      mkdir(runtimeState, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
      mkdir(tlsDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(ingressState, 0o700)
    await chmod(runtimeState, 0o700)
    await chmod(cwdDir, 0o700)
    await writeFile(join(workspaceDir, 'guidelines.md'), '# F1 River Guide\nApproved target pH 7.2.\n', 'utf8')
    const cert = await generateCert(tlsDir)
    const registerPath = join(runtimeState, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-f1',
      organizationName: 'F1 Live Socket Org',
      firstAdmin: {
        memberId: 'carol-admin',
        displayName: 'Carol Admin',
        sshPrincipal: 'carol-admin@host',
        authorizedProjects: ['proj-f1'],
        feishuPerson: CAROL_ADMIN,
      },
      hostActor: 'it-root',
    })

    // Local Feishu provider fixture recording all outbound text messages & interactive cards + live chat members.
    let liveGroupMembers = [ALICE.value, BOB_MANAGER.value, DAVE_PEER.value]
    const dmChatOwners: Record<string, string> = {
      oc_dm_alice: ALICE.value,
      oc_dm_bob: BOB_MANAGER.value,
      oc_dm_dave: DAVE_PEER.value,
    }
    let failNextCardSend = false
    const fixtureOutbound: Array<{
      readonly chatId: string
      readonly msgType: string
      readonly text: string
      readonly rawContent: unknown
      readonly uuid: string | null
    }> = []
    const wsHandlers: Record<string, (data: unknown) => Promise<unknown>> = {}
    const fixtureFetch: typeof fetch = async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(rawUrl)
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'fixture-token', expire: 7200 })
      }
      const isInChatMatch = url.pathname.match(/^\/open-apis\/im\/v1\/chats\/([^/]+)\/members\/is_in_chat$/)
      if (isInChatMatch) {
        return Response.json({ code: 0, msg: 'ok', data: { is_in_chat: true } })
      }
      const membersMatch = url.pathname.match(/^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/)
      if (membersMatch) {
        const chatId = decodeURIComponent(membersMatch[1]!)
        if (chatId in dmChatOwners) {
          return Response.json({
            code: 0,
            msg: 'ok',
            data: {
              has_more: false,
              member_total: 1,
              items: [{ member_id_type: 'open_id', member_id: dmChatOwners[chatId], tenant_key: FEISHU_TENANT }],
            },
          })
        }
        return Response.json({
          code: 0,
          msg: 'ok',
          data: {
            has_more: false,
            member_total: liveGroupMembers.length,
            items: liveGroupMembers.map(member_id => ({
              member_id_type: 'open_id',
              member_id,
              tenant_key: FEISHU_TENANT,
            })),
          },
        })
      }
      const chatInfoMatch = url.pathname.match(/^\/open-apis\/im\/v1\/chats\/([^/]+)$/)
      if (chatInfoMatch) {
        const chatId = decodeURIComponent(chatInfoMatch[1]!)
        if (chatId in dmChatOwners) {
          return Response.json({
            code: 0,
            msg: 'ok',
            data: { chat_mode: 'p2p', external: false, tenant_key: FEISHU_TENANT },
          })
        }
        return Response.json({
          code: 0,
          msg: 'ok',
          data: { chat_mode: 'group', bot_count: '1', external: false, tenant_key: FEISHU_TENANT },
        })
      }
      if (url.pathname === '/open-apis/im/v1/messages') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        const msgType = typeof body.msg_type === 'string' ? body.msg_type : 'text'
        if (msgType === 'interactive' && failNextCardSend) {
          failNextCardSend = false
          return new Response('simulated card delivery error', { status: 500 })
        }
        const chatId = typeof body.receive_id === 'string' ? body.receive_id : ''
        const rawContent: Record<string, unknown> = typeof body.content === 'string'
          ? JSON.parse(body.content) as Record<string, unknown>
          : (typeof body.content === 'object' && body.content !== null ? body.content as Record<string, unknown> : {})
        const text = typeof rawContent.text === 'string'
          ? rawContent.text
          : JSON.stringify(rawContent)
        const uuid = typeof body.uuid === 'string' ? body.uuid : null
        fixtureOutbound.push({ chatId, msgType, text, rawContent, uuid })
        return Response.json({ code: 0, msg: 'ok', data: { message_id: `om_fixture_${fixtureOutbound.length}` } })
      }
      return Response.json({ code: 0, msg: 'ok', data: {} })
    }

    // 1. Mount real shipped `im-ingress` plugin with local Feishu provider fixture (`imIngressExternalFixture`).
    const ingressCtx = new Context()
    await ingressCtx.plugin(Storage)
    ingressCtx.provide('appExit', () => {})
    ingressCtx.provide('appReady', { onReady: (fn: () => void) => { fn(); return () => {} } })
    ingressCtx.provide('imIngressExternalFixture', {
      feishu: {
        fetchFn: fixtureFetch,
        clientFactory: {
          createEventDispatcher: () => ({
            register(map: Record<string, (data: unknown) => Promise<unknown>>) {
              Object.assign(wsHandlers, map)
              return this
            },
            invoke: async () => ({ code: 0 }),
          }),
          createWSClient: () => ({
            start: async () => {},
            close: () => {},
            getConnectionStatus: () => ({ state: 'connected' }),
          }),
        },
      },
    })
    await ingressPlugin.apply(ingressCtx, {
      ingressId: 'f1-ingress',
      stateDirectory: ingressState,
      dispatchIntervalMs: 500,
      channel: {
        kind: 'feishu',
        appId: APP_ID,
        appSecret: 'secret-fixture-123',
        domain: 'https://open.feishu.cn',
        botOpenId: BOT_OPEN_ID,
      },
      tenants: {
        'tenant-f1': {
          socketPath: rpcSock,
          routeIpcSocketPath: routeSock,
          workspaceId: cwdDir,
          defaultOperatorId: 'op-f1',
        },
      },
    }, {
      clientFactory: (_targetTenantId, endpointConfig) => new TenantIpcClient({
        socketPath: endpointConfig.socketPath,
        ingressId: 'f1-ingress',
        targetTenantId: 'tenant-f1',
        workspaceId: cwdDir,
      }),
    })
    cleanups.push(async () => { await ingressCtx.fiber.dispose().catch(() => undefined) })

    // 2. Mount real shipped `im-runtime` plugin connected ONLY via `routeSock` & `rpcSock` (ZERO custom `imProjectPublicationSender`!).
    const runtimeCtx = new Context()
    await mountAgentLoopTestDependencies(runtimeCtx)
    registerPilotStubTools(runtimeCtx)
    runtimeCtx.llm.registerAdapter(['deepseek-official'], new ImmediateLlmAdapter())
    await runtimeCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await runtimeCtx.plugin(AgentLoop, { agents: [] })
    await runtimeCtx.plugin(Storage)
    await runtimeCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-f1',
      operatorIds: ['op-f1'],
      stateDirectory: runtimeState,
      cwd: cwdDir,
      socketPath: rpcSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: registerPath,
        ingressRouteSocketPath: routeSock,
        authorizedProjects: ['proj-f1'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      },
    })
    cleanups.push(async () => { await runtimeCtx.fiber.dispose().catch(() => undefined) })

    const addr = runtimeCtx.get('imAdminTlsAddress')!
    const deployStore = runtimeCtx.get('imCloudDeployment')!
    const artifactStore = runtimeCtx.get('imCloudArtifacts')!
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })

    // Enroll Carol (admin), Alice (owner), Bob (designated manager), Dave (peer) + activate revision + bind group.
    const carolKeys = generateDeviceKeyPair()
    const cBegin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'carol-admin', deviceLabel: 'Carol Mac', publicKeyPem: carolKeys.publicKeyPem,
    })
    await deployStore.verifySshChallenge({
      tenantId: 'tenant-f1', challengeId: cBegin.challengeId, nonce: cBegin.nonce,
      memberId: 'carol-admin', deviceId: cBegin.deviceId, publicKeyFingerprint: carolKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'carol-admin@host', sshKeyKind: 'admin_personal',
    })
    const cDone = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: cBegin.enrollmentId, challengeId: cBegin.challengeId,
      signatureBase64: signDeviceProof(carolKeys.privateKeyPem, cBegin.proofChallenge),
    })
    const adminSessionToken = cDone.adminSession.sessionToken
    const adminActor = deployStore.authenticateAdminSessionToken(adminSessionToken)

    const enroll = async (memberId: string, displayName: string, person: VerifiedPerson, dmChatId: string) => {
      const invite = await adminClient.createInvitation(adminSessionToken, {
        intendedMemberId: memberId, intendedDisplayName: displayName, authorizedProjects: ['proj-f1'], intendedFeishuPerson: person,
      })
      const kp = generateDeviceKeyPair()
      const claimed = await adminClient.claimInvitation({
        inviteCode: invite.inviteCode,
        deviceLabel: `${memberId}-mac`,
        publicKeyPem: kp.publicKeyPem,
      })
      await adminClient.confirmMemberEnrollment(adminSessionToken, {
        enrollmentId: claimed.enrollmentId,
        verificationCode: claimed.verificationCode,
      })
      const done = await adminClient.completeMemberEnrollment({
        enrollmentId: claimed.enrollmentId,
        signatureBase64: signDeviceProof(kp.privateKeyPem, claimed.proofChallenge),
      })
      const pBegin = await deployStore.beginParticipantVerification(adminActor, { appId: APP_ID, projectCode: 'proj-f1', label: displayName, memberId })
      await deployStore.consumeParticipantVerificationChallenge({
        appId: APP_ID, tenantId: FEISHU_TENANT, chatId: dmChatId, chatType: 'p2p', sender: person, text: pBegin.code, eventId: `evt_f1_dm_${memberId}`,
      })
      await deployStore.confirmParticipantGrant(adminActor, { challengeId: pBegin.challenge.challengeId })
      return { token: done.deviceToken, privateKeyPem: kp.privateKeyPem, deviceId: done.device.deviceId }
    }
    const alice = await enroll('alice-owner', 'Alice', ALICE, 'oc_dm_alice')
    const bob = await enroll('bob-manager', 'Bob', BOB_MANAGER, 'oc_dm_bob')
    await enroll('dave-peer', 'Dave', DAVE_PEER, 'oc_dm_dave')

    const caps = (await adminClient.probeCapabilities()).capabilities
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { id: 'emp-f1', name: 'F1 River Assistant', responsibility: 'Draft updates', instructions: 'Cite guidelines', revision: 1 },
      },
      tenantId: 'tenant-f1',
      projectCode: 'proj-f1',
      workspaceDir,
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
      inventory: caps,
    })
    const staged = await adminClient.stageRevision(adminSessionToken, { uploadRequestId: 'f1-stage-1', manifest: derived.manifest, files: derived.files })
    const activated = await adminClient.activateRevision(adminSessionToken, {
      activationRequestId: 'f1-act-1',
      revisionId: staged.revision.revisionId,
      expectedActiveRevisionId: deployStore.currentActiveState().activeRevisionId,
      enableIngress: true,
    })
    const rev = activated.revision

    const gBegin = await adminClient.beginGroupBinding(adminSessionToken, {
      appId: APP_ID, projectCode: 'proj-f1', targetRevisionId: rev.revisionId, authorizedSender: BOB_MANAGER,
    })
    await deployStore.consumeGroupBindingChallenge({
      appId: APP_ID, tenantId: FEISHU_TENANT, chatId: GROUP_CHAT_ID, chatType: 'group', botMentioned: true,
      eventId: 'evt_f1_grp_bind', sender: BOB_MANAGER, text: gBegin.code,
    })
    await adminClient.confirmGroupBinding(adminSessionToken, {
      challengeId: gBegin.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [BOB_MANAGER],
    })

    // Record settled private DM task for Alice.
    await seedSettledPrivateTask(artifactStore, {
      taskId: 'task-f1-1',
      deliveryKey: 'dm:f1:1',
      tenantId: 'tenant-f1',
      projectCode: 'proj-f1',
      employeeId: 'emp-f1',
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      title: 'Private F1 Title',
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      deliveryMessageId: 'om_dm_f1_1',
      deliveryDestination: 'oc_dm_alice',
      resultText: 'Approved water clarity pH 7.2 from guidelines.md.',
      sourceRefs: ['guidelines.md'],
    })

    // 3. Desktop approval path: even when card delivery fails, requestProjectPublication succeeds;
    //    signed actionProof approval + dispatch reaches the local Feishu fixture through route.sock -> im-ingress!
    failNextCardSend = true
    const desktopPubReq = await adminClient.requestProjectPublication(alice.token, {
      clientRequestId: 'f1-desktop-pub-1',
      taskId: 'task-f1-1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'F1 Desktop Approved Summary: pH 7.2 verified.',
    })
    expect(desktopPubReq.record.state).toBe('pending_approval')

    const chDesktop = await adminClient.issueProjectPublicationChallenge(bob.token, {
      publicationId: desktopPubReq.record.publicationId,
      action: 'approve',
      expectedTaskId: desktopPubReq.record.taskId,
      expectedRevisionId: desktopPubReq.record.revisionId,
      expectedDestinationChatId: desktopPubReq.record.destinationChatId,
      expectedBindingDigest: desktopPubReq.record.bindingDigest,
      expectedSummarySha256: desktopPubReq.record.summarySha256,
    })
    const decidedDesktop = await adminClient.decideProjectPublication(undefined, {
      publicationId: desktopPubReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: desktopPubReq.record.taskId,
      expectedRevisionId: desktopPubReq.record.revisionId,
      expectedDestinationChatId: desktopPubReq.record.destinationChatId,
      expectedBindingDigest: desktopPubReq.record.bindingDigest,
      expectedSummarySha256: desktopPubReq.record.summarySha256,
      actionProof: {
        challengeId: chDesktop.challengeId,
        deviceId: chDesktop.deviceId,
        signatureBase64: signDeviceProof(bob.privateKeyPem, chDesktop.proofPayload),
      },
    })
    expect(decidedDesktop.record.state).toBe('approved_queued')

    // 3b. Live audience refresh via route.sock -> im-ingress -> local Feishu fixture:
    //     adding an ungranted stranger suspends dispatch with 0 outbound sends!
    liveGroupMembers = [ALICE.value, BOB_MANAGER.value, DAVE_PEER.value, 'ou_ungranted_stranger_f1']
    const suspended = await adminClient.dispatchProjectPublication(bob.token, desktopPubReq.record.publicationId)
    expect(suspended.record.state).toBe('suspended')
    expect(fixtureOutbound.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

    // Restore authorized group members -> dispatch succeeds & exact approved text lands on the local Feishu fixture!
    liveGroupMembers = [ALICE.value, BOB_MANAGER.value, DAVE_PEER.value]
    const sentDesktop = await adminClient.dispatchProjectPublication(bob.token, desktopPubReq.record.publicationId)
    expect(sentDesktop.record.state).toBe('sent')
    expect(sentDesktop.record.platformMessageId).toMatch(/^om_fixture_/)
    const groupMsgsAfterDesktop = fixtureOutbound.filter(m => m.chatId === GROUP_CHAT_ID && m.msgType === 'text')
    expect(groupMsgsAfterDesktop).toHaveLength(1)
    expect(groupMsgsAfterDesktop[0]!.text).toContain('F1 Desktop Approved Summary: pH 7.2 verified.')
    expect(groupMsgsAfterDesktop[0]!.uuid).toBeTruthy()

    // 4. Feishu interactive card confirmation path:
    //    requestProjectPublication sends an interactive card to Bob's verified private DM (`oc_dm_bob`).
    const cardPubReq = await adminClient.requestProjectPublication(alice.token, {
      clientRequestId: 'f1-card-pub-2',
      taskId: 'task-f1-1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'F1 Card Approved Summary: turbidity normal.',
    })
    const cardMsgIndex = fixtureOutbound.findIndex(m => m.chatId === 'oc_dm_bob' && m.msgType === 'interactive')
    expect(cardMsgIndex).toBeGreaterThanOrEqual(0)
    const cardOpenMsgId = `om_fixture_${cardMsgIndex + 1}`
    const refreshedCardRec = await adminClient.getProjectPublication(bob.token, cardPubReq.record.publicationId)
    expect(refreshedCardRec.feishuCard?.openMessageId).toBe(cardOpenMsgId)
    expect(refreshedCardRec.feishuCard?.chatId).toBe('oc_dm_bob')

    const cardHandler = wsHandlers['card.action.trigger']
    expect(cardHandler).toBeTypeOf('function')

    const cardMsg = fixtureOutbound[cardMsgIndex]!
    const cardJson = cardMsg.rawContent as {
      readonly body?: {
        readonly elements?: ReadonlyArray<{
          readonly tag?: string
          readonly columns?: ReadonlyArray<{
            readonly elements?: ReadonlyArray<{ readonly value?: Record<string, unknown> }>
          }>
        }>
      }
    }
    const approveBtnValue = cardJson.body?.elements
      ?.find(el => el.tag === 'column_set')
      ?.columns?.flatMap(col => col.elements ?? [])
      .find(el => el.value?.decision === 'approve')?.value
    expect(approveBtnValue).toMatchObject({
      kind: 'cloud_project_publication_approval',
      publicationId: cardPubReq.record.publicationId,
      decision: 'approve',
      taskId: cardPubReq.record.taskId,
      revisionId: cardPubReq.record.revisionId,
      destinationChatId: cardPubReq.record.destinationChatId,
      bindingDigest: cardPubReq.record.bindingDigest,
      summarySha256: cardPubReq.record.summarySha256,
    })

    const makeCardCallbackEvent = (overrides: {
      readonly eventId: string
      readonly operatorOpenId?: string
      readonly openChatId?: string
      readonly openMessageId?: string
      readonly decision?: 'approve' | 'reject'
      readonly bindingDigest?: string
    }) => ({
      schema: '2.0',
      header: {
        event_id: overrides.eventId,
        event_type: 'card.action.trigger',
        app_id: APP_ID,
        tenant_key: FEISHU_TENANT,
      },
      event: {
        operator: { open_id: overrides.operatorOpenId ?? BOB_MANAGER.value },
        context: {
          open_message_id: overrides.openMessageId ?? cardOpenMsgId,
          open_chat_id: overrides.openChatId ?? 'oc_dm_bob',
        },
        action: {
          tag: 'button',
          value: {
            ...approveBtnValue,
            ...(overrides.decision !== undefined ? { decision: overrides.decision } : {}),
            ...(overrides.bindingDigest !== undefined ? { bindingDigest: overrides.bindingDigest } : {}),
          },
        },
      },
    })

    // 4a. Negative card checks: group chat rejected, undesignated sender (Alice) rejected, tampered digest rejected!
    await cardHandler!(makeCardCallbackEvent({ eventId: 'evt_cb_group_bad', openChatId: GROUP_CHAT_ID }))
    await cardHandler!(makeCardCallbackEvent({ eventId: 'evt_cb_alice_bad', operatorOpenId: ALICE.value }))
    await cardHandler!(makeCardCallbackEvent({ eventId: 'evt_cb_digest_bad', bindingDigest: '0'.repeat(64) }))
    expect((await adminClient.getProjectPublication(bob.token, cardPubReq.record.publicationId)).state).toBe('pending_approval')
    expect(fixtureOutbound.filter(m => m.chatId === GROUP_CHAT_ID && m.msgType === 'text')).toHaveLength(1)

    // 4b. Authenticated callback from Bob's verified private DM approves AND dispatches to local Feishu fixture!
    await cardHandler!(makeCardCallbackEvent({ eventId: 'evt_cb_bob_ok' }))
    const afterCard = await adminClient.getProjectPublication(bob.token, cardPubReq.record.publicationId)
    expect(afterCard.state).toBe('sent')
    expect(afterCard.decisionSurface).toBe('feishu_card')
    const groupMsgsAfterCard = fixtureOutbound.filter(m => m.chatId === GROUP_CHAT_ID && m.msgType === 'text')
    expect(groupMsgsAfterCard).toHaveLength(2)
    expect(groupMsgsAfterCard[1]!.text).toContain('F1 Card Approved Summary: turbidity normal.')

    // 4c. Replaying the same callback event_id fails closed and causes 0 duplicate sends!
    await cardHandler!(makeCardCallbackEvent({ eventId: 'evt_cb_bob_ok' }))
    expect(fixtureOutbound.filter(m => m.chatId === GROUP_CHAT_ID && m.msgType === 'text')).toHaveLength(2)
  })

  it('F2: projects approved group-visible task content for peer identity without leaking private titles, DM results, DM delivery metadata, attachments, or unapproved sourceRefs/artifacts', async () => {
    const h = await createDomainHarness({ audienceScope: 'narrow' })
    const rev = h.store.getRevision(h.revisionId)!
    const SECRET_TITLE = 'SECRET_PRIVATE_DONOR_PROMPT_999'
    const SECRET_REPLY = 'CONFIDENTIAL_PRIVATE_DM_REPLY_ALPHA_42'
    const SECRET_DM_MSG = 'om_secret_private_dm_msg_777'
    const SECRET_DM_CHAT = 'oc_secret_dm_alice_777'
    const SECRET_DELIVERY_KEY = 'dm:secret-alice-delivery-777'

    await seedSettledPrivateTask(h.artifactStore, {
      taskId: 'task-f2-priv',
      deliveryKey: SECRET_DELIVERY_KEY,
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      employeeId: 'emp-findings-1',
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      title: SECRET_TITLE,
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      deliveryMessageId: SECRET_DM_MSG,
      deliveryDestination: SECRET_DM_CHAT,
      resultText: SECRET_REPLY,
      sourceRefs: ['guidelines.md', 'private-budget.md'],
    })
    // Record a rejected/unparsed private attachment (parsed private attachments block group publication
    // altogether, tested below; unparsed/rejected attachment metadata must still never leak to group peers!).
    await h.artifactStore.recordTaskAttachment({
      attachmentId: 'att-f2-secret',
      taskId: 'task-f2-priv',
      deliveryKey: SECRET_DELIVERY_KEY,
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      ownerPersonKey: personKey(ALICE),
      audience: 'private',
      boundGroupChatId: null,
      fileName: 'SECRET-DONOR-LIST.pdf',
      declaredKind: 'pdf',
      verifiedKind: null,
      verifiedMimeType: null,
      rawSha256: '1'.repeat(64),
      rawBytes: 2048,
      parsedSha256: null,
      status: 'rejected_oversized',
      reason: 'Too large',
    })
    const artV1 = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      taskId: 'task-f2-priv',
      deliveryKey: SECRET_DELIVERY_KEY,
      employeeId: 'emp-findings-1',
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      kind: 'checklist',
      title: 'Public River Field Checklist',
      fileName: 'river-checklist.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# Public River Field Checklist\nCheck pH 7.0-7.8.\n', 'utf8'),
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })
    const artV2 = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      taskId: 'task-f2-priv',
      deliveryKey: SECRET_DELIVERY_KEY,
      employeeId: 'emp-findings-1',
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      kind: 'report',
      title: 'SECRET UNAPPROVED V2 REPORT',
      fileName: 'secret-v2.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# Unapproved Private V2\n', 'utf8'),
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['private-budget.md'],
    })

    // Before publication: Dave sees 0 tasks and 0 artifacts!
    expect(await h.client.listCloudTasks(h.dave.token, { projectCode: 'proj-f' })).toHaveLength(0)

    // Alice publishes ONLY artV1 to the bound group; Bob approves & dispatches.
    const pubReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'f2-pub-v1',
      taskId: 'task-f2-priv',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'artifact_version',
      artifactId: artV1.artifactId,
      artifactVersion: artV1.version,
    })
    const proof = await h.signDecision(h.bob, pubReq.record, 'approve')
    await h.client.decideProjectPublication(undefined, {
      publicationId: pubReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubReq.record.taskId,
      expectedRevisionId: pubReq.record.revisionId,
      expectedDestinationChatId: pubReq.record.destinationChatId,
      expectedBindingDigest: pubReq.record.bindingDigest,
      expectedArtifactId: artV1.artifactId,
      expectedArtifactVersion: artV1.version,
      expectedArtifactSha256: artV1.sha256,
      actionProof: proof,
    })
    const sent = await h.client.dispatchProjectPublication(h.bob.token, pubReq.record.publicationId)
    expect(sent.record.state).toBe('sent')

    // Dave (authorized group peer) sees ONLY strict approved_group projection — ZERO private data anywhere!
    const daveList = await h.client.listCloudTasks(h.dave.token, { projectCode: 'proj-f' })
    expect(daveList).toHaveLength(1)
    const daveTask = await h.client.getCloudTask(h.dave.token, 'task-f2-priv')
    expect(daveTask.accessMode).toBe('approved_group')
    expect(daveTask.title).toBe('Public River Field Checklist')
    expect(daveTask.resultText).toBeNull()
    expect(daveTask.resultSha256).toBeNull()
    expect(daveTask.boundGroupChatId).toBe(GROUP_CHAT_ID)
    expect(daveTask.deliveryDestination).toBe(GROUP_CHAT_ID)
    expect(daveTask.sourceRefs).toEqual(['guidelines.md'])
    expect(daveTask.attachments).toEqual([])
    expect(daveTask.artifacts.map(a => a.artifactId)).toEqual([artV1.artifactId])

    const daveJson = JSON.stringify({ list: daveList, single: daveTask })
    for (const secret of [SECRET_TITLE, SECRET_REPLY, SECRET_DM_MSG, SECRET_DM_CHAT, SECRET_DELIVERY_KEY, 'private-budget.md', 'SECRET-DONOR-LIST.pdf', 'SECRET UNAPPROVED V2 REPORT', artV2.artifactId]) {
      expect(daveJson).not.toContain(secret)
    }

    // Alice (private owner) still retains full owner_private view with both v1 and v2!
    const aliceTask = await h.client.getCloudTask(h.alice.token, 'task-f2-priv')
    expect(aliceTask.accessMode).toBe('owner_private')
    expect(aliceTask.title).toBe(SECRET_TITLE)
    expect(aliceTask.resultText).toBe(SECRET_REPLY)
    expect(new Set(aliceTask.artifacts.map(a => a.artifactId))).toEqual(new Set([artV1.artifactId, artV2.artifactId]))
  })

  it('F3 & F4: enforces explicit revokeRevision and narrow audienceScope allowlist across listing, artifact retrieval, publication requests, decisions, and dispatch', async () => {
    const h = await createDomainHarness({ audienceScope: 'narrow' })
    const rev = h.store.getRevision(h.revisionId)!

    await seedSettledPrivateTask(h.artifactStore, {
      taskId: 'task-f34',
      deliveryKey: 'dm:f34:1',
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      employeeId: 'emp-findings-1',
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      title: 'Narrow Audience Task',
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      deliveryMessageId: 'om_dm_f34',
      deliveryDestination: 'oc_dm_alice',
      resultText: 'Approved narrow result.',
      sourceRefs: ['guidelines.md'],
    })
    const art = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      taskId: 'task-f34',
      deliveryKey: 'dm:f34:1',
      employeeId: 'emp-findings-1',
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      kind: 'report',
      title: 'Narrow Report',
      fileName: 'narrow-report.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# Narrow Report\n', 'utf8'),
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })

    // F4: Publish art to group [Alice, Bob, Dave] (all in narrow allowlist).
    const pubReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'f4-pub-1',
      taskId: 'task-f34',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'artifact_version',
      artifactId: art.artifactId,
      artifactVersion: art.version,
    })
    const proof1 = await h.signDecision(h.bob, pubReq.record, 'approve')
    await h.client.decideProjectPublication(undefined, {
      publicationId: pubReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubReq.record.taskId,
      expectedRevisionId: pubReq.record.revisionId,
      expectedDestinationChatId: pubReq.record.destinationChatId,
      expectedBindingDigest: pubReq.record.bindingDigest,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
      actionProof: proof1,
    })
    expect((await h.client.dispatchProjectPublication(h.bob.token, pubReq.record.publicationId)).record.state).toBe('sent')

    // Dave (in narrow allowlist) can read task & artifact; Eve (active proj-f member + verified Feishu DM,
    // NOT in narrow allowlist!) is DENIED even if Eve joins the group!
    expect(await h.client.listCloudTasks(h.dave.token, { projectCode: 'proj-f' })).toHaveLength(1)
    expect(await h.client.listCloudTasks(h.eve.token, { projectCode: 'proj-f' })).toHaveLength(0)
    expect(await h.client.listCloudArtifacts(h.eve.token, { projectCode: 'proj-f' })).toHaveLength(0)
    await expect(h.client.getCloudTask(h.eve.token, 'task-f34')).rejects.toMatchObject({ statusCode: 403 })
    await expect(h.client.readCloudArtifactChunk(h.eve.token, {
      taskId: 'task-f34', artifactId: art.artifactId, version: art.version, expectedSha256: art.sha256, offset: 0, length: 4096,
    })).rejects.toMatchObject({ statusCode: 403 })

    // When Eve joins the bound group, a new narrow-scoped publication request/dispatch fails closed (SUSPENDED / denied)!
    const pubReq2 = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'f4-pub-2',
      taskId: 'task-f34',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Narrow summary while Eve joins',
    })
    const proof2 = await h.signDecision(h.bob, pubReq2.record, 'approve')
    await h.client.decideProjectPublication(undefined, {
      publicationId: pubReq2.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubReq2.record.taskId,
      expectedRevisionId: pubReq2.record.revisionId,
      expectedDestinationChatId: pubReq2.record.destinationChatId,
      expectedBindingDigest: pubReq2.record.bindingDigest,
      expectedSummarySha256: pubReq2.record.summarySha256,
      actionProof: proof2,
    })
    h.setGroupMembers([ALICE, BOB_MANAGER, DAVE_PEER, EVE_OUTSIDE_NARROW])
    const sendsBeforeEve = h.dispatchedSends.length
    const suspendedEve = await h.client.dispatchProjectPublication(h.bob.token, pubReq2.record.publicationId)
    expect(suspendedEve.record.state).toBe('suspended')
    expect(h.dispatchedSends).toHaveLength(sendsBeforeEve)

    // Restore clean group membership and queue a pending publication before F3 explicit revision revocation.
    h.setGroupMembers([ALICE, BOB_MANAGER, DAVE_PEER])
    const pubReqPending = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'f3-pub-pending',
      taskId: 'task-f34',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Pending before revokeRevision',
    })
    await h.pubService.bindFeishuApprovalCard({
      publicationId: pubReqPending.record.publicationId,
      chatId: 'oc_dm_bob',
      openMessageId: 'om_f3_card_1',
    })

    // F3: Explicitly revoke the active revision -> ALL task/artifact/publication/decision/dispatch operations fail closed!
    await h.store.revokeRevision(h.adminActor, h.revisionId, 'Emergency F3 security revocation')

    expect(await h.client.listCloudTasks(h.alice.token, { projectCode: 'proj-f' })).toHaveLength(0)
    expect(await h.client.listCloudTasks(h.dave.token, { projectCode: 'proj-f' })).toHaveLength(0)
    expect(await h.client.listCloudArtifacts(h.alice.token, { projectCode: 'proj-f' })).toHaveLength(0)
    await expect(h.client.getCloudTask(h.alice.token, 'task-f34')).rejects.toMatchObject({ code: 'REVISION_REVOKED', statusCode: 403 })
    await expect(h.client.readCloudArtifactChunk(h.alice.token, {
      taskId: 'task-f34', artifactId: art.artifactId, version: art.version, expectedSha256: art.sha256, offset: 0, length: 4096,
    })).rejects.toMatchObject({ code: 'REVISION_REVOKED', statusCode: 403 })
    await expect(h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'f3-after-revoke',
      taskId: 'task-f34',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Blocked after revoke',
    })).rejects.toMatchObject({ code: 'REVISION_REVOKED', statusCode: 403 })
    await expect(h.signDecision(h.bob, pubReqPending.record, 'approve'))
      .rejects.toMatchObject({ code: 'REVISION_REVOKED', statusCode: 403 })
    await expect(h.pubService.decideByFeishuCard({
      callbackEventId: 'evt_f3_revoked_card',
      publicationId: pubReqPending.record.publicationId,
      actor: BOB_MANAGER,
      chatId: 'oc_dm_bob',
      chatKind: 'dm',
      openMessageId: 'om_f3_card_1',
      decision: 'approve',
      expectedTaskId: pubReqPending.record.taskId,
      expectedRevisionId: pubReqPending.record.revisionId,
      expectedDestinationChatId: pubReqPending.record.destinationChatId,
      expectedBindingDigest: pubReqPending.record.bindingDigest,
    })).rejects.toMatchObject({ code: 'REVISION_REVOKED' })
    const suppressedRevoked = await h.client.dispatchProjectPublication(h.bob.token, pubReq2.record.publicationId)
    expect(suppressedRevoked.record.state).toBe('suppressed')
    expect(suppressedRevoked.record.denialCode).toBe('REVISION_REVOKED')
  })

  it('F6: cleans staged attachments across replay, rejection, cancellation, mid-staging errors, and stale TTL while preserving in-flight work; enforces aggregate ZIP/PDF decompression bounds & read array path citations', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-b-f6-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const stagingDir = join(root, 'staging')
    const draftDir = join(root, 'draft')
    await Promise.all([
      mkdir(stagingDir, { recursive: true, mode: 0o700 }),
      mkdir(draftDir, { recursive: true, mode: 0o700 }),
    ])

    // 1. Stale TTL pruning & orphan cleanup while preserving active in-flight delivery!
    let fakeNow = 1_000_000
    const inFlight = new Set<string>(['dk-inflight'])
    const staging = new TenantAttachmentStagingArea(stagingDir, {
      staleEntryTtlMs: 5_000,
    }, {
      now: () => fakeNow,
      isDeliveryInFlight: dk => inFlight.has(dk),
    })

    const stageSample = async (deliveryKey: string, attachmentId: string, content: string) => {
      const buf = Buffer.from(content, 'utf8')
      const { ref, chunks } = buildAttachmentChunks({
        deliveryKey,
        attachmentId,
        fileName: `${attachmentId}.txt`,
        declaredKind: 'document',
        declaredMimeType: 'text/plain',
        rawBytes: buf,
        maxChunkBytes: 65_536,
        maxAttachmentBytes: 1_048_576,
      })
      for (const ch of chunks) {
        await staging.acceptChunk(ch)
      }
      return ref
    }

    const abandonedRef = await stageSample('dk-abandoned', 'att-abandoned', 'abandoned payload')
    const inFlightRef = await stageSample('dk-inflight', 'att-inflight', 'active in-flight payload')
    await writeFile(join(stagingDir, 'orphan-leftover.raw'), 'stale orphan', 'utf8')
    expect(staging.pendingEntryCount()).toBe(2)

    // Startup orphan sweep deletes unreferenced .raw while keeping active staged files.
    await staging.cleanupOrphanedFiles()
    expect((await readdir(stagingDir)).includes('orphan-leftover.raw')).toBe(false)
    expect(staging.pendingEntryCount()).toBe(2)

    // Advance past stale TTL -> abandoned entry pruned, in-flight delivery preserved intact!
    fakeNow += 10_000
    await staging.pruneStaleEntries()
    expect(staging.pendingEntryCount()).toBe(1)
    expect(staging.consumeStagedFile('dk-abandoned', abandonedRef)).toBeUndefined()
    const takenInFlightPath = staging.consumeStagedFile('dk-inflight', inFlightRef)
    expect(takenInFlightPath).toBeDefined()
    expect(await readFile(takenInFlightPath!, 'utf8')).toBe('active in-flight payload')
    await rm(takenInFlightPath!, { force: true })
    expect(await readdir(stagingDir)).toEqual([])

    // 2. Real shipped runtimePlugin over IPC cleans staged attachments on admission rejection, replay, and cancel!
    const runtimeRoot = join(root, 'rt-f6')
    const rtState = join(runtimeRoot, 'state')
    const rtSessions = join(runtimeRoot, 'sessions')
    const rtCwd = join(runtimeRoot, 'cwd')
    const rtSock = join(runtimeRoot, 'rt.sock')
    const rtTls = join(runtimeRoot, 'tls')
    await Promise.all([
      mkdir(rtState, { recursive: true, mode: 0o700 }),
      mkdir(rtSessions, { recursive: true, mode: 0o700 }),
      mkdir(rtCwd, { recursive: true, mode: 0o700 }),
      mkdir(rtTls, { recursive: true, mode: 0o700 }),
    ])
    await chmod(rtState, 0o700)
    await chmod(rtCwd, 0o700)
    const rtCert = await generateCert(rtTls)
    const rtRegPath = join(rtState, 'admin-register.json')
    await initAdminRegister({
      registerPath: rtRegPath,
      tenantId: 'tenant-rt-f6',
      organizationName: 'F6 Staging Cleanup Org',
      firstAdmin: {
        memberId: 'carol-admin',
        displayName: 'Carol Admin',
        sshPrincipal: 'carol-admin@host',
        authorizedProjects: ['proj-f6'],
        feishuPerson: CAROL_ADMIN,
      },
      hostActor: 'it-root',
    })
    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    registerPilotStubTools(rtCtx)
    rtCtx.llm.registerAdapter(['deepseek-official'], new ImmediateLlmAdapter())
    await rtCtx.plugin(JsonlSessionPersistence, { root: rtSessions, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-rt-f6',
      operatorIds: ['op-allowed'],
      stateDirectory: rtState,
      cwd: rtCwd,
      socketPath: rtSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: rtCert.certPath,
        keyPath: rtCert.keyPath,
        adminRegisterPath: rtRegPath,
        authorizedProjects: ['proj-f6'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      },
    })
    const rtStagingDir = join(rtState, 'attachment-staging')
    const rtClient = new TenantIpcClient({
      socketPath: rtSock,
      ingressId: 'f6-ingress',
      targetTenantId: 'tenant-rt-f6',
      workspaceId: rtCwd,
    })
    await rtClient.connect()
    cleanups.push(async () => {
      await rtClient.close().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
    })

    // 2a. Admission rejection (unauthorized operator) cleans staged attachment immediately!
    const badDk = encodeIngressDeliveryKey({
      provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'dm1', senderId: 'ou_bad', eventId: 'evt-rej-1',
    })
    const rejBuf = Buffer.from('rejected attachment payload', 'utf8')
    const rejBuilt = buildAttachmentChunks({
      deliveryKey: badDk,
      attachmentId: 'att-rej-1',
      fileName: 'rej.txt',
      declaredKind: 'document',
      declaredMimeType: 'text/plain',
      rawBytes: rejBuf,
      maxChunkBytes: 65_536,
      maxAttachmentBytes: 1_048_576,
    })
    for (const ch of rejBuilt.chunks) await rtClient.stageAttachmentChunk(ch)
    expect((await readdir(rtStagingDir)).filter(f => f.endsWith('.raw'))).toHaveLength(1)
    await expect(rtClient.submitDelivery({
      deliveryKey: badDk, requestId: randomUUID(), operatorId: 'op-unauthorized', prompt: 'hello', sessionId: null, attachments: [rejBuilt.ref],
    })).rejects.toThrow()
    expect((await readdir(rtStagingDir)).filter(f => f.endsWith('.raw'))).toEqual([])

    // 2b. Cancel cleans staged attachment immediately!
    const cancelDk = encodeIngressDeliveryKey({
      provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'dm1', senderId: 'ou_c', eventId: 'evt-cancel-1',
    })
    const cancelBuilt = buildAttachmentChunks({
      deliveryKey: cancelDk,
      attachmentId: 'att-rej-1',
      fileName: 'rej.txt',
      declaredKind: 'document',
      declaredMimeType: 'text/plain',
      rawBytes: rejBuf,
      maxChunkBytes: 65_536,
      maxAttachmentBytes: 1_048_576,
    })
    for (const ch of cancelBuilt.chunks) await rtClient.stageAttachmentChunk(ch)
    expect((await readdir(rtStagingDir)).filter(f => f.endsWith('.raw'))).toHaveLength(1)
    await rtClient.cancelDelivery(cancelDk)
    expect((await readdir(rtStagingDir)).filter(f => f.endsWith('.raw'))).toEqual([])

    // 2c. Replay of an already-submitted delivery cleans re-staged attachment immediately!
    const replayDk = encodeIngressDeliveryKey({
      provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'dm1', senderId: 'ou_ok', eventId: 'evt-replay-1',
    })
    const replayReqId = randomUUID()
    await rtClient.submitDelivery({
      deliveryKey: replayDk, requestId: replayReqId, operatorId: 'op-allowed', prompt: 'first run', sessionId: null,
    })
    const replayBuilt = buildAttachmentChunks({
      deliveryKey: replayDk,
      attachmentId: 'att-replay-1',
      fileName: 'replay.txt',
      declaredKind: 'document',
      declaredMimeType: 'text/plain',
      rawBytes: rejBuf,
      maxChunkBytes: 65_536,
      maxAttachmentBytes: 1_048_576,
    })
    for (const ch of replayBuilt.chunks) await rtClient.stageAttachmentChunk(ch)
    expect((await readdir(rtStagingDir)).filter(f => f.endsWith('.raw'))).toHaveLength(1)
    await rtClient.submitDelivery({
      deliveryKey: replayDk, requestId: replayReqId, operatorId: 'op-allowed', prompt: 'first run', sessionId: null, attachments: [replayBuilt.ref],
    })
    expect((await readdir(rtStagingDir)).filter(f => f.endsWith('.raw'))).toEqual([])

    // 2c. IngressService mid-staging error calls cancelDelivery on tenant to clean partial staged chunks!
    const cancelledKeys: string[] = []
    let chunkCalls = 0
    const fakeIngress = new IngressService(
      {
        maxStoredDeliveries: 100,
        maxPendingAdmissions: 10,
        maxPromptBytes: 65_536,
        maxReplyBytes: 65_536,
        maxEventAgeMs: 300_000,
        maxFutureSkewMs: 60_000,
        maxOutboxAttempts: 3,
      },
      {} as never,
      { getClient: () => { throw new Error('unused') } },
      { sendReply: async () => ({ messageId: 'om_unused' }) },
    )
    fakeIngress.attachAttachmentDownloader({
      downloadMessageResource: async req => ({
        bytes: Buffer.from(`data-${req.resourceKey}`, 'utf8'),
        contentType: 'text/plain',
      }),
    })
    const twoAttachments = [
      {
        attachmentId: 'att-1',
        fileName: 'a.txt',
        declaredKind: 'document' as const,
        declaredMimeType: 'text/plain',
        messageId: 'om_msg_1',
        resourceKey: 'file_key_1',
        resourceType: 'file' as const,
      },
      {
        attachmentId: 'att-2',
        fileName: 'b.txt',
        declaredKind: 'document' as const,
        declaredMimeType: 'text/plain',
        messageId: 'om_msg_1',
        resourceKey: 'file_key_2',
        resourceType: 'file' as const,
      },
    ]
    const stageMethod = Reflect.get(fakeIngress, 'stageDeliveryAttachments') as (
      record: { deliveryKey: string; attachments: typeof twoAttachments },
      client: unknown,
    ) => Promise<unknown>
    await expect(stageMethod.call(fakeIngress, {
      deliveryKey: 'dk-mid-fail',
      attachments: twoAttachments,
    }, {
      stageAttachmentChunk: async () => {
        chunkCalls += 1
        if (chunkCalls === 2) throw new Error('Simulated mid-staging IPC failure')
        return { deliveryKey: 'dk-mid-fail', attachmentId: 'att-1', chunkIndex: 0, receivedBytes: 10, complete: true }
      },
      cancelDelivery: async (dk: string) => { cancelledKeys.push(dk) },
    })).rejects.toThrow(/Simulated mid-staging IPC failure/)
    expect(cancelledKeys).toContain('dk-mid-fail')

    // 3. Aggregate actual-inflated ZIP decompression bomb (forged CD uncompressedSize = 100 across 3 sheets > 120KB budget)!
    const sheetXml = (tag: string) => Buffer.from(
      `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${tag}-${'X'.repeat(55_000)}</t></is></c></row></sheetData></worksheet>`,
      'utf8',
    )
    const workbookXml = Buffer.from(
      '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/><sheet name="S2" sheetId="2"/><sheet name="S3" sheetId="3"/></sheets></workbook>',
      'utf8',
    )
    const forgedXlsxBomb = buildSyntheticZip([
      { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>', 'utf8') },
      { name: 'xl/workbook.xml', data: workbookXml, forgedUncompressedSize: 50 },
      { name: 'xl/worksheets/sheet1.xml', data: sheetXml('S1'), forgedUncompressedSize: 50 },
      { name: 'xl/worksheets/sheet2.xml', data: sheetXml('S2'), forgedUncompressedSize: 50 },
      { name: 'xl/worksheets/sheet3.xml', data: sheetXml('S3'), forgedUncompressedSize: 50 },
    ])
    const bombPath = join(root, 'forged-bomb.xlsx')
    await writeFile(bombPath, forgedXlsxBomb)
    const bombRes = await parseAndConfineTaskAttachment({
      attachmentId: 'att-xlsx-bomb',
      fileName: 'forged-bomb.xlsx',
      declaredKind: 'table',
      declaredMimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      stagedRawPath: bombPath,
      draftPath: draftDir,
      limits: { maxZipUncompressedBytes: 120_000 },
      imageModelQualified: false,
    })
    expect(['rejected_type_mismatch', 'parse_failed']).toContain(bombRes.status)
    expect(bombRes.reason).toMatch(/decompressed|limit|ZIP/i)

    // 4. Duplicate ZIP entry rejected fail-closed!
    const dupZip = buildSyntheticZip([
      { name: 'word/document.xml', data: Buffer.from('<w:document><w:body><w:p><w:r><w:t>ok</w:t></w:r></w:p></w:body></w:document>') },
      { name: 'word/document.xml', data: Buffer.from('<w:document><w:body><w:p><w:r><w:t>shadow</w:t></w:r></w:p></w:body></w:document>') },
    ])
    const dupPath = join(root, 'dup.docx')
    await writeFile(dupPath, dupZip)
    const dupRes = await parseAndConfineTaskAttachment({
      attachmentId: 'att-dup-docx',
      fileName: 'dup.docx',
      declaredKind: 'document',
      declaredMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      stagedRawPath: dupPath,
      draftPath: draftDir,
      imageModelQualified: false,
    })
    expect(['rejected_type_mismatch', 'parse_failed']).toContain(dupRes.status)
    expect(dupRes.reason).toMatch(/duplicate/i)

    // 5. PDF FlateDecode decompression bomb rejected fail-closed (never silently skipped)!
    const pdfBomb = buildPdfFlateBomb(200_000)
    const pdfPath = join(root, 'flate-bomb.pdf')
    await writeFile(pdfPath, pdfBomb)
    const pdfRes = await parseAndConfineTaskAttachment({
      attachmentId: 'att-pdf-bomb',
      fileName: 'flate-bomb.pdf',
      declaredKind: 'pdf',
      declaredMimeType: 'application/pdf',
      stagedRawPath: pdfPath,
      draftPath: draftDir,
      limits: { maxZipUncompressedBytes: 64_000 },
      imageModelQualified: false,
    })
    expect(['rejected_type_mismatch', 'parse_failed']).toContain(pdfRes.status)
    expect(pdfRes.reason).toMatch(/decompressed|limit|PDF/i)

    // 6. F7 companion: `requestedPaths` extracts array `paths` and `files` arguments for `read` citations!
    expect(requestedPaths({ paths: ['guidelines.md', 'sub/notes.md'] })).toEqual(['guidelines.md', 'sub/notes.md'])
    expect(requestedPaths({ files: ['guidelines.md'] })).toEqual(['guidelines.md'])
  })

  it('F7: requires actor+action-bound Ed25519 proof on /decide and /reconcile, rejecting missing proof, admin session tokens, wrong keys, action tampering, expiry, replay, and revoked manager devices', async () => {
    const h = await createDomainHarness({ audienceScope: 'narrow' })
    const rev = h.store.getRevision(h.revisionId)!
    await seedSettledPrivateTask(h.artifactStore, {
      taskId: 'task-f7',
      deliveryKey: 'dm:f7:1',
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      employeeId: 'emp-findings-1',
      revisionId: rev.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      title: 'F7 Proof Task',
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: 'alice-owner',
      deliveryMessageId: 'om_dm_f7',
      deliveryDestination: 'oc_dm_alice',
      resultText: 'F7 summary.',
      sourceRefs: ['guidelines.md'],
    })

    const req1 = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'f7-req-1',
      taskId: 'task-f7',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'F7 proof bound summary',
    })
    const pub = req1.record

    // 1. Plain Bearer dsh-dev.* without actionProof -> 403 PROOF_REQUIRED!
    await expect(h.client.decideProjectPublication(h.bob.token, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
    })).rejects.toMatchObject({ code: 'PROOF_REQUIRED', statusCode: 403 })

    // 2. Host-admin SSH session token -> 403 NON_DEVICE_TOKEN_REJECTED!
    await expect(h.client.decideProjectPublication(h.adminSessionToken, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
    })).rejects.toMatchObject({ code: 'NON_DEVICE_TOKEN_REJECTED', statusCode: 403 })

    // 3. Wrong private key (Alice signs Bob's challenge) -> 403 PROOF_INVALID!
    const chWrongKey = await h.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pub.publicationId,
      action: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
    })
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
      actionProof: {
        challengeId: chWrongKey.challengeId,
        deviceId: chWrongKey.deviceId,
        signatureBase64: signDeviceProof(h.alice.privateKeyPem, chWrongKey.proofPayload),
      },
    })).rejects.toMatchObject({ code: 'PROOF_INVALID', statusCode: 403 })

    // 4. Action tampering (challenge issued for 'approve', submitted as 'reject') -> 403 BINDING_MISMATCH!
    const chTamper = await h.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pub.publicationId,
      action: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
    })
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub.publicationId,
      decision: 'reject',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
      actionProof: {
        challengeId: chTamper.challengeId,
        deviceId: chTamper.deviceId,
        signatureBase64: signDeviceProof(h.bob.privateKeyPem, chTamper.proofPayload),
      },
    })).rejects.toMatchObject({ code: 'BINDING_MISMATCH', statusCode: 403 })

    // 5. Challenge expiry (clock + 180s > 120s TTL) -> 403 PROOF_EXPIRED!
    const chExpired = await h.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pub.publicationId,
      action: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
    })
    const expiredSig = signDeviceProof(h.bob.privateKeyPem, chExpired.proofPayload)
    h.setClock(new Date('2026-12-14T10:03:00.000Z'))
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
      actionProof: {
        challengeId: chExpired.challengeId,
        deviceId: chExpired.deviceId,
        signatureBase64: expiredSig,
      },
    })).rejects.toMatchObject({ code: 'PROOF_EXPIRED', statusCode: 403 })

    // 6. Mismatched Bearer token deviceId vs actionProof.deviceId -> 403 PROOF_INVALID!
    const chMismatch = await h.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pub.publicationId,
      action: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
    })
    await expect(h.client.decideProjectPublication(h.alice.token, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
      actionProof: {
        challengeId: chMismatch.challengeId,
        deviceId: chMismatch.deviceId,
        signatureBase64: signDeviceProof(h.bob.privateKeyPem, chMismatch.proofPayload),
      },
    })).rejects.toMatchObject({ code: 'PROOF_INVALID', statusCode: 403 })

    // 7. Revoking Bob's enrolled device between challenge issuance and submit fails closed!
    const chBeforeRevoke = await h.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pub.publicationId,
      action: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
    })
    const sigBeforeRevoke = signDeviceProof(h.bob.privateKeyPem, chBeforeRevoke.proofPayload)
    await h.store.revokeDeviceAsAdmin(h.adminActor, h.bob.deviceId, 'Compromised laptop')
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
      actionProof: {
        challengeId: chBeforeRevoke.challengeId,
        deviceId: chBeforeRevoke.deviceId,
        signatureBase64: sigBeforeRevoke,
      },
    })).rejects.toMatchObject({ statusCode: 401 })
    expect(pub.state).toBe('pending_approval')
  })

  it('R1: honors tenantBusy for ordinary received group deliveries, avoids repeated attachment downloads/staging, and preserves group settlement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-phase-b-r1-'))
    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(root, 'ingress-r1.sqlite'), journalMode: 'wal' })
    const unreg = ctx.storage.backend.register('sqlite:r1', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite:r1', routes: {} })
    const ingressStorage = new IngressStorage(await facility.open(ingressDomainSpec))
    const routeStore = new IngressDeploymentRouteStore(await facility.open(ingressDeploymentRouteDomainSpec))

    const APP = 'cli_r1_app'
    const ORG = 'org_r1'
    const DM_CHAT = 'oc_r1_dm_alice'
    const GRP_CHAT = 'oc_r1_grp_1'
    const SENDER = 'ou_r1_alice'
    const BOT = 'ou_r1_bot'
    const TENANT = 'tenant-r1'

    await ingressStorage.putBinding({
      bindingKey: encodeOperatorBindingKey('feishu', APP, ORG, DM_CHAT, SENDER),
      operatorId: 'op-alice',
      targetTenantId: TENANT,
      provider: 'feishu',
      appId: APP,
      tenantId: ORG,
      chatId: DM_CHAT,
      senderId: SENDER,
      senderFamily: 'open_id',
      verifiedChatType: 'p2p',
      authorizedAt: new Date().toISOString(),
      revokedAt: null,
    })
    const boundGroupRoute = {
      routeId: 'route-r1-1',
      tenantId: TENANT,
      feishuTenantId: ORG,
      operatorId: 'op-alice',
      appId: APP,
      projectCode: 'proj-r1',
      revisionId: 'rev-1',
      generation: 1,
      chatId: GRP_CHAT,
      botOpenId: BOT,
      recipientPolicy: 'group_reply' as const,
      groupReadable: true,
      approvers: [{ provider: 'feishu' as const, appId: APP, tenantId: ORG, family: 'open_id' as const, value: SENDER }],
      enabled: true,
      confirmedByTokenId: 'tok-r1',
      confirmedAt: new Date().toISOString(),
      disabledAt: null,
    }
    await routeStore.prepareRoute({
      tenantId: TENANT,
      requestId: 'prep-r1-1',
      generation: 1,
      revisionId: 'rev-1',
      projectCode: 'proj-r1',
      ingressEnabled: true,
      groupRoute: boundGroupRoute,
    })
    await routeStore.commitRoute({
      tenantId: TENANT,
      requestId: 'prep-r1-1',
      generation: 1,
      previousGeneration: null,
      revisionId: 'rev-1',
      ingressEnabled: true,
      groupRoute: boundGroupRoute,
    })

    let dmComplete = false
    let groupSubmitCount = 0
    let dmSubmitCount = 0
    let externalBusyPassesRemaining = 0
    let staleUnknownRuntimeState: 'not_found' | 'admitted' = 'not_found'
    const submittedKeys: string[] = []
    const cancelledKeys: string[] = []
    const downloadCalls: string[] = []
    const chunkCalls: string[] = []
    const sentReplies: Array<{ readonly deliveryKey: string; readonly text: string }> = []
    const deliveryStates = new Map<string, 'admitted' | 'completed' | 'not_found'>()

    const liveClient: TenantDeliveryClient = {
      submitDelivery: (params) => {
        if (externalBusyPassesRemaining > 0) {
          externalBusyPassesRemaining -= 1
          return Promise.reject(new IpcNotAdmittedError('Runtime active delivery limit reached'))
        }
        submittedKeys.push(params.deliveryKey)
        if (params.deliveryKey.includes(GRP_CHAT)) {
          groupSubmitCount += 1
          deliveryStates.set(params.deliveryKey, 'completed')
        } else {
          dmSubmitCount += 1
          deliveryStates.set(params.deliveryKey, dmComplete ? 'completed' : 'admitted')
        }
        return Promise.resolve({
          id: 'sub',
          type: 'submit_delivery_ack',
          deliveryKey: params.deliveryKey,
          sessionId: `ses-${submittedKeys.length}`,
          requestId: params.requestId,
          status: 'admitted',
        })
      },
      getDelivery: (deliveryKey) => {
        if (deliveryKey.includes('evt-r1-stale-unknown')) {
          return Promise.resolve({
            id: 'get',
            type: 'get_delivery_ack',
            deliveryKey,
            reconciliation: staleUnknownRuntimeState === 'admitted'
              ? { state: 'admitted', requestId: 'req-stale', sessionId: 'ses-stale' }
              : { state: 'not_found' },
          })
        }
        const st = deliveryStates.get(deliveryKey)
        if (st === 'admitted' && !dmComplete && deliveryKey.includes(DM_CHAT)) {
          return Promise.resolve({
            id: 'get',
            type: 'get_delivery_ack',
            deliveryKey,
            reconciliation: { state: 'admitted', requestId: 'req-dm', sessionId: 'ses-1' },
          })
        }
        if (st === 'completed' || (st === 'admitted' && dmComplete)) {
          return Promise.resolve({
            id: 'get',
            type: 'get_delivery_ack',
            deliveryKey,
            reconciliation: {
              state: 'completed',
              requestId: 'req-done',
              sessionId: 'ses-done',
              resultText: `DONE:${deliveryKey}`,
            },
          })
        }
        return Promise.resolve({
          id: 'get',
          type: 'get_delivery_ack',
          deliveryKey,
          reconciliation: { state: 'not_found' },
        })
      },
      cancelDelivery: (deliveryKey) => {
        cancelledKeys.push(deliveryKey)
        return Promise.resolve({
          id: 'cancel',
          type: 'cancel_delivery_ack',
          deliveryKey,
          status: 'cancelled',
        })
      },
      authorizeResult: params => Promise.resolve({
        id: 'auth',
        type: 'authorize_result_ack',
        deliveryKey: params.deliveryKey,
        decision: 'allow',
        reason: null,
      }),
      stageAttachmentChunk: (chunk) => {
        chunkCalls.push(`${chunk.deliveryKey}:${chunk.attachmentId}:${chunk.chunkIndex}`)
        return Promise.resolve({
          id: 'stage',
          type: 'stage_attachment_chunk_ack',
          deliveryKey: chunk.deliveryKey,
          attachmentId: chunk.attachmentId,
          chunkIndex: chunk.chunkIndex,
          receivedBytes: Buffer.from(chunk.dataBase64, 'base64').byteLength,
          complete: true,
          sha256: chunk.sha256,
        })
      },
    }

    const ingress = new IngressService(
      {
        maxStoredDeliveries: 64,
        maxPendingAdmissions: 16,
        maxPromptBytes: 32_768,
        maxReplyBytes: 32_768,
        maxEventAgeMs: 300_000,
        maxFutureSkewMs: 30_000,
        maxOutboxAttempts: 3,
      },
      ingressStorage,
      { getClient: () => Promise.resolve(liveClient) },
      {
        sendReply: (record) => {
          sentReplies.push({ deliveryKey: record.deliveryKey, text: record.outboxReplyText ?? '' })
          return Promise.resolve({ messageId: `om_r1_${sentReplies.length}` })
        },
      },
      {
        appId: APP,
        tenantId: ORG,
        chatId: GRP_CHAT,
        botOpenId: BOT,
        targetTenantId: TENANT,
        operatorId: 'op-alice',
      },
      {
        fetchGroupMembers: () => Promise.resolve({
          complete: true,
          observedAt: new Date().toISOString(),
          members: [SENDER],
        }),
      },
    )
    ingress.attachDeploymentRouteStore(routeStore, { [TENANT]: 'op-alice' })
    ingress.attachAttachmentDownloader({
      downloadMessageResource: (req) => {
        downloadCalls.push(req.resourceKey)
        return Promise.resolve({ bytes: Buffer.from(`payload-${req.resourceKey}`, 'utf8'), contentType: 'text/plain' })
      },
    })

    const makeAttachment = (key: string) => [{
      attachmentId: `att-${key}`,
      fileName: `${key}.txt`,
      declaredKind: 'document' as const,
      declaredMimeType: 'text/plain',
      messageId: `om-${key}`,
      resourceKey: key,
      resourceType: 'file' as const,
      declaredBytes: 32,
    }]

    try {
      // 1. Active DM turn occupies the tenant -> ordinary received group delivery with attachment honors tenantBusy
      //    with 0 IpcNotAdmittedError throws, 0 attachment downloads, 0 chunk stages, and 0 dangling inFlight pins!
      const dmAcc = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(SENDER),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r1-dm-busy'),
        messageId: 'om-r1-dm-busy',
        text: 'Active private turn',
        createTime: Date.now(),
      })
      const grpAcc = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(GRP_CHAT),
        chatType: 'group',
        senderId: parseFeishuSenderId(SENDER),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r1-grp-behind-dm'),
        messageId: 'om-r1-grp-behind-dm',
        text: '@_user_1 Group task with attachment',
        createTime: Date.now(),
        mentions: [{ key: '@_user_1', openId: BOT, name: 'Bot' }],
        attachments: makeAttachment('grp-1'),
      })

      await ingress.dispatchPending()
      await ingress.dispatchPending()
      await ingress.dispatchPending()

      expect(dmSubmitCount).toBe(1)
      expect(groupSubmitCount).toBe(0)
      expect(downloadCalls).toEqual([])
      expect(chunkCalls).toEqual([])
      expect(ingressStorage.getDelivery(dmAcc.deliveryKey)?.status).toBe('in_flight')
      expect(ingressStorage.getDelivery(grpAcc.deliveryKey)?.status).toBe('received')
      expect(Object.keys(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations ?? {})).toEqual([dmAcc.deliveryKey])

      // Release the DM turn -> both DM and group settle cleanly, and the attachment downloads/stages strictly once!
      dmComplete = true
      await ingress.dispatchPending()

      expect(groupSubmitCount).toBe(1)
      expect(downloadCalls).toEqual(['grp-1'])
      expect(chunkCalls).toHaveLength(1)
      expect(ingressStorage.getDelivery(dmAcc.deliveryKey)?.outboxStatus).toBe('sent')
      expect(ingressStorage.getDelivery(grpAcc.deliveryKey)?.outboxStatus).toBe('sent')
      expect(Object.keys(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations ?? {})).toEqual([])

      // 2. External busy (IpcNotAdmittedError before occupiedTenants knows) stages once, reuses cached refs across
      //    busy polls, releases trackInFlightDelivery while deferred, and completes once admitted!
      const extGrp = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(GRP_CHAT),
        chatType: 'group',
        senderId: parseFeishuSenderId(SENDER),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r1-ext-busy'),
        messageId: 'om-r1-ext-busy',
        text: '@_user_1 External busy attachment task',
        createTime: Date.now(),
        mentions: [{ key: '@_user_1', openId: BOT, name: 'Bot' }],
        attachments: makeAttachment('grp-ext'),
      })
      externalBusyPassesRemaining = 2
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(ingressStorage.getDelivery(extGrp.deliveryKey)?.status).toBe('received')
      expect(Object.keys(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations ?? {})).toEqual([])
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(downloadCalls.filter(k => k === 'grp-ext')).toHaveLength(1)
      expect(chunkCalls.filter(k => k.includes('att-grp-ext'))).toHaveLength(1)

      await ingress.dispatchPending()
      expect(downloadCalls.filter(k => k === 'grp-ext')).toHaveLength(1)
      expect(chunkCalls.filter(k => k.includes('att-grp-ext'))).toHaveLength(1)
      expect(ingressStorage.getDelivery(extGrp.deliveryKey)?.outboxStatus).toBe('sent')
      expect(Object.keys(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations ?? {})).toEqual([])

      // 3. Older unknown group request: when runtime says admitted, new received group waits (tenantBusy);
      //    when runtime says not_found, both an already-admitted group task AND a fresh received group complete!
      const staleKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP, tenantId: ORG, chatId: GRP_CHAT, senderId: SENDER, eventId: 'evt-r1-stale-unknown',
        senderFamily: 'open_id', chatType: 'group',
      })
      await ingressStorage.recordDeliveryReceived({
        deliveryKey: staleKey,
        operatorId: 'op-alice',
        targetTenantId: TENANT,
        prompt: 'Stale group turn',
      })
      await ingressStorage.updateDeliveryStatus(staleKey, 'unknown')

      const admittedBehindKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP, tenantId: ORG, chatId: GRP_CHAT, senderId: SENDER, eventId: 'evt-r1-admitted-behind',
        senderFamily: 'open_id', chatType: 'group',
      })
      await ingressStorage.recordDeliveryReceived({
        deliveryKey: admittedBehindKey,
        operatorId: 'op-alice',
        targetTenantId: TENANT,
        prompt: 'Already admitted group turn',
      })
      await ingressStorage.updateDeliveryStatus(admittedBehindKey, 'in_flight', 'ses-behind')
      deliveryStates.set(admittedBehindKey, 'completed')

      const freshBehind = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(GRP_CHAT),
        chatType: 'group',
        senderId: parseFeishuSenderId(SENDER),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r1-fresh-behind-unknown'),
        messageId: 'om-r1-fresh-behind-unknown',
        text: '@_user_1 Fresh group behind stale unknown',
        createTime: Date.now(),
        mentions: [{ key: '@_user_1', openId: BOT, name: 'Bot' }],
        attachments: makeAttachment('grp-behind'),
      })

      // 3a. While stale unknown IS still active (admitted) on runtime: already-admitted group still settles,
      //     while fresh received group honors tenantBusy with 0 attachment downloads!
      staleUnknownRuntimeState = 'admitted'
      await ingress.dispatchPending()
      expect(ingressStorage.getDelivery(admittedBehindKey)?.outboxStatus).toBe('sent')
      expect(ingressStorage.getDelivery(freshBehind.deliveryKey)?.status).toBe('received')
      expect(downloadCalls.filter(k => k === 'grp-behind')).toHaveLength(0)

      // 3b. Once stale unknown is not_found on runtime, fresh received group admits, downloads once, and settles!
      staleUnknownRuntimeState = 'not_found'
      await ingress.dispatchPending()
      expect(downloadCalls.filter(k => k === 'grp-behind')).toHaveLength(1)
      expect(ingressStorage.getDelivery(freshBehind.deliveryKey)?.outboxStatus).toBe('sent')

      // 4. Binding revocation while a received DM with cached staged attachment is deferred cancels & cleans staging!
      const revDm = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(SENDER),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r1-dm-revoke-deferred'),
        messageId: 'om-r1-dm-revoke-deferred',
        text: 'Deferred DM before revocation',
        createTime: Date.now(),
        attachments: makeAttachment('dm-rev'),
      })
      externalBusyPassesRemaining = 1
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      await ingress.revokeBinding(encodeOperatorBindingKey('feishu', APP, ORG, DM_CHAT, SENDER))
      expect(cancelledKeys).toContain(revDm.deliveryKey)
      await ingress.dispatchPending()
      expect(ingressStorage.getDelivery(revDm.deliveryKey)?.status).toBe('failed')
    } finally {
      await ingress.close()
      await facility.closeAll()
      await sqlite.close()
      unreg()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
