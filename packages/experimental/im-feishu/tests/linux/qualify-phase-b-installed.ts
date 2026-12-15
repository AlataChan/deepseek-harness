/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Phase B installed artifacts:
 * - Zero-Node clean Linux host (system Node & compilers deleted before install).
 * - Verifies `lib/attachment-parser-worker.js` is packaged and executable in `/opt/octopus/current`.
 * - Verifies systemd `dsh-im-a-resident.service` boots cleanly, keeps `im_cloud_deployment` v5,
 *   opens dedicated `im_cloud_artifacts` v1 and `im_cloud_project_publications` v1 SQLite domains,
 *   and advertises `project_material_search` and `save_task_deliverable` over TLS 1.3.
 * - Executes installed `/opt/octopus/current/bin/node` against installed `lib/index.js` and
 *   `lib/attachment-parser-worker.js` to verify bounded attachment parsing, disguised-file &
 *   unqualified-model-route rejection, `project_material_search` group isolation & SHA-256 checks,
 *   two-identity artifact isolation, atomic chunked verified import, and designated non-host
 *   manager publication approval vs rejected undesignated host admin.
 * - Verifies installed `octopus-cloud-cli` rejects privileged project-publication verbs locally.
 *
 * Uses only ephemeral-QA-signed Linux release bundles and disposable containers; never touches
 * production hosts, production signing keys, or live external messaging APIs.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const tarballPath = resolve(
  process.argv[4] ?? `${repo}/dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz`,
)
const containerName = `dsh-phase-b-inst-${randomUUID().slice(0, 8)}`

let container: string | undefined
const checks: string[] = []
const report: Record<string, unknown> = {}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function recordCheck(name: string, detail?: Record<string, unknown>): void {
  checks.push(name)
  if (detail) report[name] = detail
}

async function docker(args: readonly string[], timeout = 120_000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(),
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
}

async function inside(...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], 120_000)
}

async function insideExit(command: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, ...command],
      { env: scrubbedParentEnv(), timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    )
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? '').trim(),
    }
  }
}

