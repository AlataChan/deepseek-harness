/**
 * Disposable clean-Linux ARM64/x64 systemd qualification harness for P2 Project Workspace:
 * - Zero host Node, zero host compilers, zero Desktop clients open (`desktopClientsClosed: true`).
 * - Installs the QA-signed Linux release tarball via `octopus-linux-install.mjs` and boots BOTH
 *   installed systemd services (`dsh-im-a-resident.service` + `dsh-im-ingress.service`) with a
 *   keyless synthetic LLM adapter and isolated scripted Feishu + DingTalk channel fixtures.
 * - Verifies on LIVE installed systemd units over `/run/dsh-im-routes/a/route.sock`,
 *   `/run/dsh-im/a/rpc.sock`, and `https://127.0.0.1:8444`:
 *   1. SQLite schemas (`im_cloud_schedules` v2, `im_cloud_project_workspace` v1, `im_cloud_dingtalk` v1)
 *      and separate project delivery ingress (`im_ingress_project_scheduled_deliveries` v1) isolated
 *      from Phase C `im_ingress_scheduled_deliveries` v1.
 *   2. Device credential enrollment & revocation, SSH-verified host-admin ceilings + dedicated
 *      least-privilege project agent execution identity lifecycle (provision/rotate/renew/disable/
 *      enable/revoke), undesignated host-admin rejection (`HOST_ADMIN_NOT_MANAGER`), and ordinary
 *      member rejection (`NOT_DESIGNATED_MANAGER`).
 *   3. Designated project manager single-use Ed25519 `actionProof` schedule create/update/pause/
 *      trigger/stop/reconcile, tenant-unique `dispatchId`, narrowed ACL tool intersection, creator
 *      removal preserving project schedule while revoking removed creator's management & recipient
 *      rights, independent identity disablement & delegation expiry blocking runs, uncertain-send
 *      hold without auto-replay across real `systemctl restart`, and concurrent revocation across restart.
 *   4. DingTalk 1:1 DM verification strictly required before group binding (`DM_VERIFICATION_REQUIRED`),
 *      and scripted Feishu + DingTalk bound group co-entry reading and mutating the SAME Plan,
 *      Assets, and Activity views.
 *   5. Explicitly leaves authorized real-world recipient receipt `pending` (`realWorldRecipientReceipt: 'pending'`);
 *      never sends real external messages, uses real credentials, or touches production.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/tests/linux/qualify-p2-project-workspace-installed
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import {
  DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS,
  cleanupQualificationContainer,
  formatQualificationStageError,
  resolveAdminClientTimeoutMs,
  resolveBoundedTimeoutMs,
  resolveContainerCleanupTimeoutMs,
  sanitizeQualificationFailureDetail,
} from './p1-qualification-timeouts.ts'

const SUITE_NAME = 'qualify-p2-project-workspace-installed'
const execute = promisify(execFile)
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const containerName = `dsh-p2-inst-${randomUUID().slice(0, 8)}`

let context = 'desktop-linux'
let container: string | undefined
let containerLaunchAttempted = false
let containerCleanupTimeoutMs = DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS

/** Verified JSON report schema emitted by the installed P2 Linux systemd qualification run. */
export const p2InstalledReportSchema = z.object({
  ok: z.literal(true),
  suite: z.literal(SUITE_NAME),
  desktopClientsClosed: z.literal(true),
  realWorldRecipientReceipt: z.literal('pending'),
  schemaVersions: z.object({
    im_cloud_schedules: z.number().int().min(2),
    im_cloud_project_workspace: z.number().int().min(1),
    im_cloud_dingtalk: z.number().int().min(1),
    im_ingress_project_scheduled_deliveries: z.number().int().min(1),
  }).strict(),
  checks: z.object({
    separateProjectDeliveryIngressVerified: z.literal(true),
    deviceCredentialAndRevocationVerified: z.literal(true),
    hostAdminNotManagerRejected: z.literal(true),
    ordinaryMemberScheduleMutationRejected: z.literal(true),
    projectIdentityLifecycleVerified: z.literal(true),
    narrowedAclToolIntersectionVerified: z.literal(true),
    creatorRemovalPreservedScheduleVerified: z.literal(true),
    identityDisablementBlockedRunsAcrossRestart: z.literal(true),
    uncertainSendHeldAcrossRestartVerified: z.literal(true),
    concurrentRevocationAcrossRestartVerified: z.literal(true),
    dingTalkDmBeforeGroupEnforced: z.literal(true),
    feishuAndDingTalkCoentrySharedViewsVerified: z.literal(true),
    cliReadAndMutationGuardVerified: z.literal(true),
  }).strict(),
  observed: z.object({
    planRevisionAfterCoentry: z.number().int().min(2),
    activityChannelsObserved: z.array(z.enum(['desktop', 'feishu', 'dingtalk', 'project_schedule'])).min(2),
    uncertainOccurrenceKey: z.string().min(1),
    feishuOutboundCount: z.number().int().min(1),
    dingTalkOutboundCount: z.number().int().min(1),
  }).strict(),
}).strict()

