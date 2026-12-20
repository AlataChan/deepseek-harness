/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Phase B installed artifacts (F1–F7):
 * - Zero-Node clean Linux host (system Node & compilers deleted before install).
 * - Verifies `lib/attachment-parser-worker.js` is packaged and readable by `dsh-im-a`.
 * - Boots BOTH real installed systemd services (`dsh-im-a-resident.service` + `dsh-im-ingress.service`)
 *   with a keyless local Feishu provider fixture (`imIngressExternalFixture`) and keyless synthetic
 *   LLM adapter plugin — keeping shipped runtime/ingress socket policies, SQLite domains, and
 *   cross-UID boundaries completely untouched.
 * - Verifies on the LIVE installed services over `/run/dsh-im-routes/a/route.sock`,
 *   `/run/dsh-im/a/rpc.sock`, and `https://127.0.0.1:8444`:
 *   - `im_cloud_deployment` v5 + `im_cloud_artifacts` v1 + `im_cloud_project_publications` v1.
 *   - Real private DM task execution (`project_material_search` + `save_task_deliverable` -> v1).
 *   - F1: Desktop signed-proof approval + dispatch reaches the local Feishu provider fixture;
 *         pre-send live audience refresh suspends on ungranted member; authenticated Feishu card
 *         callback from manager DM approves & dispatches to local fixture while group/unauthorized
 *         card callbacks fail closed.
 *   - F2: Two-identity `approved_group` projection hides private prompt/reply/DM routing from peers.
 *   - F4: Published `narrow` `audienceScope` allowlist blocks active project member Eve from reads
 *         and suspends group dispatch when Eve joins.
 *   - F7: Live `:8444` `/decide` rejects plain `Bearer dsh-dev.*` (`403 PROOF_REQUIRED`), rejects
 *         `dsh-admsess.*` (`403 NON_DEVICE_TOKEN_REJECTED`), rejects undesignated host admin Carol,
 *         and accepts Ed25519 action-proof-only calls (zero Bearer header).
 * - Verifies on installed `/opt/octopus/current/bin/node` + `lib/attachment-parser-worker.js`:
 *   - F3: Explicit `revokeRevision` fails closed across listing, artifact chunks, publication,
 *         decisions, and dispatch.
 *   - F6: Staged attachment cleanup (`discardDelivery`, `pruneStaleEntries` preserving in-flight),
 *         PDF/image parsing, disguised PDF & unqualified image rejection, forged-header multi-sheet
 *         XLSX aggregate decompression bomb rejection, and PDF FlateDecode bomb rejection.
 * - Verifies installed `octopus-cloud-cli` rejects privileged project-publication verbs locally (`exit 3`).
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

const INGRESS_FIXTURE_PLUGIN = `
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';

export const name = 'phase-b-installed-ingress-fixture';

export function apply(ctx) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, 'Tool-free ingress mounted ' + service);
  }
  const logPath = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
  const membersFile = '/var/lib/dsh-im/ingress/live-group-members.json';
  const injectSocketPath = '/var/lib/dsh-im/ingress/inject-event.sock';
  const expectedTenant = 'org_inst_phase_b';
  const dmOwners = {
    oc_dm_alice: 'ou_inst_alice',
    oc_dm_bob: 'ou_inst_bob',
    oc_dm_dave: 'ou_inst_dave',
    oc_dm_eve: 'ou_inst_eve',
  };
  let seq = 0;
  const handlers = {};

  const readGroupMembers = () => {
    try {
      const parsed = JSON.parse(readFileSync(membersFile, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    } catch { /* default */ }
    return ['ou_inst_alice', 'ou_inst_bob', 'ou_inst_dave'];
  };

  const fetchFn = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'inst-fixture-token', expire: 7200 });
    }
    if (/^\\/open-apis\\/im\\/v1\\/chats\\/[^/]+\\/members\\/is_in_chat$/.test(url.pathname)) {
      return Response.json({ code: 0, msg: 'ok', data: { is_in_chat: true } });
    }
    const membersMatch = url.pathname.match(/^\\/open-apis\\/im\\/v1\\/chats\\/([^/]+)\\/members$/);
    if (membersMatch) {
      const chatId = decodeURIComponent(membersMatch[1]);
      if (chatId in dmOwners) {
        return Response.json({
          code: 0, msg: 'ok',
          data: { has_more: false, member_total: 1, items: [{ member_id_type: 'open_id', member_id: dmOwners[chatId], tenant_key: expectedTenant }] },
        });
      }
      const list = readGroupMembers();
      return Response.json({
        code: 0, msg: 'ok',
        data: {
          has_more: false,
          member_total: list.length,
          items: list.map(member_id => ({ member_id_type: 'open_id', member_id, tenant_key: expectedTenant })),
        },
      });
    }
    const chatInfoMatch = url.pathname.match(/^\\/open-apis\\/im\\/v1\\/chats\\/([^/]+)$/);
    if (chatInfoMatch) {
      const chatId = decodeURIComponent(chatInfoMatch[1]);
      if (chatId in dmOwners) {
        return Response.json({ code: 0, msg: 'ok', data: { chat_mode: 'p2p', external: false, tenant_key: expectedTenant } });
      }
      return Response.json({ code: 0, msg: 'ok', data: { chat_mode: 'group', bot_count: '1', external: false, tenant_key: expectedTenant } });
    }
    if (url.pathname === '/open-apis/im/v1/messages') {
      seq += 1;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const chatId = typeof body.receive_id === 'string' ? body.receive_id : '';
      const msgType = typeof body.msg_type === 'string' ? body.msg_type : 'text';
      let rawContent = body.content;
      let text = '';
      try {
        rawContent = typeof body.content === 'string' ? JSON.parse(body.content) : body.content;
        text = typeof rawContent?.text === 'string' ? rawContent.text : JSON.stringify(rawContent);
      } catch {
        text = String(body.content ?? '');
      }
      const messageId = 'om_inst_' + String(seq);
      appendFileSync(logPath, JSON.stringify({
        seq,
        messageId,
        at: new Date().toISOString(),
        chatId,
        msgType,
        text,
        rawContent,
        uuid: typeof body.uuid === 'string' ? body.uuid : null,
      }) + '\\n', 'utf8');
      return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } });
    }
    return Response.json({ code: 0, msg: 'ok', data: {} });
  };

  let server = null;
  if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath);
  server = createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\\n');
        if (!line) continue;
        void (async () => {
          try {
            const req = JSON.parse(line);
            const eventType = req.eventType || 'im.message.receive_v1';
            const handler = handlers[eventType];
            if (!handler) {
              socket.write(JSON.stringify({ ok: false, error: 'No handler for ' + eventType }) + '\\n');
              return;
            }
            const result = await handler(req.payload);
            socket.write(JSON.stringify({ ok: true, result: result ?? null }) + '\\n');
          } catch (error) {
            socket.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\\n');
          }
        })();
      }
    });
  });
  server.listen(injectSocketPath, () => {
    try { chmodSync(injectSocketPath, 0o660); } catch { /* ignore */ }
  });
  ctx.effect(() => () => {
    if (server) server.close();
    try { if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath); } catch { /* ignore */ }
  });

  ctx.provide('imIngressExternalFixture', {
    feishu: {
      fetchFn,
      clientFactory: {
        createEventDispatcher: () => ({
          register(map) {
            for (const [k, fn] of Object.entries(map || {})) {
              if (typeof fn === 'function') handlers[k] = fn;
            }
            return this;
          },
          invoke: async (payload) => {
            const eventType = payload?.header?.event_type || 'im.message.receive_v1';
            const handler = handlers[eventType];
            return handler ? handler(payload?.event ?? payload) : { code: 0 };
          },
        }),
        createWSClient: () => ({
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' }),
        }),
      },
    },
  });
}
`

