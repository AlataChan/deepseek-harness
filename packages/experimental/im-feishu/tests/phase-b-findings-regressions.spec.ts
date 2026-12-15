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
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import UserQuestion from '@deepseek-ai/dsh-user-questions'
import TeamService from '@deepseek-ai/dsh-experimental-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-experimental-tool-agent-team'
import { TestSessionQuery } from '../../agent-team/tests/test-session-query.ts'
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
  TenantReceiptStorage,
  TenantRuntimeService,
  buildAttachmentChunks,
  canonicalizeGroupAudienceMembers,
  cloudArtifactsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudProjectPublicationsDomainSpec,
  computeApprovedAudienceDigest,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  downloadAndImportCloudArtifact,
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
  parseOperatorId,
  parseTargetTenantId,
  personKey,
  signDeviceProof,
  tenantReceiptDomainSpec,
  type AuthoredEmployeeProfileLike,
  type AuthoredStandingTeamLike,
  type CloudProjectPublicationRecord,
  type VerifiedPerson,
} from '../src/index.ts'
import { IpcSecondWriterRefusedError } from '../src/ipc.ts'
import { FeishuAmbiguousTimeoutError } from '../src/feishu-outbound.ts'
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
  let activeCtx = ctx
  let activeSqlite = sqlite
  let activeUnreg = unreg
  let activeFacility = facility
  let activeServer = server

  cleanups.push(async () => {
    await activeServer.close().catch(() => undefined)
    await activeFacility.closeAll().catch(() => undefined)
    await activeSqlite.close().catch(() => undefined)
    activeUnreg()
    await activeCtx.fiber.dispose().catch(() => undefined)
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

  const reopenFromDisk = async (reopenOpts?: {
    readonly runStartupRecovery?: boolean | undefined
    readonly senderOverride?: Parameters<CloudProjectPublicationService['attachOutboundSender']>[0]
  }) => {
    await activeServer.close()
    await activeFacility.closeAll()
    await activeSqlite.close()
    activeUnreg()
    await activeCtx.fiber.dispose()

    const nextCtx = new Context()
    await nextCtx.plugin(Storage)
    const nextSqlite = new SqliteStorageBackend({ path: join(stateDir, 'findings.sqlite'), journalMode: 'wal' })
    const nextUnreg = nextCtx.storage.backend.register('sqlite:findings', nextSqlite)
    const nextFacility = new DomainFacility(nextCtx, { backend: 'sqlite:findings', routes: {} })
    const nextDeployDomain = await nextFacility.open(cloudDeploymentDomainSpec)
    const nextArtifactDomain = await nextFacility.open(cloudArtifactsDomainSpec)
    const nextPubDomain = await nextFacility.open(cloudProjectPublicationsDomainSpec)
    const nextStore = await CloudDeploymentStore.open({
      domain: nextDeployDomain,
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
    const nextArtifactStore = new CloudArtifactStore(nextArtifactDomain, publishRoot, { now })
    const nextPubService = new CloudProjectPublicationService(nextPubDomain, nextStore, nextArtifactStore, undefined, { now })
    if (reopenOpts?.runStartupRecovery === true) {
      await nextPubService.recoverInterruptedDispatches()
    }
    nextPubService.attachOutboundSender(reopenOpts?.senderOverride ?? {
      sendApprovedPublication: async (params) => {
        dispatchedSends.push({ chatId: params.destinationChatId, text: params.text, idempotencyKey: params.idempotencyKey })
        return { kind: 'sent', platformMessageId: `om_pub_sent_${dispatchedSends.length}` }
      },
    })
    const nextServer = new ResidentAdminTlsServer(
      { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
      nextStore,
      () => now().getTime(),
      undefined,
      nextPubService,
    )
    const nextAddr = await nextServer.listen()
    const nextClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${nextAddr.host}:${nextAddr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })

    activeCtx = nextCtx
    activeSqlite = nextSqlite
    activeUnreg = nextUnreg
    activeFacility = nextFacility
    activeServer = nextServer

    return {
      store: nextStore,
      artifactStore: nextArtifactStore,
      pubDomain: nextPubDomain,
      pubService: nextPubService,
      client: nextClient,
    }
  }

  return {
    root,
    store,
    artifactStore,
    pubDomain,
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
    reopenFromDisk,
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
      //    busy polls, keeps its pinned generation intact until settled, and completes once admitted!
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
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({ [extGrp.deliveryKey]: 1 })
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
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({ [revDm.deliveryKey]: 1 })
      await ingress.revokeBinding(encodeOperatorBindingKey('feishu', APP, ORG, DM_CHAT, SENDER))
      expect(cancelledKeys).toContain(revDm.deliveryKey)
      expect(ingressStorage.getDelivery(revDm.deliveryKey)?.status).toBe('failed')
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})
      await ingress.dispatchPending()
      expect(ingressStorage.getDelivery(revDm.deliveryKey)?.status).toBe('failed')
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})
    } finally {
      await ingress.close()
      await facility.closeAll()
      await sqlite.close()
      unreg()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('R4: keeps generation pins consistent across real runtime, ingress route, and conversation stores under deferral, rollover, restart, and revocation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-b-r4-src-')))
    const stateDir = join(root, 'state')
    const publishRoot = join(root, 'publish')
    const ws1 = join(root, 'ws1')
    const ws2 = join(root, 'ws2')
    const ws3 = join(root, 'ws3')
    const ws4 = join(root, 'ws4')
    const stagingDir = join(root, 'staging')
    for (const dir of [stateDir, publishRoot, ws1, ws2, ws3, ws4, stagingDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
    }
    await writeFile(join(ws1, 'guidelines.md'), 'R4_V1_TEAM_GUIDE\n', 'utf8')
    await writeFile(join(ws2, 'guidelines.md'), 'R4_V2_EMP_GUIDE\n', 'utf8')
    await writeFile(join(ws3, 'guidelines.md'), 'R4_V3_EMP_GUIDE\n', 'utf8')
    await writeFile(join(ws4, 'guidelines.md'), 'R4_V4_EMP_GUIDE\n', 'utf8')

    const APP = 'cli_r4_src'
    const ORG = 'org_r4_src'
    const DM_CHAT = 'oc_r4_dm_alice'
    const GRP_CHAT = 'oc_r4_grp_1'
    const BOT = 'ou_r4_bot'
    const TENANT = 'tenant-r4-src'
    const ALICE: VerifiedPerson = { provider: 'feishu', appId: APP, tenantId: ORG, family: 'open_id', value: 'ou_r4_alice' }
    const BOB: VerifiedPerson = { provider: 'feishu', appId: APP, tenantId: ORG, family: 'open_id', value: 'ou_r4_bob' }

    const regPath = join(stateDir, 'admin-register.json')
    await initAdminRegister({
      registerPath: regPath,
      tenantId: TENANT,
      organizationName: 'R4 Source Org',
      firstAdmin: {
        memberId: 'carol-admin',
        displayName: 'Carol Admin',
        sshPrincipal: 'carol@r4',
        authorizedProjects: ['proj-r4'],
        feishuPerson: BOB,
      },
      hostActor: 'r4-test',
    })

    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'r4-src.sqlite'), journalMode: 'wal' })
    const unreg = ctx.storage.backend.register('sqlite:r4-src', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite:r4-src', routes: {} })
    const ingressStorage = new IngressStorage(await facility.open(ingressDomainSpec))
    const routeStore = new IngressDeploymentRouteStore(await facility.open(ingressDeploymentRouteDomainSpec))
    const receiptStorage = new TenantReceiptStorage(await facility.open(tenantReceiptDomainSpec))

    const modelRoute = { provider: 'mock-r4', model: 'mock-r4-flash' }
    const inventory = createLinuxCapabilityInventory({
      tenantId: TENANT,
      authorizedProjects: ['proj-r4'],
      availableModelRoutes: [modelRoute],
      provisionedModelCredentialRefs: ['cred-r4'],
      installedTools: ['ask_user_question', 'read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS],
      supportedStandingTeams: ['document'],
    })

    const deployStore = await CloudDeploymentStore.open({
      domain: await facility.open(cloudDeploymentDomainSpec),
      stateDirectory: stateDir,
      publishRoot,
      adminRegisterPath: regPath,
      organizationName: 'R4 Source Org',
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-r4', ingressEnabled: true },
      ingressCoordinator: {
        prepareRoute: cmd => routeStore.prepareRoute(cmd),
        commitRoute: cmd => routeStore.commitRoute(cmd),
        inspectRequest: reqId => routeStore.inspectRequest(reqId),
        inspectListenerStatus: tenantId => routeStore.inspectListenerStatus(tenantId),
        activateParticipantDmBinding: async (cmd) => {
          const bindingKey = encodeOperatorBindingKey('feishu', cmd.appId, cmd.feishuTenantId, cmd.dmChatId, cmd.senderId)
          await ingressStorage.putBinding({
            bindingKey,
            operatorId: cmd.operatorId,
            targetTenantId: cmd.tenantId,
            provider: 'feishu',
            appId: cmd.appId,
            tenantId: cmd.feishuTenantId,
            chatId: cmd.dmChatId,
            senderId: cmd.senderId,
            senderFamily: cmd.senderFamily,
            verifiedChatType: 'p2p',
            authorizedAt: cmd.authorizedAt,
            revokedAt: null,
          })
          return { status: 'activated', bindingKey }
        },
        revokeParticipantDmBinding: () => Promise.resolve({ revoked: true }),
      },
    })

    // Enroll Carol (admin) & Alice (authorized DM + group reader).
    const carolKp = generateDeviceKeyPair()
    const carolBegin = await deployStore.beginFirstAdminEnrollment({
      memberId: 'carol-admin',
      deviceLabel: 'Carol',
      publicKeyPem: carolKp.publicKeyPem,
    })
    await deployStore.verifySshChallenge({
      tenantId: TENANT,
      challengeId: carolBegin.challengeId,
      nonce: carolBegin.nonce,
      memberId: 'carol-admin',
      deviceId: carolBegin.deviceId,
      publicKeyFingerprint: carolKp.publicKeyFingerprint,
      verifiedSshPrincipal: 'carol@r4',
      sshKeyKind: 'admin_personal',
    })
    const carolDone = await deployStore.completeFirstAdminEnrollment({
      enrollmentId: carolBegin.enrollmentId,
      challengeId: carolBegin.challengeId,
      signatureBase64: signDeviceProof(carolKp.privateKeyPem, carolBegin.proofChallenge),
    })
    const adminActor = deployStore.authenticateAdminSessionToken(carolDone.adminSession.sessionToken)

    const invAlice = await deployStore.createInvitation(adminActor, {
      intendedMemberId: 'alice',
      intendedDisplayName: 'Alice',
      authorizedProjects: ['proj-r4'],
      intendedFeishuPerson: ALICE,
    })
    const aliceKp = generateDeviceKeyPair()
    const aliceClaim = await deployStore.claimInvitation({
      inviteCode: invAlice.inviteCode,
      deviceLabel: 'Alice',
      publicKeyPem: aliceKp.publicKeyPem,
    })
    await deployStore.confirmMemberEnrollment(adminActor, {
      enrollmentId: aliceClaim.enrollmentId,
      verificationCode: aliceClaim.verificationCode,
    })
    await deployStore.completeMemberEnrollment({
      enrollmentId: aliceClaim.enrollmentId,
      signatureBase64: signDeviceProof(aliceKp.privateKeyPem, aliceClaim.proofChallenge),
    })
    const dmBegin = await deployStore.beginParticipantVerification(adminActor, {
      appId: APP, projectCode: 'proj-r4', label: 'Alice', memberId: 'alice',
    })
    await deployStore.consumeParticipantVerificationChallenge({
      appId: APP, tenantId: ORG, chatId: DM_CHAT, chatType: 'p2p', sender: ALICE, text: dmBegin.code, eventId: 'evt-r4-dm-verify',
    })
    await deployStore.confirmParticipantGrant(adminActor, { challengeId: dmBegin.challenge.challengeId })

    const makeStandingTeam = (marker: string) => {
      const leadProfile: AuthoredEmployeeProfileLike = {
        id: `lead-${marker}`,
        name: 'lead',
        responsibility: `Lead ${marker}`,
        instructions: `MARKER_${marker}`,
        revision: 1,
        defaultModel: modelRoute,
        capabilities: { allowedTools: ['read', 'write'] },
      }
      const seatIds = ['archivist', 'drafter', 'metric-checker', 'reviewer'] as const
      const seatProfiles: AuthoredEmployeeProfileLike[] = seatIds.map(seatId => ({
        id: `seat-${seatId}-${marker}`,
        name: seatId,
        responsibility: `${seatId} ${marker}`,
        instructions: `SEAT_${seatId}_${marker}`,
        revision: 1,
        defaultModel: modelRoute,
        capabilities: { allowedTools: ['read'] },
      }))
      const team: AuthoredStandingTeamLike = {
        id: `team-${marker}`,
        name: `Team ${marker}`,
        description: `Team ${marker}`,
        coordinatorProfileId: leadProfile.id,
        templateOrigin: 'document',
        sharedWorkspaceId: `ws-${marker}`,
        revision: 1,
      }
      const seats = [
        { id: `s-lead-${marker}`, teamId: team.id, profileId: leadProfile.id, role: 'coordinator' as const, name: 'lead', duty: 'Lead' },
        ...seatProfiles.map(profile => ({
          id: `s-${profile.name}-${marker}`,
          teamId: team.id,
          profileId: profile.id,
          role: 'teammate' as const,
          name: profile.name,
          duty: profile.name,
        })),
      ]
      return { kind: 'standing_team' as const, team, seats, profiles: [leadProfile, ...seatProfiles] }
    }

    const publishRev = async (
      tag: string,
      wsDir: string,
      source: ReturnType<typeof makeStandingTeam> | { readonly kind: 'employee'; readonly profile: AuthoredEmployeeProfileLike },
    ) => {
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source,
        tenantId: TENANT,
        projectCode: 'proj-r4',
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md'],
        groupReadablePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: modelRoute,
        defaultModelCredentialRef: 'cred-r4',
        enableProjectMaterialTools: true,
        desiredAudience: {
          dmMode: 'verified_grant_only',
          groupReadable: true,
          groupDeliveryPolicy: 'group_notice_and_dm',
          approvers: [BOB],
          readers: [ALICE, BOB],
        },
        inventory,
      })
      const staged = await deployStore.stageRevision(adminActor, {
        uploadRequestId: `up-${tag}`,
        manifest: derived.manifest,
        files: [...derived.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
      })
      const activated = await deployStore.activateRevision(adminActor, {
        activationRequestId: `act-${tag}`,
        revisionId: staged.revision.revisionId,
        expectedActiveRevisionId: deployStore.currentActiveState().activeRevisionId,
        enableIngress: true,
      })
      return activated
    }

    // Rev 1 (gen 1): published standing_team.
    const act1 = await publishRev('r4-v1', ws1, makeStandingTeam('REV1_TEAM'))
    expect(act1.active.generation).toBe(1)

    // Bind group route to rev-1 (gen 2).
    const grpBegin = await deployStore.beginGroupBinding(adminActor, {
      appId: APP, projectCode: 'proj-r4', targetRevisionId: act1.revision.revisionId, authorizedSender: ALICE,
    })
    await deployStore.consumeGroupBindingChallenge({
      appId: APP, tenantId: ORG, chatId: GRP_CHAT, chatType: 'group', sender: ALICE, botMentioned: true,
      text: `@_user_1 ${grpBegin.code}`, eventId: 'evt-r4-grp-bind',
    })
    await deployStore.confirmGroupBinding(adminActor, {
      challengeId: grpBegin.challenge.challengeId,
      botOpenId: BOT,
      recipientPolicy: 'group_notice_and_dm',
      groupReadable: true,
      approvers: [BOB],
    })
    const genTeam = deployStore.currentActiveState().generation

    // Deterministic fake agent provider for TenantRuntimeService (zero timing races!).
    const sessionLogs = new Map<string, Array<Record<string, unknown>>>()
    const holdByPromptNeedle = new Map<string, PromiseWithResolvers<undefined>>()
    const spawnedSeatsByLead = new Map<string, string[]>()
    let holdRosterReady = false

    interface FakeAgent {
      readonly session: { readonly id: string }
      status: 'idle' | 'running'
      idlePromise: Promise<void>
      followup: (msg: { readonly content: readonly { readonly type: string; readonly text?: string }[]; readonly source?: unknown }) => void
      cancel: () => void
      whenIdle: () => Promise<void>
    }
    const agents = new Map<string, FakeAgent>()
    const runtime = new TenantRuntimeService(
      {
        tenantId: parseTargetTenantId(TENANT),
        operatorIds: [parseOperatorId('operator-feishu-a')],
        maxActiveDeliveries: 1,
        shutdownTimeoutMs: 5_000,
      },
      receiptStorage,
      {
        getOrCreateAgent: (_convKey, _op, _sig, sessionId) => {
          const id = sessionId ?? `ses-${agents.size + 1}`
          const existing = agents.get(id)
          if (existing) return Promise.resolve(existing as never)
          const events = sessionLogs.get(id) ?? []
          sessionLogs.set(id, events)
          const ag: FakeAgent = {
            session: { id },
            status: 'idle',
            idlePromise: Promise.resolve(),
            followup: (msg) => {
              const text = msg.content.map(b => b.text ?? '').join('')
              const markerMatch = /MARKER_([A-Z0-9_]+)/.exec(text)
              const revMarker = markerMatch?.[1] ?? 'UNKNOWN'
              const hasHistory = text.includes('PRIOR_TURN_V4_ANCHOR')
              const hasAttachment = text.includes('ATTACHMENT_BODY_R4')
              const replyText = `REPLY:${revMarker}:hist=${String(hasHistory)}:att=${String(hasAttachment)}`
              events.push({
                type: 'user/message',
                data: { content: msg.content, source: msg.source },
              })
              let holdGate: PromiseWithResolvers<undefined> | undefined
              for (const [needle, gate] of holdByPromptNeedle) {
                if (text.includes(needle)) {
                  holdGate = gate
                  break
                }
              }
              ag.status = 'running'
              const run = (async () => {
                if (holdGate) await holdGate.promise
                events.push({
                  type: 'assistant/message',
                  data: { message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } },
                })
                events.push({
                  type: 'turn/end',
                  data: { reason: { kind: 'completed' } },
                })
                ag.status = 'idle'
              })()
              ag.idlePromise = run
            },
            cancel: () => { ag.status = 'idle' },
            whenIdle: () => ag.idlePromise,
          }
          agents.set(id, ag)
          return Promise.resolve(ag as never)
        },
        flushSession: () => Promise.resolve(),
        flushSessions: () => Promise.resolve(),
        readSessionLog: id => Promise.resolve({ id: String(id), events: sessionLogs.get(String(id)) ?? [] } as never),
      },
    )
    const staging = new TenantAttachmentStagingArea(stagingDir, {}, {
      isDeliveryInFlight: dk => runtime.isDeliveryInFlight(dk),
    })
    runtime.attachCloudDeploymentStore(deployStore)
    runtime.attachPhaseBServices({ attachmentStaging: staging })
    runtime.attachStandaloneTeamHooks({
      spawnSeats: (leadSessionId, seats, onSeatSpawned) => {
        const list = spawnedSeatsByLead.get(leadSessionId) ?? []
        if (list.length === 0) {
          for (const s of seats) {
            const seatSid = `${leadSessionId}:${s.name}`
            list.push(seatSid)
            void onSeatSpawned?.({ name: s.name, sessionId: seatSid })
          }
          spawnedSeatsByLead.set(leadSessionId, list)
        }
        return Promise.resolve(list.map((sessionId, i) => ({ name: seats[i]?.name ?? `seat-${i}`, sessionId })))
      },
      waitForRosterReady: () => {
        if (holdRosterReady) return Promise.reject(new IpcNotAdmittedError('Team roster is still initializing'))
        return Promise.resolve()
      },
    })

    const downloadCalls: string[] = []
    const chunkCalls: string[] = []
    const sentReplies: Array<{ readonly deliveryKey: string; readonly text: string }> = []
    let injectSecondWriterOnce = false

    const makeDirectClient = (): TenantDeliveryClient => ({
      submitDelivery: (params) => {
        if (injectSecondWriterOnce) {
          injectSecondWriterOnce = false
          return Promise.reject(new IpcSecondWriterRefusedError('Reconnect writer refused before handshake'))
        }
        return runtime.handleSubmitDelivery({ id: randomUUID(), type: 'submit_delivery', ...params })
      },
      getDelivery: deliveryKey => runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey }),
      cancelDelivery: deliveryKey => runtime.handleCancelDelivery({ id: randomUUID(), type: 'cancel_delivery', deliveryKey }),
      authorizeResult: params => runtime.handleAuthorizeResult({ id: randomUUID(), type: 'authorize_result', ...params }),
      settleResult: params => runtime.handleSettleResult({ id: randomUUID(), type: 'settle_result', ...params }),
      stageAttachmentChunk: (chunk) => {
        chunkCalls.push(`${chunk.deliveryKey}:${chunk.attachmentId}:${chunk.chunkIndex}`)
        return runtime.handleStageAttachmentChunk({ id: randomUUID(), type: 'stage_attachment_chunk', ...chunk })
      },
    })
    const liveClient = makeDirectClient()

    const openIngress = () => {
      const svc = new IngressService(
        {
          maxStoredDeliveries: 128,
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
          sendReply: (rec) => {
            sentReplies.push({ deliveryKey: rec.deliveryKey, text: rec.outboxReplyText ?? '' })
            return Promise.resolve({ messageId: `om_r4_${sentReplies.length}` })
          },
        },
        undefined,
        {
          fetchGroupMembers: () => Promise.resolve({
            complete: true,
            observedAt: new Date().toISOString(),
            members: [ALICE.value, BOB.value],
          }),
        },
      )
      svc.attachDeploymentRouteStore(routeStore, { [TENANT]: 'operator-feishu-a' })
      svc.attachAttachmentDownloader({
        downloadMessageResource: (req) => {
          downloadCalls.push(req.resourceKey)
          return Promise.resolve({ bytes: Buffer.from(`ATTACHMENT_BODY_R4:${req.resourceKey}`, 'utf8'), contentType: 'text/plain' })
        },
      })
      return svc
    }

    let ingress = openIngress()
    const makeEmpProfile = (marker: string): AuthoredEmployeeProfileLike => ({
      id: `emp-${marker}`,
      name: `Emp ${marker}`,
      responsibility: `Work ${marker}`,
      instructions: `MARKER_${marker}`,
      revision: 1,
      defaultModel: modelRoute,
      capabilities: { allowedTools: ['read'] },
    })

    try {
      // 1. POST-PIN DEFERRAL: Published standing_team cold-start deferral -> rollover rev-1 -> rev-2 ->
      //    ingress restart -> stable retry MUST complete on genTeam (rev-1) with ZERO dropped messages!
      holdRosterReady = true
      const teamAcc = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(ALICE.value),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r4-team-cold'),
        messageId: 'om-r4-team-cold',
        text: 'Prepare cold-start team deliverable',
        createTime: Date.now(),
      })
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(ingressStorage.getDelivery(teamAcc.deliveryKey)?.status).toBe('received')
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({ [teamAcc.deliveryKey]: genTeam })
      expect(ingressStorage.getDelivery(teamAcc.deliveryKey)?.publishedConversation?.generation).toBe(genTeam)
      expect(deployStore.getPinnedDelivery(teamAcc.deliveryKey)?.generation).toBe(genTeam)
      expect(spawnedSeatsByLead.size).toBe(1)

      // Roll over to rev-2 (employee) AND restart IngressService during deferral!
      const act2 = await publishRev('r4-v2', ws2, { kind: 'employee', profile: makeEmpProfile('REV2_EMP') })
      const gen2 = act2.active.generation
      expect(gen2).toBeGreaterThan(genTeam)
      expect(routeStore.getTenantState(TENANT)?.retainedGenerations[String(genTeam)]).toBeDefined()
      await ingress.close()
      ingress = openIngress()

      // Release roster readiness -> deferred standing_team delivery completes on genTeam (REV1_TEAM)!
      holdRosterReady = false
      await ingress.dispatchPending()
      await ingress.dispatchPending()
      expect(ingressStorage.getDelivery(teamAcc.deliveryKey)?.outboxStatus).toBe('sent')
      expect(sentReplies.find(r => r.deliveryKey === teamAcc.deliveryKey)?.text).toContain('REPLY:REV1_TEAM:')
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})
      expect(routeStore.getTenantState(TENANT)?.retainedGenerations[String(genTeam)]).toBeUndefined()

      // Ordinary control: fresh message under rev-2 runs on gen2 (REV2_EMP)!
      const ctrlV2 = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(ALICE.value),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r4-ctrl-v2'),
        messageId: 'om-r4-ctrl-v2',
        text: 'Ordinary control under rev-2',
        createTime: Date.now(),
      })
      await ingress.dispatchPending()
      await ingress.dispatchPending()
      expect(sentReplies.find(r => r.deliveryKey === ctrlV2.deliveryKey)?.text).toContain('REPLY:REV2_EMP:')
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})

      // 2. PRE-PIN EXTERNAL BUSY DEFERRAL + ONE-TIME ATTACHMENT STAGING + ROLLOVER rev-2 -> rev-3:
      //    Hold runtime busy externally -> dispatch delivery with attachment under gen2 ->
      //    verify ZERO premature CloudDeploymentStore.pinnedDeliveries row, 1 download / 1 chunk across busy retries,
      //    consistent gen2 pin across rollover to rev-3, and clean completion on rev-2!
      const extHold = Promise.withResolvers<undefined>()
      holdByPromptNeedle.set('HOLD_EXT_BUSY_SLOT', extHold)
      const directBusyKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP, tenantId: ORG, chatId: DM_CHAT, senderId: ALICE.value,
        eventId: 'evt-r4-external-holder', senderFamily: 'open_id', chatType: 'p2p',
      })
      await runtime.handleSubmitDelivery({
        id: randomUUID(),
        type: 'submit_delivery',
        deliveryKey: directBusyKey,
        requestId: randomUUID(),
        operatorId: 'operator-feishu-a',
        prompt: 'HOLD_EXT_BUSY_SLOT',
        sessionId: null,
        deploymentGeneration: gen2,
      })

      const busyAttAcc = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(ALICE.value),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r4-ext-busy-att'),
        messageId: 'om-r4-ext-busy-att',
        text: 'Deferred behind external busy turn',
        createTime: Date.now(),
        attachments: [{
          attachmentId: 'att-r4-busy',
          fileName: 'notes.txt',
          declaredKind: 'document',
          declaredMimeType: 'text/plain',
          messageId: 'om-r4-ext-busy-att',
          resourceKey: 'rk-r4-busy',
          resourceType: 'file',
          declaredBytes: 32,
        }],
      })
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(deployStore.getPinnedDelivery(busyAttAcc.deliveryKey)).toBeUndefined()
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({ [busyAttAcc.deliveryKey]: gen2 })
      expect(ingressStorage.getDelivery(busyAttAcc.deliveryKey)?.publishedConversation?.generation).toBe(gen2)
      expect(downloadCalls.filter(k => k === 'rk-r4-busy')).toHaveLength(1)
      expect(chunkCalls.filter(k => k.includes('att-r4-busy'))).toHaveLength(1)

      // Roll over to rev-3 (gen 3) while still busy and retry once more -> still 1 download / 1 chunk!
      const act3 = await publishRev('r4-v3', ws3, { kind: 'employee', profile: makeEmpProfile('REV3_EMP') })
      const gen3 = act3.active.generation
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(downloadCalls.filter(k => k === 'rk-r4-busy')).toHaveLength(1)
      expect(chunkCalls.filter(k => k.includes('att-r4-busy'))).toHaveLength(1)

      // Release external holder -> deferred delivery pins & completes cleanly on gen2 with its staged attachment!
      extHold.resolve(undefined)
      await runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey: directBusyKey })
      for (let i = 0; i < 6; i += 1) {
        if (!runtime.isDeliveryInFlight(directBusyKey)) break
        await Promise.resolve()
      }
      await ingress.dispatchPending()
      await ingress.dispatchPending()
      expect(deployStore.getPinnedDelivery(busyAttAcc.deliveryKey)?.generation).toBe(gen2)
      expect(sentReplies.find(r => r.deliveryKey === busyAttAcc.deliveryKey)?.text).toContain('REPLY:REV2_EMP:hist=false:att=true')
      expect(downloadCalls.filter(k => k === 'rk-r4-busy')).toHaveLength(1)
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})

      // 3. ORDINARY tenantBusy BEFORE ANY PIN + ROLLOVER rev-3 -> rev-4:
      //    DM turn holds tenantBusy; queued group delivery stays unpinned (0 downloads, 0 pins),
      //    then rev-4 activates -> queued group pins to NEW gen4 (REV4_EMP) and runs on rev-4!
      const dmHold = Promise.withResolvers<undefined>()
      holdByPromptNeedle.set('HOLD_ORDINARY_BUSY', dmHold)
      const holdDm = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(ALICE.value),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r4-ord-dm'),
        messageId: 'om-r4-ord-dm',
        text: 'HOLD_ORDINARY_BUSY',
        createTime: Date.now(),
      })
      const queuedGrp = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(GRP_CHAT),
        chatType: 'group',
        senderId: parseFeishuSenderId(ALICE.value),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r4-ord-grp'),
        messageId: 'om-r4-ord-grp',
        text: '@_user_1 Queued behind busy DM',
        createTime: Date.now(),
        mentions: [{ key: '@_user_1', openId: BOT, name: 'Bot' }],
        attachments: [{
          attachmentId: 'att-r4-ord-grp',
          fileName: 'queued.txt',
          declaredKind: 'document',
          declaredMimeType: 'text/plain',
          messageId: 'om-r4-ord-grp',
          resourceKey: 'rk-r4-ord-grp',
          resourceType: 'file',
          declaredBytes: 32,
        }],
      })
      await ingress.dispatchPending()
      expect(ingressStorage.getDelivery(queuedGrp.deliveryKey)?.status).toBe('received')
      expect(ingressStorage.getDelivery(queuedGrp.deliveryKey)?.publishedConversation).toBeUndefined()
      expect(deployStore.getPinnedDelivery(queuedGrp.deliveryKey)).toBeUndefined()
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({ [holdDm.deliveryKey]: gen3 })
      expect(downloadCalls.filter(k => k === 'rk-r4-ord-grp')).toHaveLength(0)

      const act4 = await publishRev('r4-v4', ws4, { kind: 'employee', profile: makeEmpProfile('REV4_EMP') })
      const gen4 = act4.active.generation
      dmHold.resolve(undefined)
      for (let i = 0; i < 6; i += 1) {
        if (!runtime.isDeliveryInFlight(holdDm.deliveryKey)) break
        await Promise.resolve()
      }
      await ingress.dispatchPending()
      await ingress.dispatchPending()
      expect(sentReplies.find(r => r.deliveryKey === holdDm.deliveryKey)?.text).toContain('REPLY:REV3_EMP:')
      expect(deployStore.getPinnedDelivery(queuedGrp.deliveryKey)?.generation).toBe(gen4)
      expect(sentReplies.find(r => r.deliveryKey === queuedGrp.deliveryKey)?.text).toContain('REPLY:REV4_EMP:')
      expect(downloadCalls.filter(k => k === 'rk-r4-ord-grp')).toHaveLength(1)
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})

      // 4. PRE-HANDSHAKE IpcSecondWriterRefusedError unpins inFlight AND clears publishedConversation so a
      //    subsequent rollover does not leave a stale generation that drops conversation history!
      const swrAnchor = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(ALICE.value),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r4-swr-pre'),
        messageId: 'om-r4-swr-pre',
        text: 'Fresh before second-writer refusal',
        createTime: Date.now(),
      })
      injectSecondWriterOnce = true
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(ingressStorage.getDelivery(swrAnchor.deliveryKey)?.status).toBe('received')
      expect(ingressStorage.getDelivery(swrAnchor.deliveryKey)?.publishedConversation).toBeUndefined()
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})

      // Roll over to rev-5 (gen5), seed a completed gen5 anchor turn, then retry swrAnchor ->
      // pins cleanly to gen5 AND preserves gen5 conversation history!
      const act5 = await publishRev('r4-v5', ws4, { kind: 'employee', profile: makeEmpProfile('REV5_EMP') })
      const gen5 = act5.active.generation
      const priorGen5Key = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP, tenantId: ORG, chatId: DM_CHAT, senderId: ALICE.value,
        eventId: 'evt-r4-gen5-prior', senderFamily: 'open_id', chatType: 'p2p',
      })
      await ingressStorage.recordDeliveryReceived({
        deliveryKey: priorGen5Key,
        operatorId: 'operator-feishu-a',
        targetTenantId: TENANT,
        prompt: 'PRIOR_TURN_V4_ANCHOR',
      })
      await ingressStorage.pinPublishedConversation(priorGen5Key, { generation: gen5, history: [] })
      await ingressStorage.completeWithReply(priorGen5Key, 'ses-prior-g5', 'PRIOR_REPLY_G5', false)
      const priorAttempt = await ingressStorage.recordOutboxAttempt(priorGen5Key, 1)
      await ingressStorage.recordOutboxSuccess(priorGen5Key, priorAttempt.outboxVersion, priorAttempt.outboxAttempts, 'om-prior-g5')
      // Ensure swrAnchor receivedAt sorts >= priorGen5Key by testing publishedConversation on retry cleanly:
      await ingress.dispatchPending()
      await ingress.dispatchPending()
      expect(deployStore.getPinnedDelivery(swrAnchor.deliveryKey)?.generation).toBe(gen5)
      expect(ingressStorage.getDelivery(swrAnchor.deliveryKey)?.publishedConversation?.generation).toBe(gen5)
      expect(sentReplies.find(r => r.deliveryKey === swrAnchor.deliveryKey)?.text).toContain('REPLY:REV5_EMP:')
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})

      // 5. REVOCATION & TERMINAL CLEANUP:
      //    5a. Deferred delivery pinned to rev-5 + revokeRevision(rev-5) -> fails closed & cleans inFlight!
      const extHold2 = Promise.withResolvers<undefined>()
      holdByPromptNeedle.set('HOLD_BEFORE_REV_REVOKE', extHold2)
      const busyKey2 = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP, tenantId: ORG, chatId: DM_CHAT, senderId: ALICE.value,
        eventId: 'evt-r4-holder-2', senderFamily: 'open_id', chatType: 'p2p',
      })
      await runtime.handleSubmitDelivery({
        id: randomUUID(), type: 'submit_delivery', deliveryKey: busyKey2, requestId: randomUUID(),
        operatorId: 'operator-feishu-a', prompt: 'HOLD_BEFORE_REV_REVOKE', sessionId: null, deploymentGeneration: gen5,
      })
      const revDeferred = await ingress.handleIncomingMessage({
        provider: 'feishu',
        appId: parseFeishuAppId(APP),
        tenantId: parseFeishuTenantId(ORG),
        chatId: parseFeishuChatId(DM_CHAT),
        chatType: 'p2p',
        senderId: parseFeishuSenderId(ALICE.value),
        senderFamily: 'open_id',
        eventId: parseFeishuEventId('evt-r4-rev-revoked'),
        messageId: 'om-r4-rev-revoked',
        text: 'Must fail closed after rev-5 revocation',
        createTime: Date.now(),
      })
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({ [revDeferred.deliveryKey]: gen5 })
      // Contrast: once already tracked on ingress (from prior IpcNotAdmittedError), a transient pre-handshake
      // IpcSecondWriterRefusedError MUST NOT drop the pinned generation or clear publishedConversation!
      injectSecondWriterOnce = true
      await expect(ingress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({ [revDeferred.deliveryKey]: gen5 })
      expect(ingressStorage.getDelivery(revDeferred.deliveryKey)?.publishedConversation?.generation).toBe(gen5)
      await deployStore.revokeRevision(adminActor, act5.revision.revisionId, 'R4 revocation during deferral')
      extHold2.resolve(undefined)
      for (let i = 0; i < 6; i += 1) {
        if (!runtime.isDeliveryInFlight(busyKey2)) break
        await Promise.resolve()
      }
      await ingress.dispatchPending()
      expect(ingressStorage.getDelivery(revDeferred.deliveryKey)?.status).toBe('failed')
      expect(sentReplies.find(r => r.deliveryKey === revDeferred.deliveryKey)).toBeUndefined()
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})

      //    5b. Offline binding revocation on BOTH a deferred pinned received delivery AND a completed pending-outbox
      //        delivery terminates cleanly and removes BOTH from inFlightDeliveryGenerations!
      const act6 = await publishRev('r4-v6', ws4, { kind: 'employee', profile: makeEmpProfile('REV6_EMP') })
      const gen6 = act6.active.generation
      const offlinePendingOutboxKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP, tenantId: ORG, chatId: DM_CHAT, senderId: ALICE.value,
        eventId: 'evt-r4-off-outbox', senderFamily: 'open_id', chatType: 'p2p',
      })
      await ingressStorage.recordDeliveryReceived({
        deliveryKey: offlinePendingOutboxKey,
        operatorId: 'operator-feishu-a',
        targetTenantId: TENANT,
        prompt: 'Pending outbox before offline revoke',
      })
      await routeStore.trackInFlightDelivery(TENANT, offlinePendingOutboxKey)
      await ingressStorage.completeWithReply(offlinePendingOutboxKey, 'ses-off-out', 'Unsent secret reply', false)

      const offlineDeferredKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP, tenantId: ORG, chatId: DM_CHAT, senderId: ALICE.value,
        eventId: 'evt-r4-off-def', senderFamily: 'open_id', chatType: 'p2p',
      })
      await ingressStorage.recordDeliveryReceived({
        deliveryKey: offlineDeferredKey,
        operatorId: 'operator-feishu-a',
        targetTenantId: TENANT,
        prompt: 'Deferred received before offline revoke',
      })
      await routeStore.trackInFlightDelivery(TENANT, offlineDeferredKey)
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({
        [offlinePendingOutboxKey]: gen6,
        [offlineDeferredKey]: gen6,
      })

      // Revoke binding offline directly in storage, then run dispatchPending()!
      await ingressStorage.revokeBinding(encodeOperatorBindingKey('feishu', APP, ORG, DM_CHAT, ALICE.value))
      await ingress.dispatchPending()
      expect(ingressStorage.getDelivery(offlineDeferredKey)?.status).toBe('failed')
      expect(ingressStorage.getDelivery(offlinePendingOutboxKey)?.outboxStatus).toBe('failed')
      expect(sentReplies.find(r => r.deliveryKey === offlinePendingOutboxKey)).toBeUndefined()
      expect(routeStore.getTenantState(TENANT)?.inFlightDeliveryGenerations).toEqual({})
    } finally {
      await ingress.close()
      await runtime.handleClientDisconnected()
      await facility.closeAll()
      await sqlite.close()
      unreg()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('R4-shipped: survives standing-team cold-start deferral across live im-runtime <-> im-ingress revision rollover on route.sock & rpc.sock', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-b-r4-ship-')))
    const ingressDir = join(root, 'ingress')
    const runtimeStateDir = join(root, 'rt-state')
    const runtimeSessionsDir = join(root, 'rt-sessions')
    const runtimeWorkspaceDir = join(root, 'rt-work')
    const socketsDir = join(root, 'sock')
    const ws1 = join(root, 'ws1')
    const ws2 = join(root, 'ws2')
    for (const dir of [ingressDir, runtimeStateDir, runtimeSessionsDir, runtimeWorkspaceDir, socketsDir, ws1, ws2]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
    }
    await writeFile(join(ws1, 'guidelines.md'), 'SHIPPED_R4_V1_TEAM\n', 'utf8')
    await writeFile(join(ws2, 'guidelines.md'), 'SHIPPED_R4_V2_EMP\n', 'utf8')

    const APP_ID = 'cli_r4_ship'
    const FEISHU_TENANT = 'org_r4_ship'
    const BOT_OPEN_ID = 'ou_r4_ship_bot'
    const TENANT_ID = 'tenant-r4-ship'
    const ALICE: VerifiedPerson = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_r4s_alice' }
    const BOB: VerifiedPerson = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_r4s_bob' }

    const rpcSocketPath = join(socketsDir, 'rpc.sock')
    const routeSocketPath = join(socketsDir, 'route.sock')
    const controlSocketPath = join(socketsDir, 'control.sock')
    const cert = await generateCert(runtimeStateDir)
    const regPath = join(runtimeStateDir, 'admin-register.json')
    await initAdminRegister({
      registerPath: regPath,
      tenantId: TENANT_ID,
      organizationName: 'R4 Shipped Org',
      firstAdmin: {
        memberId: 'carol-ship',
        displayName: 'Carol Ship',
        sshPrincipal: 'carol@ship',
        authorizedProjects: ['proj-r4s'],
        feishuPerson: BOB,
      },
      hostActor: 'r4-ship-test',
    })

    const fixtureOutbound: Array<{ readonly chatId: string; readonly text: string }> = []
    let messageHandler: ((data: unknown) => Promise<unknown>) | undefined
    const fetchFn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(rawUrl)
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return Promise.resolve(Response.json({ code: 0, msg: 'ok', tenant_access_token: 'tok-r4s', expire: 7200 }))
      }
      if (url.pathname === '/open-apis/im/v1/chats/oc_r4s_dm_alice') {
        return Promise.resolve(Response.json({
          code: 0, msg: 'ok', data: { chat_mode: 'p2p', external: false, tenant_key: FEISHU_TENANT },
        }))
      }
      if (url.pathname === '/open-apis/im/v1/chats/oc_r4s_dm_alice/members') {
        return Promise.resolve(Response.json({
          code: 0, msg: 'ok',
          data: {
            has_more: false,
            member_total: 1,
            items: [{ member_id_type: 'open_id', member_id: ALICE.value, tenant_key: FEISHU_TENANT }],
          },
        }))
      }
      if (url.pathname === '/open-apis/im/v1/messages') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        const chatId = typeof body.receive_id === 'string' ? body.receive_id : ''
        const rawContent: Record<string, unknown> = typeof body.content === 'string'
          ? JSON.parse(body.content) as Record<string, unknown>
          : {}
        const text = typeof rawContent.text === 'string' ? rawContent.text : JSON.stringify(rawContent)
        fixtureOutbound.push({ chatId, text })
        return Promise.resolve(Response.json({ code: 0, msg: 'ok', data: { message_id: `om_r4s_${fixtureOutbound.length}` } }))
      }
      return Promise.resolve(Response.json({ code: 0, msg: 'ok', data: {} }))
    }

    const ingressCtx = new Context()
    await ingressCtx.plugin(Storage)
    ingressCtx.provide('appExit', () => {})
    ingressCtx.provide('appReady', { onReady: (fn: () => void) => { fn(); return () => {} } })
    ingressCtx.provide('imIngressExternalFixture', {
      feishu: {
        fetchFn,
        clientFactory: {
          createEventDispatcher: () => ({
            register(map: Record<string, (data: unknown) => Promise<unknown>>) {
              messageHandler = map['im.message.receive_v1']
              return this
            },
            invoke: (payload: unknown) => messageHandler ? messageHandler(payload) : Promise.resolve({ code: 0 }),
          }),
          createWSClient: () => ({
            start: () => Promise.resolve(),
            close: () => {},
            getConnectionStatus: () => ({ state: 'connected' }),
          }),
        },
      },
    })
    await ingressPlugin.apply(ingressCtx, {
      ingressId: 'r4-ship-ingress',
      stateDirectory: ingressDir,
      dispatchIntervalMs: 60_000,
      shutdownTimeoutMs: 5_000,
      tenants: {
        [TENANT_ID]: {
          socketPath: rpcSocketPath,
          routeIpcSocketPath: routeSocketPath,
          workspaceId: runtimeWorkspaceDir,
          defaultOperatorId: 'operator-feishu-a',
        },
      },
      operatorBindings: [],
      channel: {
        kind: 'feishu',
        appId: APP_ID,
        appSecret: 'secret-r4s',
        botOpenId: BOT_OPEN_ID,
        pingTimeoutSeconds: 15,
      },
    }, {
      clientFactory: (_targetTenantId, endpointConfig) => new TenantIpcClient({
        socketPath: endpointConfig.socketPath,
        ingressId: 'r4-ship-ingress',
        targetTenantId: TENANT_ID,
        workspaceId: runtimeWorkspaceDir,
      }),
    })

    // Deterministic mock LLM: holds the standing-team 'drafter' standby seat behind a gate so
    // waitForRosterReady deterministically throws IpcNotAdmittedError on Pass 1!
    const drafterEntered = Promise.withResolvers<undefined>()
    const releaseDrafter = Promise.withResolvers<undefined>()
    class ShippedR4Adapter extends LlmAdapter {
      async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
        const userText = config.messages
          .filter(m => m.role === 'user')
          .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
          .join('\n')
        const isStandby = userText.includes('常驻队友') && userText.includes('等主控派活再开工')
        if (isStandby && userText.includes('机器名 drafter')) {
          drafterEntered.resolve(undefined)
          await releaseDrafter.promise
        }
        const reply = isStandby
          ? '已就位，等待派活。'
          : userText.includes('SHIPPED_TEAM_MARKER_V1')
            ? 'SHIPPED_REPLY_V1_TEAM_OK'
            : 'SHIPPED_REPLY_V2_EMP_OK'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    await rtCtx.plugin(JsonlSessionPersistence, { root: runtimeSessionsDir, compression: 'none' })
    await rtCtx.plugin(TestSessionQuery)
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(SubagentService)
    await rtCtx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await rtCtx.plugin(SubagentFork, { providerName: 'fork' })
    await rtCtx.plugin(TeamService, { institutionCatalogPath: join(root, 'institution-squads.json') })
    await rtCtx.plugin(ToolAgentTeam, { freshProvider: 'spawn', forkProvider: 'fork' })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(UserApproval)
    await rtCtx.plugin(UserQuestion)
    registerPilotStubTools(rtCtx)
    rtCtx.llm.registerAdapter(['deepseek-official'], new ShippedR4Adapter())

    await rtCtx.plugin(runtimePlugin, {
      tenantId: TENANT_ID,
      operatorIds: ['operator-feishu-a'],
      stateDirectory: runtimeStateDir,
      cwd: runtimeWorkspaceDir,
      resident: true,
      useSystemdStdio: false,
      socketPath: rpcSocketPath,
      shutdownTimeoutMs: 5_000,
      maxActiveDeliveries: 1,
      requestTimeoutMs: 2_150,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: regPath,
        enforceRegisterPermissions: false,
        adminControlSocketPath: controlSocketPath,
        organizationName: 'R4 Shipped Org',
        authorizedProjects: ['proj-r4s'],
        availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
        provisionedModelCredentialRefs: ['cred-r4s'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })

    try {
      const addr = rtCtx.get('imAdminTlsAddress')
      const deployStore = rtCtx.get('imCloudDeployment')
      const imIngress = ingressCtx.get('imIngress')
      expect(addr).toBeDefined()
      expect(deployStore).toBeDefined()
      expect(imIngress).toBeDefined()
      if (!addr || !deployStore || !imIngress) throw new Error('Shipped R4 services unavailable')

      const adminClient = new RemoteResidentAdminClient({
        endpointUrl: `https://127.0.0.1:${addr.port}`,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })
      const carolKp = generateDeviceKeyPair()
      const carolBegin = await adminClient.beginFirstAdminEnrollment({
        memberId: 'carol-ship', deviceLabel: 'Carol', publicKeyPem: carolKp.publicKeyPem,
      })
      await deployStore.verifySshChallenge({
        tenantId: TENANT_ID, challengeId: carolBegin.challengeId, nonce: carolBegin.nonce,
        memberId: 'carol-ship', deviceId: carolBegin.deviceId,
        publicKeyFingerprint: carolKp.publicKeyFingerprint,
        verifiedSshPrincipal: 'carol@ship', sshKeyKind: 'admin_personal',
      })
      const carolDone = await adminClient.completeFirstAdminEnrollment({
        enrollmentId: carolBegin.enrollmentId,
        challengeId: carolBegin.challengeId,
        signatureBase64: signDeviceProof(carolKp.privateKeyPem, carolBegin.proofChallenge),
      })
      const adminToken = carolDone.adminSession.sessionToken
      const adminActor = deployStore.authenticateAdminSessionToken(adminToken)

      // Enroll Alice & activate 1:1 DM binding over live route.sock!
      const invA = await adminClient.createInvitation(adminToken, {
        intendedMemberId: 'alice-s', intendedDisplayName: 'Alice', authorizedProjects: ['proj-r4s'], intendedFeishuPerson: ALICE,
      })
      const akp = generateDeviceKeyPair()
      const acl = await adminClient.claimInvitation({
        inviteCode: invA.inviteCode, deviceLabel: 'Alice', publicKeyPem: akp.publicKeyPem,
      })
      await adminClient.confirmMemberEnrollment(adminToken, {
        enrollmentId: acl.enrollmentId, verificationCode: acl.verificationCode,
      })
      await adminClient.completeMemberEnrollment({
        enrollmentId: acl.enrollmentId, signatureBase64: signDeviceProof(akp.privateKeyPem, acl.proofChallenge),
      })
      const pBegin = await deployStore.beginParticipantVerification(adminActor, {
        appId: APP_ID, projectCode: 'proj-r4s', label: 'Alice', memberId: 'alice-s',
      })
      await deployStore.consumeParticipantVerificationChallenge({
        appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_r4s_dm_alice', chatType: 'p2p',
        sender: ALICE, text: pBegin.code, eventId: 'evt-r4s-dm-v',
      })
      await deployStore.confirmParticipantGrant(adminActor, { challengeId: pBegin.challenge.challengeId })

      const caps = (await adminClient.probeCapabilities()).capabilities
      const routeModel = { provider: 'deepseek-official', model: 'deepseek-flash' }
      const leadProfile: AuthoredEmployeeProfileLike = {
        id: 'lead-r4s', name: 'lead', responsibility: 'Lead', instructions: 'SHIPPED_TEAM_MARKER_V1',
        revision: 1, defaultModel: routeModel, capabilities: { allowedTools: ['read'] },
      }
      const seatIds = ['archivist', 'drafter', 'metric-checker', 'reviewer'] as const
      const seatProfiles: AuthoredEmployeeProfileLike[] = seatIds.map(seatId => ({
        id: `p-${seatId}`, name: seatId, responsibility: seatId, instructions: `Seat ${seatId}`,
        revision: 1, defaultModel: routeModel, capabilities: { allowedTools: ['read'] },
      }))
      const team: AuthoredStandingTeamLike = {
        id: 'team-r4s-1', name: 'R4 Shipped Team', description: 'Shipped R4 team',
        coordinatorProfileId: leadProfile.id, templateOrigin: 'document', sharedWorkspaceId: 'ws-r4s', revision: 1,
      }
      const derivedTeam = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'standing_team',
          team,
          seats: [
            { id: 's-lead', teamId: team.id, profileId: leadProfile.id, role: 'coordinator', name: 'lead', duty: 'Lead' },
            ...seatProfiles.map(profile => ({
              id: `s-${profile.name}`, teamId: team.id, profileId: profile.id, role: 'teammate' as const, name: profile.name, duty: profile.name,
            })),
          ],
          profiles: [leadProfile, ...seatProfiles],
        },
        tenantId: TENANT_ID, projectCode: 'proj-r4s', workspaceDir: ws1,
        selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
        defaultModelRoute: routeModel, defaultModelCredentialRef: 'cred-r4s',
        desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE] },
        inventory: caps,
      })
      const stg1 = await adminClient.stageRevision(adminToken, {
        uploadRequestId: 'r4s-up-1', manifest: derivedTeam.manifest, files: derivedTeam.files,
      })
      const act1 = await adminClient.activateRevision(adminToken, {
        activationRequestId: 'r4s-act-1', revisionId: stg1.revision.revisionId,
        expectedActiveRevisionId: deployStore.currentActiveState().activeRevisionId, enableIngress: true,
      })
      const gen1 = act1.active.generation

      // Inject Alice DM under rev-1 (standing_team) -> Pass 1 hits real waitForRosterReady IpcNotAdmittedError!
      expect(messageHandler).toBeDefined()
      await messageHandler?.({
        schema: '2.0',
        header: {
          event_id: 'evt-r4s-team-dm', event_type: 'im.message.receive_v1',
          create_time: String(Date.now()), app_id: APP_ID, tenant_key: FEISHU_TENANT,
        },
        event: {
          sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
          message: {
            message_id: 'om-r4s-team-dm', chat_id: 'oc_r4s_dm_alice', chat_type: 'p2p',
            message_type: 'text', create_time: String(Date.now()),
            content: JSON.stringify({ text: 'Run shipped cold-start standing team' }),
          },
        },
      })
      const teamDeliveryKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_r4s_dm_alice',
        senderId: ALICE.value, eventId: 'evt-r4s-team-dm', senderIds: { open_id: ALICE.value }, chatType: 'p2p',
      })
      await expect(imIngress.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      await drafterEntered.promise
      expect(deployStore.getPinnedDelivery(teamDeliveryKey)?.generation).toBe(gen1)

      // Activate rev-2 (employee) over LIVE :8444 -> LIVE route.sock while teamDeliveryKey is deferred!
      const derivedEmp = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: 'emp-r4s-2', name: 'R4 Emp V2', responsibility: 'Emp V2', instructions: 'SHIPPED_EMP_MARKER_V2',
            revision: 1, defaultModel: routeModel, capabilities: { allowedTools: ['read'] },
          },
        },
        tenantId: TENANT_ID, projectCode: 'proj-r4s', workspaceDir: ws2,
        selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
        defaultModelRoute: routeModel, defaultModelCredentialRef: 'cred-r4s',
        desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE] },
        inventory: caps,
      })
      const stg2 = await adminClient.stageRevision(adminToken, {
        uploadRequestId: 'r4s-up-2', manifest: derivedEmp.manifest, files: derivedEmp.files,
      })
      const act2 = await adminClient.activateRevision(adminToken, {
        activationRequestId: 'r4s-act-2', revisionId: stg2.revision.revisionId,
        expectedActiveRevisionId: act1.revision.revisionId, enableIngress: true,
      })
      expect(act2.active.generation).toBeGreaterThan(gen1)

      // Release standby seat -> retry over live rpc.sock MUST deliver rev-1 team reply (NEVER dropped)!
      releaseDrafter.resolve(undefined)
      for (let i = 0; i < 60; i += 1) {
        try {
          await imIngress.dispatchPending()
        } catch (err) {
          if (!isRecoverableDispatchBusy(err)) throw err
        }
        if (fixtureOutbound.some(m => m.text.includes('SHIPPED_REPLY_V1_TEAM_OK'))) break
        await new Promise(resolveWait => setTimeout(resolveWait, 25))
      }
      expect(fixtureOutbound.some(m => m.chatId === 'oc_r4s_dm_alice' && m.text.includes('SHIPPED_REPLY_V1_TEAM_OK'))).toBe(true)

      // New DM under rev-2 runs on gen2 and delivers rev-2 employee reply!
      await messageHandler?.({
        schema: '2.0',
        header: {
          event_id: 'evt-r4s-emp-v2', event_type: 'im.message.receive_v1',
          create_time: String(Date.now()), app_id: APP_ID, tenant_key: FEISHU_TENANT,
        },
        event: {
          sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
          message: {
            message_id: 'om-r4s-emp-v2', chat_id: 'oc_r4s_dm_alice', chat_type: 'p2p',
            message_type: 'text', create_time: String(Date.now()),
            content: JSON.stringify({ text: 'Run shipped rev-2 employee' }),
          },
        },
      })
      for (let i = 0; i < 60; i += 1) {
        await imIngress.dispatchPending()
        if (fixtureOutbound.some(m => m.text.includes('SHIPPED_REPLY_V2_EMP_OK'))) break
        await new Promise(resolveWait => setTimeout(resolveWait, 25))
      }
      expect(fixtureOutbound.some(m => m.chatId === 'oc_r4s_dm_alice' && m.text.includes('SHIPPED_REPLY_V2_EMP_OK'))).toBe(true)
    } finally {
      releaseDrafter.resolve(undefined)
      await rtCtx.fiber.dispose()
      await ingressCtx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('A1: requires durable affirmative manager approval before dispatch, isolates pre-approval suspension across restart and legacy records, and preserves signed & Feishu card flows', async () => {
    const h = await createDomainHarness({ audienceScope: 'narrow' })
    const baseTime = new Date('2026-12-14T10:00:00.000Z')
    const nowTime = baseTime
    h.setClock(nowTime)

    let liveAudience: { readonly complete: boolean; readonly members: readonly VerifiedPerson[] } = {
      complete: true,
      members: [ALICE, BOB_MANAGER, DAVE_PEER],
    }
    const attachRefresher = (svc: CloudProjectPublicationService) => {
      svc.attachAudienceRefresher({
        refreshGroupObservation: async () => ({
          complete: liveAudience.complete,
          members: liveAudience.members.map(personKey),
          observedAt: nowTime.toISOString(),
        }),
      })
    }
    attachRefresher(h.pubService)

    // Seed completed private task + immutable artifact v1.
    const dk = 'dk-a1-task'
    await seedSettledPrivateTask(h.artifactStore, {
      taskId: 'task-a1',
      deliveryKey: dk,
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      employeeId: 'emp-findings-1',
      revisionId: h.revisionId,
      generation: 1,
      snapshotVersion: 'v1',
      title: 'Private A1 Task',
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: h.alice.memberId,
      deliveryMessageId: 'om_a1_dm',
      deliveryDestination: 'oc_dm_alice',
      resultText: 'Private A1 result.',
      sourceRefs: ['guidelines.md'],
    })
    const art = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      taskId: 'task-a1',
      deliveryKey: dk,
      employeeId: 'emp-findings-1',
      revisionId: h.revisionId,
      generation: 1,
      snapshotVersion: 'v1',
      kind: 'report',
      title: 'A1 River Report',
      fileName: 'a1-report.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# A1 River Report\nApproved content.\n', 'utf8'),
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: h.alice.memberId,
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })

    // 1. Pre-approval suspension on Desktop approval when audience is unresolved:
    //    NEVER commits approval and NEVER allows retry dispatch until designated manager explicitly approves!
    const pub1Req = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a1-desktop-preapproval-suspend',
      taskId: 'task-a1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'artifact_version',
      artifactId: art.artifactId,
      artifactVersion: art.version,
    })
    expect(pub1Req.record.state).toBe('pending_approval')
    expect(pub1Req.record.approval).toBeNull()

    // Audience becomes unresolved during Bob's approval attempt.
    liveAudience = { complete: false, members: [] }
    const failedProof = await h.signDecision(h.bob, pub1Req.record, 'approve')
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub1Req.record.publicationId,
      decision: 'approve',
      expectedTaskId: pub1Req.record.taskId,
      expectedRevisionId: pub1Req.record.revisionId,
      expectedDestinationChatId: pub1Req.record.destinationChatId,
      expectedBindingDigest: pub1Req.record.bindingDigest,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
      actionProof: failedProof,
    })).rejects.toMatchObject({ code: 'AUDIENCE_UNRESOLVED', statusCode: 403 })

    const afterFailedApproval = await h.client.getProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(afterFailedApproval.state).toBe('approval_suspended')
    expect(afterFailedApproval.decidedAt).toBeNull()
    expect(afterFailedApproval.decidedByMemberId).toBeNull()
    expect(afterFailedApproval.decidedByPersonKey).toBeNull()
    expect(afterFailedApproval.decisionSurface).toBeNull()
    expect(afterFailedApproval.approval).toBeNull()

    // Membership recovers: calling dispatch MUST fail closed (409, 0 sends!) for BOTH Bob and Alice!
    liveAudience = { complete: true, members: [ALICE, BOB_MANAGER, DAVE_PEER] }
    await expect(h.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })
    await expect(h.client.dispatchProjectPublication(h.alice.token, pub1Req.record.publicationId))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })
    expect(h.dispatchedSends).toHaveLength(0)

    // Replaying the failed proof fails closed (PROOF_REPLAYED).
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub1Req.record.publicationId,
      decision: 'approve',
      expectedTaskId: pub1Req.record.taskId,
      expectedRevisionId: pub1Req.record.revisionId,
      expectedDestinationChatId: pub1Req.record.destinationChatId,
      expectedBindingDigest: pub1Req.record.bindingDigest,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
      actionProof: failedProof,
    })).rejects.toMatchObject({ code: 'PROOF_REPLAYED', statusCode: 409 })

    // 2. Feishu card pre-approval suspension: failed card click leaves approval_suspended + consumes callback ID;
    //    subsequent fresh card click by same designated manager approves and dispatches cleanly!
    const pubCardReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a1-card-preapproval-suspend',
      taskId: 'task-a1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A1 Feishu card approved text summary citing guidelines.md.',
    })
    await h.pubService.bindFeishuApprovalCard({
      publicationId: pubCardReq.record.publicationId,
      chatId: 'oc_dm_bob',
      openMessageId: 'om_a1_card_1',
    })
    liveAudience = { complete: false, members: [] }
    await expect(h.pubService.decideByFeishuCard({
      callbackEventId: 'cb_a1_fail_1',
      publicationId: pubCardReq.record.publicationId,
      actor: BOB_MANAGER,
      chatId: 'oc_dm_bob',
      chatKind: 'dm',
      openMessageId: 'om_a1_card_1',
      decision: 'approve',
      expectedTaskId: pubCardReq.record.taskId,
      expectedRevisionId: pubCardReq.record.revisionId,
      expectedDestinationChatId: pubCardReq.record.destinationChatId,
      expectedBindingDigest: pubCardReq.record.bindingDigest,
    })).rejects.toMatchObject({ code: 'AUDIENCE_UNRESOLVED', statusCode: 403 })

    liveAudience = { complete: true, members: [ALICE, BOB_MANAGER, DAVE_PEER] }
    await expect(h.pubService.dispatchPublication(pubCardReq.record.publicationId))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })
    // Replaying failed card event ID is rejected even after audience recovers!
    await expect(h.pubService.decideByFeishuCard({
      callbackEventId: 'cb_a1_fail_1',
      publicationId: pubCardReq.record.publicationId,
      actor: BOB_MANAGER,
      chatId: 'oc_dm_bob',
      chatKind: 'dm',
      openMessageId: 'om_a1_card_1',
      decision: 'approve',
      expectedTaskId: pubCardReq.record.taskId,
      expectedRevisionId: pubCardReq.record.revisionId,
      expectedDestinationChatId: pubCardReq.record.destinationChatId,
      expectedBindingDigest: pubCardReq.record.bindingDigest,
    })).rejects.toMatchObject({ code: 'CALLBACK_REPLAYED', statusCode: 409 })
    expect(h.dispatchedSends).toHaveLength(0)

    // Fresh same-identity card callback succeeds, persists durable approval, and dispatches once!
    const cardOk = await h.pubService.decideByFeishuCard({
      callbackEventId: 'cb_a1_ok_2',
      publicationId: pubCardReq.record.publicationId,
      actor: BOB_MANAGER,
      chatId: 'oc_dm_bob',
      chatKind: 'dm',
      openMessageId: 'om_a1_card_1',
      decision: 'approve',
      expectedTaskId: pubCardReq.record.taskId,
      expectedRevisionId: pubCardReq.record.revisionId,
      expectedDestinationChatId: pubCardReq.record.destinationChatId,
      expectedBindingDigest: pubCardReq.record.bindingDigest,
      autoDispatch: true,
    })
    expect(cardOk.record.state).toBe('sent')
    expect(cardOk.record.decisionSurface).toBe('feishu_card')
    expect(cardOk.record.approval?.decision).toBe('approve')
    expect(cardOk.record.approval?.approvedByPersonKey).toBe(personKey(BOB_MANAGER))
    expect(cardOk.record.approval?.approvedAudienceMemberKeys).toEqual(
      canonicalizeGroupAudienceMembers([ALICE, BOB_MANAGER, DAVE_PEER].map(personKey)),
    )
    expect(h.dispatchedSends).toHaveLength(1)

    // 3. Seed an approved-but-suspended record (post-approval suspension) PLUS 4 synthetic legacy/corrupt stored records
    //    in SQLite to test restart separation and legacy loading without inferring approval from status alone!
    const pubApprovedSuspendedReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a1-approved-then-suspended',
      taskId: 'task-a1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A1 approved-then-suspended text citing guidelines.md.',
    })
    const okProofForSuspend = await h.signDecision(h.bob, pubApprovedSuspendedReq.record, 'approve')
    const approvedQueued = await h.client.decideProjectPublication(undefined, {
      publicationId: pubApprovedSuspendedReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubApprovedSuspendedReq.record.taskId,
      expectedRevisionId: pubApprovedSuspendedReq.record.revisionId,
      expectedDestinationChatId: pubApprovedSuspendedReq.record.destinationChatId,
      expectedBindingDigest: pubApprovedSuspendedReq.record.bindingDigest,
      expectedSummarySha256: pubApprovedSuspendedReq.record.summarySha256,
      actionProof: okProofForSuspend,
    })
    expect(approvedQueued.record.state).toBe('approved_queued')
    // Suspend after approval due to unresolved audience.
    liveAudience = { complete: false, members: [] }
    const postApprovalSuspended = await h.client.dispatchProjectPublication(h.bob.token, pubApprovedSuspendedReq.record.publicationId)
    expect(postApprovalSuspended.record.state).toBe('suspended')
    expect(postApprovalSuspended.record.approval?.decision).toBe('approve')

    // Rejected record (will be mutated in SQLite to state:'approved_queued' without approval to prove status alone never authorizes!).
    liveAudience = { complete: true, members: [ALICE, BOB_MANAGER, DAVE_PEER] }
    const pubRejectedReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a1-rejected-tampered',
      taskId: 'task-a1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A1 rejected summary that must never send.',
    })
    const rejectProof = await h.signDecision(h.bob, pubRejectedReq.record, 'reject')
    const rejected = await h.client.decideProjectPublication(undefined, {
      publicationId: pubRejectedReq.record.publicationId,
      decision: 'reject',
      expectedTaskId: pubRejectedReq.record.taskId,
      expectedRevisionId: pubRejectedReq.record.revisionId,
      expectedDestinationChatId: pubRejectedReq.record.destinationChatId,
      expectedBindingDigest: pubRejectedReq.record.bindingDigest,
      expectedSummarySha256: pubRejectedReq.record.summarySha256,
      actionProof: rejectProof,
    })
    expect(rejected.record.state).toBe('rejected')
    expect(rejected.record.approval).toBeNull()

    // Legacy pre-approval suspended record (pre-fix SQLite row: state:'suspended', decidedByPersonKey:null, approval omitted).
    const pubLegacyPreReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a1-legacy-preapproval-suspended',
      taskId: 'task-a1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A1 legacy pre-approval suspended row from pre-fix store.',
    })
    // Legacy corrupt status-only approved_queued row (state:'approved_queued', decidedByPersonKey:null, approval omitted).
    const pubCorruptQueuedReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a1-corrupt-status-only-queued',
      taskId: 'task-a1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A1 corrupt status-only approved_queued row.',
    })
    // Genuine legacy v1 approved row (has matching approve audit log, approval omitted — lacks approvedAudienceMemberKeys!).
    const pubLegacyV1ApprovedReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a1-legacy-v1-approved-no-audience',
      taskId: 'task-a1',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A1 legacy v1 approved row without stored canonical audience.',
    })
    const legacyV1Proof = await h.signDecision(h.bob, pubLegacyV1ApprovedReq.record, 'approve')
    const legacyV1Approved = await h.client.decideProjectPublication(undefined, {
      publicationId: pubLegacyV1ApprovedReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubLegacyV1ApprovedReq.record.taskId,
      expectedRevisionId: pubLegacyV1ApprovedReq.record.revisionId,
      expectedDestinationChatId: pubLegacyV1ApprovedReq.record.destinationChatId,
      expectedBindingDigest: pubLegacyV1ApprovedReq.record.bindingDigest,
      expectedSummarySha256: pubLegacyV1ApprovedReq.record.summarySha256,
      actionProof: legacyV1Proof,
    })

    // Write exact legacy/corrupt shapes into SQLite publications table before restarting.
    const pubTable = h.pubDomain.table('publications')
    const stripApproval = (rec: CloudProjectPublicationRecord): CloudProjectPublicationRecord => {
      const { approval: _omitted, ...rest } = rec
      return rest
    }
    await pubTable.put(pubLegacyPreReq.record.publicationId, {
      ...stripApproval(pubLegacyPreReq.record),
      state: 'suspended',
      decidedAt: null,
      decidedByMemberId: null,
      decidedByPersonKey: null,
      decisionSurface: null,
      denialCode: 'AUDIENCE_UNRESOLVED',
      lastError: 'Pre-fix failed approval stored as suspended',
    })
    await pubTable.put(pubCorruptQueuedReq.record.publicationId, {
      ...stripApproval(pubCorruptQueuedReq.record),
      state: 'approved_queued',
      decidedAt: null,
      decidedByMemberId: null,
      decidedByPersonKey: null,
      decisionSurface: null,
    })
    await pubTable.put(rejected.record.publicationId, {
      ...stripApproval(rejected.record),
      state: 'approved_queued',
    })
    await pubTable.put(legacyV1Approved.record.publicationId, {
      ...stripApproval(legacyV1Approved.record),
      state: 'suspended',
    })

    // 4. Restart #1 WITHOUT startup recovery — prove read/dispatch guards enforce separation immediately on load!
    const reopened1 = await h.reopenFromDisk({ runStartupRecovery: false })
    attachRefresher(reopened1.pubService)
    liveAudience = { complete: true, members: [ALICE, BOB_MANAGER, DAVE_PEER] }

    // Pre-approval suspended (new format) stays approval_suspended and refuses dispatch!
    expect((await reopened1.client.getProjectPublication(h.bob.token, pub1Req.record.publicationId)).state).toBe('approval_suspended')
    await expect(reopened1.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })

    // Legacy pre-approval suspended row presents as approval_suspended and refuses dispatch!
    expect((await reopened1.client.getProjectPublication(h.bob.token, pubLegacyPreReq.record.publicationId)).state).toBe('approval_suspended')
    await expect(reopened1.client.dispatchProjectPublication(h.bob.token, pubLegacyPreReq.record.publicationId))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })

    // Corrupt status-only approved_queued row refuses dispatch!
    await expect(reopened1.client.dispatchProjectPublication(h.bob.token, pubCorruptQueuedReq.record.publicationId))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })

    // Tampered rejected row (status mutated to approved_queued, non-null decidedByPersonKey, reject audit) refuses dispatch!
    await expect(reopened1.client.dispatchProjectPublication(h.bob.token, rejected.record.publicationId))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })

    // Genuine legacy v1 approved row stays 'suspended' (NOT approval_suspended!) and suspends on missing approved audience!
    const legacyApprovedView = await reopened1.client.getProjectPublication(h.bob.token, legacyV1Approved.record.publicationId)
    expect(legacyApprovedView.state).toBe('suspended')
    const legacyDispatchRes = await reopened1.client.dispatchProjectPublication(h.bob.token, legacyV1Approved.record.publicationId)
    expect(legacyDispatchRes.record.state).toBe('suspended')
    expect(legacyDispatchRes.record.denialCode).toBe('AUDIENCE_UNRESOLVED')
    expect(h.dispatchedSends).toHaveLength(1)

    // 5. Restart #2 WITH recoverInterruptedDispatches(): legacy pre-approval suspended durably normalized to approval_suspended;
    //    approved-but-suspended remains 'suspended' and dispatches cleanly without re-approval once audience matches!
    const reopened2 = await h.reopenFromDisk({ runStartupRecovery: true })
    attachRefresher(reopened2.pubService)
    expect(reopened2.pubDomain.table('publications').get(pubLegacyPreReq.record.publicationId)?.state).toBe('approval_suspended')
    expect(reopened2.pubDomain.table('publications').get(pubApprovedSuspendedReq.record.publicationId)?.state).toBe('suspended')

    // Approved-but-suspended cannot be re-decided (already approved), and dispatches once cleanly!
    await expect(reopened2.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pubApprovedSuspendedReq.record.publicationId,
      action: 'approve',
      expectedTaskId: pubApprovedSuspendedReq.record.taskId,
      expectedRevisionId: pubApprovedSuspendedReq.record.revisionId,
      expectedDestinationChatId: pubApprovedSuspendedReq.record.destinationChatId,
      expectedBindingDigest: pubApprovedSuspendedReq.record.bindingDigest,
      expectedSummarySha256: pubApprovedSuspendedReq.record.summarySha256,
    })).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 })

    const resumedSent = await reopened2.client.dispatchProjectPublication(h.bob.token, pubApprovedSuspendedReq.record.publicationId)
    expect(resumedSent.record.state).toBe('sent')
    expect(h.dispatchedSends).toHaveLength(2)

    // Undesignated requester & host admin STILL cannot authorize pre-approval suspended pub1 after restart.
    await expect(reopened2.client.issueProjectPublicationChallenge(h.alice.token, {
      publicationId: pub1Req.record.publicationId,
      action: 'approve',
      expectedTaskId: pub1Req.record.taskId,
      expectedRevisionId: pub1Req.record.revisionId,
      expectedDestinationChatId: pub1Req.record.destinationChatId,
      expectedBindingDigest: pub1Req.record.bindingDigest,
      expectedSummarySha256: pub1Req.record.summarySha256,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
    })).rejects.toMatchObject({ code: 'NOT_DESIGNATED_MANAGER', statusCode: 403 })
    await expect(reopened2.client.issueProjectPublicationChallenge(h.carol.token, {
      publicationId: pub1Req.record.publicationId,
      action: 'approve',
      expectedTaskId: pub1Req.record.taskId,
      expectedRevisionId: pub1Req.record.revisionId,
      expectedDestinationChatId: pub1Req.record.destinationChatId,
      expectedBindingDigest: pub1Req.record.bindingDigest,
      expectedSummarySha256: pub1Req.record.summarySha256,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
    })).rejects.toMatchObject({ code: 'NOT_DESIGNATED_MANAGER', statusCode: 403 })

    // Designated manager Bob explicitly approves BOTH pub1 and the legacy pre-approval suspended row -> both succeed!
    const signOnClient = async (
      c: RemoteResidentAdminClient,
      pub: CloudProjectPublicationRecord,
    ) => {
      const ch = await c.issueProjectPublicationChallenge(h.bob.token, {
        publicationId: pub.publicationId,
        action: 'approve',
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
        signatureBase64: signDeviceProof(h.bob.privateKeyPem, ch.proofPayload),
      }
    }

    const freshProof1 = await signOnClient(reopened2.client, pub1Req.record)
    const approved1 = await reopened2.client.decideProjectPublication(undefined, {
      publicationId: pub1Req.record.publicationId,
      decision: 'approve',
      expectedTaskId: pub1Req.record.taskId,
      expectedRevisionId: pub1Req.record.revisionId,
      expectedDestinationChatId: pub1Req.record.destinationChatId,
      expectedBindingDigest: pub1Req.record.bindingDigest,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
      actionProof: freshProof1,
      autoDispatch: true,
    })
    expect(approved1.record.state).toBe('sent')
    expect(approved1.record.approval?.approvedByMemberId).toBe(h.bob.memberId)
    expect(approved1.record.approval?.approvedByPersonKey).toBe(personKey(BOB_MANAGER))
    expect(h.dispatchedSends).toHaveLength(3)

    const freshProofLegacy = await signOnClient(reopened2.client, pubLegacyPreReq.record)
    const approvedLegacy = await reopened2.client.decideProjectPublication(undefined, {
      publicationId: pubLegacyPreReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubLegacyPreReq.record.taskId,
      expectedRevisionId: pubLegacyPreReq.record.revisionId,
      expectedDestinationChatId: pubLegacyPreReq.record.destinationChatId,
      expectedBindingDigest: pubLegacyPreReq.record.bindingDigest,
      expectedSummarySha256: pubLegacyPreReq.record.summarySha256,
      actionProof: freshProofLegacy,
      autoDispatch: true,
    })
    expect(approvedLegacy.record.state).toBe('sent')
    expect(h.dispatchedSends).toHaveLength(4)
  })

  it('A2: binds approval durably to canonical group audience and suspends on authorized addition, authorized removal, or unresolved audience while allowing same-membership reorder and preserving send idempotency', async () => {
    // Use project_members scope so Eve IS individually authorized in proj-f (proving even authorized additions suspend!).
    const h = await createDomainHarness({ audienceScope: 'project_members' })
    const nowTime = new Date('2026-12-14T11:00:00.000Z')
    h.setClock(nowTime)

    let liveMode: 'ok' | 'throw' | 'incomplete' = 'ok'
    let liveMembers: readonly VerifiedPerson[] = [ALICE, BOB_MANAGER, DAVE_PEER]
    const attachRefresher = (svc: CloudProjectPublicationService) => {
      svc.attachAudienceRefresher({
        refreshGroupObservation: async () => {
          if (liveMode === 'throw') throw new Error('Simulated ingress listChatMembers failure')
          return {
            complete: liveMode === 'ok',
            members: liveMembers.map(personKey),
            observedAt: nowTime.toISOString(),
          }
        },
      })
    }
    attachRefresher(h.pubService)

    const dk = 'dk-a2-task'
    await seedSettledPrivateTask(h.artifactStore, {
      taskId: 'task-a2',
      deliveryKey: dk,
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      employeeId: 'emp-findings-1',
      revisionId: h.revisionId,
      generation: 1,
      snapshotVersion: 'v1',
      title: 'Private A2 Task',
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: h.alice.memberId,
      deliveryMessageId: 'om_a2_dm',
      deliveryDestination: 'oc_dm_alice',
      resultText: 'Private A2 result.',
      sourceRefs: ['guidelines.md'],
    })

    // 1. Approve with [ALICE, BOB_MANAGER, DAVE_PEER] -> canonical audience durably pinned.
    const pub1Req = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a2-roster-1',
      taskId: 'task-a2',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A2 group metrics summary citing guidelines.md.',
    })
    const proof1 = await h.signDecision(h.bob, pub1Req.record, 'approve')
    const approved1 = await h.client.decideProjectPublication(undefined, {
      publicationId: pub1Req.record.publicationId,
      decision: 'approve',
      expectedTaskId: pub1Req.record.taskId,
      expectedRevisionId: pub1Req.record.revisionId,
      expectedDestinationChatId: pub1Req.record.destinationChatId,
      expectedBindingDigest: pub1Req.record.bindingDigest,
      expectedSummarySha256: pub1Req.record.summarySha256,
      actionProof: proof1,
    })
    expect(approved1.record.state).toBe('approved_queued')
    const expectedCanonical = canonicalizeGroupAudienceMembers([ALICE, BOB_MANAGER, DAVE_PEER].map(personKey))
    expect(approved1.record.approval?.approvedAudienceMemberKeys).toEqual(expectedCanonical)
    expect(approved1.record.approval?.approvedAudienceDigest).toBe(computeApprovedAudienceDigest(expectedCanonical))

    // 2. Authorized addition (Eve is an active proj-f member!) MUST suspend with AUDIENCE_CHANGED and 0 sends!
    liveMembers = [ALICE, BOB_MANAGER, DAVE_PEER, EVE_OUTSIDE_NARROW]
    const suspAdd = await h.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(suspAdd.record.state).toBe('suspended')
    expect(suspAdd.record.denialCode).toBe('AUDIENCE_CHANGED')
    expect(suspAdd.record.lastError).toMatch(/1 added/i)
    expect(h.dispatchedSends).toHaveLength(0)

    // 3. Authorized removal (Dave removed!) MUST suspend with AUDIENCE_CHANGED and 0 sends!
    liveMembers = [ALICE, BOB_MANAGER]
    const suspRemove = await h.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(suspRemove.record.state).toBe('suspended')
    expect(suspRemove.record.denialCode).toBe('AUDIENCE_CHANGED')
    expect(suspRemove.record.lastError).toMatch(/1 removed/i)
    expect(h.dispatchedSends).toHaveLength(0)

    // 4. Member swap (same count 3, Dave replaced by authorized Eve!) MUST suspend with AUDIENCE_CHANGED!
    liveMembers = [ALICE, BOB_MANAGER, EVE_OUTSIDE_NARROW]
    const suspSwap = await h.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(suspSwap.record.state).toBe('suspended')
    expect(suspSwap.record.denialCode).toBe('AUDIENCE_CHANGED')
    expect(suspSwap.record.lastError).toMatch(/1 added.*1 removed/i)
    expect(h.dispatchedSends).toHaveLength(0)

    // 5. Unresolved audience (refresher throws / incomplete) MUST suspend with AUDIENCE_UNRESOLVED!
    liveMode = 'throw'
    const suspThrow = await h.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(suspThrow.record.state).toBe('suspended')
    expect(suspThrow.record.denialCode).toBe('AUDIENCE_UNRESOLVED')
    liveMode = 'incomplete'
    liveMembers = [ALICE, BOB_MANAGER, DAVE_PEER]
    const suspIncomp = await h.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(suspIncomp.record.state).toBe('suspended')
    expect(suspIncomp.record.denialCode).toBe('AUDIENCE_UNRESOLVED')
    expect(h.dispatchedSends).toHaveLength(0)

    // 6. Restart over SQLite, restore EXACT same approved set in DIFFERENT ORDER [DAVE, ALICE, BOB] -> sends ONCE,
    //    and repeated dispatch preserves send idempotency!
    const reopened = await h.reopenFromDisk({ runStartupRecovery: true })
    attachRefresher(reopened.pubService)
    liveMode = 'ok'
    liveMembers = [DAVE_PEER, ALICE, BOB_MANAGER]
    const sentReordered = await reopened.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(sentReordered.record.state).toBe('sent')
    expect(h.dispatchedSends).toHaveLength(1)
    const idempReplay = await reopened.client.dispatchProjectPublication(h.bob.token, pub1Req.record.publicationId)
    expect(idempReplay.record.state).toBe('sent')
    expect(idempReplay.record.platformMessageId).toBe(sentReordered.record.platformMessageId)
    expect(h.dispatchedSends).toHaveLength(1)

    // 7. Uncertain reconciliation retry ALSO compares fresh audience against approved canonical member set!
    let throwNext = true
    reopened.pubService.attachOutboundSender({
      sendApprovedPublication: async (params) => {
        if (throwNext) {
          throwNext = false
          throw new FeishuAmbiguousTimeoutError('Simulated timeout after request left host')
        }
        h.dispatchedSends.push({ chatId: params.destinationChatId, text: params.text, idempotencyKey: params.idempotencyKey })
        return { kind: 'sent', platformMessageId: `om_pub_sent_${h.dispatchedSends.length}` }
      },
    })
    const pub2Req = await reopened.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a2-reconcile-roster-2',
      taskId: 'task-a2',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'A2 uncertain-then-reconcile summary citing guidelines.md.',
    })
    const ch2 = await reopened.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pub2Req.record.publicationId,
      action: 'approve',
      expectedTaskId: pub2Req.record.taskId,
      expectedRevisionId: pub2Req.record.revisionId,
      expectedDestinationChatId: pub2Req.record.destinationChatId,
      expectedBindingDigest: pub2Req.record.bindingDigest,
      expectedSummarySha256: pub2Req.record.summarySha256,
    })
    await reopened.client.decideProjectPublication(undefined, {
      publicationId: pub2Req.record.publicationId,
      decision: 'approve',
      expectedTaskId: pub2Req.record.taskId,
      expectedRevisionId: pub2Req.record.revisionId,
      expectedDestinationChatId: pub2Req.record.destinationChatId,
      expectedBindingDigest: pub2Req.record.bindingDigest,
      expectedSummarySha256: pub2Req.record.summarySha256,
      actionProof: {
        challengeId: ch2.challengeId,
        deviceId: ch2.deviceId,
        signatureBase64: signDeviceProof(h.bob.privateKeyPem, ch2.proofPayload),
      },
    })
    const unc = await reopened.client.dispatchProjectPublication(h.bob.token, pub2Req.record.publicationId)
    expect(unc.record.state).toBe('uncertain')
    const recCh = await reopened.client.issueProjectPublicationChallenge(h.bob.token, {
      publicationId: pub2Req.record.publicationId,
      action: 'reconcile',
      expectedTaskId: pub2Req.record.taskId,
      expectedRevisionId: pub2Req.record.revisionId,
      expectedDestinationChatId: pub2Req.record.destinationChatId,
      expectedBindingDigest: pub2Req.record.bindingDigest,
      expectedSummarySha256: pub2Req.record.summarySha256,
      reconcileOutcome: 'confirmed_not_sent_retry',
    })
    await reopened.client.reconcileProjectPublication(undefined, {
      publicationId: pub2Req.record.publicationId,
      outcome: 'confirmed_not_sent_retry',
      reason: 'Confirmed absent before retry',
      expectedTaskId: pub2Req.record.taskId,
      expectedRevisionId: pub2Req.record.revisionId,
      expectedDestinationChatId: pub2Req.record.destinationChatId,
      expectedBindingDigest: pub2Req.record.bindingDigest,
      actionProof: {
        challengeId: recCh.challengeId,
        deviceId: recCh.deviceId,
        signatureBase64: signDeviceProof(h.bob.privateKeyPem, recCh.proofPayload),
      },
    })
    // Add authorized Eve before reconciled retry -> MUST suspend!
    liveMembers = [ALICE, BOB_MANAGER, DAVE_PEER, EVE_OUTSIDE_NARROW]
    const retrySusp = await reopened.client.dispatchProjectPublication(h.bob.token, pub2Req.record.publicationId)
    expect(retrySusp.record.state).toBe('suspended')
    expect(retrySusp.record.denialCode).toBe('AUDIENCE_CHANGED')
    expect(h.dispatchedSends).toHaveLength(1)
    // Restore exact approved set (reordered) -> retry dispatches once with exact stable idempotencyKey!
    liveMembers = [BOB_MANAGER, DAVE_PEER, ALICE]
    const retrySent = await reopened.client.dispatchProjectPublication(h.bob.token, pub2Req.record.publicationId)
    expect(retrySent.record.state).toBe('sent')
    expect(h.dispatchedSends).toHaveLength(2)
    expect(h.dispatchedSends[1]?.idempotencyKey).toBe(pub2Req.record.idempotencyKey)
  })

  it('A3: refreshes live group audience on every group-exposed artifact chunk read within cache interval, fails closed on removal or lookup failure, and preserves unchanged reader & private owner download/import', async () => {
    const h = await createDomainHarness({ audienceScope: 'project_members' })
    let nowTime = new Date('2026-12-14T12:00:00.000Z')
    h.setClock(nowTime)

    let refreshCalls = 0
    let liveMode: 'ok' | 'throw' | 'incomplete' = 'ok'
    let liveMembers: readonly VerifiedPerson[] = [ALICE, BOB_MANAGER, DAVE_PEER]
    h.pubService.attachAudienceRefresher({
      refreshGroupObservation: async () => {
        refreshCalls += 1
        if (liveMode === 'throw') throw new Error('Simulated ingress refresh outage')
        return {
          complete: liveMode === 'ok',
          members: liveMembers.map(personKey),
          observedAt: nowTime.toISOString(),
        }
      },
    })

    const dk = 'dk-a3-task'
    const fullContent = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 'utf8')
    await seedSettledPrivateTask(h.artifactStore, {
      taskId: 'task-a3',
      deliveryKey: dk,
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      employeeId: 'emp-findings-1',
      revisionId: h.revisionId,
      generation: 1,
      snapshotVersion: 'v1',
      title: 'Private A3 Multi-Chunk Artifact Task',
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: h.alice.memberId,
      deliveryMessageId: 'om_a3_dm',
      deliveryDestination: 'oc_dm_alice',
      resultText: 'Private A3 result.',
      sourceRefs: ['guidelines.md'],
    })
    const art = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-f',
      projectCode: 'proj-f',
      taskId: 'task-a3',
      deliveryKey: dk,
      employeeId: 'emp-findings-1',
      revisionId: h.revisionId,
      generation: 1,
      snapshotVersion: 'v1',
      kind: 'report',
      title: 'A3 Chunked Report',
      fileName: 'a3-chunked.txt',
      mimeType: 'text/plain',
      content: fullContent,
      ownerPersonKey: personKey(ALICE),
      ownerMemberId: h.alice.memberId,
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })

    // Approve & dispatch artifact to group [ALICE, BOB_MANAGER, DAVE_PEER].
    const pubReq = await h.client.requestProjectPublication(h.alice.token, {
      clientRequestId: 'a3-chunk-pub',
      taskId: 'task-a3',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'artifact_version',
      artifactId: art.artifactId,
      artifactVersion: art.version,
    })
    const proof = await h.signDecision(h.bob, pubReq.record, 'approve')
    const sent = await h.client.decideProjectPublication(undefined, {
      publicationId: pubReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubReq.record.taskId,
      expectedRevisionId: pubReq.record.revisionId,
      expectedDestinationChatId: pubReq.record.destinationChatId,
      expectedBindingDigest: pubReq.record.bindingDigest,
      expectedArtifactId: art.artifactId,
      expectedArtifactVersion: art.version,
      expectedArtifactSha256: art.sha256,
      actionProof: proof,
      autoDispatch: true,
    })
    expect(sent.record.state).toBe('sent')

    // 1. At T+0s: Dave reads chunk 1 (offset 0, length 8) -> invokes refresher & succeeds!
    const callsBeforeChunk1 = refreshCalls
    const chunk1 = await h.client.readCloudArtifactChunk(h.dave.token, {
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      offset: 0,
      length: 8,
    })
    expect(refreshCalls).toBe(callsBeforeChunk1 + 1)
    expect(Buffer.from(chunk1.dataBase64, 'base64').toString('utf8')).toBe('01234567')

    // 2. Ordinary control at T+1s (inside default 60s cache window!): Dave STILL in group ->
    //    refresher IS invoked again and chunk 2 (offset 8, length 8) succeeds!
    nowTime = new Date('2026-12-14T12:00:01.000Z')
    h.setClock(nowTime)
    const chunk2 = await h.client.readCloudArtifactChunk(h.dave.token, {
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      offset: 8,
      length: 8,
    })
    expect(refreshCalls).toBe(callsBeforeChunk1 + 2)
    expect(Buffer.from(chunk2.dataBase64, 'base64').toString('utf8')).toBe('89ABCDEF')

    // 3. Remove Dave from live group at T+2s (WELL WITHIN 60s cache window!) while Dave retains project membership:
    //    chunk 3 MUST refresh immediately and fail closed with 403 ACCESS_DENIED!
    nowTime = new Date('2026-12-14T12:00:02.000Z')
    h.setClock(nowTime)
    liveMembers = [ALICE, BOB_MANAGER]
    await expect(h.client.readCloudArtifactChunk(h.dave.token, {
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      offset: 16,
      length: 8,
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })
    expect(refreshCalls).toBe(callsBeforeChunk1 + 3)

    // Task detail and listing also immediately deny/hide for removed Dave!
    await expect(h.client.getCloudTask(h.dave.token, 'task-a3'))
      .rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })
    expect(await h.client.listCloudTasks(h.dave.token, { projectCode: 'proj-f' })).toHaveLength(0)

    // 4. Late-joining individually authorized Eve (who was NOT in approved audience!) is ALSO blocked even if in live group!
    nowTime = new Date('2026-12-14T12:00:03.000Z')
    h.setClock(nowTime)
    liveMembers = [ALICE, BOB_MANAGER, EVE_OUTSIDE_NARROW]
    await expect(h.client.readCloudArtifactChunk(h.eve.token, {
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      offset: 0,
      length: 8,
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })

    // 5. Unverifiable live audience (refresher throws OR returns complete: false) fails closed!
    nowTime = new Date('2026-12-14T12:00:04.000Z')
    h.setClock(nowTime)
    liveMembers = [ALICE, BOB_MANAGER, DAVE_PEER]
    liveMode = 'throw'
    const callsBeforeThrow = refreshCalls
    await expect(h.client.readCloudArtifactChunk(h.dave.token, {
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      offset: 16,
      length: 8,
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })
    expect(refreshCalls).toBe(callsBeforeThrow + 1)

    liveMode = 'incomplete'
    await expect(h.client.readCloudArtifactChunk(h.dave.token, {
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      offset: 16,
      length: 8,
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })

    // 6. Private owner Alice download & digest-verified import STILL SUCCEEDS even while group refresher is failing!
    const callsBeforeOwner = refreshCalls
    const ownerImportDir = join(h.root, 'owner-import-a3')
    await mkdir(ownerImportDir, { recursive: true })
    const ownerCont = await downloadAndImportCloudArtifact({
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      destinationDir: ownerImportDir,
      collisionPolicy: 'fail',
      chunkSizeBytes: 16,
      fetchChunk: params => h.client.readCloudArtifactChunk(h.alice.token, params),
    })
    expect(refreshCalls).toBe(callsBeforeOwner)
    expect(await readFile(ownerCont.importedPath, 'utf8')).toBe(fullContent.toString('utf8'))

    // 7. Restore Dave & healthy refresher -> Dave completes full multi-chunk digest-verified import!
    nowTime = new Date('2026-12-14T12:00:05.000Z')
    h.setClock(nowTime)
    liveMode = 'ok'
    liveMembers = [ALICE, BOB_MANAGER, DAVE_PEER]
    const daveImportDir = join(h.root, 'dave-import-a3')
    await mkdir(daveImportDir, { recursive: true })
    const daveCont = await downloadAndImportCloudArtifact({
      taskId: 'task-a3',
      artifactId: art.artifactId,
      version: art.version,
      expectedSha256: art.sha256,
      destinationDir: daveImportDir,
      collisionPolicy: 'fail',
      chunkSizeBytes: 16,
      fetchChunk: params => h.client.readCloudArtifactChunk(h.dave.token, params),
    })
    expect(await readFile(daveCont.importedPath, 'utf8')).toBe(fullContent.toString('utf8'))
  })
})