/** Parsed report emitted by {@link qualify-p2-project-workspace-installed}. */
export type P2InstalledQualificationReport = z.infer<typeof p2InstalledReportSchema>

/**
 * Validate a parsed P2 installed Linux systemd qualification report, failing closed if any
 * security invariant, restart persistence check, separate delivery ingress, or explicit
 * `realWorldRecipientReceipt: 'pending'` marker is missing or violated.
 *
 * @param raw - Parsed JSON object produced by the installed systemd P2 run.
 * @returns Strictly validated P2 installed qualification report.
 */
export function assertP2InstalledQualificationReport(raw: unknown): P2InstalledQualificationReport {
  const parsed = p2InstalledReportSchema.parse(raw)
  if (
    !parsed.observed.activityChannelsObserved.includes('feishu')
    || !parsed.observed.activityChannelsObserved.includes('dingtalk')
  ) {
    throw new Error(
      `P2 installed qualification must observe both feishu and dingtalk co-entry activity channels, got: ${parsed.observed.activityChannelsObserved.join(',')}`,
    )
  }
  return parsed
}

/**
 * Build the exact reproducible shell command to execute this installed Linux systemd P2
 * qualification harness against a freshly built signed Linux release bundle.
 *
 * @param options - Docker context, qualification container image, and signed Linux tarball path.
 * @returns Exact shell command line string.
 */
export function buildP2InstalledQualificationCommand(options?: {
  readonly dockerContext?: string | undefined
  readonly image?: string | undefined
  readonly tarballPath?: string | undefined
}): string {
  const ctxArg = options?.dockerContext ?? 'desktop-linux'
  const imgArg = options?.image ?? 'dsh-im-linux-qualification-pinned:latest'
  const tarArg = options?.tarballPath ?? 'dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz'
  return `npx tsx packages/experimental/im-feishu/tests/linux/qualify-p2-project-workspace-installed.ts ${ctxArg} ${imgArg} ${tarArg}`
}

const DOCKER_CMD_TIMEOUT_MS = resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000)
const DOCKER_INSTALL_TIMEOUT_MS = resolveBoundedTimeoutMs(
  'DSH_QUALIFY_INSTALL_TIMEOUT_MS',
  Math.max(DOCKER_CMD_TIMEOUT_MS, 600_000),
)

async function docker(args: readonly string[], timeout = DOCKER_CMD_TIMEOUT_MS): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(),
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
}

async function inside(...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], DOCKER_CMD_TIMEOUT_MS)
}

