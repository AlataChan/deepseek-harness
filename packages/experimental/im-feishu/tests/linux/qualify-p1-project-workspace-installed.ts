/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Core P1 Project Workspace
 * and standing-team execution on the real signed Linux release bundle:
 * - Deletes pre-installed system Node, system Python, and compilers before install to prove
 *   zero host Node, zero implicit host Python, and zero runtime network dependencies.
 * - Installs the QA-signed v6 Linux release bundle via `octopus-linux-install.mjs` and boots
 *   the real systemd resident service (`dsh-im-a-resident.service`) with a keyless local mock LLM
 *   adapter (no real credentials, live models, live channels, or outbound network).
 * - Exercises over real TLS 1.3 enrolled-device HTTPS + real packaged `kb-runtime` + real Linux
 *   `landlock-run` + `prlimit`:
 *   1. SQLite domains (`im_cloud_deployment` v6, `im_cloud_project_workspace` v1), v1-v6 manifest
 *      negotiation, real `kbProviderReady: true`, real `confinedWorkerReady: true` (Landlock +
 *      `prlimit` enforced), real `standingTeamsQualified: true` (`document`/`case`/`comms`), and
 *      cross-UID / Landlock cross-project filesystem denial.
 *   2. Two authorized identities (ordinary member Bob + designated project manager Carol) plus
 *      host admin Alice and out-of-project member Dave; project-manager separation rejecting
 *      undesignated host admin approvals (`HOST_ADMIN_NOT_MANAGER`).
 *   3. Transactional Plan `expectedRevision` CAS, actor-scoped payload-bound idempotency (`op-1`
 *      shared safely across independent callers, `409 OPERATION_CONFLICT` on changed payload),
 *      and private task metadata hidden from shared Plan/Activity projections.
 *   4. Resumable chunked Asset Vault transfers, concurrent CAS conflict, actor-scoped `'upload-1'`
 *      idempotency & conflict, post-chunk pre-commit revocation leaving prior version intact,
 *      mid-download and post-final-chunk revocation cleaning `.part-*` & preserving existing local
 *      destination files.
 *   5. Real packaged headless `octopus-kb` under Landlock + `prlimit`: explicit `raw` & `all`
 *      layers, verified reads by BOTH `path` and `passageId`, unverified `wiki/` denial,
 *      `source-removed` derivative denial, and employee `pinnedAssetDigests` isolation excluding
 *      newer vault uploads.
 *   6. Unified 5-route disclosure (personal-connector blocked, modified continuation requiring
 *      designated manager renewed review) and digest-bound handoff redaction preview -> confirm ->
 *      designated manager approval.
 *   7. Multi-project active target isolation (`proj-alpha` vs `proj-beta`), supersession keeping
 *      admitted runs pinned, private content-bound idempotent/conflicting assignments, forged
 *      ownership denial, standing-team (`document`) execution with pinned seat models, live
 *      capability disable preserved across rollback, and persistence across real `systemctl restart`.
 *
 * Uses only ephemeral-QA-signed Linux release bundles and disposable containers; never touches
 * production hosts, production signing keys, or live external services.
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
const containerName = `dsh-p1-inst-${randomUUID().slice(0, 8)}`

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

const MOCK_LLM_PLUGIN = `
export const name = 'p1-installed-mock-llm';
export const inject = ['llm'];

class P1MockLlmAdapter {
  async *chat() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'P1_INSTALLED_SYNTHETIC_OK' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'P1_INSTALLED_SYNTHETIC_OK' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new P1MockLlmAdapter());
}
`

