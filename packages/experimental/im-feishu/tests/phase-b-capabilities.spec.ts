/**
 * Phase B end-to-end capability verification across two synthetic identities and all
 * approved Phase B capabilities (B.3, B.4, B.7, B.8, B.11):
 * - Bounded project-material retrieval with live grant checks, SHA-256 verification, and group isolation
 * - Bounded inbound attachment ingestion (PDF, DOCX, TXT/MD, XLSX, CSV/TSV, PNG/JPEG), confined
 *   worker real-format detection, disguised/oversized/zip-traversal rejection, and image route gating
 * - Private versioned deliverables, authenticated chunked digest-verified downloads, two-identity
 *   isolation (copied artifactId blocked), private-delivery gate, mid-download revocation (0 partial),
 *   and atomic local continuation import (symlink/traversal rejection + collision policies)
 * - Distinct project-owner publication via designated non-host manager (vs rejected undesignated host admin),
 *   Feishu card additional confirmation surface + single-use replay protection, expiry, binding mismatch,
 *   pre-dispatch live re-evaluation on group membership change / stale observation / revocation / unreadable
 *   source / missing source evidence, and durable uncertain-delivery recovery + reconciliation
 * - Authenticated CLI (`dsh --profile octopus-cloud-cli`) Phase B operations & strict local role restriction
 */

import { execFile as execFileCb } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CLOUD_ARTIFACTS_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_PROJECT_PUBLICATIONS_DOMAIN_NAME,
  CloudArtifactStore,
  CloudDeploymentStore,
  CloudProjectPublicationError,
  CloudProjectPublicationService,
  PROJECT_MATERIAL_TOOLS,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  TenantAttachmentStagingArea,
  buildAttachmentChunks,
  classifyDeclaredAttachment,
  cloudArtifactsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudProjectPublicationsDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  downloadAndImportCloudArtifact,
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  initAdminRegister,
  normalizeFeishuMessage,
  parseAndConfineTaskAttachment,
  personKey,
  searchPinnedProjectMaterial,
  signDeviceProof,
  type AuthenticatedOrgDevice,
  type VerifiedPerson,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const CLI_BIN = join(REPO_ROOT, 'apps/cli/src/bin.ts')
const TSX_IMPORT = import.meta.resolve('tsx/esm')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.().catch(() => undefined)
  }
})

// ---------------------------------------------------------------------------
// Synthetic local test fixtures (ZIP, DOCX, XLSX, PDF, PNG, JPEG, TLS cert)
// ---------------------------------------------------------------------------

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] ?? 0
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Build a real valid stored-method ZIP archive in memory without external binaries. */
function buildStoredZip(entries: ReadonlyArray<{ readonly name: string; readonly content: Buffer | string }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const dataBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8')
    const crc = crc32(dataBuf)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    localParts.push(local, dataBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)

    offset += local.length + dataBuf.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDir, eocd])
}

function buildSyntheticPdf(text: string): Buffer {
  const compressed = deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, 'utf8'))
  const header = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1')
  const footer = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')
  return Buffer.concat([header, compressed, footer])
}

function buildSyntheticDocx(paragraph: string): Buffer {
  return buildStoredZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    {
      name: 'word/document.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p></w:body></w:document>`,
    },
  ])
}

function buildSyntheticXlsx(): Buffer {
  return buildStoredZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0"?><Types/>' },
    {
      name: 'xl/workbook.xml',
      content: '<?xml version="1.0"?><workbook><sheets><sheet name="WaterMetrics" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/sharedStrings.xml',
      content: '<?xml version="1.0"?><sst><si><t>Station</t></si><si><t>pH</t></si><si><t>RiverNorth</t></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>7.4</v></c></row></sheetData></worksheet>',
    },
  ])
}

function buildSyntheticPng(width = 16, height = 12): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(width, 0)
  ihdrData.writeUInt32BE(height, 4)
  ihdrData[8] = 8
  ihdrData[9] = 2
  const len = Buffer.alloc(4)
  len.writeUInt32BE(13, 0)
  const type = Buffer.from('IHDR', 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([type, ihdrData])), 0)
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
  return Buffer.concat([sig, len, type, ihdrData, crcBuf, iend])
}

async function generateSelfSignedCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', keyPath, '-out', certPath,
  ])
  const certPem = await readFile(certPath, 'utf8')
  const { stdout } = await execFile('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'])
  const sha256 = stdout.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase()
  return { certPath, keyPath, certPem, sha256 }
}

const APP_ID = 'cli_phase_b_test'
const FEISHU_TENANT = 'org_phase_b'
const GROUP_CHAT_ID = 'oc_group_phase_b'

const ALICE_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_alice_owner',
}

const BOB_MANAGER_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_bob_manager',
}

const CAROL_ADMIN_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_carol_host_admin',
}

const DAVE_PEER_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_dave_peer',
}

interface PhaseBHarness {
  readonly root: string
  readonly publishRoot: string
  readonly workspaceDir: string
  readonly store: CloudDeploymentStore
  readonly artifactStore: CloudArtifactStore
  readonly pubService: CloudProjectPublicationService
  readonly server: ResidentAdminTlsServer
  readonly client: RemoteResidentAdminClient
  readonly certPem: string
  readonly certSha256: string
  readonly endpointUrl: string
  readonly adminSessionToken: string
  readonly revisionId: string
  readonly snapshotPath: string
  readonly aliceToken: string
  readonly bobToken: string
  readonly carolToken: string
  readonly daveToken: string
  readonly alicePrivateKeyPem: string
  readonly bobPrivateKeyPem: string
  readonly carolPrivateKeyPem: string
  readonly davePrivateKeyPem: string
  readonly aliceDevice: AuthenticatedOrgDevice
  readonly bobDevice: AuthenticatedOrgDevice
  readonly carolDevice: AuthenticatedOrgDevice
  readonly daveDevice: AuthenticatedOrgDevice
  readonly aliceGrantId: string
  readonly dispatchedSends: Array<{ readonly chatId: string; readonly text: string; readonly idempotencyKey: string }>
  revokeParticipant: (grantId: string, reason: string) => Promise<void>
  revokeRevision: (revisionId: string, reason: string) => Promise<void>
  setClock: (next: Date) => void
  setNextSendBehavior: (behavior: 'ok' | 'throw_uncertain') => void
}