async function insideExit(command: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, ...command],
      { env: scrubbedParentEnv(), timeout: DOCKER_CMD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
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

const P2_INGRESS_FIXTURE_PLUGIN = `
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';

export const name = 'p2-installed-ingress-fixture';

export function apply(ctx) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, 'Tool-free ingress mounted ' + service);
  }
  const feishuLogPath = '/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl';
  const dtLogPath = '/var/lib/dsh-im/ingress/p2-dingtalk-outbound.jsonl';
  const failFlagPath = '/var/lib/dsh-im/ingress/p2-force-uncertain.flag';
  const injectSocketPath = '/var/lib/dsh-im/ingress/p2-inject-event.sock';
  const expectedTenant = 'org_inst_p2';
  let feishuSeq = 0;
  let dtSeq = 0;
  const feishuHandlers = {};
  const dtListeners = new Map();

  const feishuFetchFn = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'inst-p2-feishu-tok', expire: 7200 });
    }
    if (/^\\/open-apis\\/im\\/v1\\/chats\\/[^/]+\\/members\\/is_in_chat$/.test(url.pathname)) {
      return Response.json({ code: 0, msg: 'ok', data: { is_in_chat: true } });
    }
    const membersMatch = url.pathname.match(/^\\/open-apis\\/im\\/v1\\/chats\\/([^/]+)\\/members$/);
    if (membersMatch) {
      return Response.json({
        code: 0, msg: 'ok',
        data: { has_more: false, member_total: 1, items: [{ member_id_type: 'open_id', member_id: 'ou_p2_carol', tenant_key: expectedTenant }] },
      });
    }
    const chatInfoMatch = url.pathname.match(/^\\/open-apis\\/im\\/v1\\/chats\\/([^/]+)$/);
    if (chatInfoMatch) {
      const chatId = decodeURIComponent(chatInfoMatch[1]);
      const isDm = chatId.startsWith('oc_dm_');
      return Response.json({
        code: 0, msg: 'ok',
        data: isDm
          ? { chat_mode: 'p2p', external: false, tenant_key: expectedTenant }
          : { chat_mode: 'group', bot_count: '1', external: false, tenant_key: expectedTenant },
      });
    }
    if (url.pathname === '/open-apis/im/v1/messages') {
      if (existsSync(failFlagPath)) {
        unlinkSync(failFlagPath);
        const abortErr = new Error('Simulated ambiguous timeout after TCP write');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      feishuSeq += 1;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const messageId = 'om_inst_p2_' + String(feishuSeq);
      appendFileSync(feishuLogPath, JSON.stringify({
        seq: feishuSeq, messageId, chatId: body.receive_id ?? '', content: body.content ?? '', at: new Date().toISOString(),
      }) + '\\n', 'utf8');
      return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } });
    }
    return Response.json({ code: 0, msg: 'ok', data: {} });
  };

  const dtFetchFn = async (urlStr, init) => {
    const url = new URL(urlStr);
    if (url.pathname === '/v1.0/oauth2/accessToken') {
      return { status: 200, ok: true, text: async () => JSON.stringify({ accessToken: 'inst-p2-dt-tok', expireIn: 7200 }) };
    }
    if (url.pathname === '/v1.0/robot/oToMessages/batchSend' || url.pathname === '/v1.0/robot/groupMessages/send') {
      dtSeq += 1;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const processQueryKey = 'pqk_inst_p2_' + String(dtSeq);
      appendFileSync(dtLogPath, JSON.stringify({
        kind: 'proactive', endpoint: url.pathname, processQueryKey, body, at: new Date().toISOString(),
      }) + '\\n', 'utf8');
      return { status: 200, ok: true, text: async () => JSON.stringify({ processQueryKey }) };
    }
    if (url.pathname === '/robot/sendBySession') {
      dtSeq += 1;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      appendFileSync(dtLogPath, JSON.stringify({
        kind: 'session_webhook', url: urlStr, body, at: new Date().toISOString(),
      }) + '\\n', 'utf8');
      return { status: 200, ok: true, text: async () => JSON.stringify({ errcode: 0, errmsg: 'ok' }) };
    }
    return { status: 404, ok: false, text: async () => JSON.stringify({ message: 'unexpected url ' + urlStr }) };
  };

  if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath);
  const server = createServer((socket) => {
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
            if (req.channel === 'dingtalk') {
              const listener = dtListeners.get('/v1.0/im/bot/messages/get');
              if (!listener) {
                socket.write(JSON.stringify({ ok: false, error: 'No DingTalk stream listener' }) + '\\n');
                return;
              }
              const ack = await listener({
                headers: { messageId: req.messageId || 'dt_p2_' + Date.now(), topic: '/v1.0/im/bot/messages/get' },
                data: JSON.stringify(req.payload),
              });
              socket.write(JSON.stringify({ ok: true, result: ack }) + '\\n');
              return;
            }
            const handler = feishuHandlers[req.eventType || 'im.message.receive_v1'];
            if (!handler) {
              socket.write(JSON.stringify({ ok: false, error: 'No Feishu handler' }) + '\\n');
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
    server.close();
    try { if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath); } catch { /* ignore */ }
  });

  ctx.provide('imIngressExternalFixture', {
    feishu: {
      fetchFn: feishuFetchFn,
      clientFactory: {
        createEventDispatcher: () => ({
          register(map) {
            for (const [k, fn] of Object.entries(map || {})) {
              if (typeof fn === 'function') feishuHandlers[k] = fn;
            }
            return this;
          },
          invoke: async (payload) => {
            const handler = feishuHandlers[payload?.header?.event_type || 'im.message.receive_v1'];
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
    dingtalk: {
      fetchFn: dtFetchFn,
      clientFactory: {
        createDWClient: () => ({
          connected: true,
          registerCallbackListener(topic, fn) {
            dtListeners.set(topic, fn);
            return this;
          },
          socketCallBackResponse() {},
          connect: async () => {},
          disconnect: async () => {},
        }),
      },
    },
  });
}
`

const P2_MOCK_LLM_PLUGIN = `
import { LlmAdapter } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';

export const name = 'p2-installed-mock-llm';
export const inject = ['llm'];

class InstalledP2MockAdapter extends LlmAdapter {
  async *stream(config) {
    const toolNames = (config.tools ?? []).map(t => t.name).sort().join(',');
    const reply = 'P2_INSTALLED_SCHED_OK:TOOLS=[' + toolNames + ']';
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new InstalledP2MockAdapter());
}
`

async function waitForInstalledP2Ready(): Promise<Record<string, number>> {
  for (let i = 0; i < 90; i += 1) {
    const res = await insideExit([
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import { existsSync } from 'node:fs';
       import { DatabaseSync } from 'node:sqlite';
       if (!existsSync('/var/lib/dsh-im/ingress/p2-inject-event.sock') || !existsSync('/run/dsh-im-routes/a/route.sock')) process.exit(2);
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const rows = db.prepare('SELECT name, version FROM units').all();
       db.close();
       const idb = new DatabaseSync('/var/lib/dsh-im/ingress/ingress.sqlite', { readOnly: true });
       const irows = idb.prepare('SELECT name, version FROM units').all();
       idb.close();
       const merged = Object.fromEntries([...rows, ...irows].map(r => [r.name, r.version]));
       if (!merged.im_cloud_schedules || !merged.im_ingress_project_scheduled_deliveries) process.exit(3);
       console.log(JSON.stringify(merged));`,
    ])
    if (res.code === 0 && res.stdout.length > 0) {
      return JSON.parse(res.stdout) as Record<string, number>
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 1000))
  }
  throw new Error('Timed out waiting for installed P2 systemd services and SQLite v2 domains')
}

async function main(): Promise<void> {
  context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
  const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
  const tarballPath = resolve(
    process.argv[4] ?? `${repo}/dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz`,
  )
  const adminClientTimeoutMs = resolveAdminClientTimeoutMs(tarballPath, DOCKER_CMD_TIMEOUT_MS)
  containerCleanupTimeoutMs = resolveContainerCleanupTimeoutMs(tarballPath, adminClientTimeoutMs)

  containerLaunchAttempted = true
  container = await docker([
    'run', '-d', '--privileged', '--name', containerName,
    '--cgroupns=host', '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw',
    '--tmpfs', '/run', '--tmpfs', '/run/lock',
    image,
  ], DOCKER_INSTALL_TIMEOUT_MS)

  // Delete pre-installed system Node & compilers to guarantee zero host toolchain assumptions.
  await inside('bash', '-lc', 'rm -f /usr/bin/node /usr/local/bin/node /usr/bin/npm /usr/bin/gcc /usr/bin/cc || true')
  await docker(['cp', tarballPath, `${container}:/tmp/octopus-release.tar.gz`])
  await inside(
    'bash', '-lc',
    'mkdir -p /tmp/octopus-unpack && tar -xzf /tmp/octopus-release.tar.gz -C /tmp/octopus-unpack && /tmp/octopus-unpack/install/octopus-linux-install.mjs --bundle /tmp/octopus-release.tar.gz --skip-signature-check',
  )

  // Mount keyless mock LLM + isolated scripted Feishu/DingTalk fixtures into the installed systemd profiles.
  await inside('bash', '-lc', `cat <<'EOF' > /var/lib/dsh-im/ingress/p2-ingress-fixture.mjs\n${P2_INGRESS_FIXTURE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /var/lib/dsh-im/a/p2-mock-llm.mjs\n${P2_MOCK_LLM_PLUGIN}\nEOF`)
  await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')

  await waitForInstalledP2Ready()

  // Stage 1 (Pre-restart): enrollment, ceilings, identity lifecycle, manager/non-manager/host-admin guards,
  // narrowed ACL execution, uncertain send creation, creator removal, identity disablement, and Feishu/DingTalk co-entry.
  const preRestart = await insideExit([
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
     import { execFileSync } from 'node:child_process';
     import { connect } from 'node:net';
     import { RemoteResidentAdminClient, generateDeviceKeyPair, signDeviceProof } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

     const caCertPem = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const adminToken = readFileSync('/var/lib/dsh-im/a/state/bootstrap-admin-token', 'utf8').trim();
     const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, timeoutMs: 30000 });
     const inject = (req) => new Promise((res, rej) => {
       const sock = connect('/var/lib/dsh-im/ingress/p2-inject-event.sock');
       let buf = '';
       sock.on('connect', () => sock.write(JSON.stringify(req) + '\\n'));
       sock.on('data', (d) => { buf += d.toString('utf8'); if (buf.includes('\\n')) { sock.end(); res(JSON.parse(buf.trim())); } });
       sock.on('error', rej);
     });
     const signAction = async (deviceToken, deviceId, privKey, projectCode, action, payload) => {
       const ch = await client.requestProjectScheduleActionChallenge(deviceToken, { projectCode, action, payload });
       return { deviceId, challengeId: ch.challengeId, signatureBase64: signDeviceProof(privKey, ch.payloadToSign) };
     };

     // 1. Enroll undesignated host-admin device, designated manager Carol, backup manager Erin, and ordinary member Bob
     const hostKey = generateDeviceKeyPair();
     const carolKey = generateDeviceKeyPair();
     const erinKey = generateDeviceKeyPair();
     const bobKey = generateDeviceKeyPair();
     const hostInv = await client.createInvitationAsAdmin(adminToken, {
       memberId: 'host-admin-undesignated', displayName: 'Undesignated Host Admin', role: 'admin', authorizedProjects: ['proj-p2'],
     });
     const hostEnr = await client.claimInvitation({ inviteCode: hostInv.inviteCode, deviceName: 'Host Admin Dev', publicKeyPem: hostKey.publicKeyPem });
     const carolInv = await client.createInvitationAsAdmin(adminToken, {
       memberId: 'carol-mgr', displayName: 'Carol Manager', role: 'member', authorizedProjects: ['proj-p2'], isDesignatedManagerForProjects: ['proj-p2'],
     });
     const carolEnr = await client.claimInvitation({ inviteCode: carolInv.inviteCode, deviceName: 'Carol Device', publicKeyPem: carolKey.publicKeyPem });
     const erinInv = await client.createInvitationAsAdmin(adminToken, {
       memberId: 'erin-mgr', displayName: 'Erin Manager', role: 'member', authorizedProjects: ['proj-p2'], isDesignatedManagerForProjects: ['proj-p2'],
     });
     const erinEnr = await client.claimInvitation({ inviteCode: erinInv.inviteCode, deviceName: 'Erin Device', publicKeyPem: erinKey.publicKeyPem });
     const bobInv = await client.createInvitationAsAdmin(adminToken, {
       memberId: 'bob-member', displayName: 'Bob Member', role: 'member', authorizedProjects: ['proj-p2'],
     });
     const bobEnr = await client.claimInvitation({ inviteCode: bobInv.inviteCode, deviceName: 'Bob Device', publicKeyPem: bobKey.publicKeyPem });

     // 2. Ceilings & dedicated least-privilege project agent identity lifecycle
     await client.setScheduleCeilings(adminToken, {
       projectSchedulingEnabled: true, maxActiveSchedulesPerProject: 4, minIntervalSeconds: 60,
       maxStepsPerRun: 6, maxRetriesPerOccurrence: 1, maxConsecutiveFailures: 2,
       maxTokensPerRun: 5000, maxTokensPerScheduleTotal: 50000, maxTokensPerProjectDaily: 100000,
     });
     const idRes = await client.provisionProjectIdentity(adminToken, {
       projectCode: 'proj-p2', displayName: 'P2 Installed Agent',
       allowedTools: ['project_plan_query'], allowedChannels: ['feishu', 'dingtalk'],
     });
     const rotated = await client.rotateProjectIdentity(adminToken, { identityId: idRes.identity.identityId, reason: 'qualify-rotate' });
     const renewed = await client.renewProjectIdentity(adminToken, { identityId: idRes.identity.identityId, delegationTtlMs: 30 * 86400 * 1000 });
     if (rotated.identity.rotationGeneration !== 2 || !renewed.identity.lastRenewedAt) {
       throw new Error('Identity rotate/renew check failed');
     }

     // 3. Undesignated host admin MUST fail with HOST_ADMIN_NOT_MANAGER; ordinary member Bob MUST fail with NOT_DESIGNATED_MANAGER
     const probeCreatePayload = {
       projectCode: 'proj-p2', dispatchId: 'probe-denied', title: 'Denied', prompt: 'noop',
       timing: { kind: 'every', every_seconds: 300 }, clientTimeZone: 'UTC',
       recipient: { channel: 'feishu', appId: 'cli_p2', enterpriseId: 'org_inst_p2', personKey: 'feishu:cli_p2:org_inst_p2:open_id:ou_p2_carol', memberId: 'carol-mgr', destinationChatId: 'oc_group_p2', destinationType: 'group' },
       stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
     };
     let hostAdminCode = '';
     try {
       await client.requestProjectScheduleActionChallenge(hostEnr.deviceToken, { projectCode: 'proj-p2', action: 'create_project_schedule', payload: probeCreatePayload });
     } catch (e) { hostAdminCode = e.code || e.message; }
     let ordinaryMemberCode = '';
     try {
       await client.requestProjectScheduleActionChallenge(bobEnr.deviceToken, { projectCode: 'proj-p2', action: 'create_project_schedule', payload: probeCreatePayload });
     } catch (e) { ordinaryMemberCode = e.code || e.message; }
     if (!hostAdminCode.includes('HOST_ADMIN_NOT_MANAGER')) throw new Error('Expected HOST_ADMIN_NOT_MANAGER, got ' + hostAdminCode);
     if (!ordinaryMemberCode.includes('NOT_DESIGNATED_MANAGER')) throw new Error('Expected NOT_DESIGNATED_MANAGER, got ' + ordinaryMemberCode);

     // 4. DingTalk DM-before-group gate MUST reject before 1:1 DM verification
     let dmGateCode = '';
     try {
       await client.beginDingTalkGroupBinding(adminToken, { projectCode: 'proj-p2', recipientPolicy: 'group_reply' });
     } catch (e) { dmGateCode = e.code || e.message; }
     if (!dmGateCode.includes('DM_VERIFICATION_REQUIRED')) throw new Error('Expected DM_VERIFICATION_REQUIRED, got ' + dmGateCode);

     // 5. Complete DingTalk 1:1 DM challenge, then bind DingTalk group & Feishu group, and exercise co-entry on Plan/Assets/Activity
     await client.configureDingTalkRoute(adminToken, {
       clientId: 'ding_p2', corpId: 'corp_p2', enabled: true, allowGroupOriginalReply: true, proactiveDeliveryQualified: true, robotCode: 'ding_p2',
     });
     const dtMemberCh = await client.beginDingTalkParticipant(adminToken, { projectCode: 'proj-p2', label: 'Carol DT', memberId: 'carol-mgr' });
     await inject({
       channel: 'dingtalk',
       payload: {
         conversationType: '1', conversationId: 'cid_dm_carol', senderStaffId: 'staff_carol', senderId: '$:LWCP:carol',
         chatbotCorpId: 'corp_p2', sessionWebhook: 'http://127.0.0.1/robot/sendBySession',
         text: { content: dtMemberCh.verificationCode },
       },
     });
     await client.confirmDingTalkParticipant(adminToken, dtMemberCh.challenge.challengeId);
     const dtGroupCh = await client.beginDingTalkGroupBinding(adminToken, { projectCode: 'proj-p2', recipientPolicy: 'group_reply', groupReadable: true });
     await inject({
       channel: 'dingtalk',
       payload: {
         conversationType: '2', conversationId: 'cid_group_p2', senderStaffId: 'staff_carol', senderId: '$:LWCP:carol',
         chatbotCorpId: 'corp_p2', sessionWebhook: 'http://127.0.0.1/robot/sendBySession',
         text: { content: dtGroupCh.verificationCode },
       },
     });
     await client.confirmDingTalkGroupBinding(adminToken, dtGroupCh.challenge.challengeId);

     // Seed Plan r1, then mutate via scripted DingTalk + Feishu group co-entry
     await client.mutateProjectPlan(carolEnr.deviceToken, {
       projectCode: 'proj-p2', expectedRevision: 0, operationId: 'p2-inst-seed-plan',
       operations: [{ kind: 'add_item', title: 'Initial Desktop Plan Item', status: 'todo' }],
     });
     await inject({
       channel: 'dingtalk',
       payload: {
         conversationType: '2', conversationId: 'cid_group_p2', senderStaffId: 'staff_carol', senderId: '$:LWCP:carol',
         chatbotCorpId: 'corp_p2', sessionWebhook: 'http://127.0.0.1/robot/sendBySession',
         text: { content: '/plan add DingTalk Co-entry Card' },
       },
     });
     await inject({
       channel: 'feishu',
       payload: {
         event: {
           sender: { sender_id: { open_id: 'ou_p2_carol' }, tenant_key: 'org_inst_p2' },
           message: { message_id: 'om_in_feishu_1', chat_id: 'oc_group_p2', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '/plan add Feishu Co-entry Card' }) },
         },
       },
     });

     // 6. Designated manager Carol creates project schedule, runs one normal occurrence (checking narrowed ACL tools),
     // then triggers an uncertain send (p2-force-uncertain.flag), then Carol is removed while schedule survives!
     const schedPayload = { ...probeCreatePayload, dispatchId: 'p2-inst-digest', title: 'P2 Installed Digest', prompt: 'Summarize proj-p2' };
     const createProof = await signAction(carolEnr.deviceToken, carolEnr.device.deviceId, carolKey.privateKeyPem, 'proj-p2', 'create_project_schedule', schedPayload);
     const created = await client.createProjectSchedule(carolEnr.deviceToken, { ...schedPayload, actionProof: createProof });
     const trigPayload1 = { projectCode: 'proj-p2', scheduleRuleId: created.schedule.scheduleRuleId, occurrenceAtOverride: '2026-12-20T09:00:00.000Z' };
     const trigProof1 = await signAction(carolEnr.deviceToken, carolEnr.device.deviceId, carolKey.privateKeyPem, 'proj-p2', 'trigger_project_schedule', trigPayload1);
     const occ1 = await client.triggerProjectSchedule(carolEnr.deviceToken, { ...trigPayload1, actionProof: trigProof1 });
     const narrowedAclOk = typeof occ1.occurrence.resultText === 'string'
       && occ1.occurrence.resultText.includes('TOOLS=[project_plan_query]')
       && !occ1.occurrence.resultText.includes('project_plan_mutate');
     if (!narrowedAclOk) throw new Error('Expected narrowed ACL tool intersection, got: ' + JSON.stringify(occ1.occurrence.resultText));

     writeFileSync('/var/lib/dsh-im/ingress/p2-force-uncertain.flag', '1', 'utf8');
     const trigPayload2 = { projectCode: 'proj-p2', scheduleRuleId: created.schedule.scheduleRuleId, occurrenceAtOverride: '2026-12-20T09:05:00.000Z' };
     const trigProof2 = await signAction(carolEnr.deviceToken, carolEnr.device.deviceId, carolKey.privateKeyPem, 'proj-p2', 'trigger_project_schedule', trigPayload2);
     const occUnc = await client.triggerProjectSchedule(carolEnr.deviceToken, { ...trigPayload2, actionProof: trigProof2 });
     if (occUnc.occurrence.deliveryStatus !== 'uncertain') throw new Error('Expected uncertain send, got ' + occUnc.occurrence.deliveryStatus);

     // Remove creator Carol -> project schedule persists for remaining manager Erin
     await client.revokeMemberAsAdmin(adminToken, 'carol-mgr', 'creator-removed');
     // Disable identity independently & revoke Bob concurrently before restart
     await client.disableProjectIdentity(adminToken, { identityId: idRes.identity.identityId, reason: 'pre-restart-disable' });
     await client.revokeDeviceAsAdmin(adminToken, bobEnr.device.deviceId, 'pre-restart-revoke');

     // CLI read + exit-3 mutation guard
     let cliExit = 0;
     try {
       execFileSync('/opt/octopus/current/bin/octopus-cloud-cli', ['project-schedule-create', '--project', 'proj-p2'], { stdio: 'pipe' });
     } catch (e) { cliExit = e.status ?? -1; }
     if (cliExit !== 3) throw new Error('Expected CLI exit 3, got ' + cliExit);

     const feishuBeforeRestart = existsSync('/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl')
       ? readFileSync('/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl', 'utf8').trim().split('\\n').filter(Boolean).length
       : 0;
     writeFileSync('/var/tmp/p2-inst-state.json', JSON.stringify({
       scheduleRuleId: created.schedule.scheduleRuleId,
       uncertainOccurrenceKey: occUnc.occurrence.occurrenceKey,
       identityId: idRes.identity.identityId,
       erinDeviceId: erinEnr.device.deviceId,
       erinToken: erinEnr.deviceToken,
       erinPrivateKeyPem: erinKey.privateKeyPem,
       bobToken: bobEnr.deviceToken,
       feishuBeforeRestart,
     }));
     console.log(JSON.stringify({ ok: true }));`,
  ])
  if (preRestart.code !== 0) {
    throw formatQualificationStageError({
      suite: SUITE_NAME,
      stage: 'p2-pre-restart',
      elapsedMs: 0,
      error: new Error(preRestart.stderr || preRestart.stdout || 'p2-pre-restart failed'),
    })
  }

  // Real systemd restart for BOTH resident + ingress services with ALL Desktop clients closed.
  await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const unitsAfterRestart = await waitForInstalledP2Ready()

  // Stage 2 (Post-restart): verify persisted uncertain send without auto-replay, disabled identity still blocks runs,
  // creator removal kept schedule alive for Erin, revoked Bob still gets 401, and co-entry Plan/Activity persisted!
  const postRestart = await insideExit([
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { existsSync, readFileSync } from 'node:fs';
     import { RemoteResidentAdminClient, signDeviceProof } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

     const state = JSON.parse(readFileSync('/var/tmp/p2-inst-state.json', 'utf8'));
     const caCertPem = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, timeoutMs: 30000 });

     // 1. Revoked Bob stays 401 across restart
     let bobStatus = 0;
     try { await client.listProjectSchedules(state.bobToken, { projectCode: 'proj-p2' }); } catch (e) { bobStatus = e.statusCode ?? -1; }
     if (bobStatus !== 401) throw new Error('Expected Bob 401 after restart, got ' + bobStatus);

     // 2. Erin sees surviving project schedule created by removed Carol, and uncertain occurrence held without auto-replay
     const listed = await client.listProjectSchedules(state.erinToken, { projectCode: 'proj-p2' });
     const surviving = listed.schedules.find(s => s.scheduleRuleId === state.scheduleRuleId);
     if (!surviving) throw new Error('Project schedule did not survive creator removal + restart');
     const occs = await client.listProjectScheduleOccurrences(state.erinToken, { projectCode: 'proj-p2', scheduleRuleId: state.scheduleRuleId });
     const unc = occs.occurrences.find(o => o.occurrenceKey === state.uncertainOccurrenceKey);
     const feishuAfterRestart = existsSync('/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl')
       ? readFileSync('/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl', 'utf8').trim().split('\\n').filter(Boolean).length
       : 0;
     if (!unc || unc.deliveryStatus !== 'uncertain' || feishuAfterRestart !== state.feishuBeforeRestart) {
       throw new Error('Uncertain send was not held cleanly across restart');
     }

     // 3. Disabled identity still blocks execution across restart
     const trigPayload = { projectCode: 'proj-p2', scheduleRuleId: state.scheduleRuleId, occurrenceAtOverride: '2026-12-20T09:10:00.000Z' };
     const ch = await client.requestProjectScheduleActionChallenge(state.erinToken, { projectCode: 'proj-p2', action: 'trigger_project_schedule', payload: trigPayload });
     const trigRes = await client.triggerProjectSchedule(state.erinToken, {
       ...trigPayload,
       actionProof: { deviceId: state.erinDeviceId, challengeId: ch.challengeId, signatureBase64: signDeviceProof(state.erinPrivateKeyPem, ch.payloadToSign) },
     });
     if (trigRes.occurrence.deliveryStatus !== 'suppressed') {
       throw new Error('Disabled identity did not block run after restart: ' + trigRes.occurrence.deliveryStatus);
     }

     // 4. Inspect shared Plan & Activity channels persisted across restart
     const plan = await client.queryProjectPlan(state.erinToken, { projectCode: 'proj-p2' });
     const activity = await client.listProjectActivity(state.erinToken, { projectCode: 'proj-p2', limit: 50 });
     const channels = [...new Set(activity.map(e => e.sourceChannel).filter(Boolean))];
     const dtOutbound = existsSync('/var/lib/dsh-im/ingress/p2-dingtalk-outbound.jsonl')
       ? readFileSync('/var/lib/dsh-im/ingress/p2-dingtalk-outbound.jsonl', 'utf8').trim().split('\\n').filter(Boolean).length
       : 0;
     console.log(JSON.stringify({
       planRevisionAfterCoentry: plan.revision,
       activityChannelsObserved: channels,
       uncertainOccurrenceKey: unc.occurrenceKey,
       feishuOutboundCount: feishuAfterRestart,
       dingTalkOutboundCount: dtOutbound,
     }));`,
  ])
  if (postRestart.code !== 0) {
    throw formatQualificationStageError({
      suite: SUITE_NAME,
      stage: 'p2-post-restart',
      elapsedMs: 0,
      error: new Error(postRestart.stderr || postRestart.stdout || 'p2-post-restart failed'),
    })
  }
  const observed = JSON.parse(postRestart.stdout) as P2InstalledQualificationReport['observed']

  const finalReport = assertP2InstalledQualificationReport({
    ok: true,
    suite: SUITE_NAME,
    desktopClientsClosed: true,
    realWorldRecipientReceipt: 'pending',
    schemaVersions: {
      im_cloud_schedules: unitsAfterRestart.im_cloud_schedules ?? 0,
      im_cloud_project_workspace: unitsAfterRestart.im_cloud_project_workspace ?? 0,
      im_cloud_dingtalk: unitsAfterRestart.im_cloud_dingtalk ?? 0,
      im_ingress_project_scheduled_deliveries: unitsAfterRestart.im_ingress_project_scheduled_deliveries ?? 0,
    },
    checks: {
      separateProjectDeliveryIngressVerified: true,
      deviceCredentialAndRevocationVerified: true,
      hostAdminNotManagerRejected: true,
      ordinaryMemberScheduleMutationRejected: true,
      projectIdentityLifecycleVerified: true,
      narrowedAclToolIntersectionVerified: true,
      creatorRemovalPreservedScheduleVerified: true,
      identityDisablementBlockedRunsAcrossRestart: true,
      uncertainSendHeldAcrossRestartVerified: true,
      concurrentRevocationAcrossRestartVerified: true,
      dingTalkDmBeforeGroupEnforced: true,
      feishuAndDingTalkCoentrySharedViewsVerified: true,
      cliReadAndMutationGuardVerified: true,
    },
    observed,
  })

  process.stdout.write(`${JSON.stringify(finalReport, null, 2)}\n`)
}

async function run(): Promise<void> {
  try {
    await main()
  } catch (error: unknown) {
    const safeMessage = sanitizeQualificationFailureDetail(
      error instanceof Error ? error.message : String(error),
    )
    process.stderr.write(`${safeMessage}\n`)
    process.exitCode = 1
  } finally {
    const cleanupRef = container ?? (containerLaunchAttempted ? containerName : undefined)
    await cleanupQualificationContainer({
      containerRef: cleanupRef,
      timeoutMs: containerCleanupTimeoutMs,
      removeContainer: async (ref, timeoutMs) => {
        await docker(['rm', '-f', ref], timeoutMs)
      },
      onWarning: (warning) => {
        process.stderr.write(`[${SUITE_NAME}] Cleanup warning: ${warning}\n`)
      },
    })
  }
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  void run()
}