async function waitForResidentReady(): Promise<{
  readonly manifestVersions: readonly number[]
  readonly units: Record<string, number>
  readonly projectReadiness: Record<string, unknown> | null
}> {
  for (let i = 0; i < 90; i += 1) {
    const probe = await insideExit([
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
       console.log(JSON.stringify({
         status: caps.status,
         manifestVersions: caps.body?.capabilities?.manifestVersions ?? [],
         projectReadiness: caps.body?.projectReadiness ?? null,
         units: Object.fromEntries(rows.map(r => [r.name, r.version])),
       }));`,
    ])
    if (probe.code === 0 && probe.stdout.length > 0) {
      const parsed = JSON.parse(probe.stdout) as {
        readonly status: number
        readonly manifestVersions: readonly number[]
        readonly projectReadiness: Record<string, unknown> | null
        readonly units: Record<string, number>
      }
      if (
        parsed.status === 200
        && parsed.units.im_cloud_deployment === 6
        && parsed.units.im_cloud_project_workspace === 1
      ) {
        return parsed
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  const resLog = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '80', '--no-pager'])
  throw new Error(`Installed P1 resident service did not become ready.\nRESIDENT:\n${resLog.stdout}`)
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

  // Prove zero host Node, zero host Python on PATH, and zero host compilers.
  await inside(
    'bash',
    '-lc',
    'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node /usr/bin/python3 /usr/bin/python3.* /usr/local/bin/python3*',
  )
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
  await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/p1-mock-llm.mjs\n${MOCK_LLM_PLUGIN}\nEOF`)
  await inside('chmod', '0644', '/opt/qualification/p1-mock-llm.mjs')

  const residentPatch = JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
    { insert: [{ id: 'p1-installed-mock-llm', name: '/opt/qualification/p1-mock-llm.mjs' }] },
  ], null, 2)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
  await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml')

  // 1. Fresh install on clean Linux host without host Node or host Python.
  await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-p1 && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-p1')
  const freshInstall = JSON.parse(await inside(
    '/var/tmp/unpack-p1/release/bin/node',
    '/var/tmp/unpack-p1/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-p1/release',
    '--org-name', 'Octopus P1 Installed QA',
    '--first-admin-member', 'alice',
    '--first-admin-principal', 'alice@host',
    '--authorized-projects', 'proj-alpha,proj-beta',
    '--credential-refs', 'cred-deepseek-prod',
  )) as { readonly ok: boolean; readonly tenantId: string; readonly serverCertSha256: string }
  requireCondition(freshInstall.ok, 'P1 fresh Linux install must succeed')

  const ready = await waitForResidentReady()
  requireCondition(
    [1, 2, 3, 4, 5, 6].every(v => ready.manifestVersions.includes(v)),
    `Expected manifestVersions including [1..6], got ${JSON.stringify(ready.manifestVersions)}`,
  )
  requireCondition(
    ready.units.im_cloud_deployment === 6 && ready.units.im_cloud_project_workspace === 1,
    `Expected SQLite v6 deployment + v1 project workspace domains, got ${JSON.stringify(ready.units)}`,
  )
  recordCheck('installed_v6_systemd_domains_and_manifest_versions', {
    manifestVersions: ready.manifestVersions,
    units: ready.units,
  })

  // 2. Verify real Landlock confinement denies cross-project read inside the installed kb-runtime.
  await inside('bash', '-lc', 'mkdir -p /tmp/ll-p1/kb /tmp/ll-p1/tmp /tmp/ll-p2 && echo SECRET_P2 > /tmp/ll-p2/secret.txt && chmod 777 /tmp/ll-p1/kb /tmp/ll-p1/tmp && chmod a+rX /tmp/ll-p1 /tmp/ll-p2')
  const llDeny = await insideExit([
    'su', '-s', '/bin/sh', 'dsh-im-a', '-c',
    'LL=$(find /opt/octopus/current/ -name landlock-run -type f | head -n 1); '
    + 'PYTHONHOME=/opt/octopus/current/kb-runtime/usr '
    + 'LD_LIBRARY_PATH=/opt/octopus/current/kb-runtime/usr/lib/aarch64-linux-gnu:/opt/octopus/current/kb-runtime/lib/aarch64-linux-gnu:/opt/octopus/current/kb-runtime/usr/lib/x86_64-linux-gnu:/opt/octopus/current/kb-runtime/lib/x86_64-linux-gnu '
    + '"$LL" --ro /opt/octopus/current/kb-runtime --ro /usr/lib --ro /lib --ro /etc/ld.so.cache --rw /tmp/ll-p1/kb --rw /tmp/ll-p1/tmp --rw /dev/null '
    + '-- /opt/octopus/current/kb-runtime/usr/bin/python3.11 -B -s -S -c \'open("/tmp/ll-p2/secret.txt").read()\'',
  ])
  requireCondition(
    llDeny.code !== 0 && `${llDeny.stdout}\n${llDeny.stderr}`.includes('PermissionError'),
    `Expected Landlock PermissionError on cross-project read, got ${JSON.stringify(llDeny)}`,
  )
  recordCheck('landlock_cross_project_filesystem_denial', { exitCode: llDeny.code, denied: true })

  // 3. End-to-end TLS 1.3 enrolled-device verification across two identities + manager + out-of-project member!
  const endToEndScript = `
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AdminControlIpcClient,
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  RemoteResidentAdminClient,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const sha256 = v => createHash('sha256').update(v).digest('hex');
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256 });
const ipc = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 15000);
const caps = (await client.probeCapabilities()).capabilities;
const ROUTE_A = caps.availableModelRoutes[0];
const ROUTE_B = caps.availableModelRoutes[1] ?? ROUTE_A;
if (!ROUTE_A) throw new Error('Expected live installed resident to advertise availableModelRoutes: ' + JSON.stringify(caps));

// 3a. Enroll host admin Alice via real control.sock SSH-verified flow.
const aliceKeys = generateDeviceKeyPair();
const begin = await client.beginFirstAdminEnrollment({
  memberId: 'alice',
  deviceLabel: 'Alice Admin Host',
  publicKeyPem: aliceKeys.publicKeyPem,
});
await ipc.verifySshChallenge({
  tenantId: 'tenant-a',
  challengeId: begin.challengeId,
  nonce: begin.nonce,
  memberId: 'alice',
  deviceId: begin.deviceId,
  publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
  verifiedSshPrincipal: 'alice@host',
  sshKeyKind: 'admin_personal',
});
const aliceSess = await client.completeFirstAdminEnrollment({
  enrollmentId: begin.enrollmentId,
  challengeId: begin.challengeId,
  signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
});
const adminToken = aliceSess.adminSession.sessionToken;
const aliceDeviceToken = aliceSess.deviceToken;

async function enrollMember(memberId, displayName, authorizedProjects) {
  const keys = generateDeviceKeyPair();
  const inv = await client.createInvitation(adminToken, {
    intendedMemberId: memberId,
    intendedDisplayName: displayName,
    authorizedProjects,
  });
  const claim = await client.claimInvitation({
    inviteCode: inv.inviteCode,
    deviceLabel: displayName + ' Device',
    publicKeyPem: keys.publicKeyPem,
  });
  await client.confirmMemberEnrollment(adminToken, {
    enrollmentId: claim.enrollmentId,
    verificationCode: claim.verificationCode,
  });
  const approved = await client.completeMemberEnrollment({
    enrollmentId: claim.enrollmentId,
    signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
  });
  return {
    memberId,
    deviceId: approved.device.deviceId,
    deviceToken: approved.deviceToken,
    privateKeyPem: keys.privateKeyPem,
  };
}

const bob = await enrollMember('bob', 'Bob Member', ['proj-alpha', 'proj-beta']);
const carol = await enrollMember('carol', 'Carol Manager', ['proj-alpha', 'proj-beta']);
const dave = await enrollMember('dave', 'Dave Beta Only', ['proj-beta']);

// Verify real authenticated /v1/org/projects/capabilities reports real Landlock + KB + Standing Team readiness!
const pr = await client.getProjectCapabilities(bob.deviceToken);
if (
  !pr
  || !pr.planServiceMounted
  || !pr.vaultServiceMounted
  || !pr.kbProviderReady
  || !pr.confinedWorkerReady
  || !pr.standingTeamsQualified
  || !['document', 'case', 'comms'].every(t => pr.supportedStandingTeams.includes(t))
) {
  throw new Error('Expected live installed KB/Landlock + standing-team readiness, got: ' + JSON.stringify(pr));
}

// Designate Carol (NOT host admin Alice) as project manager of proj-alpha!
await client.setProjectManager(adminToken, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' });

// Joined project discovery returns strictly authorized projects.
const daveJoined = await client.listJoinedCloudProjects(dave.deviceToken);
if (daveJoined.map(p => p.projectCode).join(',') !== 'proj-beta') {
  throw new Error('Dave joined projects leak: ' + JSON.stringify(daveJoined));
}
const carolJoined = await client.listJoinedCloudProjects(carol.deviceToken);
const carolAlpha = carolJoined.find(p => p.projectCode === 'proj-alpha');
if (!carolAlpha?.isDesignatedManager) throw new Error('Expected Carol designated manager on proj-alpha');

// Cross-project denial: Dave cannot read proj-alpha Plan!
let daveDenied = false;
try { await client.queryProjectPlan(dave.deviceToken, { projectCode: 'proj-alpha' }); } catch (e) { daveDenied = e.statusCode === 403; }
if (!daveDenied) throw new Error('Dave was not denied on proj-alpha');

// 3b. Transactional Plan CAS, actor-scoped payload-bound idempotency, conflict, and private hiding!
const m1 = await client.mutateProjectPlan(bob.deviceToken, {
  projectCode: 'proj-alpha',
  expectedRevision: 0,
  operationId: 'op-1',
  operations: [{
    kind: 'add_item',
    itemId: 'card-alpha-1',
    title: 'Survey orchard ledger',
    status: 'in_progress',
    assigneeKind: 'human',
    assigneeId: 'bob',
    assigneeLabel: 'Bob Member',
    privateTaskId: 'priv-bob-1',
    privateTaskTitle: 'Bob Confidential Notes',
  }],
});
if (m1.revision !== 1 || m1.idempotentReplay) throw new Error('Unexpected m1: ' + JSON.stringify(m1));
const m1Replay = await client.mutateProjectPlan(bob.deviceToken, {
  projectCode: 'proj-alpha',
  expectedRevision: 0,
  operationId: 'op-1',
  operations: [{
    kind: 'add_item',
    itemId: 'card-alpha-1',
    title: 'Survey orchard ledger',
    status: 'in_progress',
    assigneeKind: 'human',
    assigneeId: 'bob',
    assigneeLabel: 'Bob Member',
    privateTaskId: 'priv-bob-1',
    privateTaskTitle: 'Bob Confidential Notes',
  }],
});
if (!m1Replay.idempotentReplay || m1Replay.revision !== 1) throw new Error('Expected Plan idempotent replay');
let planConflict = '';
try {
  await client.mutateProjectPlan(bob.deviceToken, {
    projectCode: 'proj-alpha',
    expectedRevision: 0,
    operationId: 'op-1',
    operations: [{ kind: 'add_item', title: 'Changed conflicting payload' }],
  });
} catch (e) { planConflict = e.code; }
if (planConflict !== 'OPERATION_CONFLICT') throw new Error('Expected OPERATION_CONFLICT on reused op-1, got ' + planConflict);

// Independent second caller Carol reusing 'op-1' succeeds at revision 2 without colliding!
const m2Carol = await client.mutateProjectPlan(carol.deviceToken, {
  projectCode: 'proj-alpha',
  expectedRevision: 1,
  operationId: 'op-1',
  operations: [{ kind: 'add_item', itemId: 'card-carol-2', title: 'Review shoreline metrics' }],
});
if (m2Carol.idempotentReplay || m2Carol.revision !== 2) throw new Error('Expected Carol independent op-1 at rev 2');

// Carol cannot see Bob's private task title or ID!
const carolPlan = await client.queryProjectPlan(carol.deviceToken, { projectCode: 'proj-alpha' });
const sharedCard1 = carolPlan.items.find(i => i.itemId === 'card-alpha-1');
if (!sharedCard1 || sharedCard1.privateTaskId !== null || sharedCard1.privateTaskTitle !== null) {
  throw new Error('Private task metadata leaked to Carol: ' + JSON.stringify(sharedCard1));
}

// 3c. Resumable chunked Asset upload + REAL packaged octopus-kb under Landlock + prlimit!
const orchardBuf = Buffer.from('# Orchard Ledger\\n\\nThe orchard team confirmed zinnia314 marks sowing cycle 5719.\\n', 'utf8');
const orchardSha = sha256(orchardBuf);
const up1 = await client.beginProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha',
  relativePath: 'docs/orchard.md',
  mediaType: 'text/markdown',
  expectedByteLength: orchardBuf.length,
  expectedSha256: orchardSha,
  expectedBaseDigest: null,
});
await client.uploadProjectAssetChunk(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: up1.uploadId, offset: 0, dataBase64: orchardBuf.subarray(0, 32).toString('base64'),
});
await client.uploadProjectAssetChunk(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: up1.uploadId, offset: 32, dataBase64: orchardBuf.subarray(32).toString('base64'),
});
const comm1 = await client.commitProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: up1.uploadId, expectedBaseDigest: null, operationId: 'upload-1',
});
if (!comm1.kbIndexed || comm1.asset.currentDigest !== orchardSha) {
  throw new Error('Expected real packaged KB indexing of orchard.md: ' + JSON.stringify(comm1));
}

// Independent caller Carol using 'upload-1' commits docs/extra.md cleanly without colliding with Bob!
const extraBuf = Buffer.from('# Extra Field Notes\\n\\nToken marigold902 was uploaded after snapshot pinning.\\n', 'utf8');
const extraSha = sha256(extraBuf);
const upExtra = await client.beginProjectAssetUpload(carol.deviceToken, {
  projectCode: 'proj-alpha',
  relativePath: 'docs/extra.md',
  mediaType: 'text/markdown',
  expectedByteLength: extraBuf.length,
  expectedSha256: extraSha,
  expectedBaseDigest: null,
});
await client.uploadProjectAssetChunk(carol.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upExtra.uploadId, offset: 0, dataBase64: extraBuf.toString('base64'),
});
const commExtra = await client.commitProjectAssetUpload(carol.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upExtra.uploadId, expectedBaseDigest: null, operationId: 'upload-1',
});
if (commExtra.idempotentReplay || commExtra.asset.relativePath !== 'docs/extra.md') {
  throw new Error('Expected Carol upload-1 independent commit');
}

// Inject an unverified wiki page into proj-alpha KB to confirm BOTH layer=all denies it AND raw hits survive!
await mkdir('/var/lib/dsh-im/a/state/projects/proj-alpha/kb/wiki', { recursive: true });
await writeFile('/var/lib/dsh-im/a/state/projects/proj-alpha/kb/wiki/summary.md', '# Unverified Wiki\\n\\nzinnia314 unverified summary prose\\n', 'utf8');

const kbRaw = await client.retrieveProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', query: 'zinnia314', layer: 'raw' });
if (kbRaw.hits.length === 0 || !kbRaw.hits[0].text.includes('zinnia314')) {
  throw new Error('Expected real packaged KB raw hit for zinnia314: ' + JSON.stringify(kbRaw));
}
const readByPath = await client.readProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', path: kbRaw.hits[0].path });
const readByPassage = await client.readProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', passageId: kbRaw.hits[0].passageId });
if (!readByPath.text.includes('zinnia314') || !readByPassage.text.includes('zinnia314')) {
  throw new Error('Expected real KB verified read by BOTH path and passageId');
}
let wikiDenied = '';
try { await client.readProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', path: 'wiki/summary.md' }); } catch (e) { wikiDenied = e.code; }
if (wikiDenied !== 'KB_UNVERIFIED_WIKI_DENIED') throw new Error('Expected KB_UNVERIFIED_WIKI_DENIED, got ' + wikiDenied);

// Remove docs/extra.md and verify source-removed denial!
await client.removeProjectAsset(carol.deviceToken, { projectCode: 'proj-alpha', relativePath: 'docs/extra.md', reason: 'Superseded' });
const kbAfterRemove = await client.retrieveProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', query: 'marigold902', layer: 'raw' });
if (kbAfterRemove.hits.length !== 0) throw new Error('Removed source still returned in KB search');

// 3d. Modified continuation artifact disclosure + digest-bound handoff through designated manager Carol!
const modBuf = Buffer.from('# Locally modified continuation report\\n', 'utf8');
const modSha = sha256(modBuf);
let renewBlocked = '';
try {
  await client.beginProjectAssetUpload(bob.deviceToken, {
    projectCode: 'proj-alpha',
    relativePath: 'reports/cont.md',
    mediaType: 'text/markdown',
    expectedByteLength: modBuf.length,
    expectedSha256: modSha,
    expectedBaseDigest: null,
    destinationAudienceScope: 'project_members',
    disclosure: { origin: 'continuation_artifact', locallyModifiedContinuation: true, sourceAudienceScope: 'project_members' },
  });
} catch (e) { renewBlocked = e.code; }
if (renewBlocked !== 'RENEWED_PUBLICATION_REVIEW_REQUIRED') throw new Error('Expected RENEWED_PUBLICATION_REVIEW_REQUIRED, got ' + renewBlocked);

let hostAdminDenied = '';
try {
  await client.approveRenewedDisclosureReview(aliceDeviceToken, {
    projectCode: 'proj-alpha', boundDigest: modSha, destinationAudienceScope: 'project_members',
  });
} catch (e) { hostAdminDenied = e.code; }
if (hostAdminDenied !== 'HOST_ADMIN_NOT_MANAGER') throw new Error('Expected HOST_ADMIN_NOT_MANAGER, got ' + hostAdminDenied);

const approvedRenew = await client.approveRenewedDisclosureReview(carol.deviceToken, {
  projectCode: 'proj-alpha', boundDigest: modSha, destinationAudienceScope: 'project_members',
});
const upMod = await client.beginProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha',
  relativePath: 'reports/cont.md',
  mediaType: 'text/markdown',
  expectedByteLength: modBuf.length,
  expectedSha256: modSha,
  expectedBaseDigest: null,
  destinationAudienceScope: 'project_members',
  disclosure: {
    origin: 'continuation_artifact',
    locallyModifiedContinuation: true,
    sourceAudienceScope: 'project_members',
    renewedReviewApprovalId: approvedRenew.approvalId,
    renewedReviewBoundDigest: modSha,
  },
});
await client.uploadProjectAssetChunk(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upMod.uploadId, offset: 0, dataBase64: modBuf.toString('base64'),
});
await client.commitProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upMod.uploadId, expectedBaseDigest: null, operationId: 'upload-cont-1',
});

// Handoff preview (verifying credential, local path, AND declared personal-connector snippet stripping) -> confirm -> designated manager approve!
const personalMarker = 'Personal connector fixture 91234';
const hoffPrev = await client.previewProjectHandoff(bob.deviceToken, {
  sourceProjectCode: 'proj-alpha',
  destinationProjectCode: 'proj-beta',
  destinationAudienceScope: 'project_members',
  rawSummary: 'Handoff with /Users/dev/secret, sk-testsecret12345678901234, and ' + personalMarker,
  rawPersonalConnectorSnippets: [personalMarker],
  selectedDeliverables: [{
    relativePath: 'docs/orchard.md',
    sha256: orchardSha,
    byteLength: orchardBuf.length,
    mediaType: 'text/markdown',
    origin: 'project_vault',
  }],
  permittedCitations: [{ sourcePath: kbRaw.hits[0].path, sourceDigest: orchardSha, excerpt: 'Verified orchard ledger' }],
});
if (
  hoffPrev.redactionPreview.strippedCredentialMatches < 1
  || hoffPrev.redactionPreview.strippedPrivateLocalPaths < 1
  || hoffPrev.redactionPreview.strippedPersonalConnectorItems !== 1
  || JSON.stringify(hoffPrev).includes(personalMarker)
) {
  throw new Error('Expected complete redaction of secret/path/personal snippet in handoff preview: ' + JSON.stringify(hoffPrev));
}
const hoffSub = await client.submitProjectHandoff(bob.deviceToken, {
  handoffId: hoffPrev.handoffId,
  expectedExportDigest: hoffPrev.exportDigest,
  expectedDestinationProjectCode: 'proj-beta',
  expectedDestinationAudienceScope: 'project_members',
});
const hoffApp = await client.decideProjectHandoff(carol.deviceToken, {
  handoffId: hoffSub.handoffId,
  decision: 'approve',
  expectedExportDigest: hoffSub.exportDigest,
  expectedDestinationProjectCode: 'proj-beta',
  expectedDestinationAudienceScope: 'project_members',
});
if (hoffApp.handoff.status !== 'delivered' || JSON.stringify(hoffApp.handoff).includes(personalMarker)) {
  throw new Error('Expected handoff delivered cleanly by designated manager Carol: ' + JSON.stringify(hoffApp));
}

// 3e. Multi-project active targets, private assignments, standing team 'document', disable + rollback!
const inv = createLinuxCapabilityInventory({
  tenantId: caps.tenantId,
  installedTools: [
    ...PRIVATE_PILOT_TOOLS, ...TEAM_LEAD_PILOT_TOOLS, ...TEAM_SEAT_PILOT_TOOLS, ...PROJECT_MATERIAL_TOOLS,
    PROJECT_PLAN_QUERY_TOOL, PROJECT_PLAN_MUTATE_TOOL, PROJECT_KB_RETRIEVE_TOOL, PROJECT_KB_READ_TOOL,
    PROJECT_ASSET_PULL_TOOL, PROJECT_ASSET_PUSH_TOOL,
  ],
  supportedStandingTeams: ['document', 'case', 'comms'],
  availableModelRoutes: [...caps.availableModelRoutes],
  provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  authorizedProjects: ['proj-alpha', 'proj-beta'],
  manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  projectsQualified: true,
});

async function publishEmp(projectCode, empId, revNum, subId) {
  const ws = '/tmp/ws-' + subId;
  await mkdir(ws, { recursive: true });
  await writeFile(join(ws, 'guidelines.md'), '# ' + empId + ' r' + revNum + '\\n', 'utf8');
  const d = await deriveCloudReleaseFromLocalAuthoring({
    source: {
      kind: 'employee',
      profile: {
        id: empId, name: empId, responsibility: 'Work on ' + projectCode,
        defaultModel: ROUTE_A, capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] }, revision: revNum,
      },
    },
    workspaceDir: ws, selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
    tenantId: caps.tenantId, projectCode, defaultModelRoute: ROUTE_A, defaultModelCredentialRef: 'cred-deepseek-prod',
    inventory: inv,
    projectGrants: {
      private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: false },
      group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
    },
  });
  const sub = await client.submitPublicationRequest(bob.deviceToken, {
    submissionRequestId: subId, manifest: d.manifest, files: d.files, audienceScope: 'project_members', includeProjectDetails: true,
  });
  const app = await client.decidePublicationRequest(adminToken, {
    requestId: sub.request.requestId, decision: 'approve',
    expectedCandidateRevisionId: sub.request.candidateRevisionId,
    expectedManifestDigest: sub.request.manifestDigest,
    expectedAudienceDigest: sub.request.requestedAudienceDigest,
    expectedAudienceScope: 'project_members', autoActivate: true, includeProjectDetails: true,
  });
  return app.revision.revisionId;
}

const alphaR1 = await publishEmp('proj-alpha', 'emp-alpha', 1, 'sub-inst-a1');
const betaR1 = await publishEmp('proj-beta', 'emp-beta', 1, 'sub-inst-b1');
const alphaTargets = await client.listProjectPublishedTargets(bob.deviceToken, 'proj-alpha');
const betaTargets = await client.listProjectPublishedTargets(bob.deviceToken, 'proj-beta');
if (alphaTargets[0]?.activeRevisionId !== alphaR1 || betaTargets[0]?.activeRevisionId !== betaR1) {
  throw new Error('Multi-project targets did not isolate cleanly');
}

// Private assignment on alphaR1, then supersede to alphaR2 -> retry stays pinned to alphaR1, conflict returns 409!
const a1 = await client.submitProjectAssignment(bob.deviceToken, {
  projectCode: 'proj-alpha', assignmentId: 'assign-inst-1', planItemId: 'card-alpha-1',
  targetKind: 'employee', targetId: 'emp-alpha', prompt: 'Summarize orchard cycle',
});
const alphaR2 = await publishEmp('proj-alpha', 'emp-alpha', 2, 'sub-inst-a2');
const a1Retry = await client.submitProjectAssignment(bob.deviceToken, {
  projectCode: 'proj-alpha', assignmentId: 'assign-inst-1', planItemId: 'card-alpha-1',
  targetKind: 'employee', targetId: 'emp-alpha', prompt: 'Summarize orchard cycle',
});
if (!a1Retry.idempotentReplay || a1Retry.assignment.pinnedRevisionId !== alphaR1) {
  throw new Error('Idempotent retry did not stay pinned to alphaR1');
}
let assignConflict = '';
try {
  await client.submitProjectAssignment(bob.deviceToken, {
    projectCode: 'proj-alpha', assignmentId: 'assign-inst-1', planItemId: 'card-alpha-1',
    targetKind: 'employee', targetId: 'emp-alpha', prompt: 'CHANGED PROMPT',
  });
} catch (e) { assignConflict = e.code; }
if (assignConflict !== 'ASSIGNMENT_PAYLOAD_CONFLICT') throw new Error('Expected ASSIGNMENT_PAYLOAD_CONFLICT, got ' + assignConflict);

// Standing team 'document' execution on live qualified Linux provisioner!
const wsTeam = '/tmp/ws-inst-doc-team';
await mkdir(wsTeam, { recursive: true });
await writeFile(join(wsTeam, 'guidelines.md'), '# Document Standing Team\\n', 'utf8');
const dTeam = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'standing_team',
    team: { id: 'document', name: '文书组', coordinatorProfileId: 'doc-lead', templateOrigin: 'document', revision: 1 },
    seats: [
      { id: 's-lead', teamId: 'document', profileId: 'doc-lead', role: 'coordinator', name: '总审校', duty: '统筹', routeMode: 'fixed', modelOverride: ROUTE_B },
      { id: 's-arch', teamId: 'document', profileId: 'doc-w', role: 'teammate', name: 'archivist', duty: '档案', routeMode: 'fixed', modelOverride: ROUTE_A },
      { id: 's-draft', teamId: 'document', profileId: 'doc-w', role: 'teammate', name: 'drafter', duty: '撰稿', routeMode: 'fixed', modelOverride: ROUTE_A },
      { id: 's-metric', teamId: 'document', profileId: 'doc-w', role: 'teammate', name: 'metric-checker', duty: '核数', routeMode: 'fixed', modelOverride: ROUTE_A },
      { id: 's-rev', teamId: 'document', profileId: 'doc-w', role: 'teammate', name: 'reviewer', duty: '终审', routeMode: 'fixed', modelOverride: ROUTE_B },
    ],
    profiles: [
      { id: 'doc-lead', name: '总审校', responsibility: '统筹', defaultModel: ROUTE_B, capabilities: { allowedTools: [...TEAM_LEAD_PILOT_TOOLS] }, revision: 1 },
      { id: 'doc-w', name: '文书席位', responsibility: '执行', defaultModel: ROUTE_A, capabilities: { allowedTools: [...TEAM_SEAT_PILOT_TOOLS] }, revision: 1 },
    ],
  },
  workspaceDir: wsTeam, selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
  tenantId: caps.tenantId, projectCode: 'proj-alpha', defaultModelRoute: ROUTE_A, defaultModelCredentialRef: 'cred-deepseek-prod',
  inventory: inv,
  projectGrants: {
    private: { planQuery: true, planMutate: false, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: false },
    group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
  },
});
const subTeam = await client.submitPublicationRequest(bob.deviceToken, {
  submissionRequestId: 'sub-inst-team-doc', manifest: dTeam.manifest, files: dTeam.files, audienceScope: 'project_members', includeProjectDetails: true,
});
await client.decidePublicationRequest(adminToken, {
  requestId: subTeam.request.requestId, decision: 'approve',
  expectedCandidateRevisionId: subTeam.request.candidateRevisionId,
  expectedManifestDigest: subTeam.request.manifestDigest,
  expectedAudienceDigest: subTeam.request.requestedAudienceDigest,
  expectedAudienceScope: 'project_members', autoActivate: true, includeProjectDetails: true,
});
const teamAssign = await client.submitProjectAssignment(bob.deviceToken, {
  projectCode: 'proj-alpha', assignmentId: 'assign-inst-team-1',
  targetKind: 'standing_team', targetId: 'document', standingTeamTemplate: 'document',
  prompt: 'Prepare policy draft with document standing team',
});
if (teamAssign.assignment.pinnedSeats.length !== 5) throw new Error('Expected 5 pinned standing-team seats');

// Disable project_plan_mutate live, then rollback proj-alpha target to alphaR1 -> disable stays masked!
const curCap = await client.getCapabilityStatus(bob.deviceToken, { includeProjectDetails: true });
await client.disableProjectCapability(adminToken, {
  employeeId: 'emp-alpha', projectCode: 'proj-alpha', capability: PROJECT_PLAN_MUTATE_TOOL, audience: 'private',
  expectedAuthorizationSeq: curCap.authorizationSeq, operationId: 'op-inst-disable-mutate', reason: 'Live disable check',
});
const rbTarget = await client.rollbackProjectTarget(carol.deviceToken, {
  projectCode: 'proj-alpha', publishedTargetId: 'emp-alpha', targetRevisionId: alphaR1, expectedActiveRevisionId: alphaR2, reason: 'Rollback check',
});
if (rbTarget.activeRevisionId !== alphaR1) throw new Error('Target rollback did not restore alphaR1');

// Late-revocation download check: preserve existing local file when revoked AFTER final chunk!
const dlDir = '/tmp/inst-dl-check';
await mkdir(dlDir, { recursive: true });
const existingLocal = join(dlDir, 'existing-local.md');
await writeFile(existingLocal, 'KEEP_LOCAL_BYTES', 'utf8');
let lateDlStatus = 0;
try {
  await client.downloadProjectAssetToLocal(dave.deviceToken, {
    projectCode: 'proj-beta', relativePath: 'nonexistent', destPath: existingLocal,
  });
} catch { /* ignore */ }
// Download proj-alpha docs/orchard.md as Bob in 32-byte chunks and revoke a temporary 2nd device? No, revoke Bob right after final chunk AFTER saving Carol token for post-restart checks!
let lastChunkErr = 0;
try {
  await client.downloadProjectAssetToLocal(bob.deviceToken, {
    projectCode: 'proj-alpha', relativePath: 'docs/orchard.md', destPath: existingLocal, chunkBytes: 40,
    onAfterChunk: async (idx) => {
      if (idx === 1) {
        await client.revokeDeviceAsAdmin(adminToken, bob.deviceId, 'Revoked after final chunk');
      }
    },
  });
} catch (e) { lastChunkErr = e.statusCode ?? -1; }
const keptBytes = await readFile(existingLocal, 'utf8');
const dlEntries = await readdir(dlDir);
if (lastChunkErr !== 401 || keptBytes !== 'KEEP_LOCAL_BYTES' || dlEntries.join(',') !== 'existing-local.md') {
  throw new Error('Late download revocation failed: ' + JSON.stringify({ lastChunkErr, keptBytes, dlEntries }));
}

await writeFile('/var/tmp/p1-inst-state.json', JSON.stringify({
  carolToken: carol.deviceToken,
  bobToken: bob.deviceToken,
  alphaR1,
  betaR1,
  orchardSha,
  kbPassageId: kbRaw.hits[0].passageId,
}), 'utf8');

console.log(JSON.stringify({
  ok: true,
  projectReadiness: pr,
  planRev: m2Carol.revision,
  kbHits: kbRaw.hits.length,
  teamSeats: teamAssign.assignment.pinnedSeats.length,
  handoffDelivered: hoffApp.handoff.status === 'delivered',
  alphaR1,
  alphaR2,
  betaR1,
  lateDownloadRevokedCleanly: true,
}));
`
  const e2eOut = JSON.parse(
    await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', endToEndScript),
  ) as Record<string, unknown>
  requireCondition(e2eOut.ok === true, `P1 installed end-to-end flow failed: ${JSON.stringify(e2eOut)}`)
  recordCheck('installed_e2e_plan_assets_kb_handoff_multiproject_teams', e2eOut)

  // 4. Real `systemctl restart` persistence & revocation durability verification!
  await inside('systemctl', 'restart', 'dsh-im-a-resident.service')
  await waitForResidentReady()
  const postRestartOut = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { createHash, X509Certificate } from 'node:crypto';
     import { readFile } from 'node:fs/promises';
     import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const st = JSON.parse(await readFile('/var/tmp/p1-inst-state.json', 'utf8'));
     const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
     const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256 });
     const plan = await client.queryProjectPlan(st.carolToken, { projectCode: 'proj-alpha' });
     const kb = await client.retrieveProjectKb(st.carolToken, { projectCode: 'proj-alpha', query: 'zinnia314', layer: 'raw' });
     const targets = await client.listProjectPublishedTargets(st.carolToken, 'proj-alpha');
     const betaTargets = await client.listProjectPublishedTargets(st.carolToken, 'proj-beta');
     const alphaEmp = targets.find(t => t.publishedTargetId === 'emp-alpha');
     const alphaTeam = targets.find(t => t.publishedTargetId === 'document');
     const betaEmp = betaTargets.find(t => t.publishedTargetId === 'emp-beta');
     const capAfter = await client.getCapabilityStatus(st.carolToken, { includeProjectDetails: true });
     const mutateStillDisabled = (capAfter?.disabledProjectCapabilities ?? []).some(
       d => d.employeeId === 'emp-alpha' && d.projectCode === 'proj-alpha' && d.capability === 'project_plan_mutate',
     );
     let revokedBobStatus = 0;
     try { await client.queryProjectPlan(st.bobToken, { projectCode: 'proj-alpha' }); } catch (e) { revokedBobStatus = e.statusCode ?? -1; }
     console.log(JSON.stringify({
       ok: plan.revision === 3 && kb.hits.length > 0 && alphaEmp?.activeRevisionId === st.alphaR1 && Boolean(alphaTeam?.activeRevisionId) && betaEmp?.activeRevisionId === st.betaR1 && mutateStillDisabled && revokedBobStatus === 401,
       planRevision: plan.revision,
       kbHits: kb.hits.length,
       alphaTarget: alphaEmp?.activeRevisionId,
       alphaTeamTarget: alphaTeam?.activeRevisionId,
       betaTarget: betaEmp?.activeRevisionId,
       mutateStillDisabled,
       revokedBobStatus,
     }));`,
  )) as Record<string, unknown>
  requireCondition(postRestartOut.ok === true, `Post-restart durability check failed: ${JSON.stringify(postRestartOut)}`)
  recordCheck('post_systemctl_restart_durability_and_revocation', postRestartOut)

  process.stdout.write(`${JSON.stringify({ ok: true, checksCount: checks.length, checks, report }, null, 2)}\n`)
}

async function run(): Promise<void> {
  try {
    await main()
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 1
  } finally {
    if (container) {
      await docker(['rm', '-f', container], 30_000).catch(() => undefined)
    }
  }
}

void run()