const MOCK_LLM_PLUGIN = `
import { LlmAdapter, ToolCallId } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';

export const name = 'phase-b-installed-mock-llm';
export const inject = ['llm'];

class InstalledPhaseBMockAdapter extends LlmAdapter {
  async *stream(config) {
    const toolNames = (config.tools ?? []).map(t => t.name);
    const turn = config.messages.filter(m => m.role === 'assistant').length;
    if (turn === 0 && toolNames.includes('project_material_search')) {
      const id = ToolCallId('call_inst_search');
      const args = JSON.stringify({ query: 'pH benchmark' });
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id, name: 'project_material_search', argumentsDelta: args };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'project_material_search', arguments: args } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    if (turn === 1 && toolNames.includes('save_task_deliverable')) {
      const id = ToolCallId('call_inst_save');
      const args = JSON.stringify({
        fileName: 'installed-river-brief.md',
        kind: 'report',
        title: 'Installed River Brief',
        content: '# Installed River Brief\\nApproved water clarity 7.0-7.8 pH from guidelines.md.\\n',
        sourceRefs: ['guidelines.md'],
      });
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id, name: 'save_task_deliverable', argumentsDelta: args };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'save_task_deliverable', arguments: args } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    const reply = 'SECRET_INST_DM_REPLY_PRIVATE_ONLY: Prepared installed-river-brief.md citing guidelines.md.';
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new InstalledPhaseBMockAdapter());
}
`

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
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
  await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])

  // Stage keyless fixture plugins and profile patches (shipped im-runtime & im-ingress stay completely intact!).
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-b-ingress-provider.mjs\n${INGRESS_FIXTURE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-b-mock-llm.mjs\n${MOCK_LLM_PLUGIN}\nEOF`)
  await inside('chmod', '0644', '/opt/qualification/phase-b-ingress-provider.mjs', '/opt/qualification/phase-b-mock-llm.mjs')

  const residentPatch = JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
    { insert: [{ id: 'phase-b-installed-mock-llm', name: '/opt/qualification/phase-b-mock-llm.mjs' }] },
  ], null, 2)
  const ingressPatch = JSON.stringify([
    { id: 'im-ingress', inject: ['storage', 'imIngressExternalFixture'] },
    { insert: [{ id: 'phase-b-installed-ingress-fixture', name: '/opt/qualification/phase-b-ingress-provider.mjs' }] },
  ], null, 2)
  const ingressEnv = [
    'FEISHU_APP_ID="cli_inst_phase_b"',
    'FEISHU_APP_SECRET="SYNTHETIC_INST_FEISHU_SECRET_ONLY_IN_INGRESS"',
    'FEISHU_BOT_OPEN_ID="ou_inst_bot"',
    'DSH_IM_TENANT_A_ROUTE_IPC_SOCKET="/run/dsh-im-routes/a/route.sock"',
    'DSH_IM_OPERATOR_BINDINGS="[]"',
  ].join('\n') + '\n'

  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.patch.yml\n${ingressPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.env\n${ingressEnv}\nEOF`)
  await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml', '/etc/dsh-im/ingress.patch.yml')
  await inside('chmod', '0600', '/etc/dsh-im/ingress.env')

  // 1. Fresh install on clean ARM64 Linux.
  await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-b && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-b')
  const freshInstall = JSON.parse(await inside(
    '/var/tmp/unpack-b/release/bin/node',
    '/var/tmp/unpack-b/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-b/release',
    '--org-name', 'Phase B Systemd Installed QA',
    '--first-admin-member', 'admin-b',
    '--first-admin-principal', 'admin-b@host',
    '--authorized-projects', 'proj-inst-b',
    '--credential-refs', 'cred-deepseek-prod',
  )) as { readonly ok: boolean; readonly tenantId: string; readonly serverCertSha256: string }
  requireCondition(freshInstall.ok, 'Phase B fresh Linux install must succeed')

  // Start installed `dsh-im-ingress.service` alongside `dsh-im-a-resident.service` and confirm cross-UID isolation!
  await inside('bash', '-lc', [
    'set -euo pipefail',
    'echo \'["ou_inst_alice","ou_inst_bob","ou_inst_dave"]\' > /var/lib/dsh-im/ingress/live-group-members.json',
    'chown dsh-im-ingress:dsh-im-ingress /var/lib/dsh-im/ingress/live-group-members.json',
    'chmod 0644 /var/lib/dsh-im/ingress/live-group-members.json',
    'systemctl restart dsh-im-a-resident.service dsh-im-ingress.service',
  ].join('\n'))
  const tenantReadSecret = await insideExit(['su', '-s', '/bin/sh', 'dsh-im-a', '-c', 'cat /etc/dsh-im/ingress.env'])
  requireCondition(tenantReadSecret.code !== 0, 'Cross-UID violation: dsh-im-a was able to read /etc/dsh-im/ingress.env')

  // 2. Verify attachment-parser-worker.js is present and readable by tenant user `dsh-im-a`.
  const workerPath = '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/attachment-parser-worker.js'
  const workerCheck = await insideExit(['su', '-s', '/bin/sh', 'dsh-im-a', '-c', `test -r ${workerPath}`])
  requireCondition(workerCheck.code === 0, `Installed worker must be readable by dsh-im-a at ${workerPath}`)
  recordCheck('installed_worker_bundle_present', { workerPath })

  // 3. Wait for BOTH systemd `dsh-im-a-resident.service` TLS 1.3 AND `dsh-im-ingress.service` inject socket readiness.
  let probeRes: {
    readonly status: number
    readonly installedTools: readonly string[]
    readonly units: Record<string, number>
  } | undefined
  for (let i = 0; i < 80; i += 1) {
    const res = await insideExit([
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import https from 'node:https';
       import { existsSync, readFileSync } from 'node:fs';
       import { DatabaseSync } from 'node:sqlite';
       if (!existsSync('/var/lib/dsh-im/ingress/inject-event.sock') || !existsSync('/run/dsh-im-routes/a/route.sock')) process.exit(2);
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
      if (parsed.status === 200 && (parsed.units.im_cloud_deployment ?? 0) >= 5) {
        probeRes = parsed
        break
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  requireCondition(probeRes !== undefined, 'Resident TLS service and ingress fixture did not become ready')
  requireCondition(
    probeRes.installedTools.includes('project_material_search') && probeRes.installedTools.includes('save_task_deliverable'),
    `Installed resident capabilities missing Phase B tools: ${JSON.stringify(probeRes.installedTools)}`,
  )
  requireCondition(
    (probeRes.units.im_cloud_deployment ?? 0) >= 5
    && probeRes.units.im_cloud_artifacts === 1
    && probeRes.units.im_cloud_project_publications === 1,
    `Unexpected SQLite schema domains on installed Linux host: ${JSON.stringify(probeRes.units)}`,
  )
  recordCheck('resident_and_ingress_systemd_ready', {
    installedTools: probeRes.installedTools,
    units: probeRes.units,
    crossUidSecretDenied: true,
  })

  // 4. LIVE INSTALLED END-TO-END SYSTEMD TEST:
  //    dsh-im-a-resident.service (:8444) <-> /run/dsh-im-routes/a/route.sock & /run/dsh-im/a/rpc.sock
  //    <-> dsh-im-ingress.service <-> local Feishu provider fixture (proves F1, F2, F4, F7 live!).
  const liveEndToEndScript = `
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AdminControlIpcClient,
  RemoteResidentAdminClient,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const APP_ID = 'cli_inst_phase_b';
const FEISHU_TENANT = 'org_inst_phase_b';
const BOT_OPEN_ID = 'ou_inst_bot';
const GRP_CHAT = 'oc_inst_grp_1';
const PROJECT = 'proj-inst-b';
const LOG_PATH = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
const MEMBERS_PATH = '/var/lib/dsh-im/ingress/live-group-members.json';
const INJECT_SOCK = '/var/lib/dsh-im/ingress/inject-event.sock';

const ALICE = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_alice' };
const BOB = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_bob' };
const DAVE = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_dave' };
const EVE = { provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_eve' };

function injectFeishuEvent(eventType, payload) {
  return new Promise((resolveEv, rejectEv) => {
    const sock = createConnection(INJECT_SOCK);
    let buf = '';
    sock.on('connect', () => {
      sock.write(JSON.stringify({ eventType, payload }) + '\\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        sock.end();
        const parsed = JSON.parse(line);
        if (!parsed.ok) rejectEv(new Error('Inject failed: ' + parsed.error));
        else resolveEv(parsed.result);
      }
    });
    sock.on('error', rejectEv);
  });
}

async function readOutboundLog() {
  try {
    const txt = await readFile(LOG_PATH, 'utf8');
    return txt.split('\\n').filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function waitFor(fn, label, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Timed out waiting for ' + label);
}

const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const client = new RemoteResidentAdminClient({
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem,
  serverCertSha256,
});
const controlClient = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 10_000);

// 1. Enroll first admin Carol (admin-b) via live :8444 + live admin-control.sock.
const carolKp = generateDeviceKeyPair();
const carolBegin = await client.beginFirstAdminEnrollment({
  memberId: 'admin-b',
  deviceLabel: 'Carol Admin QA',
  publicKeyPem: carolKp.publicKeyPem,
});
await controlClient.verifySshChallenge({
  tenantId: 'tenant-a',
  challengeId: carolBegin.challengeId,
  nonce: carolBegin.nonce,
  memberId: 'admin-b',
  deviceId: carolBegin.deviceId,
  publicKeyFingerprint: carolKp.publicKeyFingerprint,
  verifiedSshPrincipal: 'admin-b@host',
  sshKeyKind: 'admin_personal',
});
const carolDone = await client.completeFirstAdminEnrollment({
  enrollmentId: carolBegin.enrollmentId,
  challengeId: carolBegin.challengeId,
  signatureBase64: signDeviceProof(carolKp.privateKeyPem, carolBegin.proofChallenge),
});
const adminSessionToken = carolDone.adminSession.sessionToken;
const carolToken = carolDone.deviceToken;

// 2. Enroll Alice, Bob (designated manager), Dave (narrow peer), Eve (project member outside narrow allowlist)
//    + verify 1:1 Feishu private DM bindings through LIVE dsh-im-ingress.service -> dsh-im-a-resident.service!
let evSeq = 0;
const makeMsgEvent = ({ chatId, chatType, senderOpenId, text, mentions }) => {
  evSeq += 1;
  return {
    schema: '2.0',
    header: {
      event_id: 'evt_inst_msg_' + String(evSeq),
      event_type: 'im.message.receive_v1',
      create_time: String(Date.now()),
      app_id: APP_ID,
      tenant_key: FEISHU_TENANT,
    },
    event: {
      sender: { sender_id: { open_id: senderOpenId }, sender_type: 'user', tenant_key: FEISHU_TENANT },
      message: {
        message_id: 'om_in_' + String(evSeq),
        chat_id: chatId,
        chat_type: chatType,
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text }),
        ...(mentions ? { mentions } : {}),
      },
    },
  };
};

const enrollAndVerifyDm = async (memberId, displayName, person, dmChatId) => {
  const inv = await client.createInvitation(adminSessionToken, {
    intendedMemberId: memberId,
    intendedDisplayName: displayName,
    authorizedProjects: [PROJECT],
    intendedFeishuPerson: person,
  });
  const kp = generateDeviceKeyPair();
  const cl = await client.claimInvitation({ inviteCode: inv.inviteCode, deviceLabel: memberId + '-qa', publicKeyPem: kp.publicKeyPem });
  await client.confirmMemberEnrollment(adminSessionToken, { enrollmentId: cl.enrollmentId, verificationCode: cl.verificationCode });
  const dn = await client.completeMemberEnrollment({ enrollmentId: cl.enrollmentId, signatureBase64: signDeviceProof(kp.privateKeyPem, cl.proofChallenge) });

  const begin = await client.beginParticipantVerification(adminSessionToken, {
    appId: APP_ID, projectCode: PROJECT, label: displayName, memberId,
  });
  await injectFeishuEvent('im.message.receive_v1', makeMsgEvent({
    chatId: dmChatId, chatType: 'p2p', senderOpenId: person.value, text: begin.code,
  }));
  await waitFor(async () => {
    const st = await client.getParticipantVerificationStatus(adminSessionToken, begin.challenge.challengeId);
    return st.challenge.status === 'captured' ? st.challenge : null;
  }, 'DM challenge capture for ' + memberId);
  await client.confirmParticipantGrant(adminSessionToken, { challengeId: begin.challenge.challengeId });
  return { token: dn.deviceToken, privateKeyPem: kp.privateKeyPem, deviceId: dn.device.deviceId };
};

const alice = await enrollAndVerifyDm('alice', 'Alice Owner', ALICE, 'oc_dm_alice');
const bob = await enrollAndVerifyDm('bob', 'Bob Manager', BOB, 'oc_dm_bob');
const dave = await enrollAndVerifyDm('dave', 'Dave Peer', DAVE, 'oc_dm_dave');
const eve = await enrollAndVerifyDm('eve', 'Eve Outside', EVE, 'oc_dm_eve');

// 3. Derive, submit, approve, and activate a narrow-audience Phase B revision on LIVE :8444!
const work = await mkdtemp(join(tmpdir(), 'inst-live-ws-'));
try {
  await writeFile(join(work, 'guidelines.md'), '# Installed Guidelines\\nPublic pH benchmark is 7.0-7.8.\\n', 'utf8');
  await writeFile(join(work, 'private-donors.md'), '# Private Donors\\nSECRET-INST-DONOR-777\\n', 'utf8');
  const caps = (await client.probeCapabilities()).capabilities;
  const route = caps.availableModelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-chat' };
  const derived = await deriveCloudReleaseFromLocalAuthoring({
    source: {
      kind: 'employee',
      profile: { id: 'emp-inst-b', name: 'Installed River Assistant', responsibility: 'Search and draft', instructions: 'Cite guidelines.md', revision: 1 },
    },
    tenantId: 'tenant-a',
    projectCode: PROJECT,
    workspaceDir: work,
    selectedRelativePaths: ['guidelines.md', 'private-donors.md'],
    groupReadablePaths: ['guidelines.md'],
    guidelinesFile: 'guidelines.md',
    defaultModelRoute: route,
    defaultModelCredentialRef: 'cred-deepseek-prod',
    enableProjectMaterialTools: true,
    desiredAudience: {
      dmMode: 'verified_grant_only',
      groupReadable: true,
      groupDeliveryPolicy: 'approved_snapshot_to_group',
      approvers: [BOB],
      readers: [ALICE, BOB, DAVE],
    },
    inventory: caps,
  });
  const pubReq = await client.submitPublicationRequest(alice.token, {
    submissionRequestId: 'inst-narrow-sub-1',
    manifest: derived.manifest,
    files: derived.files,
    audienceScope: 'narrow',
  });
  const decidedReq = await client.decidePublicationRequest(adminSessionToken, {
    requestId: pubReq.request.requestId,
    decision: 'approve',
    expectedCandidateRevisionId: pubReq.request.candidateRevisionId,
    expectedManifestDigest: pubReq.request.manifestDigest,
    expectedAudienceDigest: pubReq.request.requestedAudienceDigest,
    expectedAudienceScope: 'narrow',
    autoActivate: true,
    enableIngress: true,
  });
  const revId = decidedReq.request.candidateRevisionId;

  // 4. Bind Feishu group oc_inst_grp_1 via LIVE dsh-im-ingress.service -> dsh-im-a-resident.service!
  const gBegin = await client.beginGroupBinding(adminSessionToken, {
    appId: APP_ID, projectCode: PROJECT, targetRevisionId: revId, authorizedSender: BOB,
  });
  await injectFeishuEvent('im.message.receive_v1', makeMsgEvent({
    chatId: GRP_CHAT,
    chatType: 'group',
    senderOpenId: BOB.value,
    text: '@_user_1 ' + gBegin.code,
    mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'OctopusBot', tenant_key: FEISHU_TENANT }],
  }));
  await waitFor(async () => {
    const st = await client.getGroupBindingStatus(adminSessionToken, gBegin.challenge.challengeId);
    return st.status === 'captured' ? st : null;
  }, 'Group binding capture');
  await client.confirmGroupBinding(adminSessionToken, {
    challengeId: gBegin.challenge.challengeId,
    botOpenId: BOT_OPEN_ID,
    recipientPolicy: 'approved_snapshot_to_group',
    groupReadable: true,
    approvers: [BOB],
  });

  // 5. Run a REAL private DM task for Alice through LIVE dsh-im-ingress.service -> dsh-im-a-resident.service!
  await injectFeishuEvent('im.message.receive_v1', makeMsgEvent({
    chatId: 'oc_dm_alice',
    chatType: 'p2p',
    senderOpenId: ALICE.value,
    text: 'SECRET_INST_PRIVATE_PROMPT: Prepare river brief citing guidelines.md.',
  }));
  const aliceTask = await waitFor(async () => {
    const tasks = await client.listCloudTasks(alice.token, { projectCode: PROJECT });
    return tasks.find(t => t.executionStatus === 'completed' && t.deliveryStatus === 'sent' && t.artifacts.length > 0) ?? null;
  }, 'Alice private DM task completion & settlement', 30_000);
  const artV1 = aliceTask.artifacts[0];

  // 6. F1 + F7: Alice requests artifact publication -> verify interactive card sent to oc_dm_bob,
  //    verify live :8444 enforces F7 (rejects missing proof & dsh-admsess.* & undesignated Carol),
  //    verify Bob approves with Ed25519 actionProof ONLY (zero Bearer header),
  //    verify F4 live audience refresh suspends when Eve joins, then dispatch reaches local Feishu fixture!
  const pubArt = await client.requestProjectPublication(alice.token, {
    clientRequestId: 'inst-pub-art-1',
    taskId: aliceTask.taskId,
    destinationChatId: GRP_CHAT,
    payloadKind: 'artifact_version',
    artifactId: artV1.artifactId,
    artifactVersion: artV1.version,
  });

  // F7 negative checks on live :8444!
  let proofRequiredRejected = false;
  try {
    await client.decideProjectPublication(bob.token, {
      publicationId: pubArt.record.publicationId, decision: 'approve',
      expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
      expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
      expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
    });
  } catch (e) { proofRequiredRejected = e?.code === 'PROOF_REQUIRED' && e?.statusCode === 403; }
  if (!proofRequiredRejected) throw new Error('Live :8444 did not reject missing actionProof with PROOF_REQUIRED');

  let adminSessionRejected = false;
  try {
    await client.decideProjectPublication(adminSessionToken, {
      publicationId: pubArt.record.publicationId, decision: 'approve',
      expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
      expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
      expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
    });
  } catch (e) { adminSessionRejected = e?.code === 'NON_DEVICE_TOKEN_REJECTED' && e?.statusCode === 403; }
  if (!adminSessionRejected) throw new Error('Live :8444 did not reject dsh-admsess.*');

  let carolRejected = false;
  try {
    await client.issueProjectPublicationChallenge(carolToken, {
      publicationId: pubArt.record.publicationId, action: 'approve',
      expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
      expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
      expectedSummarySha256: pubArt.record.summarySha256,
      expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
    });
  } catch (e) { carolRejected = e?.code === 'MISSING_VERIFIED_FEISHU_BINDING' && e?.statusCode === 403; }
  if (!carolRejected) throw new Error('Live :8444 did not reject unbound host admin Carol with MISSING_VERIFIED_FEISHU_BINDING');

  let daveManagerRejected = false;
  try {
    await client.issueProjectPublicationChallenge(dave.token, {
      publicationId: pubArt.record.publicationId, action: 'approve',
      expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
      expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
      expectedSummarySha256: pubArt.record.summarySha256,
      expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
    });
  } catch (e) { daveManagerRejected = e?.code === 'NOT_DESIGNATED_MANAGER' && e?.statusCode === 403; }
  if (!daveManagerRejected) throw new Error('Live :8444 did not reject undesignated Feishu member Dave with NOT_DESIGNATED_MANAGER');

  // Astra Blocker 1 live check: failed approval while Eve is in live group -> approval_suspended (NO approval committed,
  // dispatch fails closed with 409 and 0 group sends)!
  await writeFile(MEMBERS_PATH, JSON.stringify(['ou_inst_alice', 'ou_inst_bob', 'ou_inst_dave', 'ou_inst_eve']), 'utf8');
  const bobFailChallenge = await client.issueProjectPublicationChallenge(bob.token, {
    publicationId: pubArt.record.publicationId, action: 'approve',
    expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
    expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
    expectedSummarySha256: pubArt.record.summarySha256,
    expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
  });
  let failedApprovalSuspended = false;
  try {
    await client.decideProjectPublication(undefined, {
      publicationId: pubArt.record.publicationId, decision: 'approve',
      expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
      expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
      expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
      actionProof: {
        challengeId: bobFailChallenge.challengeId,
        deviceId: bobFailChallenge.deviceId,
        signatureBase64: signDeviceProof(bob.privateKeyPem, bobFailChallenge.proofPayload),
      },
    });
  } catch (e) { failedApprovalSuspended = e?.statusCode === 403; }
  if (!failedApprovalSuspended) throw new Error('Expected failed approval while Eve is in live group to reject with 403');
  const pubAfterFailedApprove = await client.getProjectPublication(bob.token, pubArt.record.publicationId);
  if (pubAfterFailedApprove.state !== 'approval_suspended' || pubAfterFailedApprove.decidedByPersonKey !== null || pubAfterFailedApprove.approval !== null) {
    throw new Error('Failed approval did not remain unapproved approval_suspended: ' + JSON.stringify(pubAfterFailedApprove));
  }
  await writeFile(MEMBERS_PATH, JSON.stringify(['ou_inst_alice', 'ou_inst_bob', 'ou_inst_dave']), 'utf8');
  let unapprovedDispatchBlocked = false;
  try {
    await client.dispatchProjectPublication(bob.token, pubArt.record.publicationId);
  } catch (e) { unapprovedDispatchBlocked = e?.code === 'INVALID_STATE_TRANSITION' && e?.statusCode === 409; }
  if (!unapprovedDispatchBlocked) throw new Error('Dispatch on unapproved approval_suspended record did not fail closed with 409');
  if ((await readOutboundLog()).filter(m => m.chatId === GRP_CHAT).length !== 0) {
    throw new Error('Outbound group message sent without durable manager approval!');
  }

  // Bob approves via proof-only Ed25519 signature (zero Authorization header!) once clean membership is restored.
  const bobChallenge = await client.issueProjectPublicationChallenge(bob.token, {
    publicationId: pubArt.record.publicationId, action: 'approve',
    expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
    expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
    expectedSummarySha256: pubArt.record.summarySha256,
    expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
  });
  const bobDecided = await client.decideProjectPublication(undefined, {
    publicationId: pubArt.record.publicationId, decision: 'approve',
    expectedTaskId: pubArt.record.taskId, expectedRevisionId: pubArt.record.revisionId,
    expectedDestinationChatId: GRP_CHAT, expectedBindingDigest: pubArt.record.bindingDigest,
    expectedArtifactId: artV1.artifactId, expectedArtifactVersion: artV1.version, expectedArtifactSha256: artV1.sha256,
    actionProof: {
      challengeId: bobChallenge.challengeId,
      deviceId: bobChallenge.deviceId,
      signatureBase64: signDeviceProof(bob.privateKeyPem, bobChallenge.proofPayload),
    },
  });
  if (bobDecided.record.state !== 'approved_queued') throw new Error('Expected approved_queued, got ' + bobDecided.record.state);

  // F4 + F1 live pre-send audience check: add Eve (outside narrow allowlist) -> dispatch SUSPENDS with 0 group sends!
  await writeFile(MEMBERS_PATH, JSON.stringify(['ou_inst_alice', 'ou_inst_bob', 'ou_inst_dave', 'ou_inst_eve']), 'utf8');
  const suspendedEve = await client.dispatchProjectPublication(bob.token, pubArt.record.publicationId);
  if (suspendedEve.record.state !== 'suspended') throw new Error('Expected suspended when Eve joined, got ' + suspendedEve.record.state);
  if ((await readOutboundLog()).filter(m => m.chatId === GRP_CHAT).length !== 0) {
    throw new Error('Outbound group message sent despite ungranted Eve in live group!');
  }

  // Astra Blocker 2 live check: removing individually authorized Dave from live group MUST suspend with AUDIENCE_CHANGED!
  await writeFile(MEMBERS_PATH, JSON.stringify(['ou_inst_alice', 'ou_inst_bob']), 'utf8');
  const suspendedRemovedDave = await client.dispatchProjectPublication(bob.token, pubArt.record.publicationId);
  if (suspendedRemovedDave.record.state !== 'suspended' || suspendedRemovedDave.record.denialCode !== 'AUDIENCE_CHANGED') {
    throw new Error('Expected suspended AUDIENCE_CHANGED when authorized Dave left: ' + JSON.stringify(suspendedRemovedDave.record));
  }
  if ((await readOutboundLog()).filter(m => m.chatId === GRP_CHAT).length !== 0) {
    throw new Error('Outbound group message sent despite authorized member removal!');
  }

  // Restore exact approved member set in DIFFERENT ORDER -> Desktop dispatch lands in local Feishu fixture log!
  await writeFile(MEMBERS_PATH, JSON.stringify(['ou_inst_dave', 'ou_inst_bob', 'ou_inst_alice']), 'utf8');
  const sentDesktop = await client.dispatchProjectPublication(bob.token, pubArt.record.publicationId);
  if (sentDesktop.record.state !== 'sent') throw new Error('Live Desktop dispatch failed: ' + sentDesktop.record.state);
  const groupMsgs1 = (await readOutboundLog()).filter(m => m.chatId === GRP_CHAT && m.msgType === 'text');
  if (groupMsgs1.length !== 1 || !groupMsgs1[0].text.includes('installed-river-brief.md')) {
    throw new Error('Expected published artifact text in local Feishu fixture log: ' + JSON.stringify(groupMsgs1));
  }

  // Astra Blocker 3 live check: Dave reads chunk 1 of approved artV1 -> immediately remove Dave from live group
  // (inside 60s cache window!) -> chunk 2 MUST fail with 403 ACCESS_DENIED while Alice still reads cleanly!
  const daveInstChunk1 = await client.readCloudArtifactChunk(dave.token, {
    taskId: aliceTask.taskId, artifactId: artV1.artifactId, version: artV1.version, expectedSha256: artV1.sha256, offset: 0, length: 8,
  });
  if (Buffer.from(daveInstChunk1.dataBase64, 'base64').length !== 8) {
    throw new Error('Expected 8 bytes on Dave installed chunk 1');
  }
  await writeFile(MEMBERS_PATH, JSON.stringify(['ou_inst_alice', 'ou_inst_bob']), 'utf8');
  let removedDaveChunkDenied = false;
  try {
    await client.readCloudArtifactChunk(dave.token, {
      taskId: aliceTask.taskId, artifactId: artV1.artifactId, version: artV1.version, expectedSha256: artV1.sha256, offset: 8, length: 8,
    });
  } catch (e) { removedDaveChunkDenied = e?.code === 'ACCESS_DENIED' && e?.statusCode === 403; }
  if (!removedDaveChunkDenied) {
    throw new Error('Removed group member Dave still downloaded chunk 2 within cache window on installed ARM64!');
  }
  const aliceOwnerChunk = await client.readCloudArtifactChunk(alice.token, {
    taskId: aliceTask.taskId, artifactId: artV1.artifactId, version: artV1.version, expectedSha256: artV1.sha256, offset: 0, length: 8,
  });
  if (Buffer.from(aliceOwnerChunk.dataBase64, 'base64').length !== 8) {
    throw new Error('Private owner Alice chunk download failed');
  }
  await writeFile(MEMBERS_PATH, JSON.stringify(['ou_inst_alice', 'ou_inst_bob', 'ou_inst_dave']), 'utf8');
  const daveInstChunk2 = await client.readCloudArtifactChunk(dave.token, {
    taskId: aliceTask.taskId, artifactId: artV1.artifactId, version: artV1.version, expectedSha256: artV1.sha256, offset: 8, length: 8,
  });
  if (Buffer.from(daveInstChunk2.dataBase64, 'base64').length !== 8) {
    throw new Error('Restored group member Dave chunk 2 failed');
  }

  // 7. F1 Feishu Card confirmation path on LIVE installed systemd services!
  const pubCard = await client.requestProjectPublication(alice.token, {
    clientRequestId: 'inst-pub-card-2',
    taskId: aliceTask.taskId,
    destinationChatId: GRP_CHAT,
    payloadKind: 'text_summary',
    summaryText: 'Installed ARM64 Card Approved Summary: pH 7.0-7.8.',
  });
  const cardOutbound = (await readOutboundLog()).filter(m => m.chatId === 'oc_dm_bob' && m.msgType === 'interactive').at(-1);
  if (!cardOutbound) throw new Error('Interactive approval card was not sent to Bob DM on local Feishu fixture');
  const approveVal = cardOutbound.rawContent?.body?.elements
    ?.find(el => el.tag === 'column_set')
    ?.columns?.flatMap(c => c.elements ?? [])
    .find(el => el.value?.decision === 'approve')?.value;
  if (!approveVal || approveVal.publicationId !== pubCard.record.publicationId) {
    throw new Error('Could not find pinned approve button value on emitted card');
  }

  // Unauthorized group-chat card callback fails closed!
  await injectFeishuEvent('card.action.trigger', {
    schema: '2.0',
    header: { event_id: 'evt_inst_card_bad_grp', event_type: 'card.action.trigger', app_id: APP_ID, tenant_key: FEISHU_TENANT },
    event: {
      operator: { open_id: BOB.value },
      context: { open_message_id: cardOutbound.messageId, open_chat_id: GRP_CHAT },
      action: { tag: 'button', value: approveVal },
    },
  });
  if ((await client.getProjectPublication(bob.token, pubCard.record.publicationId)).state !== 'pending_approval') {
    throw new Error('Unauthorized group-chat card callback changed publication state!');
  }

  // Authenticated Bob DM card callback approves AND dispatches to local Feishu fixture!
  await injectFeishuEvent('card.action.trigger', {
    schema: '2.0',
    header: { event_id: 'evt_inst_card_ok', event_type: 'card.action.trigger', app_id: APP_ID, tenant_key: FEISHU_TENANT },
    event: {
      operator: { open_id: BOB.value },
      context: { open_message_id: cardOutbound.messageId, open_chat_id: 'oc_dm_bob' },
      action: { tag: 'button', value: approveVal },
    },
  });
  const afterCard = await client.getProjectPublication(bob.token, pubCard.record.publicationId);
  if (afterCard.state !== 'sent' || afterCard.decisionSurface !== 'feishu_card') {
    throw new Error('Authenticated Feishu card callback did not reach sent: ' + JSON.stringify(afterCard));
  }
  const groupMsgs2 = (await readOutboundLog()).filter(m => m.chatId === GRP_CHAT && m.msgType === 'text');
  if (groupMsgs2.length !== 2 || !groupMsgs2[1].text.includes('Installed ARM64 Card Approved Summary')) {
    throw new Error('Expected card-approved text in local Feishu fixture log: ' + JSON.stringify(groupMsgs2));
  }

  // 8. F2 + F4 live :8444 two-identity privacy & narrow allowlist checks!
  const daveTask = await client.getCloudTask(dave.token, aliceTask.taskId);
  const daveJson = JSON.stringify(daveTask);
  if (daveTask.accessMode !== 'approved_group') throw new Error('Expected approved_group for Dave');
  if (daveJson.includes('SECRET_INST_PRIVATE_PROMPT') || daveJson.includes('SECRET_INST_DM_REPLY_PRIVATE_ONLY') || daveJson.includes('oc_dm_alice')) {
    throw new Error('F2 leak in live Dave approved_group view: ' + daveJson);
  }
  if ((await client.listCloudTasks(eve.token, { projectCode: PROJECT })).length !== 0) {
    throw new Error('F4 leak: Eve outside narrow allowlist listed tasks!');
  }

  console.log(JSON.stringify({
    ok: true,
    desktopDispatchedMessageId: sentDesktop.record.platformMessageId,
    cardDispatchedMessageId: afterCard.platformMessageId,
    fixtureGroupMessages: groupMsgs2.length,
    proofRequiredRejected,
    adminSessionRejected,
    carolRejected,
    daveManagerRejected,
    eveSuspended: suspendedEve.record.state === 'suspended',
    failedApprovalSuspended,
    unapprovedDispatchBlocked,
    removedDaveSuspendedAudienceChanged: suspendedRemovedDave.record.state === 'suspended' && suspendedRemovedDave.record.denialCode === 'AUDIENCE_CHANGED',
    removedDaveChunkDenied,
    daveProjectedClean: true,
    eveBlockedNarrow: true,
  }));
} finally {
  await rm(work, { recursive: true, force: true });
}
`
  const liveOut = await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', liveEndToEndScript)
  const liveJson = JSON.parse(liveOut) as { readonly ok: boolean; readonly fixtureGroupMessages: number }
  requireCondition(liveJson.ok && liveJson.fixtureGroupMessages === 2, `Installed live resident<->ingress E2E failed: ${liveOut}`)
  recordCheck('installed_live_resident_ingress_f1_f2_f4_f7', liveJson)

  // 5. Exercise installed ARM64 F3 (revokeRevision) & F6 (staging cleanup + ZIP/PDF decompression bombs)
  //    using ONLY embedded ARM64 Node & installed `lib/attachment-parser-worker.js`!
  const installedWorkerAndF3Script = `
import { deflateRawSync, deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  initAdminRegister,
  parseAndConfineTaskAttachment,
  personKey,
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
function buildForgedZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nb = Buffer.from(e.name, 'utf8');
    const payload = deflateRawSync(e.data);
    const crc = crc32(e.data);
    const decl = e.forged ?? e.data.length;
    const local = Buffer.alloc(30 + nb.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(decl, 22);
    local.writeUInt16LE(nb.length, 26); nb.copy(local, 30);
    locals.push(local, payload);
    const cd = Buffer.alloc(46 + nb.length);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(payload.length, 20); cd.writeUInt32LE(decl, 24);
    cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(offset, 42); nb.copy(cd, 46);
    centrals.push(cd);
    offset += local.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const work = await mkdtemp(join(tmpdir(), 'arm64-phase-b-f36-'));
try {
  const stagingDir = join(work, 'staging');
  const draftDir = join(work, 'draft');
  const wsDir = join(work, 'ws');
  const stateDir = join(work, 'state');
  const pubDir = join(work, 'publish');
  for (const d of [stagingDir, draftDir, wsDir, stateDir, pubDir]) await mkdir(d, { recursive: true, mode: 0o700 });

  // F6a: Installed worker parsing + disguised/unqualified rejection + forged-header multi-sheet XLSX & PDF bombs!
  const staging = new TenantAttachmentStagingArea(stagingDir);
  const runAtt = async (id, fileName, kind, mime, bytes, imageQualified, limits) => {
    const dk = 'arm64-dk-' + id;
    const built = buildAttachmentChunks({
      deliveryKey: dk, attachmentId: id, fileName, declaredKind: kind, declaredMimeType: mime,
      rawBytes: bytes, maxChunkBytes: 4096, maxAttachmentBytes: 2 * 1024 * 1024,
    });
    for (const ch of built.chunks) await staging.acceptChunk(ch);
    const stagedPath = staging.consumeStagedFile(dk, built.ref);
    return parseAndConfineTaskAttachment({
      attachmentId: id, fileName, declaredKind: kind, declaredMimeType: mime,
      stagedRawPath: stagedPath, draftPath: draftDir, imageModelQualified: imageQualified, limits,
    });
  };
  const pdfOk = await runAtt('pdf1', 'river.pdf', 'pdf', 'application/pdf', makePdf('ARM64 Installed PDF 7.35 pH'), false);
  if (pdfOk.status !== 'parsed' || !pdfOk.parsedText?.includes('ARM64 Installed PDF 7.35 pH')) throw new Error('PDF parse failed');
  const disguised = await runAtt('fake1', 'fake.pdf', 'pdf', 'application/pdf', makePng(20, 20), false);
  if (disguised.status !== 'rejected_type_mismatch') throw new Error('Disguised PDF not rejected');
  const imgBlocked = await runAtt('img1', 'photo.png', 'image', 'image/png', makePng(24, 18), false);
  if (imgBlocked.status !== 'rejected_unqualified_model') throw new Error('Unqualified image not rejected');
  const imgOk = await runAtt('img2', 'photo.png', 'image', 'image/png', makePng(24, 18), true);
  if (imgOk.status !== 'parsed' || imgOk.imageMeta?.width !== 24) throw new Error('Qualified image failed');

  const sheetXml = t => Buffer.from('<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>' + t + 'X'.repeat(55000) + '</t></is></c></row></sheetData></worksheet>', 'utf8');
  const xlsxBomb = buildForgedZip([
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>', 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from('<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/><sheet name="S2" sheetId="2"/><sheet name="S3" sheetId="3"/></sheets></workbook>', 'utf8'), forged: 40 },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml('S1'), forged: 40 },
    { name: 'xl/worksheets/sheet2.xml', data: sheetXml('S2'), forged: 40 },
    { name: 'xl/worksheets/sheet3.xml', data: sheetXml('S3'), forged: 40 },
  ]);
  const xlsxBombRes = await runAtt('xbomb', 'bomb.xlsx', 'table', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsxBomb, false, { maxZipUncompressedBytes: 120000 });
  if (xlsxBombRes.status === 'parsed' || !/decompressed|limit|ZIP/i.test(xlsxBombRes.reason ?? '')) {
    throw new Error('ARM64 worker did not reject forged-header XLSX bomb: ' + JSON.stringify(xlsxBombRes));
  }
  const pdfBombRes = await runAtt('pbomb', 'bomb.pdf', 'pdf', 'application/pdf', makePdf('Z'.repeat(180000)), false, { maxZipUncompressedBytes: 64000 });
  if (pdfBombRes.status === 'parsed' || !/decompressed|limit|PDF/i.test(pdfBombRes.reason ?? '')) {
    throw new Error('ARM64 worker did not reject PDF FlateDecode bomb: ' + JSON.stringify(pdfBombRes));
  }

  // F6b: Staging discardDelivery removes .raw files completely.
  const discBuilt = buildAttachmentChunks({
    deliveryKey: 'dk-disc', attachmentId: 'att-disc', fileName: 'd.txt', declaredKind: 'document', declaredMimeType: 'text/plain',
    rawBytes: Buffer.from('discard me', 'utf8'), maxChunkBytes: 4096, maxAttachmentBytes: 65536,
  });
  for (const ch of discBuilt.chunks) await staging.acceptChunk(ch);
  await staging.discardDelivery('dk-disc');
  if ((await readdir(stagingDir)).length !== 0) throw new Error('discardDelivery left files in stagingDir');

  // F3: Explicit revokeRevision blocks artifact read & publication on installed ARM64 bundle!
  await writeFile(join(wsDir, 'guidelines.md'), '# Guide\\nSafe.\\n', 'utf8');
  const APP = 'cli_f3_arm64', FT = 'org_f3_arm64', GRP = 'oc_f3_grp';
  const ALICE = { provider: 'feishu', appId: APP, tenantId: FT, family: 'open_id', value: 'ou_f3_alice' };
  const BOB = { provider: 'feishu', appId: APP, tenantId: FT, family: 'open_id', value: 'ou_f3_bob' };
  const CAROL = { provider: 'feishu', appId: APP, tenantId: FT, family: 'open_id', value: 'ou_f3_carol' };
  const regPath = join(stateDir, 'admin-register.json');
  await initAdminRegister({
    registerPath: regPath, tenantId: 'tenant-f3', organizationName: 'ARM64 F3 Org',
    firstAdmin: { memberId: 'carol', displayName: 'Carol', sshPrincipal: 'carol@host', authorizedProjects: ['proj-f3'], feishuPerson: CAROL },
    hostActor: 'qa',
  });
  const ctx = new Context();
  await ctx.plugin(Storage);
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'f3.sqlite'), journalMode: 'wal' });
  const unreg = ctx.storage.backend.register('sqlite:f3', sqlite);
  const fac = new DomainFacility(ctx, { backend: 'sqlite:f3', routes: {} });
  const inv = createLinuxCapabilityInventory({
    tenantId: 'tenant-f3', authorizedProjects: ['proj-f3'],
    availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    provisionedModelCredentialRefs: ['cred-f3'],
    installedTools: ['ask_user_question', 'read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS],
  });
  const deployStore = await CloudDeploymentStore.open({
    domain: await fac.open(cloudDeploymentDomainSpec),
    stateDirectory: stateDir, publishRoot: pubDir, adminRegisterPath: regPath, organizationName: 'ARM64 F3 Org',
    getInventory: () => inv, initialSeed: { projectCode: 'proj-f3', ingressEnabled: true },
    ingressCoordinator: {
      prepareRoute: async c => ({ prepared: true, generation: c.generation }),
      commitRoute: async c => ({ committed: true, activeGeneration: c.generation }),
      inspectRequest: async () => ({ prepared: false, committed: false }),
      inspectListenerStatus: async () => ({ configuredAppId: APP, botOpenId: 'ou_bot', websocketState: 'connected', listenerState: 'active', activeIngressEnabled: true, activeGroupRouteChatId: null, releasedApps: {} }),
      activateParticipantDmBinding: async c => ({ status: 'activated', bindingKey: c.appId + ':' + c.dmChatId + ':' + c.senderId }),
      revokeParticipantDmBinding: async () => ({ revoked: true }),
    },
  });
  const artStore = new CloudArtifactStore(await fac.open(cloudArtifactsDomainSpec), pubDir);
  const pubSvc = new CloudProjectPublicationService(await fac.open(cloudProjectPublicationsDomainSpec), deployStore, artStore);

  const ck = generateDeviceKeyPair();
  const cb = await deployStore.beginFirstAdminEnrollment({ memberId: 'carol', deviceLabel: 'Carol', publicKeyPem: ck.publicKeyPem });
  await deployStore.verifySshChallenge({ tenantId: 'tenant-f3', challengeId: cb.challengeId, nonce: cb.nonce, memberId: 'carol', deviceId: cb.deviceId, publicKeyFingerprint: ck.publicKeyFingerprint, verifiedSshPrincipal: 'carol@host', sshKeyKind: 'admin_personal' });
  const cd = await deployStore.completeFirstAdminEnrollment({ enrollmentId: cb.enrollmentId, challengeId: cb.challengeId, signatureBase64: signDeviceProof(ck.privateKeyPem, cb.proofChallenge) });
  const adminActor = deployStore.authenticateAdminSessionToken(cd.adminSession.sessionToken);

  const invA = await deployStore.createInvitation(adminActor, { intendedMemberId: 'alice', intendedDisplayName: 'Alice', authorizedProjects: ['proj-f3'], intendedFeishuPerson: ALICE });
  const akp = generateDeviceKeyPair();
  const acl = await deployStore.claimInvitation({ inviteCode: invA.inviteCode, deviceLabel: 'alice', publicKeyPem: akp.publicKeyPem });
  await deployStore.confirmMemberEnrollment(adminActor, { enrollmentId: acl.enrollmentId, verificationCode: acl.verificationCode });
  const adn = await deployStore.completeMemberEnrollment({ enrollmentId: acl.enrollmentId, signatureBase64: signDeviceProof(akp.privateKeyPem, acl.proofChallenge) });
  const aliceDev = deployStore.authenticateDeviceToken(adn.deviceToken);
  const pbA = await deployStore.beginParticipantVerification(adminActor, { appId: APP, projectCode: 'proj-f3', label: 'Alice', memberId: 'alice' });
  await deployStore.consumeParticipantVerificationChallenge({ appId: APP, tenantId: FT, chatId: 'oc_dm_a', chatType: 'p2p', sender: ALICE, text: pbA.code, eventId: 'e_a' });
  await deployStore.confirmParticipantGrant(adminActor, { challengeId: pbA.challenge.challengeId });

  const derived = await deriveCloudReleaseFromLocalAuthoring({
    source: { kind: 'employee', profile: { id: 'emp-f3', name: 'F3 Emp', responsibility: 'Search', instructions: 'Cite', revision: 1 } },
    tenantId: 'tenant-f3', projectCode: 'proj-f3', workspaceDir: wsDir,
    selectedRelativePaths: ['guidelines.md'], groupReadablePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
    defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' }, defaultModelCredentialRef: 'cred-f3',
    enableProjectMaterialTools: true,
    desiredAudience: { dmMode: 'verified_grant_only', groupReadable: true, groupDeliveryPolicy: 'approved_snapshot_to_group', approvers: [BOB], readers: [ALICE, BOB] },
    inventory: inv,
  });
  const stg = await deployStore.stageRevision(adminActor, { uploadRequestId: 'f3-s1', manifest: derived.manifest, files: [...derived.files.entries()].map(([relativePath, content]) => ({ relativePath, content })) });
  const act = await deployStore.activateRevision(adminActor, { activationRequestId: 'f3-a1', revisionId: stg.revision.revisionId, expectedActiveRevisionId: deployStore.currentActiveState().activeRevisionId, enableIngress: true });
  const rev = act.revision;
  const dk = encodeIngressDeliveryKey({ provider: 'feishu', appId: APP, tenantId: FT, chatId: 'oc_dm_a', chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'e_f3' });
  await artStore.recordTaskAdmitted({ taskId: 't-f3', deliveryKey: dk, tenantId: 'tenant-f3', projectCode: 'proj-f3', employeeId: 'emp-f3', revisionId: rev.revisionId, generation: rev.generation, snapshotVersion: rev.snapshotVersion, title: 'F3 Task', ownerPersonKey: personKey(ALICE), ownerMemberId: 'alice', originAudience: 'private', boundGroupChatId: null, recipientPolicy: 'dm_only' });
  await artStore.recordTaskSourceCitations('t-f3', ['guidelines.md']);
  await artStore.recordTaskExecutionOutcome(dk, { executionStatus: 'completed', resultText: 'ok' });
  await artStore.recordTaskDeliverySettlement(dk, { deliveryStatus: 'sent', deliveryMessageId: 'om_a', deliveryDestination: 'oc_dm_a' });
  const art = await artStore.sealArtifactVersion({ tenantId: 'tenant-f3', projectCode: 'proj-f3', taskId: 't-f3', deliveryKey: dk, employeeId: 'emp-f3', revisionId: rev.revisionId, generation: rev.generation, snapshotVersion: rev.snapshotVersion, kind: 'report', title: 'R', fileName: 'r.md', mimeType: 'text/markdown', content: Buffer.from('# R\\n'), ownerPersonKey: personKey(ALICE), ownerMemberId: 'alice', originAudience: 'private', boundGroupChatId: null, sourceRefs: ['guidelines.md'] });

  await deployStore.revokeRevision(adminActor, rev.revisionId, 'Installed ARM64 F3 revocation check');
  let revokedReadBlocked = false;
  try {
    await pubSvc.readAuthorizedArtifactChunk(aliceDev, { taskId: 't-f3', artifactId: art.artifactId, version: 1, expectedSha256: art.sha256, offset: 0, length: 4096 });
  } catch (e) { revokedReadBlocked = e?.code === 'REVISION_REVOKED'; }
  if (!revokedReadBlocked) throw new Error('Installed ARM64 revokeRevision did not block artifact chunk read');

  await fac.closeAll();
  await sqlite.close();
  unreg();
  await ctx.fiber.dispose();
  console.log(JSON.stringify({ ok: true, xlsxBombRejected: true, pdfBombRejected: true, stagingCleaned: true, revokedReadBlocked }));
} finally {
  await rm(work, { recursive: true, force: true });
}
`
  const workerOut = await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', installedWorkerAndF3Script)
  const workerJson = JSON.parse(workerOut) as { readonly ok: boolean; readonly revokedReadBlocked: boolean }
  requireCondition(workerJson.ok && workerJson.revokedReadBlocked, `Installed ARM64 worker/F3 check failed: ${workerOut}`)
  recordCheck('installed_arm64_f3_and_f6_worker_bounds', workerJson)

  // 6. Verify installed `octopus-cloud-cli` rejects privileged project-publication verbs locally!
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