async function main(): Promise<void> {
  container = await docker([
    'run', '-d', '--name', containerName,
    '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755',
    '--tmpfs', '/run/lock',
    '--tmpfs', '/tmp',
    image,
  ])

  for (let i = 0; i < 60; i += 1) {
    const st = await insideExit(['systemctl', 'is-system-running'])
    if (st.stdout === 'running' || st.stdout === 'degraded') break
    await new Promise(resolveWait => setTimeout(resolveWait, 300))
  }

  // Delete pre-installed system Node and compilers to enforce zero-Node clean Linux operation.
  await inside('bash', '-lc', 'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node')
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im')
  await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])
  const disableExternalLlmPatch = JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
  ], null, 2)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${disableExternalLlmPatch}\nEOF`)

  // 1. Fresh install on clean ARM64 Linux.
  await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-b && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-b')
  const freshInstall = JSON.parse(await inside(
    '/var/tmp/unpack-b/release/bin/node',
    '/var/tmp/unpack-b/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-b/release',
    '--org-name', 'Phase B Systemd Installed QA',
    '--first-admin-member', 'admin-b',
  )) as { readonly ok: boolean; readonly tenantId: string; readonly serverCertSha256: string }
  requireCondition(freshInstall.ok, 'Phase B fresh Linux install must succeed')

  // 2. Verify attachment-parser-worker.js is present and readable by tenant user `dsh-im-a`.
  const workerPath = '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/attachment-parser-worker.js'
  const workerCheck = await insideExit(['su', '-s', '/bin/sh', 'dsh-im-a', '-c', `test -r ${workerPath}`])
  requireCondition(workerCheck.code === 0, `Installed worker must be readable by dsh-im-a at ${workerPath}`)
  recordCheck('installed_worker_bundle_present', { workerPath })

  // 3. Wait for systemd `dsh-im-a-resident.service` TLS 1.3 readiness and verify capabilities & SQLite domains.
  let probeRes: {
    readonly status: number
    readonly installedTools: readonly string[]
    readonly units: Record<string, number>
  } | undefined
  for (let i = 0; i < 80; i += 1) {
    const res = await insideExit([
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import https from 'node:https';
       import { readFileSync } from 'node:fs';
       import { DatabaseSync } from 'node:sqlite';
       const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
       const caps = await new Promise((resolveProbe, rejectProbe) => {
         const req = https.request('https://127.0.0.1:8444/v1/admin/capabilities', {
           method: 'POST', ca, minVersion: 'TLSv1.3', headers: { 'content-type': 'application/json', 'content-length': 2 }
         }, r => {
           const chunks = [];
           r.on('data', c => chunks.push(c));
           r.on('end', () => resolveProbe({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
         });
         req.on('error', rejectProbe);
         req.end('{}');
       });
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const rows = db.prepare('SELECT name, version FROM units').all();
       db.close();
       const units = Object.fromEntries(rows.map(r => [r.name, r.version]));
       console.log(JSON.stringify({
         status: caps.status,
         installedTools: caps.body?.capabilities?.installedTools ?? [],
         units,
       }));`,
    ])
    if (res.code === 0 && res.stdout.length > 0) {
      const parsed = JSON.parse(res.stdout) as {
        readonly status: number
        readonly installedTools: readonly string[]
        readonly units: Record<string, number>
      }
      if (parsed.status === 200 && parsed.units.im_cloud_deployment === 5) {
        probeRes = parsed
        break
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  requireCondition(probeRes !== undefined, 'Resident TLS service did not become ready with im_cloud_deployment v5')
  requireCondition(
    probeRes.installedTools.includes('project_material_search') && probeRes.installedTools.includes('save_task_deliverable'),
    `Installed resident capabilities missing Phase B tools: ${JSON.stringify(probeRes.installedTools)}`,
  )
  requireCondition(
    probeRes.units.im_cloud_deployment === 5
    && probeRes.units.im_cloud_artifacts === 1
    && probeRes.units.im_cloud_project_publications === 1,
    `Unexpected SQLite schema domains on installed Linux host: ${JSON.stringify(probeRes.units)}`,
  )
  recordCheck('resident_systemd_capabilities_and_domains', {
    installedTools: probeRes.installedTools,
    units: probeRes.units,
  })

  // 4. Exercise installed Phase B runtime & confined attachment-parser-worker.js using ONLY embedded ARM64 Node!
  const installedCheckScript = `
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '/opt/octopus/current/node_modules/@deepseek-ai/cordis/lib/index.js';
import Storage from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-storage/lib/index.js';
import { DomainFacility } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-storage-domain/lib/index.js';
import { SqliteStorageBackend } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js';
import {
  CloudArtifactStore,
  CloudDeploymentStore,
  CloudProjectPublicationService,
  PROJECT_MATERIAL_TOOLS,
  TenantAttachmentStagingArea,
  buildAttachmentChunks,
  cloudArtifactsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudProjectPublicationsDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  downloadAndImportCloudArtifact,
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  initAdminRegister,
  parseAndConfineTaskAttachment,
  personKey,
  searchPinnedProjectMaterial,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] ?? 0;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function makePdf(text) {
  const c = deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (' + text + ') Tj ET', 'utf8'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\\n1 0 obj\\n<< /Length ' + c.length + ' /Filter /FlateDecode >>\\nstream\\n', 'latin1'),
    c,
    Buffer.from('\\nendstream\\nendobj\\n%%EOF\\n', 'latin1'),
  ]);
}
function makePng(w, h) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const len = Buffer.alloc(4); len.writeUInt32BE(13, 0);
  const type = Buffer.from('IHDR', 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([type, ihdr])), 0);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, len, type, ihdr, crc, iend]);
}

const work = await mkdtemp(join(tmpdir(), 'arm64-phase-b-'));
try {
  const stagingDir = join(work, 'staging');
  const draftDir = join(work, 'draft');
  const wsDir = join(work, 'ws');
  const stateDir = join(work, 'state');
  const pubDir = join(work, 'publish');
  const importDir = join(work, 'import');
  for (const d of [stagingDir, draftDir, wsDir, stateDir, pubDir, importDir]) await mkdir(d, { recursive: true, mode: 0o700 });

  // A) Installed confined attachment-parser-worker.js verification on ARM64 Linux!
  const staging = new TenantAttachmentStagingArea(stagingDir);
  const runAtt = async (id, fileName, kind, mime, bytes, imageQualified) => {
    const dk = 'arm64-dk-' + id;
    const built = buildAttachmentChunks({
      deliveryKey: dk, attachmentId: id, fileName, declaredKind: kind, declaredMimeType: mime,
      rawBytes: bytes, maxChunkBytes: 512, maxAttachmentBytes: 2 * 1024 * 1024,
    });
    for (const ch of built.chunks) await staging.acceptChunk(ch);
    const stagedPath = staging.consumeStagedFile(dk, built.ref);
    return parseAndConfineTaskAttachment({
      attachmentId: id, fileName, declaredKind: kind, declaredMimeType: mime,
      stagedRawPath: stagedPath, draftPath: draftDir, imageModelQualified: imageQualified,
    });
  };
  const pdfOk = await runAtt('pdf1', 'river.pdf', 'pdf', 'application/pdf', makePdf('ARM64 Installed PDF 7.35 pH'), false);
  if (pdfOk.status !== 'parsed' || !pdfOk.parsedText?.includes('ARM64 Installed PDF 7.35 pH')) throw new Error('PDF parse failed: ' + JSON.stringify(pdfOk));
  const disguised = await runAtt('fake1', 'fake.pdf', 'pdf', 'application/pdf', makePng(20, 20), false);
  if (disguised.status !== 'rejected_type_mismatch') throw new Error('Disguised PDF not rejected: ' + JSON.stringify(disguised));
  const imgBlocked = await runAtt('img1', 'photo.png', 'image', 'image/png', makePng(24, 18), false);
  if (imgBlocked.status !== 'rejected_unqualified_model') throw new Error('Unqualified image not rejected: ' + JSON.stringify(imgBlocked));
  const imgOk = await runAtt('img2', 'photo.png', 'image', 'image/png', makePng(24, 18), true);
  if (imgOk.status !== 'parsed' || imgOk.imageMeta?.width !== 24) throw new Error('Qualified image failed: ' + JSON.stringify(imgOk));

  // B) Installed project_material_search, artifact store, two-identity isolation, and distinct non-host manager publication!
  await writeFile(join(wsDir, 'guidelines.md'), '# ARM64 Manual\\nPublic benchmark 7.0-7.8 pH.\\n', 'utf8');
  await writeFile(join(wsDir, 'private-donors.md'), '# Private Donors\\nSECRET-ARM64-DONOR\\n', 'utf8');
  const APP = 'cli_arm64_b', FT = 'org_arm64_b', GRP = 'oc_arm64_grp';
  const ALICE = { provider: 'feishu', appId: APP, tenantId: FT, family: 'open_id', value: 'ou_arm64_alice' };
  const BOB = { provider: 'feishu', appId: APP, tenantId: FT, family: 'open_id', value: 'ou_arm64_bob' };
  const CAROL = { provider: 'feishu', appId: APP, tenantId: FT, family: 'open_id', value: 'ou_arm64_carol' };
  const DAVE = { provider: 'feishu', appId: APP, tenantId: FT, family: 'open_id', value: 'ou_arm64_dave' };
  const regPath = join(stateDir, 'admin-register.json');
  await initAdminRegister({
    registerPath: regPath, tenantId: 'tenant-arm64', organizationName: 'ARM64 Phase B Org',
    firstAdmin: { memberId: 'carol', displayName: 'Carol Admin', sshPrincipal: 'carol@host', authorizedProjects: ['proj-arm64'], feishuPerson: CAROL },
    hostActor: 'qa',
  });
  const ctx = new Context();
  await ctx.plugin(Storage);
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'b.sqlite'), journalMode: 'wal' });
  const unreg = ctx.storage.backend.register('sqlite:arm64', sqlite);
  const fac = new DomainFacility(ctx, { backend: 'sqlite:arm64', routes: {} });
  const inv = createLinuxCapabilityInventory({
    tenantId: 'tenant-arm64', authorizedProjects: ['proj-arm64'],
    availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    provisionedModelCredentialRefs: ['cred-arm64'],
    installedTools: ['ask_user_question', 'read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS],
  });
  const deployStore = await CloudDeploymentStore.open({
    domain: await fac.open(cloudDeploymentDomainSpec),
    stateDirectory: stateDir, publishRoot: pubDir, adminRegisterPath: regPath, organizationName: 'ARM64 Phase B Org',
    getInventory: () => inv, initialSeed: { projectCode: 'proj-arm64', ingressEnabled: true },
    ingressCoordinator: {
      prepareRoute: async c => ({ prepared: true, generation: c.generation }),
      commitRoute: async c => ({ committed: true, activeGeneration: c.generation }),
      inspectRequest: async () => ({ prepared: false, committed: false }),
      inspectListenerStatus: async () => ({
        configuredAppId: APP, botOpenId: 'ou_bot', websocketState: 'connected', listenerState: 'active',
        activeIngressEnabled: true, activeGroupRouteChatId: null, releasedApps: {},
      }),
      activateParticipantDmBinding: async c => ({ status: 'activated', bindingKey: c.appId + ':' + c.dmChatId + ':' + c.senderId }),
      revokeParticipantDmBinding: async () => ({ revoked: true }),
    },
  });
  const artStore = new CloudArtifactStore(await fac.open(cloudArtifactsDomainSpec), pubDir);
  const sends = [];
  const pubSvc = new CloudProjectPublicationService(await fac.open(cloudProjectPublicationsDomainSpec), deployStore, artStore);
  pubSvc.attachOutboundSender({
    sendApprovedPublication: async p => { sends.push(p.destinationChatId); return { kind: 'sent', platformMessageId: 'om_arm64_' + sends.length }; },
  });

  // Enroll Carol (admin), Alice, Bob (designated manager), Dave (peer).
  const ck = generateDeviceKeyPair();
  const cb = await deployStore.beginFirstAdminEnrollment({ memberId: 'carol', deviceLabel: 'Carol', publicKeyPem: ck.publicKeyPem });
  await deployStore.verifySshChallenge({
    tenantId: 'tenant-arm64', challengeId: cb.challengeId, nonce: cb.nonce, memberId: 'carol',
    deviceId: cb.deviceId, publicKeyFingerprint: ck.publicKeyFingerprint, verifiedSshPrincipal: 'carol@host', sshKeyKind: 'admin_personal',
  });
  const cd = await deployStore.completeFirstAdminEnrollment({
    enrollmentId: cb.enrollmentId, challengeId: cb.challengeId, signatureBase64: signDeviceProof(ck.privateKeyPem, cb.proofChallenge),
  });
  const adminActor = deployStore.authenticateAdminSessionToken(cd.adminSession.sessionToken);
  const carolDev = deployStore.authenticateDeviceToken(cd.deviceToken);

  const enrollM = async (mid, name, person, dm) => {
    const invRes = await deployStore.createInvitation(adminActor, {
      intendedMemberId: mid, intendedDisplayName: name, authorizedProjects: ['proj-arm64'], intendedFeishuPerson: person,
    });
    const kp = generateDeviceKeyPair();
    const cl = await deployStore.claimInvitation({ inviteCode: invRes.inviteCode, deviceLabel: mid, publicKeyPem: kp.publicKeyPem });
    await deployStore.confirmMemberEnrollment(adminActor, { enrollmentId: cl.enrollmentId, verificationCode: cl.verificationCode });
    const dn = await deployStore.completeMemberEnrollment({ enrollmentId: cl.enrollmentId, signatureBase64: signDeviceProof(kp.privateKeyPem, cl.proofChallenge) });
    const pb = await deployStore.beginParticipantVerification(adminActor, { appId: APP, projectCode: 'proj-arm64', label: name, memberId: mid });
    await deployStore.consumeParticipantVerificationChallenge({ appId: APP, tenantId: FT, chatId: dm, chatType: 'p2p', sender: person, text: pb.code, eventId: 'e_' + mid });
    await deployStore.confirmParticipantGrant(adminActor, { challengeId: pb.challenge.challengeId });
    return deployStore.authenticateDeviceToken(dn.deviceToken);
  };
  const aliceDev = await enrollM('alice', 'Alice', ALICE, 'oc_dm_a');
  const bobDev = await enrollM('bob', 'Bob', BOB, 'oc_dm_b');
  const daveDev = await enrollM('dave', 'Dave', DAVE, 'oc_dm_d');

  const derived = await deriveCloudReleaseFromLocalAuthoring({
    source: { kind: 'employee', profile: { id: 'emp-arm64', name: 'ARM64 Emp', responsibility: 'Search', instructions: 'Cite', revision: 1 } },
    tenantId: 'tenant-arm64', projectCode: 'proj-arm64', workspaceDir: wsDir,
    selectedRelativePaths: ['guidelines.md', 'private-donors.md'], groupReadablePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
    defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' }, defaultModelCredentialRef: 'cred-arm64',
    enableProjectMaterialTools: true,
    desiredAudience: { dmMode: 'verified_grant_only', groupReadable: true, groupDeliveryPolicy: 'approved_snapshot_to_group', approvers: [BOB], readers: [ALICE, BOB, DAVE] },
    inventory: inv,
  });
  const stagedFiles = [...derived.files.entries()].map(([relativePath, content]) => ({ relativePath, content }));
  const staged = await deployStore.stageRevision(adminActor, { uploadRequestId: 'arm64-s1', manifest: derived.manifest, files: stagedFiles });
  const act = await deployStore.activateRevision(adminActor, {
    activationRequestId: 'arm64-a1', revisionId: staged.revision.revisionId,
    expectedActiveRevisionId: deployStore.currentActiveState().activeRevisionId, enableIngress: true,
  });
  const rev = act.revision;
  const gc = await deployStore.beginGroupBinding(adminActor, { appId: APP, projectCode: 'proj-arm64', targetRevisionId: rev.revisionId, authorizedSender: BOB });
  await deployStore.consumeGroupBindingChallenge({ appId: APP, tenantId: FT, chatId: GRP, chatType: 'group', botMentioned: true, eventId: 'e_grp', sender: BOB, text: gc.code });
  await deployStore.confirmGroupBinding(adminActor, {
    challengeId: gc.challenge.challengeId, botOpenId: 'ou_bot', recipientPolicy: 'approved_snapshot_to_group', groupReadable: true, approvers: [BOB],
  });
  pubSvc.recordGroupObservation({
    appId: APP, feishuTenantId: FT, chatId: GRP,
    observation: { complete: true, members: [personKey(ALICE), personKey(BOB), personKey(DAVE)], observedAt: new Date().toISOString() },
  });

  // Group search isolation check.
  const expDigests = new Map(rev.manifest.files.map(f => [f.relativePath, f.sha256]));
  const grpSearch = await searchPinnedProjectMaterial({
    paths: { snapshotPath: rev.snapshotPath, draftPath: draftDir, cwd: rev.snapshotPath, readableSnapshotFiles: ['guidelines.md'] },
    projectCode: 'proj-arm64', snapshotVersion: rev.snapshotVersion, audience: 'group',
    query: 'SECRET-ARM64-DONOR', expectedFileDigests: expDigests, verifyLiveAccess: async () => ({ allowed: true }),
  });
  if (grpSearch.matches.length !== 0) throw new Error('Group search leaked private file!');

  // Artifact creation + two-identity isolation + atomic local import + Bob approval vs Carol host-admin rejection!
  const dk = encodeIngressDeliveryKey({ provider: 'feishu', appId: APP, tenantId: FT, chatId: 'oc_dm_a', chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'e_task' });
  await artStore.recordTaskAdmitted({
    taskId: 't-arm64-1', deliveryKey: dk, tenantId: 'tenant-arm64', projectCode: 'proj-arm64', employeeId: 'emp-arm64',
    revisionId: rev.revisionId, generation: rev.generation, snapshotVersion: rev.snapshotVersion, title: 'ARM64 Task',
    ownerPersonKey: personKey(ALICE), ownerMemberId: 'alice', originAudience: 'private', boundGroupChatId: null, recipientPolicy: 'dm_only',
  });
  await artStore.recordTaskSourceCitations('t-arm64-1', ['guidelines.md']);
  await artStore.recordTaskExecutionOutcome(dk, { executionStatus: 'completed', resultText: 'Verified ARM64 report.' });
  await artStore.recordTaskDeliverySettlement(dk, { deliveryStatus: 'sent', deliveryMessageId: 'om_dm_a', deliveryDestination: 'oc_dm_a' });
  const payload = Buffer.from('# ARM64 Report v1\\n7.4 pH verified.\\n', 'utf8');
  const art = await artStore.sealArtifactVersion({
    tenantId: 'tenant-arm64', projectCode: 'proj-arm64', taskId: 't-arm64-1', deliveryKey: dk, employeeId: 'emp-arm64',
    revisionId: rev.revisionId, generation: rev.generation, snapshotVersion: rev.snapshotVersion,
    kind: 'report', title: 'ARM64 Report', fileName: 'arm64-report.md', mimeType: 'text/markdown', content: payload,
    ownerPersonKey: personKey(ALICE), ownerMemberId: 'alice', originAudience: 'private', boundGroupChatId: null, sourceRefs: ['guidelines.md'],
  });
  if ((await pubSvc.listAuthorizedTasks(daveDev, { projectCode: 'proj-arm64' })).length !== 0) throw new Error('Two-identity isolation failed');
  const imported = await downloadAndImportCloudArtifact({
    taskId: 't-arm64-1', artifactId: art.artifactId, version: 1, expectedSha256: art.sha256, destinationDir: importDir,
    fetchChunk: p => pubSvc.readAuthorizedArtifactChunk(aliceDev, p),
  });
  if (createHash('sha256').update(await readFile(imported.importedPath)).digest('hex') !== art.sha256) throw new Error('Imported SHA mismatch');

  const req = await pubSvc.requestPublication(aliceDev, {
    clientRequestId: 'arm64-pub-1', taskId: 't-arm64-1', destinationChatId: GRP,
    payloadKind: 'artifact_version', artifactId: art.artifactId, artifactVersion: 1,
  });
  let carolBlocked = false;
  try {
    await pubSvc.decideByEnrolledManager(carolDev, {
      publicationId: req.record.publicationId, decision: 'approve', expectedTaskId: 't-arm64-1',
      expectedRevisionId: rev.revisionId, expectedDestinationChatId: GRP, expectedBindingDigest: req.record.bindingDigest,
      expectedArtifactId: art.artifactId, expectedArtifactVersion: 1, expectedArtifactSha256: art.sha256,
    });
  } catch (e) {
    carolBlocked = e?.code === 'NOT_DESIGNATED_MANAGER';
  }
  if (!carolBlocked) throw new Error('Undesignated host admin Carol was NOT blocked!');
  const bobApproved = await pubSvc.decideByEnrolledManager(bobDev, {
    publicationId: req.record.publicationId, decision: 'approve', expectedTaskId: 't-arm64-1',
    expectedRevisionId: rev.revisionId, expectedDestinationChatId: GRP, expectedBindingDigest: req.record.bindingDigest,
    expectedArtifactId: art.artifactId, expectedArtifactVersion: 1, expectedArtifactSha256: art.sha256,
  });
  if (bobApproved.record.state !== 'approved_queued') throw new Error('Bob approval failed');
  const dispatched = await pubSvc.dispatchPublication(req.record.publicationId);
  if (dispatched.state !== 'sent' || sends.length !== 1) throw new Error('Dispatch failed: ' + dispatched.state);

  await fac.closeAll();
  await sqlite.close();
  unreg();
  await ctx.fiber.dispose();
  console.log(JSON.stringify({ ok: true, pdfParsed: true, disguisedRejected: true, imgGated: true, carolBlocked, sentCount: sends.length }));
} finally {
  await rm(work, { recursive: true, force: true });
}
`
  const runtimeOut = await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', installedCheckScript)
  const runtimeJson = JSON.parse(runtimeOut) as { readonly ok: boolean; readonly carolBlocked: boolean; readonly sentCount: number }
  requireCondition(runtimeJson.ok && runtimeJson.carolBlocked && runtimeJson.sentCount === 1, `Installed ARM64 runtime check failed: ${runtimeOut}`)
  recordCheck('installed_arm64_phase_b_runtime_and_worker', runtimeJson)

  // 5. Verify installed `octopus-cloud-cli` rejects privileged project-publication verbs locally!
  const cliReject = await insideExit([
    'env', 'TMPDIR=/var/tmp', 'DSH_HOME=/opt/octopus/current/examples', 'DSH_TELEMETRY_DISABLED=1',
    '/opt/octopus/current/bin/node',
    '/opt/octopus/current/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '--profile', 'octopus-cloud-cli',
    'project-pub-approve', '--publication-id', randomUUID(),
  ])
  requireCondition(
    cliReject.code === 3 && `${cliReject.stdout}\n${cliReject.stderr}`.includes('CLI_ROLE_RESTRICTED'),
    `Installed CLI did not locally reject project-pub-approve: code=${cliReject.code} out=${cliReject.stdout} err=${cliReject.stderr}`,
  )
  recordCheck('installed_cli_role_restricted', { exitCode: cliReject.code })

  console.log(JSON.stringify({ ok: true, arch: await inside('uname', '-m'), checks, report }, null, 2))
}

try {
  await main()
} finally {
  if (container) {
    await docker(['rm', '-f', container]).catch(() => undefined)
  }
}