async function createPhaseBHarness(): Promise<PhaseBHarness> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-phase-b-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))

  const publishRoot = join(root, 'publish-root')
  const workspaceDir = join(root, 'workspace')
  const stateDir = join(root, 'state')
  const tlsDir = join(root, 'tls')
  await Promise.all([
    mkdir(publishRoot, { recursive: true, mode: 0o700 }),
    mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(tlsDir, { recursive: true, mode: 0o700 }),
  ])

  const publicDoc = [
    '# River Monitoring Guidelines',
    'Line 2: Approved public water clarity benchmark is 7.0-7.8 pH.',
    'Line 3: Monthly field summary may be shared in the bound project group.',
  ].join('\n') + '\n'
  const privateDoc = [
    '# Private Donor Ledger',
    'Line 2: Confidential donor grant code SECRET-DONOR-991.',
    'Line 3: Never share private donor figures into group chats.',
  ].join('\n') + '\n'
  await writeFile(join(workspaceDir, 'guidelines.md'), publicDoc, 'utf8')
  await writeFile(join(workspaceDir, 'private-budget.md'), privateDoc, 'utf8')

  const registerPath = join(stateDir, 'admin-register.json')
  await initAdminRegister({
    registerPath,
    tenantId: 'tenant-b',
    organizationName: 'Octopus Eco Phase B',
    firstAdmin: {
      memberId: 'carol-admin',
      displayName: 'Carol Host Admin',
      sshPrincipal: 'carol-admin@host',
      authorizedProjects: ['proj-b'],
      feishuPerson: CAROL_ADMIN_PERSON,
    },
    hostActor: 'test-bootstrap',
  })

  const ctx = new Context()
  await ctx.plugin(Storage)
  const backend = new SqliteStorageBackend({ path: join(stateDir, 'cloud.sqlite'), journalMode: 'wal' })
  const unregisterBackend = ctx.storage.backend.register('sqlite:phase-b', backend)
  const domains = new DomainFacility(ctx, { backend: 'sqlite:phase-b', routes: {} })
  const deployDomain = await domains.open(cloudDeploymentDomainSpec)
  const artifactDomain = await domains.open(cloudArtifactsDomainSpec)
  const pubDomain = await domains.open(cloudProjectPublicationsDomainSpec)
  cleanups.push(async () => {
    unregisterBackend()
    await backend.close()
    await ctx.fiber.dispose()
  })

  let currentNow = new Date('2026-12-14T10:00:00.000Z')
  const now = () => new Date(currentNow.getTime())

  const inventory = createLinuxCapabilityInventory({
    tenantId: 'tenant-b',
    runtimeVersion: '0.2.1-alpha.1',
    installedTools: ['ask_user_question', 'read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS],
    availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-chat' }],
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    authorizedProjects: ['proj-b'],
  })

  const store = await CloudDeploymentStore.open({
    domain: deployDomain,
    stateDirectory: stateDir,
    publishRoot,
    adminRegisterPath: registerPath,
    organizationName: 'Octopus Eco Phase B',
    getInventory: () => inventory,
    initialSeed: {
      projectCode: 'proj-b',
      ingressEnabled: true,
    },
    ingressCoordinator: {
      prepareRoute: async cmd => ({ prepared: true, generation: cmd.generation }),
      commitRoute: async cmd => ({ committed: true, activeGeneration: cmd.generation }),
      inspectRequest: async () => ({ prepared: false, committed: false }),
      inspectListenerStatus: async () => ({
        configuredAppId: APP_ID,
        botOpenId: 'ou_bot_phase_b',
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
    now: () => currentNow.getTime(),
  })

  const artifactStore = new CloudArtifactStore(artifactDomain, publishRoot, { now })
  const dispatchedSends: Array<{ readonly chatId: string; readonly text: string; readonly idempotencyKey: string }> = []
  let nextSendBehavior: 'ok' | 'throw_uncertain' = 'ok'

  const pubService = new CloudProjectPublicationService(
    pubDomain,
    store,
    artifactStore,
    undefined,
    {
      now,
      approvalTtlMs: 30 * 60_000,
      audienceMaxAgeMs: 10 * 60_000,
    },
  )
  pubService.attachManagerDmVerifier({
    verifyPrivateDm: ({ person, chatId }) => {
      if (person.value === BOB_MANAGER_PERSON.value) return chatId === 'oc_dm_bob'
      return false
    },
  })
  pubService.attachOutboundSender({
    sendApprovedPublication: async (params) => {
      if (nextSendBehavior === 'throw_uncertain') {
        nextSendBehavior = 'ok'
        return { kind: 'uncertain', error: 'Simulated Feishu socket disconnect after HTTP write' }
      }
      dispatchedSends.push({
        chatId: params.destinationChatId,
        text: params.text,
        idempotencyKey: params.idempotencyKey,
      })
      return { kind: 'sent', platformMessageId: `om_group_pub_${dispatchedSends.length}` }
    },
  })

  const cert = await generateSelfSignedCert(tlsDir)
  const server = new ResidentAdminTlsServer(
    {
      host: '127.0.0.1',
      port: 0,
      certPath: cert.certPath,
      keyPath: cert.keyPath,
    },
    store,
    () => currentNow.getTime(),
    undefined,
    pubService,
  )
  const addr = await server.listen()
  cleanups.push(() => server.close())

  const endpointUrl = `https://127.0.0.1:${addr.port}`
  const client = new RemoteResidentAdminClient({
    endpointUrl,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
  })

  // 1) Enroll Carol = host admin (NOT a designated project approver on the revision/route!)
  const carolKeys = generateDeviceKeyPair()
  const carolBegin = await client.beginFirstAdminEnrollment({
    memberId: 'carol-admin',
    deviceLabel: 'Carol Admin Mac',
    publicKeyPem: carolKeys.publicKeyPem,
  })
  await store.verifySshChallenge({
    tenantId: 'tenant-b',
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
  const carolToken = carolDone.deviceToken
  const carolDevice = store.authenticateDeviceToken(carolToken)
  const adminActor = store.authenticateAdminSessionToken(adminSessionToken)

  // Helper: enroll ordinary member + verify & grant 1:1 Feishu private DM participant access.
  const enrollMemberAndGrantFeishu = async (params: {
    readonly memberId: string
    readonly displayName: string
    readonly person: VerifiedPerson
    readonly dmChatId: string
  }) => {
    const invite = await client.createInvitation(adminSessionToken, {
      intendedMemberId: params.memberId,
      intendedDisplayName: params.displayName,
      authorizedProjects: ['proj-b'],
      intendedFeishuPerson: params.person,
    })
    const kp = generateDeviceKeyPair()
    const claimed = await client.claimInvitation({
      inviteCode: invite.inviteCode,
      deviceLabel: `${params.memberId}-laptop`,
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
      projectCode: 'proj-b',
      label: params.displayName,
      memberId: params.memberId,
    })
    const captured = await store.consumeParticipantVerificationChallenge({
      appId: APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: params.dmChatId,
      chatType: 'p2p',
      sender: params.person,
      text: pBegin.code,
      eventId: `evt_verify_${params.memberId}`,
    })
    expect(captured.matched).toBe(true)
    const granted = await store.confirmParticipantGrant(adminActor, {
      challengeId: pBegin.challenge.challengeId,
    })
    return {
      token: done.deviceToken,
      privateKeyPem: kp.privateKeyPem,
      device: store.authenticateDeviceToken(done.deviceToken),
      grantId: granted.participant.grantId,
    }
  }

  const alice = await enrollMemberAndGrantFeishu({
    memberId: 'alice-owner',
    displayName: 'Alice Owner',
    person: ALICE_PERSON,
    dmChatId: 'oc_dm_alice',
  })
  const bob = await enrollMemberAndGrantFeishu({
    memberId: 'bob-manager',
    displayName: 'Bob Project Manager',
    person: BOB_MANAGER_PERSON,
    dmChatId: 'oc_dm_bob',
  })
  const dave = await enrollMemberAndGrantFeishu({
    memberId: 'dave-peer',
    displayName: 'Dave Peer',
    person: DAVE_PEER_PERSON,
    dmChatId: 'oc_dm_dave',
  })

  // Publish employee revision with guidelines.md group-readable, private-budget.md private-only,
  // and ONLY Bob designated as approver (Carol host-admin is NOT an approver!).
  const derived = await deriveCloudReleaseFromLocalAuthoring({
    source: {
      kind: 'employee',
      profile: {
        id: 'emp-river-b',
        name: 'River Phase B Specialist',
        responsibility: 'Search approved project materials and prepare deliverables.',
        instructions: 'Always cite exact approved snapshot files.',
        revision: 1,
      },
    },
    tenantId: 'tenant-b',
    projectCode: 'proj-b',
    workspaceDir,
    selectedRelativePaths: ['guidelines.md', 'private-budget.md'],
    groupReadablePaths: ['guidelines.md'],
    guidelinesFile: 'guidelines.md',
    defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
    defaultModelCredentialRef: 'cred-deepseek-prod',
    enableProjectMaterialTools: true,
    desiredAudience: {
      dmMode: 'verified_grant_only',
      groupReadable: true,
      groupDeliveryPolicy: 'approved_snapshot_to_group',
      approvers: [BOB_MANAGER_PERSON],
      readers: [ALICE_PERSON, BOB_MANAGER_PERSON, DAVE_PEER_PERSON],
    },
    inventory,
  })
  expect(derived.validation.ok).toBe(true)

  const staged = await client.stageRevision(adminSessionToken, {
    uploadRequestId: 'stage-phase-b-1',
    manifest: derived.manifest,
    files: derived.files,
  })
  const activated = await client.activateRevision(adminSessionToken, {
    activationRequestId: 'act-phase-b-1',
    revisionId: staged.revision.revisionId,
    expectedActiveRevisionId: store.currentActiveState().activeRevisionId,
    enableIngress: true,
  })
  const revisionId = activated.revision.revisionId
  const snapshotPath = activated.revision.snapshotPath!

  // Bind Feishu group oc_group_phase_b with ONLY Bob as designated approver.
  const challenge = await client.beginGroupBinding(adminSessionToken, {
    appId: APP_ID,
    projectCode: 'proj-b',
    targetRevisionId: revisionId,
    authorizedSender: BOB_MANAGER_PERSON,
  })
  const capturedGroup = await store.consumeGroupBindingChallenge({
    appId: APP_ID,
    tenantId: FEISHU_TENANT,
    chatId: GROUP_CHAT_ID,
    chatType: 'group',
    botMentioned: true,
    eventId: 'evt_bind_grp_1',
    sender: BOB_MANAGER_PERSON,
    text: challenge.code,
  })
  expect(capturedGroup.matched).toBe(true)
  await client.confirmGroupBinding(adminSessionToken, {
    challengeId: challenge.challenge.challengeId,
    botOpenId: 'ou_bot_phase_b',
    recipientPolicy: 'approved_snapshot_to_group',
    groupReadable: true,
    approvers: [BOB_MANAGER_PERSON],
  })

  // Record fresh complete group observation containing Alice, Bob, and Dave (all granted).
  const ALL_GRANTED_GROUP_MEMBERS = [
    personKey(ALICE_PERSON),
    personKey(BOB_MANAGER_PERSON),
    personKey(DAVE_PEER_PERSON),
  ]
  pubService.recordGroupObservation({
    appId: APP_ID,
    feishuTenantId: FEISHU_TENANT,
    chatId: GROUP_CHAT_ID,
    observation: {
      complete: true,
      members: ALL_GRANTED_GROUP_MEMBERS,
      observedAt: now().toISOString(),
    },
  })

  // Assert storage domains remain strictly separate from im_cloud_deployment.
  expect(CLOUD_ARTIFACTS_DOMAIN_NAME).not.toBe(CLOUD_DEPLOYMENT_DOMAIN_NAME)
  expect(CLOUD_PROJECT_PUBLICATIONS_DOMAIN_NAME).not.toBe(CLOUD_DEPLOYMENT_DOMAIN_NAME)

  return {
    root,
    publishRoot,
    workspaceDir,
    store,
    artifactStore,
    pubService,
    server,
    client,
    certPem: cert.certPem,
    certSha256: cert.sha256,
    endpointUrl,
    adminSessionToken,
    revisionId,
    snapshotPath,
    aliceToken: alice.token,
    bobToken: bob.token,
    carolToken,
    daveToken: dave.token,
    alicePrivateKeyPem: alice.privateKeyPem,
    bobPrivateKeyPem: bob.privateKeyPem,
    carolPrivateKeyPem: carolKeys.privateKeyPem,
    davePrivateKeyPem: dave.privateKeyPem,
    aliceDevice: alice.device,
    bobDevice: bob.device,
    carolDevice,
    daveDevice: dave.device,
    aliceGrantId: alice.grantId,
    dispatchedSends,
    revokeParticipant: async (grantId, reason) => {
      await store.revokeParticipantGrant(adminActor, { grantId, reason })
    },
    revokeRevision: async (revId, reason) => {
      await store.revokeRevision(adminActor, revId, reason)
    },
    setClock: (next: Date) => { currentNow = next },
    setNextSendBehavior: (behavior) => { nextSendBehavior = behavior },
  }
}

describe('Phase B capabilities (B.3, B.4, B.7, B.8, B.11)', () => {
  it('B.3: enforces live grant checks, pinned readable file allowlist, group isolation, and SHA-256 verification on project_material_search', async () => {
    const h = await createPhaseBHarness()
    const draftPath = join(h.root, 'draft-search')
    await mkdir(draftPath, { recursive: true, mode: 0o700 })
    await writeFile(join(draftPath, 'draft-secret.md'), 'Unapproved draft note SECRET-DONOR-991\n', 'utf8')

    const rev = h.store.getRevision(h.revisionId)!
    const expectedDigests = new Map(rev.manifest!.files.map(f => [f.relativePath, f.sha256]))

    // 1. Private search over all readable snapshot files locates line 2 with exact SHA-256 and never searches draft dir.
    let grantAllowed = true
    const privateRes = await searchPinnedProjectMaterial({
      paths: {
        snapshotPath: h.snapshotPath,
        draftPath,
        cwd: h.snapshotPath,
        readableSnapshotFiles: ['guidelines.md', 'private-budget.md'],
      },
      projectCode: 'proj-b',
      snapshotVersion: rev.snapshotVersion!,
      audience: 'private',
      query: 'SECRET-DONOR-991',
      expectedFileDigests: expectedDigests,
      verifyLiveAccess: async () => (grantAllowed ? { allowed: true } : { allowed: false, reason: 'Grant revoked' }),
    })
    expect(privateRes.matches).toHaveLength(1)
    expect(privateRes.matches[0]?.relativePath).toBe('private-budget.md')
    expect(privateRes.matches[0]?.lineStart).toBeLessThanOrEqual(2)
    expect(privateRes.matches[0]?.lineEnd).toBeGreaterThanOrEqual(2)
    expect(privateRes.matches[0]?.excerpt).toContain('SECRET-DONOR-991')
    expect(privateRes.matches[0]?.reference).toContain('private-budget.md#L1-L3')
    expect(privateRes.matches[0]?.fileSha256).toBe(expectedDigests.get('private-budget.md'))
    expect(privateRes.citedFiles.map(c => c.relativePath)).toEqual(['private-budget.md'])

    // 2. Group search ONLY searches group-readable allowlist (guidelines.md) — NEVER leaks private-budget.md.
    const groupRes = await searchPinnedProjectMaterial({
      paths: {
        snapshotPath: h.snapshotPath,
        draftPath,
        cwd: h.snapshotPath,
        readableSnapshotFiles: ['guidelines.md'],
      },
      projectCode: 'proj-b',
      snapshotVersion: rev.snapshotVersion!,
      audience: 'group',
      query: 'SECRET-DONOR-991',
      expectedFileDigests: expectedDigests,
      verifyLiveAccess: async () => ({ allowed: true }),
    })
    expect(groupRes.matches).toHaveLength(0)
    expect(groupRes.searchedFileCount).toBe(1)

    const groupHit = await searchPinnedProjectMaterial({
      paths: {
        snapshotPath: h.snapshotPath,
        draftPath,
        cwd: h.snapshotPath,
        readableSnapshotFiles: ['guidelines.md'],
      },
      projectCode: 'proj-b',
      snapshotVersion: rev.snapshotVersion!,
      audience: 'group',
      query: 'water clarity benchmark',
      expectedFileDigests: expectedDigests,
      verifyLiveAccess: async () => ({ allowed: true }),
    })
    expect(groupHit.matches).toHaveLength(1)
    expect(groupHit.matches[0]?.relativePath).toBe('guidelines.md')
    expect(groupHit.matches[0]?.lineStart).toBeLessThanOrEqual(2)
    expect(groupHit.matches[0]?.lineEnd).toBeGreaterThanOrEqual(2)
    expect(groupHit.matches[0]?.excerpt).toContain('water clarity benchmark')

    // 3. Live grant revocation immediately denies search before reading any bytes.
    grantAllowed = false
    await expect(searchPinnedProjectMaterial({
      paths: {
        snapshotPath: h.snapshotPath,
        draftPath,
        cwd: h.snapshotPath,
        readableSnapshotFiles: ['guidelines.md'],
      },
      projectCode: 'proj-b',
      snapshotVersion: rev.snapshotVersion!,
      audience: 'private',
      query: 'benchmark',
      expectedFileDigests: expectedDigests,
      verifyLiveAccess: async () => ({ allowed: false, reason: 'Participant grant revoked' }),
    })).rejects.toThrow(/Participant grant revoked/)

    // 4. Digest mismatch fails closed instead of returning tampered file content.
    await expect(searchPinnedProjectMaterial({
      paths: {
        snapshotPath: h.snapshotPath,
        draftPath,
        cwd: h.snapshotPath,
        readableSnapshotFiles: ['guidelines.md'],
      },
      projectCode: 'proj-b',
      snapshotVersion: rev.snapshotVersion!,
      audience: 'private',
      query: 'benchmark',
      expectedFileDigests: new Map([['guidelines.md', '0'.repeat(64)]]),
      verifyLiveAccess: async () => ({ allowed: true }),
    })).rejects.toThrow(/digest/i)
  })

  it('B.7: validates bounded inbound attachments, confined worker real-format detection, disguised/oversized/zip-traversal rejection, and image route gating', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'dsh-phase-b-att-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    const stagingDir = join(workDir, 'staging')
    const draftPath = join(workDir, 'draft')
    await mkdir(stagingDir, { recursive: true, mode: 0o700 })
    await mkdir(draftPath, { recursive: true, mode: 0o700 })

    // 1. Feishu normalizer stays fail-closed by default (allowAttachments: false), opt-in accepts bounded file/image.
    const rawFileEvent = {
      header: { event_id: 'evt_att_1', event_type: 'im.message.receive_v1', create_time: String(Date.now()), app_id: APP_ID, tenant_key: FEISHU_TENANT },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: ALICE_PERSON.value } },
        message: {
          message_id: 'om_att_1',
          chat_id: 'oc_dm_alice',
          chat_type: 'p2p',
          message_type: 'file',
          create_time: String(Date.now()),
          content: JSON.stringify({ file_key: 'file_v3_001', file_name: 'report.pdf', file_size: 4096 }),
        },
      },
    }
    expect(() => normalizeFeishuMessage(rawFileEvent, { expectedAppId: APP_ID })).toThrow(/UNSUPPORTED_FORMAT/)
    const normalizedFile = normalizeFeishuMessage(rawFileEvent, {
      expectedAppId: APP_ID,
      allowAttachments: true,
      maxAttachmentBytes: 1024 * 1024,
    })
    expect(normalizedFile.attachments).toHaveLength(1)
    expect(normalizedFile.attachments?.[0]?.declaredKind).toBe('pdf')
    expect(classifyDeclaredAttachment({ fileName: 'notes.xlsx', resourceType: 'file' }).ok).toBe(true)
    expect(classifyDeclaredAttachment({ fileName: 'malware.exe', mimeType: 'application/x-msdownload', resourceType: 'file' }).ok).toBe(false)

    // 2. Bounded chunk staging + SHA-256 verification + confined worker parsing for PDF, DOCX, XLSX, CSV, TXT, PNG.
    const staging = new TenantAttachmentStagingArea(stagingDir)
    const stageAndParse = async (params: {
      readonly id: string
      readonly fileName: string
      readonly declaredKind: 'pdf' | 'document' | 'table' | 'image'
      readonly declaredMimeType?: string
      readonly bytes: Buffer
      readonly imageModelQualified?: boolean
      readonly maxRawBytes?: number
    }) => {
      const mimeType = params.declaredMimeType ?? (
        params.declaredKind === 'pdf'
          ? 'application/pdf'
          : params.declaredKind === 'image'
            ? 'image/png'
            : params.declaredKind === 'table'
              ? (params.fileName.endsWith('.csv') ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
              : (params.fileName.endsWith('.docx') ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'text/plain')
      )
      const deliveryKey = `del-att-${params.id}`
      const built = buildAttachmentChunks({
        deliveryKey,
        attachmentId: params.id,
        fileName: params.fileName,
        declaredKind: params.declaredKind,
        declaredMimeType: mimeType,
        rawBytes: params.bytes,
        maxChunkBytes: 512,
        maxAttachmentBytes: 5 * 1024 * 1024,
      })
      for (const chunk of built.chunks) {
        await staging.acceptChunk(chunk)
      }
      const stagedPath = staging.consumeStagedFile(deliveryKey, built.ref)
      expect(stagedPath).toBeDefined()
      return parseAndConfineTaskAttachment({
        attachmentId: params.id,
        fileName: params.fileName,
        declaredKind: params.declaredKind,
        declaredMimeType: mimeType,
        stagedRawPath: stagedPath!,
        draftPath,
        imageModelQualified: params.imageModelQualified ?? false,
        limits: params.maxRawBytes !== undefined ? { maxAttachmentBytes: params.maxRawBytes } : undefined,
      })
    }

    const pdfRes = await stageAndParse({
      id: 'att-pdf',
      fileName: 'field-report.pdf',
      declaredKind: 'pdf',
      bytes: buildSyntheticPdf('River North pH reading is 7.3'),
    })
    expect(pdfRes.status).toBe('parsed')
    expect(pdfRes.verifiedKind).toBe('pdf')
    expect(pdfRes.parsedText).toContain('River North pH reading is 7.3')

    const docxRes = await stageAndParse({
      id: 'att-docx',
      fileName: 'memo.docx',
      declaredKind: 'document',
      bytes: buildSyntheticDocx('Approved wetland survey summary'),
    })
    expect(docxRes.status).toBe('parsed')
    expect(docxRes.verifiedKind).toBe('document')
    expect(docxRes.parsedText).toContain('Approved wetland survey summary')

    const xlsxRes = await stageAndParse({
      id: 'att-xlsx',
      fileName: 'metrics.xlsx',
      declaredKind: 'table',
      bytes: buildSyntheticXlsx(),
    })
    expect(xlsxRes.status).toBe('parsed')
    expect(xlsxRes.verifiedKind).toBe('table')
    expect(xlsxRes.parsedText).toContain('RiverNorth')
    expect(xlsxRes.parsedText).toContain('7.4')

    const csvRes = await stageAndParse({
      id: 'att-csv',
      fileName: 'samples.csv',
      declaredKind: 'table',
      bytes: Buffer.from('Station,Value\nSouthBridge,7.2\n', 'utf8'),
    })
    expect(csvRes.status).toBe('parsed')
    expect(csvRes.parsedText).toContain('SouthBridge')

    // 3. Disguised/mismatched real file type (.pdf containing PNG magic bytes) is REJECTED by confined worker!
    const disguisedPdf = await stageAndParse({
      id: 'att-disguised',
      fileName: 'fake.pdf',
      declaredKind: 'pdf',
      bytes: buildSyntheticPng(32, 32),
    })
    expect(disguisedPdf.status).toBe('rejected_type_mismatch')
    expect(disguisedPdf.parsedText).toBeUndefined()

    // 4. Zip path traversal inside disguised .docx is rejected.
    const evilZip = buildStoredZip([{ name: '../escape.xml', content: '<evil/>' }])
    const evilDocx = await stageAndParse({
      id: 'att-evil-zip',
      fileName: 'traversal.docx',
      declaredKind: 'document',
      bytes: evilZip,
    })
    expect(evilDocx.status).not.toBe('parsed')

    // 5. Oversized raw file is rejected before worker parsing.
    const oversized = await stageAndParse({
      id: 'att-big',
      fileName: 'huge.txt',
      declaredKind: 'document',
      bytes: Buffer.alloc(4096, 0x41),
      maxRawBytes: 1024,
    })
    expect(oversized.status).toBe('rejected_oversized')

    // 6. Image handling strictly gated on qualified model route:
    //    text-only route -> rejected_unqualified_model; qualified route -> parsed with dimensions!
    const pngBytes = buildSyntheticPng(64, 48)
    const imgUnqualified = await stageAndParse({
      id: 'att-img-text-route',
      fileName: 'river.png',
      declaredKind: 'image',
      bytes: pngBytes,
      imageModelQualified: false,
    })
    expect(imgUnqualified.status).toBe('rejected_unqualified_model')
    expect(imgUnqualified.confinedRawPath).toBeUndefined()

    const imgQualified = await stageAndParse({
      id: 'att-img-vision-route',
      fileName: 'river.png',
      declaredKind: 'image',
      bytes: pngBytes,
      imageModelQualified: true,
    })
    expect(imgQualified.status).toBe('parsed')
    expect(imgQualified.verifiedKind).toBe('image')
    expect(imgQualified.imageMeta?.width).toBe(64)
    expect(imgQualified.imageMeta?.height).toBe(48)
    expect(imgQualified.confinedRawPath).toBeDefined()
  })

  it('B.4 & B.11: enforces private delivery gate, two-identity isolation (copied artifactId blocked), mid-download revocation (zero partial), and atomic local continuation import', async () => {
    const h = await createPhaseBHarness()
    const rev = h.store.getRevision(h.revisionId)!
    const deliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: 'oc_dm_alice',
      senderId: ALICE_PERSON.value,
      eventId: 'evt_priv_1',
      senderFamily: 'open_id',
      chatType: 'p2p',
    })
    const taskId = 'task-priv-alice-1'

    await h.artifactStore.recordTaskAdmitted({
      taskId,
      deliveryKey,
      tenantId: 'tenant-b',
      projectCode: 'proj-b',
      employeeId: 'emp-river-b',
      revisionId: h.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      title: 'Draft monthly river checklist',
      ownerPersonKey: personKey(ALICE_PERSON),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      recipientPolicy: 'dm_only',
    })
    await h.artifactStore.recordTaskSourceCitations(taskId, ['guidelines.md'])
    await h.artifactStore.recordTaskExecutionOutcome(deliveryKey, {
      executionStatus: 'completed',
      resultText: 'Completed river checklist referencing guidelines.md.',
    })

    // Large payload (> 64 KiB) to exercise multi-chunk verified download & mid-download revocation!
    const largeReport = Buffer.from(`# River Report v1\n${'Metric line 7.4 pH\n'.repeat(4000)}`, 'utf8')
    const artV1 = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-b',
      projectCode: 'proj-b',
      taskId,
      deliveryKey,
      employeeId: 'emp-river-b',
      revisionId: h.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      kind: 'report',
      title: 'Monthly River Report',
      fileName: 'river-report.md',
      mimeType: 'text/markdown',
      content: largeReport,
      ownerPersonKey: personKey(ALICE_PERSON),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })
    expect(artV1.version).toBe(1)
    expect(artV1.versionLabel).toBe('v1')

    // 1. Before private DM delivery settles as 'sent', owner CANNOT download private bytes or read resultText.
    await expect(h.client.readCloudArtifactChunk(h.aliceToken, {
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      offset: 0,
      length: 32_768,
    })).rejects.toThrow(/PRIVATE_DELIVERY_UNCONFIRMED|confirmed private delivery/i)

    // Settle private delivery as 'sent'.
    await h.artifactStore.recordTaskDeliverySettlement(deliveryKey, {
      deliveryStatus: 'sent',
      deliveryMessageId: 'om_dm_reply_1',
      deliveryDestination: 'oc_dm_alice',
    })

    // 2. Two-identity isolation: Dave (second authorized project grantee in SAME proj-b!)
    //    sees ZERO private tasks and CANNOT download Alice's artifact even with exact copied artifactId/sha256!
    const daveTasks = await h.client.listCloudTasks(h.daveToken, { projectCode: 'proj-b' })
    expect(daveTasks).toHaveLength(0)
    await expect(h.client.getCloudTask(h.daveToken, taskId)).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })
    await expect(h.client.readCloudArtifactChunk(h.daveToken, {
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      offset: 0,
      length: 32_768,
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })

    // 3. Alice (task owner) lists tasks/artifacts and performs atomic multi-chunk digest-verified local import!
    const aliceTasks = await h.client.listCloudTasks(h.aliceToken, { projectCode: 'proj-b' })
    expect(aliceTasks).toHaveLength(1)
    expect(aliceTasks[0]?.artifacts).toHaveLength(1)

    const destDir = join(h.root, 'local-import')
    await mkdir(destDir, { recursive: true, mode: 0o700 })
    const contRef = await downloadAndImportCloudArtifact({
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      destinationDir: destDir,
      collisionPolicy: 'fail',
      chunkSizeBytes: 24_576,
      fetchChunk: params => h.client.readCloudArtifactChunk(h.aliceToken, params),
    })
    expect(contRef.sha256).toBe(artV1.sha256)
    expect(contRef.bytes).toBe(largeReport.byteLength)
    expect(await readFile(contRef.importedPath)).toEqual(largeReport)

    // 4. Collision policies ('fail' rejects existing, 'rename' creates suffixed copy, 'overwrite' replaces).
    await expect(downloadAndImportCloudArtifact({
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      destinationDir: destDir,
      collisionPolicy: 'fail',
      fetchChunk: params => h.client.readCloudArtifactChunk(h.aliceToken, params),
    })).rejects.toThrow(/exists|COLLISION_EXISTS/i)

    const renamed = await downloadAndImportCloudArtifact({
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      destinationDir: destDir,
      collisionPolicy: 'rename',
      fetchChunk: params => h.client.readCloudArtifactChunk(h.aliceToken, params),
    })
    expect(renamed.importedPath).not.toBe(contRef.importedPath)

    // 5. Rejects symlink destination and path-traversal target filenames.
    const symlinkDir = join(h.root, 'symlink-import')
    await symlink(destDir, symlinkDir)
    await expect(downloadAndImportCloudArtifact({
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      destinationDir: symlinkDir,
      fetchChunk: params => h.client.readCloudArtifactChunk(h.aliceToken, params),
    })).rejects.toThrow(/symlink|SYMLINK_REJECTED/i)

    await expect(downloadAndImportCloudArtifact({
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      destinationDir: destDir,
      targetFileName: '../escape.md',
      fetchChunk: params => h.client.readCloudArtifactChunk(h.aliceToken, params),
    })).rejects.toThrow(/Unsafe target filename|UNSAFE_PATH/i)

    // 6. Revocation mid-download aborts chunk 2 and leaves ZERO partial or temp files in clean dir!
    const revokeDir = join(h.root, 'revoke-mid-download')
    await mkdir(revokeDir, { recursive: true, mode: 0o700 })
    let chunkCalls = 0
    await expect(downloadAndImportCloudArtifact({
      taskId,
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      destinationDir: revokeDir,
      chunkSizeBytes: 24_576,
      fetchChunk: async (params) => {
        chunkCalls += 1
        if (chunkCalls === 2) {
          await h.revokeParticipant(h.aliceGrantId, 'Mid-download revocation test')
        }
        return h.client.readCloudArtifactChunk(h.aliceToken, params)
      },
    })).rejects.toMatchObject({ statusCode: 403 })
    expect(chunkCalls).toBe(2)
    expect(await readdir(revokeDir)).toEqual([])
  })

  it('B.8: enforces designated non-host manager approval vs rejected undesignated host admin, Feishu card surface, expiry, binding, source evidence, membership changes, and uncertain recovery', async () => {
    const h = await createPhaseBHarness()
    const rev = h.store.getRevision(h.revisionId)!

    const seedCompletedPrivateTask = async (params: {
      readonly taskId: string
      readonly sourceRefs: readonly string[]
      readonly hasPrivateAttachments?: boolean
      readonly artifactBody?: string
    }) => {
      const deliveryKey = encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: APP_ID,
        tenantId: FEISHU_TENANT,
        chatId: 'oc_dm_alice',
        senderId: ALICE_PERSON.value,
        eventId: `evt_${params.taskId}`,
        senderFamily: 'open_id',
        chatType: 'p2p',
      })
      await h.artifactStore.recordTaskAdmitted({
        taskId: params.taskId,
        deliveryKey,
        tenantId: 'tenant-b',
        projectCode: 'proj-b',
        employeeId: 'emp-river-b',
        revisionId: h.revisionId,
        generation: rev.generation,
        snapshotVersion: rev.snapshotVersion!,
        title: `Task ${params.taskId}`,
        ownerPersonKey: personKey(ALICE_PERSON),
        ownerMemberId: 'alice-owner',
        originAudience: 'private',
        boundGroupChatId: null,
        recipientPolicy: 'dm_only',
      })
      if (params.sourceRefs.length > 0) {
        await h.artifactStore.recordTaskSourceCitations(params.taskId, params.sourceRefs)
      }
      if (params.hasPrivateAttachments) {
        await h.artifactStore.recordTaskAttachment({
          attachmentId: `att-${params.taskId}`,
          taskId: params.taskId,
          deliveryKey,
          tenantId: 'tenant-b',
          projectCode: 'proj-b',
          ownerPersonKey: personKey(ALICE_PERSON),
          audience: 'private',
          boundGroupChatId: null,
          fileName: 'private-note.txt',
          declaredKind: 'document',
          verifiedKind: 'document',
          verifiedMimeType: 'text/plain',
          rawSha256: '1'.repeat(64),
          rawBytes: 128,
          parsedSha256: '2'.repeat(64),
          status: 'parsed',
          reason: null,
        })
      }
      await h.artifactStore.recordTaskExecutionOutcome(deliveryKey, {
        executionStatus: 'completed',
        resultText: `Summary for ${params.taskId}`,
      })
      await h.artifactStore.recordTaskDeliverySettlement(deliveryKey, {
        deliveryStatus: 'sent',
        deliveryMessageId: `om_dm_${params.taskId}`,
        deliveryDestination: 'oc_dm_alice',
      })
      if (params.artifactBody !== undefined) {
        return h.artifactStore.sealArtifactVersion({
          tenantId: 'tenant-b',
          projectCode: 'proj-b',
          taskId: params.taskId,
          deliveryKey,
          employeeId: 'emp-river-b',
          revisionId: h.revisionId,
          generation: rev.generation,
          snapshotVersion: rev.snapshotVersion!,
          kind: 'report',
          title: `Report ${params.taskId}`,
          fileName: `${params.taskId}.md`,
          mimeType: 'text/markdown',
          content: Buffer.from(params.artifactBody, 'utf8'),
          ownerPersonKey: personKey(ALICE_PERSON),
          ownerMemberId: 'alice-owner',
          originAudience: 'private',
          boundGroupChatId: null,
          sourceRefs: params.sourceRefs,
        })
      }
      return undefined
    }

    // 1. Group exposure HELD when readable-source evidence is missing, private-only, or private-attachment-tainted.
    await seedCompletedPrivateTask({ taskId: 'task-no-evidence', sourceRefs: [] })
    await expect(h.client.requestProjectPublication(h.aliceToken, {
      clientRequestId: 'req-no-evidence',
      taskId: 'task-no-evidence',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Unverified summary',
    })).rejects.toThrow(/SOURCE_EVIDENCE_MISSING|evidence/i)

    await seedCompletedPrivateTask({ taskId: 'task-private-source', sourceRefs: ['private-budget.md'] })
    await expect(h.client.requestProjectPublication(h.aliceToken, {
      clientRequestId: 'req-private-source',
      taskId: 'task-private-source',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Contains private donor summary',
    })).rejects.toThrow(/SOURCE_UNREADABLE|cannot read/i)

    await seedCompletedPrivateTask({ taskId: 'task-private-att', sourceRefs: ['guidelines.md'], hasPrivateAttachments: true })
    await expect(h.client.requestProjectPublication(h.aliceToken, {
      clientRequestId: 'req-private-att',
      taskId: 'task-private-att',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Built from private attachment',
    })).rejects.toThrow(/SOURCE_UNREADABLE|private inbound attachments/i)

    // 2. Valid artifact v1 & v2 on guidelines.md -> Alice requests v1 publication to bound group.
    const artV1 = (await seedCompletedPrivateTask({
      taskId: 'task-pub-good',
      sourceRefs: ['guidelines.md'],
      artifactBody: '# Public Water Summary v1\nApproved pH 7.4.\n',
    }))!
    const artV2 = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-b',
      projectCode: 'proj-b',
      taskId: 'task-pub-good',
      deliveryKey: encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: APP_ID,
        tenantId: FEISHU_TENANT,
        chatId: 'oc_dm_alice',
        senderId: ALICE_PERSON.value,
        eventId: 'evt_task-pub-good',
        senderFamily: 'open_id',
        chatType: 'p2p',
      }),
      employeeId: 'emp-river-b',
      revisionId: h.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      kind: 'report',
      title: 'Report task-pub-good',
      fileName: 'task-pub-good.md',
      mimeType: 'text/markdown',
      content: Buffer.from('# Private Draft v2\nUnapproved revision.\n', 'utf8'),
      ownerPersonKey: personKey(ALICE_PERSON),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })

    const submitted = await h.client.requestProjectPublication(h.aliceToken, {
      clientRequestId: 'req-art-v1',
      taskId: 'task-pub-good',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'artifact_version',
      artifactId: artV1.artifactId,
      artifactVersion: artV1.version,
    })
    const pub = submitted.record
    expect(pub.state).toBe('pending_approval')

    const makeDecisionProof = async (
      token: string,
      privateKeyPem: string,
      target: typeof pub,
      decision: 'approve' | 'reject',
    ) => {
      const challenge = await h.client.issueProjectPublicationChallenge(token, {
        publicationId: target.publicationId,
        action: decision,
        expectedTaskId: target.taskId,
        expectedRevisionId: target.revisionId,
        expectedDestinationChatId: target.destinationChatId,
        expectedBindingDigest: target.bindingDigest,
        expectedSummarySha256: target.summarySha256,
        ...(target.artifactId !== null ? { expectedArtifactId: target.artifactId } : {}),
        ...(target.artifactVersion !== null ? { expectedArtifactVersion: target.artifactVersion } : {}),
        ...(target.artifactSha256 !== null ? { expectedArtifactSha256: target.artifactSha256 } : {}),
      })
      return {
        challengeId: challenge.challengeId,
        deviceId: challenge.deviceId,
        signatureBase64: signDeviceProof(privateKeyPem, challenge.proofPayload),
      }
    }

    // 3. Undesignated host admin (Carol) is REJECTED on challenge & decision, plain Bearer without proof is rejected (PROOF_REQUIRED),
    //    and host-admin SSH session tokens are rejected (NON_DEVICE_TOKEN_REJECTED).
    await expect(makeDecisionProof(h.carolToken, h.carolPrivateKeyPem, pub, 'approve'))
      .rejects.toMatchObject({ code: 'NOT_DESIGNATED_MANAGER', statusCode: 403 })
    await expect(h.client.decideProjectPublication(h.adminSessionToken, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedArtifactId: artV1.artifactId,
      expectedArtifactVersion: artV1.version,
      expectedArtifactSha256: artV1.sha256,
    })).rejects.toMatchObject({ code: 'NON_DEVICE_TOKEN_REJECTED', statusCode: 403 })
    await expect(h.client.decideProjectPublication(h.bobToken, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedArtifactId: artV1.artifactId,
      expectedArtifactVersion: artV1.version,
      expectedArtifactSha256: artV1.sha256,
    })).rejects.toMatchObject({ code: 'PROOF_REQUIRED', statusCode: 403 })

    // 4. Designated non-host manager (Bob) is REJECTED by host-admin endpoints (zero host admin privilege!),
    //    and rejected when binding digest/sha256 is tampered!
    await expect(h.client.inspect(h.bobToken)).rejects.toMatchObject({ statusCode: 403 })
    const tamperedProof = await makeDecisionProof(h.bobToken, h.bobPrivateKeyPem, pub, 'approve')
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedArtifactId: artV1.artifactId,
      expectedArtifactVersion: artV1.version,
      expectedArtifactSha256: 'f'.repeat(64),
      actionProof: tamperedProof,
    })).rejects.toMatchObject({ code: 'BINDING_MISMATCH', statusCode: 409 })

    // 5. Bob approves exact artifact v1 using ONLY server-verifiable Ed25519 actionProof (zero Bearer token / zero SSH access!).
    const approveProof = await makeDecisionProof(h.bobToken, h.bobPrivateKeyPem, pub, 'approve')
    const decided = await h.client.decideProjectPublication(undefined, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedArtifactId: artV1.artifactId,
      expectedArtifactVersion: artV1.version,
      expectedArtifactSha256: artV1.sha256,
      actionProof: approveProof,
    })
    expect(decided.record.state).toBe('approved_queued')
    expect(decided.record.decisionSurface).toBe('desktop_broker')

    // Replaying Bob's consumed actionProof fails closed.
    await expect(h.client.decideProjectPublication(undefined, {
      publicationId: pub.publicationId,
      decision: 'approve',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedArtifactId: artV1.artifactId,
      expectedArtifactVersion: artV1.version,
      expectedArtifactSha256: artV1.sha256,
      actionProof: approveProof,
    })).rejects.toMatchObject({ statusCode: 409 })

    // 6. Pre-dispatch live re-evaluation: changed group membership (stranger added!) -> SUSPENDED, 0 sends!
    h.setClock(new Date('2026-12-14T10:01:00.000Z'))
    h.pubService.recordGroupObservation({
      appId: APP_ID,
      feishuTenantId: FEISHU_TENANT,
      chatId: GROUP_CHAT_ID,
      observation: {
        complete: true,
        members: [
          personKey(ALICE_PERSON),
          personKey(BOB_MANAGER_PERSON),
          personKey(DAVE_PEER_PERSON),
          personKey({ provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_ungranted_stranger' }),
        ],
        observedAt: new Date('2026-12-14T10:01:00.000Z').toISOString(),
      },
    })
    const suspended = await h.client.dispatchProjectPublication(h.bobToken, pub.publicationId)
    expect(suspended.record.state).toBe('suspended')
    expect(suspended.record.denialCode).toBe('AUDIENCE_UNRESOLVED')
    expect(suspended.record.lastError).toMatch(/no current grant/i)
    expect(h.dispatchedSends).toHaveLength(0)

    // 7. Restore clean membership -> simulate transport drop -> durable 'uncertain' state -> reconcile retry -> 'sent'!
    h.setClock(new Date('2026-12-14T10:02:00.000Z'))
    h.pubService.recordGroupObservation({
      appId: APP_ID,
      feishuTenantId: FEISHU_TENANT,
      chatId: GROUP_CHAT_ID,
      observation: {
        complete: true,
        members: [personKey(ALICE_PERSON), personKey(BOB_MANAGER_PERSON), personKey(DAVE_PEER_PERSON)],
        observedAt: new Date('2026-12-14T10:02:00.000Z').toISOString(),
      },
    })
    h.setNextSendBehavior('throw_uncertain')
    const uncertain = await h.client.dispatchProjectPublication(h.bobToken, pub.publicationId)
    expect(uncertain.record.state).toBe('uncertain')
    expect(h.dispatchedSends).toHaveLength(0)

    // Reconcile uncertain delivery as confirmed_not_sent_retry using signed actionProof -> re-dispatch succeeds!
    const reconcileChallenge = await h.client.issueProjectPublicationChallenge(h.bobToken, {
      publicationId: pub.publicationId,
      action: 'reconcile',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      expectedSummarySha256: pub.summarySha256,
      ...(pub.artifactId !== null ? { expectedArtifactId: pub.artifactId } : {}),
      ...(pub.artifactVersion !== null ? { expectedArtifactVersion: pub.artifactVersion } : {}),
      ...(pub.artifactSha256 !== null ? { expectedArtifactSha256: pub.artifactSha256 } : {}),
      reconcileOutcome: 'confirmed_not_sent_retry',
    })
    const reconciled = await h.client.reconcileProjectPublication(undefined, {
      publicationId: pub.publicationId,
      outcome: 'confirmed_not_sent_retry',
      reason: 'Verified absent in Feishu group chat',
      expectedTaskId: pub.taskId,
      expectedRevisionId: pub.revisionId,
      expectedDestinationChatId: pub.destinationChatId,
      expectedBindingDigest: pub.bindingDigest,
      actionProof: {
        challengeId: reconcileChallenge.challengeId,
        deviceId: reconcileChallenge.deviceId,
        signatureBase64: signDeviceProof(h.bobPrivateKeyPem, reconcileChallenge.proofPayload),
      },
    })
    expect(reconciled.record.state).toBe('approved_queued')

    const sent = await h.client.dispatchProjectPublication(h.bobToken, pub.publicationId)
    expect(sent.record.state).toBe('sent')
    expect(sent.record.platformMessageId).toBe('om_group_pub_1')
    expect(h.dispatchedSends).toHaveLength(1)

    // Now Dave (group member) can download ONLY approved v1, NOT unapproved v2!
    const daveChunkV1 = await h.client.readCloudArtifactChunk(h.daveToken, {
      taskId: 'task-pub-good',
      artifactId: artV1.artifactId,
      version: artV1.version,
      expectedSha256: artV1.sha256,
      offset: 0,
      length: 32_768,
    })
    expect(daveChunkV1.sha256).toBe(artV1.sha256)
    await expect(h.client.readCloudArtifactChunk(h.daveToken, {
      taskId: 'task-pub-good',
      artifactId: artV2.artifactId,
      version: artV2.version,
      expectedSha256: artV2.sha256,
      offset: 0,
      length: 32_768,
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })

    // 8. Feishu card additional confirmation surface + single-use callback replay protection + cross-surface conflict.
    const textPubReq = await h.client.requestProjectPublication(h.aliceToken, {
      clientRequestId: 'req-text-card',
      taskId: 'task-pub-good',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Approved water clarity metrics from guidelines.md.',
    })
    const cardPub = textPubReq.record
    await h.pubService.bindFeishuApprovalCard({
      publicationId: cardPub.publicationId,
      chatId: 'oc_dm_bob',
      openMessageId: 'om_card_bob_1',
    })
    const cardDecided = await h.pubService.decideByFeishuCard({
      callbackEventId: 'cb_evt_unique_1',
      publicationId: cardPub.publicationId,
      actor: BOB_MANAGER_PERSON,
      chatId: 'oc_dm_bob',
      chatKind: 'dm',
      openMessageId: 'om_card_bob_1',
      decision: 'approve',
      expectedTaskId: cardPub.taskId,
      expectedRevisionId: cardPub.revisionId,
      expectedDestinationChatId: cardPub.destinationChatId,
      expectedBindingDigest: cardPub.bindingDigest,
    })
    expect(cardDecided.record.decisionSurface).toBe('feishu_card')
    expect(cardDecided.record.state).toBe('approved_queued')

    // Replaying the same Feishu card callback fails closed.
    await expect(h.pubService.decideByFeishuCard({
      callbackEventId: 'cb_evt_unique_1',
      publicationId: cardPub.publicationId,
      actor: BOB_MANAGER_PERSON,
      chatId: 'oc_dm_bob',
      chatKind: 'dm',
      openMessageId: 'om_card_bob_1',
      decision: 'approve',
      expectedTaskId: cardPub.taskId,
      expectedRevisionId: cardPub.revisionId,
      expectedDestinationChatId: cardPub.destinationChatId,
      expectedBindingDigest: cardPub.bindingDigest,
    })).rejects.toBeInstanceOf(CloudProjectPublicationError)

    // Cross-surface Desktop decision after Feishu card decision fails closed.
    await expect(makeDecisionProof(h.bobToken, h.bobPrivateKeyPem, cardPub, 'reject'))
      .rejects.toMatchObject({ statusCode: 409 })

    // 9. Expiry test: advance clock past TTL -> challenge issuance / approval fails with PUBLICATION_EXPIRED.
    const expReq = await h.client.requestProjectPublication(h.aliceToken, {
      clientRequestId: 'req-will-expire',
      taskId: 'task-pub-good',
      destinationChatId: GROUP_CHAT_ID,
      payloadKind: 'text_summary',
      summaryText: 'Time-bounded summary',
    })
    h.setClock(new Date('2026-12-14T11:30:00.000Z'))
    await expect(makeDecisionProof(h.bobToken, h.bobPrivateKeyPem, expReq.record, 'approve'))
      .rejects.toMatchObject({ code: 'PUBLICATION_EXPIRED', statusCode: 409 })

    // 10. Pre-dispatch suppression when requester's grant is revoked after approval!
    h.setClock(new Date('2026-12-14T10:03:00.000Z'))
    h.pubService.recordGroupObservation({
      appId: APP_ID,
      feishuTenantId: FEISHU_TENANT,
      chatId: GROUP_CHAT_ID,
      observation: {
        complete: true,
        members: [personKey(ALICE_PERSON), personKey(BOB_MANAGER_PERSON), personKey(DAVE_PEER_PERSON)],
        observedAt: new Date('2026-12-14T10:03:00.000Z').toISOString(),
      },
    })
    await h.revokeParticipant(h.aliceGrantId, 'Requester left project before dispatch')
    const suppressed = await h.client.dispatchProjectPublication(h.bobToken, cardPub.publicationId)
    expect(suppressed.record.state).toBe('suppressed')
  })

  it('CLI: executes authenticated Phase B enrolled-device operations and rejects privileged project-publication approval/reconcile verbs locally', async () => {
    const h = await createPhaseBHarness()
    const rev = h.store.getRevision(h.revisionId)!
    const deliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: 'oc_dm_alice',
      senderId: ALICE_PERSON.value,
      eventId: 'evt_cli_1',
      senderFamily: 'open_id',
      chatType: 'p2p',
    })
    const taskId = 'task-cli-1'

    await h.artifactStore.recordTaskAdmitted({
      taskId,
      deliveryKey,
      tenantId: 'tenant-b',
      projectCode: 'proj-b',
      employeeId: 'emp-river-b',
      revisionId: h.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      title: 'CLI Artifact Task',
      ownerPersonKey: personKey(ALICE_PERSON),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      recipientPolicy: 'dm_only',
    })
    await h.artifactStore.recordTaskSourceCitations(taskId, ['guidelines.md'])
    await h.artifactStore.recordTaskExecutionOutcome(deliveryKey, {
      executionStatus: 'completed',
      resultText: 'CLI deliverable ready.',
    })
    await h.artifactStore.recordTaskDeliverySettlement(deliveryKey, {
      deliveryStatus: 'sent',
      deliveryMessageId: 'om_dm_cli_1',
      deliveryDestination: 'oc_dm_alice',
    })
    const artBytes = Buffer.from('# CLI Verified Artifact\nLine 1\n', 'utf8')
    const art = await h.artifactStore.sealArtifactVersion({
      tenantId: 'tenant-b',
      projectCode: 'proj-b',
      taskId,
      deliveryKey,
      employeeId: 'emp-river-b',
      revisionId: h.revisionId,
      generation: rev.generation,
      snapshotVersion: rev.snapshotVersion!,
      kind: 'checklist',
      title: 'CLI Checklist',
      fileName: 'cli-checklist.md',
      mimeType: 'text/markdown',
      content: artBytes,
      ownerPersonKey: personKey(ALICE_PERSON),
      ownerMemberId: 'alice-owner',
      originAudience: 'private',
      boundGroupChatId: null,
      sourceRefs: ['guidelines.md'],
    })

    // Stage disposable CLI home and enroll Alice's second CLI device through the REAL enroll-claim/enroll-complete flow!
    const cliHome = join(h.root, 'cli-home')
    const cliStateDir = join(cliHome, 'cloud-cli')
    const cliDownloadDir = join(h.root, 'cli-downloads')
    const caPath = join(h.root, 'cli-ca.crt')
    await mkdir(cliStateDir, { recursive: true, mode: 0o700 })
    await mkdir(cliDownloadDir, { recursive: true, mode: 0o700 })
    await writeFile(caPath, h.certPem, { mode: 0o600 })

    const cliProfileSrc = join(REPO_ROOT, 'packages/experimental/im-feishu/examples/profiles/octopus-cloud-cli')
    const stagedCliProfile = join(cliHome, 'profiles', 'octopus-cloud-cli')
    await mkdir(join(cliHome, 'profiles'), { recursive: true, mode: 0o700 })
    await cp(cliProfileSrc, stagedCliProfile, { recursive: true })
    await symlink(join(REPO_ROOT, 'node_modules'), join(stagedCliProfile, 'node_modules'))
    const runCli = async (args: readonly string[]) => {
      try {
        const res = await execFile(process.execPath, [
          '--import', TSX_IMPORT,
          CLI_BIN,
          '--profile', 'octopus-cloud-cli',
          ...args,
        ], {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            NODE_USE_ENV_PROXY: '0',
            DSH_HOME: cliHome,
            DSH_CLOUD_CLI_STATE_DIR: cliStateDir,
          },
          timeout: 45_000,
        })
        return { code: 0, stdout: res.stdout, stderr: res.stderr }
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string }
        return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
      }
    }

    const cliInvite = await h.client.createInvitation(h.adminSessionToken, {
      intendedMemberId: 'alice-owner',
      intendedDisplayName: 'Alice Owner',
      authorizedProjects: ['proj-b'],
      intendedFeishuPerson: ALICE_PERSON,
    })
    const claimedCli = await runCli([
      'enroll-claim',
      '--endpoint', h.endpointUrl,
      '--ca-file', caPath,
      '--cert-sha256', h.certSha256,
      '--invite-code', cliInvite.inviteCode,
      '--device-label', 'alice-cli',
    ])
    expect(claimedCli.code, claimedCli.stderr).toBe(0)
    const claimJson = JSON.parse(claimedCli.stdout) as { enrollmentId: string; verificationCode: string }
    await h.client.confirmMemberEnrollment(h.adminSessionToken, {
      enrollmentId: claimJson.enrollmentId,
      verificationCode: claimJson.verificationCode,
    })
    const completedCli = await runCli(['enroll-complete'])
    expect(completedCli.code, completedCli.stderr).toBe(0)

    // 1. CLI lists tasks & artifacts.
    const tasksRes = await runCli(['tasks-list', '--project', 'proj-b'])
    expect(tasksRes.code, tasksRes.stderr).toBe(0)
    const tasksJson = JSON.parse(tasksRes.stdout) as { tasks: Array<{ taskId: string }> }
    expect(tasksJson.tasks.map(t => t.taskId)).toContain(taskId)

    // 2. CLI downloads artifact with SHA-256 verification and returns local continuation reference.
    const dlRes = await runCli([
      'artifact-download',
      '--task-id', taskId,
      '--artifact-id', art.artifactId,
      '--version', String(art.version),
      '--expected-sha256', art.sha256,
      '--out', cliDownloadDir,
    ])
    expect(dlRes.code, dlRes.stderr).toBe(0)
    const dlJson = JSON.parse(dlRes.stdout) as { continuationReference: { importedPath: string; sha256: string } }
    expect(dlJson.continuationReference.sha256).toBe(art.sha256)
    expect(await readFile(dlJson.continuationReference.importedPath)).toEqual(artBytes)
    expect((await lstat(dlJson.continuationReference.importedPath)).isFile()).toBe(true)

    // 3. CLI submits a project publication request and lists/reads it.
    const pubReqRes = await runCli([
      'project-pub-request',
      '--task-id', taskId,
      '--destination-chat-id', GROUP_CHAT_ID,
      '--artifact-id', art.artifactId,
      '--artifact-version', String(art.version),
    ])
    expect(pubReqRes.code, pubReqRes.stderr).toBe(0)
    const pubReqJson = JSON.parse(pubReqRes.stdout) as { record: { publicationId: string; state: string } }
    expect(pubReqJson.record.state).toBe('pending_approval')

    const pubListRes = await runCli(['project-pub-list', '--project', 'proj-b'])
    expect(pubListRes.code, pubListRes.stderr).toBe(0)
    expect(pubListRes.stdout).toContain(pubReqJson.record.publicationId)

    // 4. CLI MUST locally reject privileged project-publication approval/reconcile verbs with CLI_ROLE_RESTRICTED!
    for (const forbidden of ['project-pub-approve', 'project-pub-reject', 'project-pub-decide', 'project-pub-reconcile']) {
      const denied = await runCli([forbidden, '--publication-id', pubReqJson.record.publicationId])
      expect(denied.code).not.toBe(0)
      expect(`${denied.stdout}\n${denied.stderr}`).toContain('CLI_ROLE_RESTRICTED')
    }
  }, 60_000)
})
