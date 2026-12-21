/**
 * Disposable clean-Linux ARM64/x64 systemd qualification harness for P2 Project Workspace:
 * - Zero host Node, zero host Python, zero host compilers, zero Desktop clients open
 *   (`desktopClientsClosed: true`), `--network none`, `--privileged`, `--cgroupns=private`.
 * - Installs the QA-signed Linux release tarball via `scripts/octopus-linux-install.mjs` and
 *   boots BOTH real installed systemd services (`dsh-im-a-resident.service` +
 *   `dsh-im-ingress.service`) with a keyless local LLM adapter and isolated synthetic Feishu +
 *   DingTalk channel fixtures (`imIngressExternalFixture`), launching CLI profiles via `dsh` only.
 * - Verifies on LIVE installed systemd units over `/run/dsh-im-routes/a/route.sock`,
 *   `/run/dsh-im/a/rpc.sock`, `/run/dsh-im-admin/a/control.sock`, and `https://127.0.0.1:8444`:
 *   1. Real SQLite domains: `im_cloud_deployment` >= v6, `im_cloud_schedules` >= v2,
 *      `im_cloud_project_workspace` >= v1, `im_cloud_dingtalk` >= v1,
 *      `im_ingress_deployment_routes` >= v3, `im_ingress_scheduled_deliveries` >= v1,
 *      `im_ingress_project_scheduled_deliveries` >= v1, plus cross-UID secret denial.
 *   2. Real SSH-verified first-admin enrollment, 4-step member enrollment, device revocation (`401`),
 *      host-admin ceilings & dedicated least-privilege project agent identity lifecycle
 *      (provision/rotate/renew/disable), undesignated host-admin rejection (`HOST_ADMIN_NOT_MANAGER`),
 *      and ordinary member rejection (`NOT_DESIGNATED_MANAGER`).
 *   3. Real ingress DM-before-group (`DM_VERIFICATION_REQUIRED`), Feishu + DingTalk bound-group
 *      co-entry mutating the SAME Plan, Assets (`/asset push` v1 + v2), confined packaged KB
 *      (`/kb <query>`), and Activity views, rejecting cross-project selectors in bound groups,
 *      and persisting fresh data across real `systemctl restart`.
 *   4. Real autonomous repeating timer firing WITHOUT manual trigger (`every_seconds: 60`,
 *      `:timer` occurrence key) across real `systemctl restart`, narrowed ACL tool intersection
 *      verified from LLM trace + persisted Session JSONL, isolated separate project delivery store
 *      (`u_im_ingress_project_scheduled_deliveries_attempts` vs 0 legacy rows), and ZERO
 *      duplicate fires/deliveries after a second real `systemctl restart`.
 *   5. Designated-manager Ed25519 `actionProof` edit/budget update, uncertain-send hold surviving
 *      real `systemctl restart` without auto-replay until explicit reconciliation, creator removal
 *      revoking creator's management & `memberId: null` DingTalk recipient rights while keeping
 *      creator-independent DingTalk schedules delivering to Bob, independent identity disablement
 *      blocking runs across restart, and installed `dsh --profile octopus-cloud-cli` reads +
 *      exit-3 `CLI_ROLE_RESTRICTED` guard.
 *   6. Explicitly leaves real-world recipient receipt `pending` (`realWorldRecipientReceipt: 'pending'`);
 *      never uses real credentials, live external endpoints, or production infrastructure.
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
  resolveQualificationStageExecTimeoutMs,
  runQualificationStage,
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
    im_cloud_deployment: z.number().int().min(6),
    im_cloud_schedules: z.number().int().min(2),
    im_cloud_project_workspace: z.number().int().min(1),
    im_cloud_dingtalk: z.number().int().min(1),
    im_ingress_deployment_routes: z.number().int().min(3),
    im_ingress_scheduled_deliveries: z.number().int().min(1),
    im_ingress_project_scheduled_deliveries: z.number().int().min(1),
  }).strict(),
  checks: z.object({
    crossUidSecretDenied: z.literal(true),
    separateProjectDeliveryIngressVerified: z.literal(true),
    deviceCredentialAndRevocationVerified: z.literal(true),
    hostAdminNotManagerRejected: z.literal(true),
    ordinaryMemberScheduleMutationRejected: z.literal(true),
    projectIdentityLifecycleVerified: z.literal(true),
    narrowedAclToolIntersectionVerified: z.literal(true),
    autonomousTimerFiredWithoutManualTrigger: z.literal(true),
    autonomousTimerZeroDuplicatesAcrossRestart: z.literal(true),
    managerScheduleEditVerified: z.literal(true),
    creatorRemovalPreservedScheduleVerified: z.literal(true),
    removedCreatorDingTalkNullMemberIdBlocked: z.literal(true),
    identityDisablementBlockedRunsAcrossRestart: z.literal(true),
    uncertainSendHeldAcrossRestartVerified: z.literal(true),
    concurrentRevocationAcrossRestartVerified: z.literal(true),
    dingTalkDmBeforeGroupEnforced: z.literal(true),
    feishuAndDingTalkCoentrySharedViewsVerified: z.literal(true),
    sharedKbAndAssetV2CoentryVerified: z.literal(true),
    freshDataPersistedAcrossRestartVerified: z.literal(true),
    cliReadAndMutationGuardVerified: z.literal(true),
  }).strict(),
  observed: z.object({
    planRevisionAfterCoentry: z.number().int().min(2),
    assetVersionsAfterCoentry: z.number().int().min(2),
    kbSearchMatchedV2: z.literal(true),
    activityChannelsObserved: z.array(z.enum(['desktop', 'feishu', 'dingtalk', 'project_schedule'])).min(3),
    autonomousTimerOccurrenceKey: z.string().regex(/:timer$/),
    autonomousTimerElapsedMs: z.number().int().positive(),
    autonomousTimerDeliveriesAfterSecondRestart: z.literal(1),
    projectDeliveryStoreRowCount: z.number().int().min(1),
    legacyDeliveryStoreRowCount: z.literal(0),
    uncertainOccurrenceKey: z.string().min(1),
    feishuOutboundCount: z.number().int().min(1),
    dingTalkOutboundCount: z.number().int().min(1),
  }).strict(),
}).strict()

/** Parsed report emitted by {@link qualify-p2-project-workspace-installed}. */
export type P2InstalledQualificationReport = z.infer<typeof p2InstalledReportSchema>

/**
 * Validate a parsed P2 installed Linux systemd qualification report, failing closed if any
 * security invariant, real autonomous timer check, restart persistence check, separate delivery
 * ingress, or explicit `realWorldRecipientReceipt: 'pending'` marker is missing or violated.
 *
 * @param raw - Parsed JSON object produced by the installed systemd P2 run.
 * @returns Strictly validated P2 installed qualification report.
 */
export function assertP2InstalledQualificationReport(raw: unknown): P2InstalledQualificationReport {
  const parsed = p2InstalledReportSchema.parse(raw)
  if (
    !parsed.observed.activityChannelsObserved.includes('feishu')
    || !parsed.observed.activityChannelsObserved.includes('dingtalk')
    || !parsed.observed.activityChannelsObserved.includes('project_schedule')
  ) {
    throw new Error(
      `P2 installed qualification must observe feishu, dingtalk, and project_schedule activity channels, got: ${parsed.observed.activityChannelsObserved.join(',')}`,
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

async function insideWithTimeout(timeoutMs: number, ...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], timeoutMs)
}

async function inside(...command: string[]): Promise<string> {
  return insideWithTimeout(DOCKER_CMD_TIMEOUT_MS, ...command)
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
  const dmOwners = {
    oc_dm_p2_alice: 'ou_inst_p2_alice',
    oc_dm_p2_bob: 'ou_inst_p2_bob',
    oc_dm_p2_carol: 'ou_inst_p2_carol',
  };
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
      const chatId = decodeURIComponent(membersMatch[1]);
      if (chatId in dmOwners) {
        return Response.json({
          code: 0, msg: 'ok',
          data: { has_more: false, member_total: 1, items: [{ member_id_type: 'open_id', member_id: dmOwners[chatId], tenant_key: expectedTenant }] },
        });
      }
      return Response.json({
        code: 0, msg: 'ok',
        data: {
          has_more: false,
          member_total: 2,
          items: [
            { member_id_type: 'open_id', member_id: 'ou_inst_p2_alice', tenant_key: expectedTenant },
            { member_id_type: 'open_id', member_id: 'ou_inst_p2_bob', tenant_key: expectedTenant },
          ],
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
      if (existsSync(failFlagPath)) {
        unlinkSync(failFlagPath);
        const abortErr = new Error('Simulated ambiguous timeout after TCP write');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      feishuSeq += 1;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const chatId = typeof body.receive_id === 'string' ? body.receive_id : '';
      let text = '';
      try {
        const parsed = typeof body.content === 'string' ? JSON.parse(body.content) : body.content;
        text = typeof parsed?.text === 'string' ? parsed.text : JSON.stringify(parsed);
      } catch {
        text = String(body.content ?? '');
      }
      const messageId = 'om_inst_p2_' + String(feishuSeq);
      appendFileSync(feishuLogPath, JSON.stringify({
        seq: feishuSeq, messageId, at: new Date().toISOString(), chatId, text, uuid: body.uuid ?? null,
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
              const topic = '/v1.0/im/bot/messages/get';
              const listener = dtListeners.get(topic);
              if (!listener) {
                socket.write(JSON.stringify({ ok: false, error: 'No DingTalk stream listener registered' }) + '\\n');
                return;
              }
              const ack = await listener({
                headers: { messageId: req.messageId || 'dt_stream_p2_' + Date.now(), topic },
                data: JSON.stringify(req.payload),
              });
              socket.write(JSON.stringify({ ok: true, result: ack }) + '\\n');
              return;
            }
            const eventType = req.eventType || 'im.message.receive_v1';
            const handler = feishuHandlers[eventType];
            if (!handler) {
              socket.write(JSON.stringify({ ok: false, error: 'No Feishu handler for ' + eventType }) + '\\n');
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
            const eventType = payload?.header?.event_type || 'im.message.receive_v1';
            const handler = feishuHandlers[eventType];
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
import { appendFileSync } from 'node:fs';
import { LlmAdapter, ToolCallId } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';

export const name = 'p2-installed-mock-llm';
export const inject = ['llm'];

const TRACE_PATH = '/var/lib/dsh-im/a/state/p2-llm-trace.jsonl';

class InstalledP2MockAdapter extends LlmAdapter {
  async *stream(config) {
    const toolNames = (config.tools ?? []).map(t => t.name).sort();
    const userText = config.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n');
    const turn = config.messages.filter(m => m.role === 'assistant').length;

    appendFileSync(TRACE_PATH, JSON.stringify({
      turn,
      toolNames,
      isAutoTimer: userText.includes('P2-INST-AUTO-TIMER'),
      isUncertain: userText.includes('P2-INST-UNCERTAIN'),
      isCreatorIndep: userText.includes('P2-INST-CREATOR-INDEP'),
      userPreview: userText.slice(0, 200),
    }) + '\\n', 'utf8');

    if (turn === 0 && toolNames.includes('project_plan_query') && userText.includes('P2-INST-AUTO-TIMER')) {
      const callId = ToolCallId('call_p2_inst_plan_query_1');
      const args = JSON.stringify({});
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'project_plan_query', argumentsDelta: args };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'project_plan_query', arguments: args } };
      yield { type: 'usage', usage: { inputTokens: 110, outputTokens: 30, totalTokens: 140 } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }

    let reply = 'P2_INST_DEFAULT_REPLY';
    if (userText.includes('P2-INST-AUTO-TIMER')) {
      reply = 'P2_INST_AUTO_TIMER_DIGEST: autonomous timer completed under project agent identity.';
    } else if (userText.includes('P2-INST-UNCERTAIN')) {
      reply = 'P2_INST_UNCERTAIN_DIGEST: uncertain delivery test payload.';
    } else if (userText.includes('P2-INST-CREATOR-INDEP')) {
      reply = 'P2_INST_CREATOR_INDEP_DIGEST: creator-independent schedule survived creator removal.';
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'usage', usage: { inputTokens: 90, outputTokens: 35, totalTokens: 125 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new InstalledP2MockAdapter());
}
`

async function waitForInstalledReady(timeoutMs: number): Promise<{
  readonly status: number
  readonly manifestVersions: readonly number[]
  readonly units: Record<string, number>
  readonly ingressUnits: Record<string, number>
}> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await insideExit([
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import https from 'node:https';
       import { existsSync, readFileSync } from 'node:fs';
       import { DatabaseSync } from 'node:sqlite';
       if (!existsSync('/var/lib/dsh-im/ingress/p2-inject-event.sock') || !existsSync('/run/dsh-im-routes/a/route.sock')) process.exit(2);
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
       const idb = new DatabaseSync('/var/lib/dsh-im/ingress/ingress.sqlite', { readOnly: true });
       const irows = idb.prepare('SELECT name, version FROM units').all();
       idb.close();
       const ingressUnits = Object.fromEntries(irows.map(r => [r.name, r.version]));
       console.log(JSON.stringify({
         status: caps.status,
         manifestVersions: caps.body?.capabilities?.manifestVersions ?? [],
         units,
         ingressUnits,
       }));`,
    ])
    if (res.code === 0 && res.stdout.length > 0) {
      const parsed = JSON.parse(res.stdout) as {
        readonly status: number
        readonly manifestVersions: readonly number[]
        readonly units: Record<string, number>
        readonly ingressUnits: Record<string, number>
      }
      if (
        parsed.status === 200
        && (parsed.units.im_cloud_deployment ?? 0) >= 6
        && (parsed.units.im_cloud_schedules ?? 0) >= 2
        && (parsed.units.im_cloud_project_workspace ?? 0) >= 1
        && (parsed.units.im_cloud_dingtalk ?? 0) >= 1
        && (parsed.ingressUnits.im_ingress_deployment_routes ?? 0) >= 3
        && (parsed.ingressUnits.im_ingress_scheduled_deliveries ?? 0) >= 1
        && (parsed.ingressUnits.im_ingress_project_scheduled_deliveries ?? 0) >= 1
      ) {
        return parsed
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 300))
  }
  const resLog = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '60', '--no-pager'])
  const ingLog = await insideExit(['journalctl', '-u', 'dsh-im-ingress.service', '-n', '60', '--no-pager'])
  throw new Error(
    `Installed P2 systemd services did not reach ready state.\nRESIDENT:\n${resLog.stdout}\nINGRESS:\n${ingLog.stdout}`,
  )
}

function parseCliArgs(argv: readonly string[]): {
  readonly dockerContext: string
  readonly image: string
  readonly tarballPath: string
} {
  let dockerContext = 'desktop-linux'
  let image = 'dsh-im-linux-qualification-pinned:latest'
  let tarballArg: string | undefined
  const positional: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--bundle' && argv[i + 1] !== undefined) {
      tarballArg = argv[i + 1]
      i += 1
      continue
    }
    if (arg === '--docker-context' && argv[i + 1] !== undefined) {
      dockerContext = argv[i + 1] ?? dockerContext
      i += 1
      continue
    }
    if (arg === '--docker-image' && argv[i + 1] !== undefined) {
      image = argv[i + 1] ?? image
      i += 1
      continue
    }
    positional.push(arg)
  }
  if (positional[0] !== undefined) dockerContext = positional[0]
  if (positional[1] !== undefined) image = positional[1]
  if (positional[2] !== undefined && tarballArg === undefined) tarballArg = positional[2]
  const tarballPath = resolve(
    tarballArg ?? `${repo}/dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz`,
  )
  return {
    dockerContext: z.string().min(1).parse(dockerContext),
    image: z.string().min(1).parse(image),
    tarballPath,
  }
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2))
  context = cli.dockerContext
  const adminClientTimeoutMs = resolveAdminClientTimeoutMs(cli.tarballPath, DOCKER_CMD_TIMEOUT_MS)
  containerCleanupTimeoutMs = resolveContainerCleanupTimeoutMs(cli.tarballPath, adminClientTimeoutMs)
  const stageExecTimeoutMs = resolveQualificationStageExecTimeoutMs(
    cli.tarballPath,
    Math.max(DOCKER_CMD_TIMEOUT_MS, 240_000),
    DOCKER_INSTALL_TIMEOUT_MS,
  )

  containerLaunchAttempted = true
  container = await runQualificationStage(SUITE_NAME, 'launch_disposable_container', () => docker([
    'run', '-d', '--name', containerName,
    '--network', 'none',
    '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755',
    '--tmpfs', '/run/lock',
    '--tmpfs', '/tmp',
    cli.image,
  ], DOCKER_CMD_TIMEOUT_MS))

  for (let i = 0; i < 60; i += 1) {
    const st = await insideExit(['systemctl', 'is-system-running'])
    if (st.stdout === 'running' || st.stdout === 'degraded') break
    await new Promise(resolveWait => setTimeout(resolveWait, 300))
  }

  // Delete pre-installed system Node, Python, and compilers to prove zero host dependencies.
  await inside('bash', '-lc', 'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node /usr/bin/python3 /usr/local/bin/python3')
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
  await docker(['cp', cli.tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])

  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/p2-ingress-provider.mjs\n${P2_INGRESS_FIXTURE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/p2-mock-llm.mjs\n${P2_MOCK_LLM_PLUGIN}\nEOF`)
  await inside('chmod', '0644', '/opt/qualification/p2-ingress-provider.mjs', '/opt/qualification/p2-mock-llm.mjs')

  const residentPatch = JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
    { insert: [{ id: 'p2-installed-mock-llm', name: '/opt/qualification/p2-mock-llm.mjs' }] },
  ], null, 2)
  const ingressPatch = JSON.stringify([
    { id: 'im-ingress', inject: ['storage', 'imIngressExternalFixture'] },
    { insert: [{ id: 'p2-installed-ingress-fixture', name: '/opt/qualification/p2-ingress-provider.mjs' }] },
  ], null, 2)
  const ingressEnv = [
    'FEISHU_APP_ID="cli_inst_p2"',
    'FEISHU_APP_SECRET="SYNTHETIC_INST_P2_FEISHU_SECRET"',
    'FEISHU_BOT_OPEN_ID="ou_inst_bot_p2"',
    'DSH_IM_DINGTALK_CLIENT_ID="ding_inst_p2"',
    'DSH_IM_DINGTALK_CLIENT_SECRET="SYNTHETIC_INST_P2_DT_SECRET"',
    'DSH_IM_DINGTALK_CORP_ID="corp_inst_p2"',
    'DSH_IM_DINGTALK_ALLOW_GROUP_CHAT="true"',
    'DSH_IM_DINGTALK_PROACTIVE_ENABLED="true"',
    'DSH_IM_DINGTALK_ROBOT_CODE="robot_inst_p2"',
    'DSH_IM_DINGTALK_TARGET_TENANT_ID="tenant-a"',
    'DSH_IM_TENANT_A_ROUTE_IPC_SOCKET="/run/dsh-im-routes/a/route.sock"',
    'DSH_IM_OPERATOR_BINDINGS="[]"',
  ].join('\n') + '\n'

  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.patch.yml\n${ingressPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.env\n${ingressEnv}\nEOF`)
  await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml', '/etc/dsh-im/ingress.patch.yml')
  await inside('chmod', '0600', '/etc/dsh-im/ingress.env')

  // 1. Fresh install on clean Linux via real scripts/octopus-linux-install.mjs.
  await runQualificationStage(SUITE_NAME, 'unpack_and_install_bundle', async () => {
    await insideWithTimeout(
      DOCKER_INSTALL_TIMEOUT_MS,
      'bash', '-lc', 'mkdir -p /var/tmp/unpack-p2 && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-p2',
    )
    const freshInstall = JSON.parse(await insideWithTimeout(
      DOCKER_INSTALL_TIMEOUT_MS,
      '/var/tmp/unpack-p2/release/bin/node',
      '/var/tmp/unpack-p2/release/scripts/octopus-linux-install.mjs',
      '--release-dir', '/var/tmp/unpack-p2/release',
      '--org-name', 'Octopus P2 Systemd QA',
      '--first-admin-member', 'admin-p2',
      '--first-admin-principal', 'admin-p2@host',
      '--authorized-projects', 'proj-inst-p2',
      '--credential-refs', 'cred-deepseek-prod',
    )) as { readonly ok: boolean }
    if (!freshInstall.ok) throw new Error('P2 fresh Linux install returned ok=false')
  })

  await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const tenantReadSecret = await insideExit(['su', '-s', '/bin/sh', 'dsh-im-a', '-c', 'cat /etc/dsh-im/ingress.env'])
  const crossUidSecretDenied = tenantReadSecret.code !== 0
  if (!crossUidSecretDenied) {
    throw new Error('Cross-UID violation: dsh-im-a was able to read /etc/dsh-im/ingress.env')
  }

  const initialReady = await waitForInstalledReady(45_000)

  // 2. Stage 1: Enroll admin + 3 members, verify device revocation, publish v6 employee,
  //    enforce DM-before-group + Feishu/DingTalk co-entry (Plan, Assets v1+v2, confined KB, Activity),
  //    verify invalid controls, provision/rotate/renew identity, and create the 60s autonomous timer schedule!
  const stage1Script = `
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AdminControlIpcClient,
  PRIVATE_PILOT_TOOLS,
  PROJECT_PLAN_QUERY_TOOL,
  RemoteResidentAdminClient,
  deriveCloudReleaseFromLocalAuthoring,
  dingTalkPersonKey,
  generateDeviceKeyPair,
  personKey,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const FEISHU_APP = 'cli_inst_p2';
const FEISHU_TENANT = 'org_inst_p2';
const DT_CLIENT = 'ding_inst_p2';
const DT_CORP = 'corp_inst_p2';
const PROJECT = 'proj-inst-p2';
const INJECT_SOCK = '/var/lib/dsh-im/ingress/p2-inject-event.sock';
const FEISHU_LOG = '/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl';
const DT_LOG = '/var/lib/dsh-im/ingress/p2-dingtalk-outbound.jsonl';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_p2_alice' };
const BOB = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_p2_bob' };
const CAROL = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_p2_carol' };

function injectEvent(msg) {
  return new Promise((res, rej) => {
    const sock = createConnection(INJECT_SOCK);
    let buf = '';
    sock.on('connect', () => { sock.write(JSON.stringify(msg) + '\\n'); });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        sock.end();
        const parsed = JSON.parse(line);
        if (!parsed.ok) rej(new Error('Inject failed: ' + parsed.error));
        else res(parsed.result);
      }
    });
    sock.on('error', rej);
  });
}

async function readJsonl(path) {
  try {
    const txt = await readFile(path, 'utf8');
    return txt.trim().split('\\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}

async function waitFor(fn, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for ' + label);
}

const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const certSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const client = new RemoteResidentAdminClient({
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem,
  serverCertSha256: certSha256,
  timeoutMs: ${adminClientTimeoutMs},
});
const control = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 15_000);

// 1. SSH-verified first admin enrollment
const adminKp = generateDeviceKeyPair();
const beginAdmin = await client.beginFirstAdminEnrollment({
  memberId: 'admin-p2', deviceLabel: 'P2 Host Admin', publicKeyPem: adminKp.publicKeyPem,
});
await control.verifySshChallenge({
  tenantId: 'tenant-a', challengeId: beginAdmin.challengeId, nonce: beginAdmin.nonce,
  memberId: 'admin-p2', deviceId: beginAdmin.deviceId, publicKeyFingerprint: adminKp.publicKeyFingerprint,
  verifiedSshPrincipal: 'admin-p2@host', sshKeyKind: 'admin_personal',
});
const adminDone = await client.completeFirstAdminEnrollment({
  enrollmentId: beginAdmin.enrollmentId, challengeId: beginAdmin.challengeId,
  signatureBase64: signDeviceProof(adminKp.privateKeyPem, beginAdmin.proofChallenge),
});
const adminSessionToken = adminDone.adminSession.sessionToken;

let evSeq = 0;
const makeFeishuMsg = (chatId, chatType, senderOpenId, text) => {
  evSeq += 1;
  const now = String(Date.now());
  return {
    channel: 'feishu',
    eventType: 'im.message.receive_v1',
    payload: {
      event_id: 'ev_inst_p2_' + evSeq,
      create_time: now,
      app_id: FEISHU_APP,
      tenant_key: FEISHU_TENANT,
      sender: { sender_id: { open_id: senderOpenId }, sender_type: 'user', tenant_key: FEISHU_TENANT },
      message: {
        message_id: 'om_in_p2_' + evSeq,
        chat_id: chatId,
        chat_type: chatType,
        message_type: 'text',
        create_time: now,
        content: JSON.stringify({ text }),
        ...(chatType === 'group' ? { mentions: [{ key: '@_user_1', id: { open_id: 'ou_inst_bot_p2' }, name: 'Bot' }] } : {}),
      },
    },
  };
};

const makeDtMsg = ({ conversationId, conversationType, senderId, senderStaffId, text, botMentioned }) => {
  evSeq += 1;
  const now = Date.now();
  return {
    channel: 'dingtalk',
    messageId: 'dt_stream_p2_' + evSeq,
    payload: {
      msgId: 'dt_msg_p2_' + evSeq,
      msgtype: 'text',
      text: { content: text },
      robotCode: DT_CLIENT,
      senderId,
      senderStaffId,
      senderCorpId: DT_CORP,
      conversationId,
      conversationType,
      chatbotUserId: '$:LWCP:dt_bot_p2',
      isInAtList: Boolean(botMentioned),
      atUsers: botMentioned ? [{ dingtalkId: '$:LWCP:dt_bot_p2', staffId: 'bot_staff_p2' }] : [],
      createAt: now,
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=inst_p2_' + evSeq,
      sessionWebhookExpiredTime: now + 120_000,
    },
  };
};

const enrollMember = async (memberId, displayName, person, dmChatId) => {
  const inv = await client.createInvitation(adminSessionToken, {
    intendedMemberId: memberId, intendedDisplayName: displayName, authorizedProjects: [PROJECT], intendedFeishuPerson: person,
  });
  const kp = generateDeviceKeyPair();
  const cl = await client.claimInvitation({ inviteCode: inv.inviteCode, deviceLabel: memberId + '-qa', publicKeyPem: kp.publicKeyPem });
  await client.confirmMemberEnrollment(adminSessionToken, { enrollmentId: cl.enrollmentId, verificationCode: cl.verificationCode });
  const dn = await client.completeMemberEnrollment({ enrollmentId: cl.enrollmentId, signatureBase64: signDeviceProof(kp.privateKeyPem, cl.proofChallenge) });
  const pBegin = await client.beginParticipantVerification(adminSessionToken, { appId: FEISHU_APP, projectCode: PROJECT, label: displayName, memberId });
  await injectEvent(makeFeishuMsg(dmChatId, 'p2p', person.value, pBegin.code));
  await waitFor(async () => {
    const st = await client.getParticipantVerificationStatus(adminSessionToken, pBegin.challenge.challengeId);
    return st.challenge.status === 'captured' ? st.challenge : null;
  }, 'Feishu DM verification ' + memberId);
  await client.confirmParticipantGrant(adminSessionToken, { challengeId: pBegin.challenge.challengeId });
  return { token: dn.deviceToken, deviceId: dn.device.deviceId, privateKeyPem: kp.privateKeyPem };
};

const alice = await enrollMember('alice-p2', 'Alice Manager', ALICE, 'oc_dm_p2_alice');
const bob = await enrollMember('bob-p2', 'Bob Member', BOB, 'oc_dm_p2_bob');
const carol = await enrollMember('carol-p2', 'Carol Revoked', CAROL, 'oc_dm_p2_carol');

// Revoke Carol's device and verify 401 fail-closed!
await client.revokeDeviceAsAdmin(adminSessionToken, carol.deviceId, 'P2 device revocation check');
let deviceCredentialAndRevocationVerified = false;
try {
  await client.queryProjectPlan(carol.token, { projectCode: PROJECT });
} catch (err) {
  if (err && (err.statusCode === 401 || err.statusCode === 403)) {
    deviceCredentialAndRevocationVerified = true;
  }
}
if (!deviceCredentialAndRevocationVerified) {
  throw new Error('Revoked Carol device was not rejected on queryProjectPlan');
}

// Designate Alice (NOT admin-p2 and NOT bob-p2) as project manager
await client.setProjectManager(adminSessionToken, { projectCode: PROJECT, memberId: 'alice-p2', status: 'active' });

// 2. Publish & activate real v6 employee revision with ingress enabled!
const workDir = await mkdtemp(join(tmpdir(), 'inst-p2-ws-'));
await writeFile(join(workDir, 'guidelines.md'), '# Installed P2 Guidelines\\nBasin milestone target.\\n', 'utf8');
const caps = (await client.probeCapabilities()).capabilities;
const route = caps.availableModelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-flash' };
const derived = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'employee',
    profile: {
      id: 'emp-inst-p2',
      name: 'Installed P2 Assistant',
      responsibility: 'Project workspace assistant',
      instructions: 'Assist proj-inst-p2.',
      defaultModel: route,
      capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
      revision: 1,
    },
  },
  tenantId: 'tenant-a',
  projectCode: PROJECT,
  workspaceDir: workDir,
  selectedRelativePaths: ['guidelines.md'],
  groupReadablePaths: ['guidelines.md'],
  guidelinesFile: 'guidelines.md',
  defaultModelRoute: route,
  defaultModelCredentialRef: 'cred-deepseek-prod',
  desiredAudience: {
    dmMode: 'verified_grant_only',
    groupReadable: true,
    groupDeliveryPolicy: 'approved_snapshot_to_group',
    readers: [ALICE, BOB],
    approvers: [ALICE],
  },
  projectGrants: {
    private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: true },
    group: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: true },
  },
  inventory: caps,
});
const sub = await client.submitPublicationRequest(alice.token, {
  submissionRequestId: 'inst-p2-emp-1',
  manifest: derived.manifest,
  files: derived.files,
  audienceScope: 'project_members',
  includeProjectDetails: true,
});
await client.decidePublicationRequest(adminSessionToken, {
  requestId: sub.request.requestId,
  decision: 'approve',
  expectedCandidateRevisionId: sub.request.candidateRevisionId,
  expectedManifestDigest: sub.request.manifestDigest,
  expectedAudienceDigest: sub.request.requestedAudienceDigest,
  expectedAudienceScope: 'project_members',
  autoActivate: true,
  enableIngress: true,
  includeProjectDetails: true,
});

// 3. Bind Feishu group + enforce DingTalk DM-before-group + bind DingTalk group
const feishuGrpBegin = await client.beginGroupBinding(adminSessionToken, {
  appId: FEISHU_APP,
  projectCode: PROJECT,
  targetRevisionId: sub.request.candidateRevisionId,
  authorizedSender: ALICE,
});
await injectEvent(makeFeishuMsg('oc_grp_inst_p2', 'group', ALICE.value, '@_user_1 ' + feishuGrpBegin.code));
await waitFor(async () => {
  const st = await client.getGroupBindingStatus(adminSessionToken, feishuGrpBegin.challenge.challengeId);
  return st.status === 'captured' ? st : null;
}, 'Feishu group challenge capture');
await client.confirmGroupBinding(adminSessionToken, {
  challengeId: feishuGrpBegin.challenge.challengeId,
  botOpenId: 'ou_inst_bot_p2',
  recipientPolicy: 'group_reply',
  groupReadable: true,
  approvers: [ALICE],
});

await client.configureDingTalkRoute(adminSessionToken, {
  clientId: DT_CLIENT, corpId: DT_CORP, enabled: true,
  allowGroupOriginalReply: true, proactiveDeliveryQualified: true, robotCode: 'robot_inst_p2',
});

// Negative control: DingTalk group binding BEFORE 1:1 DM verification MUST fail closed (DM_VERIFICATION_REQUIRED)!
let dingTalkDmBeforeGroupEnforced = false;
try {
  await client.beginDingTalkGroupBinding(adminSessionToken, {
    projectCode: PROJECT, recipientPolicy: 'group_reply', groupReadable: true,
  });
} catch (err) {
  if (err && (err.code === 'DM_VERIFICATION_REQUIRED' || String(err.message).includes('DM_VERIFICATION_REQUIRED') || err.statusCode === 409)) {
    dingTalkDmBeforeGroupEnforced = true;
  }
}
if (!dingTalkDmBeforeGroupEnforced) {
  throw new Error('DingTalk group binding succeeded before DM verification');
}

// Verify DingTalk 1:1 DM for Alice AND Bob
const verifyDtDm = async (memberId, label, senderId, senderStaffId, dmConvId) => {
  const ch = await client.beginDingTalkParticipant(adminSessionToken, { projectCode: PROJECT, label, memberId });
  await injectEvent(makeDtMsg({
    conversationId: dmConvId, conversationType: '1', senderId, senderStaffId, text: ch.verificationCode, botMentioned: false,
  }));
  await waitFor(async () => {
    const st = await client.getDingTalkParticipantStatus(adminSessionToken, ch.challenge.challengeId);
    return st.challenge.status === 'captured' ? st.challenge : null;
  }, 'DingTalk DM capture ' + memberId);
  return client.confirmDingTalkParticipant(adminSessionToken, ch.challenge.challengeId);
};
const aliceDt = await verifyDtDm('alice-p2', 'Alice DingTalk', '$:LWCP:inst_p2_alice', 'staff_p2_alice', 'cid_dm_p2_alice');
const bobDt = await verifyDtDm('bob-p2', 'Bob DingTalk', '$:LWCP:inst_p2_bob', 'staff_p2_bob', 'cid_dm_p2_bob');

// Now bind DingTalk group cleanly!
const dtGrpBegin = await client.beginDingTalkGroupBinding(adminSessionToken, {
  projectCode: PROJECT, recipientPolicy: 'group_reply', groupReadable: true,
});
await injectEvent(makeDtMsg({
  conversationId: 'cid_grp_inst_p2', conversationType: '2',
  senderId: '$:LWCP:inst_p2_alice', senderStaffId: 'staff_p2_alice',
  text: dtGrpBegin.verificationCode, botMentioned: true,
}));
await waitFor(async () => {
  const st = await client.getDingTalkGroupBindingStatus(adminSessionToken, dtGrpBegin.challenge.challengeId);
  return st.challenge.status === 'captured' ? st.challenge : null;
}, 'DingTalk group challenge capture');
await client.confirmDingTalkGroupBinding(adminSessionToken, dtGrpBegin.challenge.challengeId);

// 4. Real Ingress Feishu + DingTalk co-entry: Plan, Assets v1 -> v2, REAL confined packaged KB, and Activity!
await injectEvent(makeFeishuMsg('oc_grp_inst_p2', 'group', ALICE.value, '@_user_1 新增计划：安装态湿地巡查 | 状态：进行中'));
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.chatId === 'oc_grp_inst_p2' && e.text.includes('安装态湿地巡查')), 'Feishu group plan_add reply');

const planAfterFeishu = await client.queryProjectPlan(alice.token, { projectCode: PROJECT });
if (planAfterFeishu.items.length !== 1) throw new Error('Expected 1 plan item after Feishu add');
const planItemId = planAfterFeishu.items[0].itemId;

await injectEvent(makeDtMsg({
  conversationId: 'cid_grp_inst_p2', conversationType: '2',
  senderId: '$:LWCP:inst_p2_alice', senderStaffId: 'staff_p2_alice',
  text: '完成计划：' + planItemId, botMentioned: true,
}));
await waitFor(async () => (await readJsonl(DT_LOG)).find(e => e.kind === 'session_webhook' && JSON.stringify(e.body).includes('done')), 'DingTalk group plan_update reply');

// Cross-project selector in bound Feishu group MUST NOT mutate or succeed!
const feishuCountBeforeCross = (await readJsonl(FEISHU_LOG)).length;
await injectEvent(makeFeishuMsg('oc_grp_inst_p2', 'group', ALICE.value, '@_user_1 [project:proj-other] /plan'));
await new Promise(r => setTimeout(r, 1200));
const crossLeaked = (await readJsonl(FEISHU_LOG)).slice(feishuCountBeforeCross).some(e => e.text.includes('proj-other') && e.text.includes('项目计划'));
if (crossLeaked) throw new Error('Cross-project selector leaked plan data in bound group');

// Push v1 asset from Feishu group -> list & KB search from DingTalk group -> push v2 from DingTalk -> KB search v2 from Feishu!
await injectEvent(makeFeishuMsg(
  'oc_grp_inst_p2', 'group', ALICE.value,
  '@_user_1 /asset push notes/inst-shared.md | # Installed Shared v1\\nStationP2Alpha hydrology reading 77.',
));
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.chatId === 'oc_grp_inst_p2' && e.text.includes('notes/inst-shared.md') && e.text.includes('(v1')), 'Feishu group asset push v1');

await injectEvent(makeDtMsg({
  conversationId: 'cid_grp_inst_p2', conversationType: '2',
  senderId: '$:LWCP:inst_p2_alice', senderStaffId: 'staff_p2_alice',
  text: '/assets', botMentioned: true,
}));
await waitFor(async () => (await readJsonl(DT_LOG)).find(e => e.kind === 'session_webhook' && JSON.stringify(e.body).includes('notes/inst-shared.md')), 'DingTalk group /assets listing v1');

await injectEvent(makeDtMsg({
  conversationId: 'cid_grp_inst_p2', conversationType: '2',
  senderId: '$:LWCP:inst_p2_alice', senderStaffId: 'staff_p2_alice',
  text: '/kb StationP2Alpha', botMentioned: true,
}));
await waitFor(async () => (await readJsonl(DT_LOG)).find(e => e.kind === 'session_webhook' && JSON.stringify(e.body).includes('StationP2Alpha')), 'DingTalk group /kb v1');

await injectEvent(makeDtMsg({
  conversationId: 'cid_grp_inst_p2', conversationType: '2',
  senderId: '$:LWCP:inst_p2_alice', senderStaffId: 'staff_p2_alice',
  text: '/asset push notes/inst-shared.md | # Installed Shared v2\\nStationP2Beta revised reading 88.',
  botMentioned: true,
}));
await waitFor(async () => (await readJsonl(DT_LOG)).find(e => e.kind === 'session_webhook' && JSON.stringify(e.body).includes('notes/inst-shared.md') && JSON.stringify(e.body).includes('(v2')), 'DingTalk group asset push v2');

await injectEvent(makeFeishuMsg('oc_grp_inst_p2', 'group', ALICE.value, '@_user_1 /kb StationP2Beta'));
const feishuKbV2Entry = await waitFor(
  async () => (await readJsonl(FEISHU_LOG)).find(e => e.chatId === 'oc_grp_inst_p2' && e.text.includes('StationP2Beta')),
  'Feishu group /kb v2',
);

const planAfterCoentry = await client.queryProjectPlan(bob.token, { projectCode: PROJECT });
const assetsAfterCoentry = await client.listProjectAssets(bob.token, { projectCode: PROJECT });
const sharedAsset = assetsAfterCoentry.find(a => a.relativePath === 'notes/inst-shared.md');
if (planAfterCoentry.items[0]?.status !== 'done' || !sharedAsset || sharedAsset.versions.length !== 2) {
  throw new Error('Unified co-entry state mismatch across Desktop/Feishu/DingTalk');
}

// 5. Host admin ceilings + dedicated least-privilege project agent identity lifecycle (provision/rotate/renew)
await client.setTenantScheduleCeilings(adminSessionToken, {
  projectSchedulingEnabled: true,
  minIntervalSeconds: 60,
  maxActiveSchedulesPerProject: 5,
  maxActiveSchedulesPerTenant: 25,
  maxStepsPerRun: 6,
  maxRetriesPerOccurrence: 1,
  maxConsecutiveFailures: 3,
  maxTokensPerRun: 4000,
  maxTokensPerScheduleTotal: 50_000,
  maxTokensPerProjectDaily: 200_000,
  allowedChannels: ['feishu', 'dingtalk'],
});
const prov = await client.provisionProjectIdentity(adminSessionToken, {
  projectCode: PROJECT,
  displayName: 'Installed P2 Project Agent',
  allowedTools: [PROJECT_PLAN_QUERY_TOOL],
  allowedChannels: ['feishu', 'dingtalk'],
  allowedTargetIds: ['emp-inst-p2'],
  delegationTtlMs: 7 * 24 * 3600 * 1000,
});
const rotated = await client.rotateProjectIdentity(adminSessionToken, { identityId: prov.identity.identityId, reason: 'QA key rotation' });
const renewed = await client.renewProjectIdentity(adminSessionToken, { identityId: prov.identity.identityId, delegationTtlMs: 14 * 24 * 3600 * 1000 });
const bobSchedView = await client.listProjectSchedules(bob.token, { projectCode: PROJECT });
const projectIdentityLifecycleVerified = prov.identity.acl.hostAdmin === false
  && rotated.identity.rotationGeneration === 2
  && Date.parse(renewed.identity.delegationExpiresAt) > Date.parse(prov.identity.delegationExpiresAt)
  && bobSchedView.identity?.identityId === prov.identity.identityId;
if (!projectIdentityLifecycleVerified) {
  throw new Error('Project identity lifecycle verification failed');
}

// Invalid controls: undesignated host admin -> HOST_ADMIN_NOT_MANAGER; ordinary member Bob -> NOT_DESIGNATED_MANAGER
const signAction = async (actorToken, actorDeviceId, actorPrivateKeyPem, action, payload) => {
  const ch = await client.requestProjectScheduleActionChallenge(actorToken, { projectCode: PROJECT, action, payload });
  return { challengeId: ch.challengeId, deviceId: actorDeviceId, signatureBase64: signDeviceProof(actorPrivateKeyPem, ch.payloadToSign) };
};

let hostAdminNotManagerRejected = false;
try {
  await client.requestProjectScheduleActionChallenge(adminDone.deviceToken, {
    projectCode: PROJECT, action: 'create_project_schedule', payload: { dispatchId: 'admin-denied' },
  });
} catch (err) {
  if (err && (err.code === 'HOST_ADMIN_NOT_MANAGER' || String(err.message).includes('HOST_ADMIN_NOT_MANAGER') || err.statusCode === 403)) {
    hostAdminNotManagerRejected = true;
  }
}
if (!hostAdminNotManagerRejected) throw new Error('Undesignated host admin was NOT rejected on manager schedule challenge');

let ordinaryMemberScheduleMutationRejected = false;
try {
  await client.requestProjectScheduleActionChallenge(bob.token, {
    projectCode: PROJECT, action: 'create_project_schedule', payload: { dispatchId: 'bob-denied' },
  });
} catch (err) {
  if (err && (err.code === 'NOT_DESIGNATED_MANAGER' || String(err.message).includes('NOT_DESIGNATED_MANAGER') || err.statusCode === 403)) {
    ordinaryMemberScheduleMutationRejected = true;
  }
}
if (!ordinaryMemberScheduleMutationRejected) throw new Error('Ordinary member Bob was NOT rejected on manager schedule challenge');

// 6. Create real autonomous 60s repeating schedule (NO manual trigger! Will fire AFTER real systemctl restart!)
const autoPayload = {
  projectCode: PROJECT,
  dispatchId: 'p2-inst-auto-timer',
  targetId: 'emp-inst-p2',
  title: 'P2 Autonomous Timer Digest',
  prompt: 'P2-INST-AUTO-TIMER: query plan and summarize.',
  timing: { kind: 'every', every_seconds: 60 },
  clientTimeZone: 'UTC',
  recipient: {
    channel: 'feishu',
    appId: FEISHU_APP,
    enterpriseId: FEISHU_TENANT,
    personKey: personKey(BOB),
    memberId: 'bob-p2',
    destinationChatId: 'oc_dm_p2_bob',
    destinationType: 'p2p',
  },
  stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
  budget: {
    maxStepsPerRun: 4,
    maxRetriesPerOccurrence: 1,
    maxConsecutiveFailures: 2,
    maxTokensPerRun: 2000,
    maxTokensPerScheduleTotal: 10_000,
  },
};
const autoProof = await signAction(alice.token, alice.deviceId, alice.privateKeyPem, 'create_project_schedule', autoPayload);
const autoSched = await client.createProjectSchedule(undefined, { ...autoPayload, actionProof: autoProof });
const autoCreatedAtMs = Date.now();

await writeFile('/var/tmp/p2-stage1.json', JSON.stringify({
  certSha256,
  adminSessionToken,
  adminDeviceToken: adminDone.deviceToken,
  alice,
  bob,
  aliceDtGrantId: aliceDt.grant.grantId,
  bobDtGrantId: bobDt.grant.grantId,
  identityId: prov.identity.identityId,
  autoScheduleRuleId: autoSched.schedule.scheduleRuleId,
  autoCreatedAtMs,
  planItemId,
  planRevisionBeforeRestart: planAfterCoentry.revision,
  assetVersionsBeforeRestart: sharedAsset.versions.length,
  kbSearchMatchedV2: Boolean(feishuKbV2Entry),
  deviceCredentialAndRevocationVerified,
  hostAdminNotManagerRejected,
  ordinaryMemberScheduleMutationRejected,
  projectIdentityLifecycleVerified,
  dingTalkDmBeforeGroupEnforced,
}), { mode: 0o600 });

console.log(JSON.stringify({ ok: true, autoScheduleRuleId: autoSched.schedule.scheduleRuleId }));
`
  await runQualificationStage(SUITE_NAME, 'stage1_enroll_coentry_and_arm_timer', async () => {
    const out = await insideWithTimeout(stageExecTimeoutMs, '/opt/octopus/current/bin/node', '--input-type=module', '-e', stage1Script)
    const parsed = JSON.parse(out) as { readonly ok: boolean }
    if (!parsed.ok) throw new Error(`Stage 1 failed: ${out}`)
  })

  // 3. REAL SYSTEMD RESTART #1 -> Wait for real autonomous 60s timer firing WITHOUT manual trigger!
  await runQualificationStage(SUITE_NAME, 'systemd_restart_1_before_autonomous_timer', async () => {
    await inside('systemctl', 'restart', 'dsh-im-a-resident.service')
    await waitForInstalledReady(45_000)
  })

  const stage2AutoTimerScript = `
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  RemoteResidentAdminClient,
  dingTalkPersonKey,
  personKey,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const PROJECT = 'proj-inst-p2';
const FEISHU_APP = 'cli_inst_p2';
const FEISHU_TENANT = 'org_inst_p2';
const DT_CLIENT = 'ding_inst_p2';
const DT_CORP = 'corp_inst_p2';
const FEISHU_LOG = '/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl';
const FAIL_FLAG = '/var/lib/dsh-im/ingress/p2-force-uncertain.flag';
const TRACE_PATH = '/var/lib/dsh-im/a/state/p2-llm-trace.jsonl';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_p2_alice' };
const BOB = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_p2_bob' };

const st = JSON.parse(await readFile('/var/tmp/p2-stage1.json', 'utf8'));
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const client = new RemoteResidentAdminClient({
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem,
  serverCertSha256: st.certSha256,
  timeoutMs: ${adminClientTimeoutMs},
});

async function readJsonl(path) {
  try { return (await readFile(path, 'utf8')).trim().split('\\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

// Verify fresh Plan, Assets v2, and Activity persisted cleanly across restart #1!
const planPostRestart = await client.queryProjectPlan(st.bob.token, { projectCode: PROJECT });
const assetsPostRestart = await client.listProjectAssets(st.bob.token, { projectCode: PROJECT });
const sharedPostRestart = assetsPostRestart.find(a => a.relativePath === 'notes/inst-shared.md');
const freshDataPersistedAcrossRestartVerified = planPostRestart.revision === st.planRevisionBeforeRestart
  && planPostRestart.items[0]?.status === 'done'
  && sharedPostRestart?.versions.length === 2;
if (!freshDataPersistedAcrossRestartVerified) {
  throw new Error('Fresh Plan/Assets state did not persist across systemd restart #1');
}

// Wait for real autonomous 60s timer firing WITHOUT ANY manual trigger!
const deadline = st.autoCreatedAtMs + 105_000;
let autoRows = [];
while (Date.now() < deadline) {
  autoRows = (await client.listProjectScheduleOccurrences(st.bob.token, {
    projectCode: PROJECT, scheduleRuleId: st.autoScheduleRuleId,
  })).occurrences;
  if (autoRows[0]?.deliveryStatus === 'sent') break;
  await new Promise(r => setTimeout(r, 700));
}
const autoElapsedMs = Math.max(1, Date.now() - st.autoCreatedAtMs);
if (autoRows.length !== 1 || autoRows[0].deliveryStatus !== 'sent' || autoRows[0].executionStatus !== 'completed') {
  throw new Error('Autonomous timer did not fire and deliver cleanly: ' + JSON.stringify(autoRows));
}
const autoOcc = autoRows[0];
const autonomousTimerFiredWithoutManualTrigger = autoOcc.occurrenceKey.endsWith(':timer')
  && autoOcc.executionStatus === 'completed'
  && autoOcc.deliveryStatus === 'sent'
  && autoOcc.executionIdentityId === st.identityId
  && (autoOcc.tokensUsed ?? 0) > 0;
if (!autonomousTimerFiredWithoutManualTrigger) {
  throw new Error('Autonomous timer occurrence invariants failed: ' + JSON.stringify(autoOcc));
}

// Verify narrowed ACL tool intersection from LLM trace AND persisted Session JSONL!
const traces = await readJsonl(TRACE_PATH);
const timerTrace = traces.find(t => t.isAutoTimer);
let hasToolResultOk = false;
const walkJsonl = async (dir) => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) await walkJsonl(full);
    else if (ent.name.endsWith('.jsonl')) {
      const lines = (await readFile(full, 'utf8')).trim().split('\\n').filter(Boolean);
      for (const l of lines) {
        try {
          const ev = JSON.parse(l);
          if (ev.type === 'tool/result' && ev.data?.message?.isError === false) hasToolResultOk = true;
        } catch { /* ignore */ }
      }
    }
  }
};
await walkJsonl('/var/lib/dsh-im/a/sessions');
const narrowedAclToolIntersectionVerified = Boolean(timerTrace)
  && timerTrace.toolNames.includes(PROJECT_PLAN_QUERY_TOOL)
  && !timerTrace.toolNames.includes(PROJECT_PLAN_MUTATE_TOOL)
  && !timerTrace.toolNames.includes(PROJECT_ASSET_PUSH_TOOL)
  && hasToolResultOk;
if (!narrowedAclToolIntersectionVerified) {
  throw new Error('Narrowed ACL tool intersection check failed: ' + JSON.stringify({ timerTrace, hasToolResultOk }));
}

// Verify separate project delivery ingress SQLite table (and 0 legacy rows)!
const idb = new DatabaseSync('/var/lib/dsh-im/ingress/ingress.sqlite', { readOnly: true });
const projDelivRows = idb.prepare('SELECT key, value FROM u_im_ingress_project_scheduled_deliveries_attempts').all();
const legacyDelivRows = idb.prepare('SELECT key, value FROM u_im_ingress_scheduled_deliveries_attempts').all();
idb.close();
const parsedProjDeliv = projDelivRows.map(r => JSON.parse(r.value));
const separateProjectDeliveryIngressVerified = parsedProjDeliv.some(
  r => r.dispatchId === 'p2-inst-auto-timer' && r.executionIdentityId === st.identityId && r.status === 'sent',
) && legacyDelivRows.length === 0;
if (!separateProjectDeliveryIngressVerified) {
  throw new Error('Separate project delivery ingress verification failed');
}

// Test designated-manager edit/budget control + uncertain-send hold before restart #2!
const signAction = async (actor, action, payload) => {
  const ch = await client.requestProjectScheduleActionChallenge(actor.token, { projectCode: PROJECT, action, payload });
  return { challengeId: ch.challengeId, deviceId: actor.deviceId, signatureBase64: signDeviceProof(actor.privateKeyPem, ch.payloadToSign) };
};

const uncCreatePayload = {
  projectCode: PROJECT,
  dispatchId: 'p2-inst-uncertain',
  targetId: 'emp-inst-p2',
  title: 'P2 Uncertain Hold Schedule',
  prompt: 'P2-INST-UNCERTAIN: initial prompt.',
  timing: { kind: 'every', every_seconds: 3600 },
  clientTimeZone: 'UTC',
  recipient: {
    channel: 'feishu',
    appId: FEISHU_APP,
    enterpriseId: FEISHU_TENANT,
    personKey: personKey(BOB),
    memberId: 'bob-p2',
    destinationChatId: 'oc_dm_p2_bob',
    destinationType: 'p2p',
  },
  budget: { maxStepsPerRun: 4, maxRetriesPerOccurrence: 1, maxConsecutiveFailures: 2, maxTokensPerRun: 2000, maxTokensPerScheduleTotal: 10_000 },
};
const uncSched = await client.createProjectSchedule(undefined, {
  ...uncCreatePayload,
  actionProof: await signAction(st.alice, 'create_project_schedule', uncCreatePayload),
});

// Manager edits prompt & budget within ceilings!
const editPayload = {
  projectCode: PROJECT,
  scheduleRuleId: uncSched.schedule.scheduleRuleId,
  targetId: 'emp-inst-p2',
  title: 'P2 Uncertain Hold Schedule (Edited)',
  prompt: 'P2-INST-UNCERTAIN: edited prompt within ceilings.',
  budget: { maxStepsPerRun: 3, maxRetriesPerOccurrence: 1, maxConsecutiveFailures: 2, maxTokensPerRun: 1800, maxTokensPerScheduleTotal: 9000 },
};
const editedUnc = await client.updateProjectSchedule(undefined, {
  ...editPayload,
  actionProof: await signAction(st.alice, 'update_project_schedule', editPayload),
});
const managerScheduleEditVerified = editedUnc.schedule.title === 'P2 Uncertain Hold Schedule (Edited)'
  && editedUnc.schedule.budget?.maxStepsPerRun === 3
  && editedUnc.schedule.budget?.maxTokensPerRun === 1800;
if (!managerScheduleEditVerified) throw new Error('Manager schedule edit did not persist');

// Trigger uncertain delivery (flag simulates ambiguous timeout after TCP write)
await writeFile(FAIL_FLAG, '1', 'utf8');
const uncTrigPayload = {
  projectCode: PROJECT,
  scheduleRuleId: uncSched.schedule.scheduleRuleId,
  occurrenceAtOverride: '2026-12-20T18:00:00.000Z',
};
const uncOcc = await client.triggerProjectSchedule(undefined, {
  ...uncTrigPayload,
  actionProof: await signAction(st.alice, 'trigger_project_schedule', uncTrigPayload),
});
if (uncOcc.occurrence.deliveryStatus !== 'uncertain') {
  throw new Error('Expected uncertain delivery, got: ' + JSON.stringify(uncOcc));
}

// Create TWO Desktop-style (memberId: null!) DingTalk schedules created by Alice (one targeting Alice, one targeting Bob)
const selfDtPayload = {
  projectCode: PROJECT,
  dispatchId: 'p2-inst-creator-self-dt',
  targetId: 'emp-inst-p2',
  title: 'Alice Self DingTalk (null memberId)',
  prompt: 'P2-INST-CREATOR-INDEP: self digest',
  timing: { kind: 'every', every_seconds: 3600 },
  clientTimeZone: 'UTC',
  recipient: {
    channel: 'dingtalk',
    appId: DT_CLIENT,
    enterpriseId: DT_CORP,
    personKey: dingTalkPersonKey(DT_CLIENT, DT_CORP, '$:LWCP:inst_p2_alice'),
    memberId: null,
    destinationChatId: 'cid_dm_p2_alice',
    destinationType: 'p2p',
  },
  budget: { maxStepsPerRun: 4, maxRetriesPerOccurrence: 1, maxConsecutiveFailures: 2, maxTokensPerRun: 2000, maxTokensPerScheduleTotal: 10_000 },
};
const selfDtSched = await client.createProjectSchedule(undefined, {
  ...selfDtPayload,
  actionProof: await signAction(st.alice, 'create_project_schedule', selfDtPayload),
});

const indepDtPayload = {
  projectCode: PROJECT,
  dispatchId: 'p2-inst-creator-indep-dt',
  targetId: 'emp-inst-p2',
  title: 'Bob Creator-Independent DingTalk (null memberId)',
  prompt: 'P2-INST-CREATOR-INDEP: bob digest',
  timing: { kind: 'every', every_seconds: 3600 },
  clientTimeZone: 'UTC',
  recipient: {
    channel: 'dingtalk',
    appId: DT_CLIENT,
    enterpriseId: DT_CORP,
    personKey: dingTalkPersonKey(DT_CLIENT, DT_CORP, '$:LWCP:inst_p2_bob'),
    memberId: null,
    destinationChatId: 'cid_dm_p2_bob',
    destinationType: 'p2p',
  },
  budget: { maxStepsPerRun: 4, maxRetriesPerOccurrence: 1, maxConsecutiveFailures: 2, maxTokensPerRun: 2000, maxTokensPerScheduleTotal: 10_000 },
};
const indepDtSched = await client.createProjectSchedule(undefined, {
  ...indepDtPayload,
  actionProof: await signAction(st.alice, 'create_project_schedule', indepDtPayload),
});

const autoTimerFeishuDeliveriesBeforeRestart2 = (await readJsonl(FEISHU_LOG))
  .filter(e => e.text.includes('P2_INST_AUTO_TIMER_DIGEST')).length;
const feishuCountBeforeRestart2 = (await readJsonl(FEISHU_LOG)).length;

await writeFile('/var/tmp/p2-stage2.json', JSON.stringify({
  ...st,
  freshDataPersistedAcrossRestartVerified,
  autonomousTimerFiredWithoutManualTrigger,
  autonomousTimerOccurrenceKey: autoOcc.occurrenceKey,
  autonomousTimerElapsedMs: autoElapsedMs,
  narrowedAclToolIntersectionVerified,
  separateProjectDeliveryIngressVerified,
  projectDeliveryStoreRowCount: projDelivRows.length,
  legacyDeliveryStoreRowCount: legacyDelivRows.length,
  managerScheduleEditVerified,
  uncertainScheduleRuleId: uncSched.schedule.scheduleRuleId,
  uncertainOccurrenceKey: uncOcc.occurrence.occurrenceKey,
  selfDtScheduleRuleId: selfDtSched.schedule.scheduleRuleId,
  indepDtScheduleRuleId: indepDtSched.schedule.scheduleRuleId,
  autoTimerFeishuDeliveriesBeforeRestart2,
  feishuCountBeforeRestart2,
}), { mode: 0o600 });

console.log(JSON.stringify({ ok: true, autoOccurrenceKey: autoOcc.occurrenceKey, autoElapsedMs }));
`
  await runQualificationStage(SUITE_NAME, 'stage2_autonomous_timer_and_uncertain_arm', async () => {
    const out = await insideWithTimeout(stageExecTimeoutMs, '/opt/octopus/current/bin/node', '--input-type=module', '-e', stage2AutoTimerScript)
    const parsed = JSON.parse(out) as { readonly ok: boolean }
    if (!parsed.ok) throw new Error(`Stage 2 failed: ${out}`)
  })

  // 4. REAL SYSTEMD RESTART #2 (BOTH resident + ingress!) -> Verify zero duplicate timer fires,
  //    uncertain-send held across restart, creator removal revoking null-memberId DingTalk while
  //    preserving Bob's schedule, identity disablement across restart #3, and installed `dsh` CLI checks!
  await runQualificationStage(SUITE_NAME, 'systemd_restart_2_both_services', async () => {
    await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
    await waitForInstalledReady(45_000)
  })

  const stage3PostRestartScript = `
import { execFile as execFileCb } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  RemoteResidentAdminClient,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const execFile = promisify(execFileCb);
const PROJECT = 'proj-inst-p2';
const FEISHU_LOG = '/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl';
const DT_LOG = '/var/lib/dsh-im/ingress/p2-dingtalk-outbound.jsonl';

const st = JSON.parse(await readFile('/var/tmp/p2-stage2.json', 'utf8'));
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const client = new RemoteResidentAdminClient({
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem,
  serverCertSha256: st.certSha256,
  timeoutMs: ${adminClientTimeoutMs},
});

async function readJsonl(path) {
  try { return (await readFile(path, 'utf8')).trim().split('\\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

const signAction = async (actor, action, payload) => {
  const ch = await client.requestProjectScheduleActionChallenge(actor.token, { projectCode: PROJECT, action, payload });
  return { challengeId: ch.challengeId, deviceId: actor.deviceId, signatureBase64: signDeviceProof(actor.privateKeyPem, ch.payloadToSign) };
};

// Give timers a brief settle window after restart #2 and verify ZERO duplicate autonomous timer runs!
await new Promise(r => setTimeout(r, 3000));
const autoRowsAfterR2 = (await client.listProjectScheduleOccurrences(st.bob.token, {
  projectCode: PROJECT, scheduleRuleId: st.autoScheduleRuleId,
})).occurrences;
const autoTimerDeliveriesAfterSecondRestart = (await readJsonl(FEISHU_LOG))
  .filter(e => e.text.includes('P2_INST_AUTO_TIMER_DIGEST')).length;
const autonomousTimerZeroDuplicatesAcrossRestart = autoRowsAfterR2.length === 1
  && autoRowsAfterR2[0].occurrenceKey === st.autonomousTimerOccurrenceKey
  && autoTimerDeliveriesAfterSecondRestart === 1;
if (!autonomousTimerZeroDuplicatesAcrossRestart) {
  throw new Error('Autonomous timer duplicated across restart #2');
}

// Verify uncertain occurrence did NOT auto-replay across restart #2, then reconcile explicitly!
const feishuCountAfterR2 = (await readJsonl(FEISHU_LOG)).length;
const uncListAfterR2 = (await client.listProjectScheduleOccurrences(st.bob.token, {
  projectCode: PROJECT, scheduleRuleId: st.uncertainScheduleRuleId,
})).occurrences;
const uncHeld = uncListAfterR2.find(o => o.occurrenceKey === st.uncertainOccurrenceKey);
if (!uncHeld || uncHeld.deliveryStatus !== 'uncertain' || feishuCountAfterR2 !== st.feishuCountBeforeRestart2) {
  throw new Error('Uncertain occurrence auto-replayed or lost across restart #2');
}
const recPayload = {
  projectCode: PROJECT,
  occurrenceKey: st.uncertainOccurrenceKey,
  action: 'confirm_delivered',
  note: 'Reconciled after systemd restart #2',
};
const recDone = await client.reconcileProjectScheduleOccurrence(undefined, {
  ...recPayload,
  actionProof: await signAction(st.alice, 'reconcile_project_schedule', recPayload),
});
const uncertainSendHeldAcrossRestartVerified = recDone.occurrence.deliveryStatus === 'sent';
if (!uncertainSendHeldAcrossRestartVerified) {
  throw new Error('Uncertain reconciliation failed');
}

// Remove creator Alice -> verify Alice's device & DingTalk grant revoked, null-memberId self DingTalk schedule blocked,
// while creator-independent Bob DingTalk schedule survives & delivers!
await client.removeMemberAsAdmin(st.adminSessionToken, 'alice-p2', 'P2 creator removal check');
await client.setProjectManager(st.adminSessionToken, { projectCode: PROJECT, memberId: 'bob-p2', status: 'active' });

let aliceDeniedAfterRemoval = false;
try {
  await client.queryProjectPlan(st.alice.token, { projectCode: PROJECT });
} catch (err) {
  if (err && (err.statusCode === 401 || err.statusCode === 403)) aliceDeniedAfterRemoval = true;
}
const dtStatusAfterRemoval = await client.getOrgDingTalkStatus(st.bob.token);
const aliceDtAfter = dtStatusAfterRemoval.participants.find(g => g.grantId === st.aliceDtGrantId);

const dtProactiveBeforeSelf = (await readJsonl(DT_LOG)).filter(e => e.kind === 'proactive').length;
const selfTrigPayload = {
  projectCode: PROJECT,
  scheduleRuleId: st.selfDtScheduleRuleId,
  occurrenceAtOverride: '2026-12-20T19:00:00.000Z',
};
const selfTrig = await client.triggerProjectSchedule(undefined, {
  ...selfTrigPayload,
  actionProof: await signAction(st.bob, 'trigger_project_schedule', selfTrigPayload),
});
const dtProactiveAfterSelf = (await readJsonl(DT_LOG)).filter(e => e.kind === 'proactive').length;
const removedCreatorDingTalkNullMemberIdBlocked = aliceDeniedAfterRemoval
  && aliceDtAfter?.status === 'revoked'
  && selfTrig.occurrence.deliveryStatus === 'suppressed'
  && dtProactiveAfterSelf === dtProactiveBeforeSelf;
if (!removedCreatorDingTalkNullMemberIdBlocked) {
  throw new Error('Removed creator null-memberId DingTalk schedule was NOT blocked: ' + JSON.stringify({ aliceDtAfter, selfTrig }));
}

// Creator-independent Bob DingTalk schedule survives creator removal and delivers cleanly!
const indepTrigPayload = {
  projectCode: PROJECT,
  scheduleRuleId: st.indepDtScheduleRuleId,
  occurrenceAtOverride: '2026-12-20T19:05:00.000Z',
};
const indepTrig = await client.triggerProjectSchedule(undefined, {
  ...indepTrigPayload,
  actionProof: await signAction(st.bob, 'trigger_project_schedule', indepTrigPayload),
});
const dtProactiveAfterIndep = (await readJsonl(DT_LOG)).filter(e => e.kind === 'proactive').length;
const creatorRemovalPreservedScheduleVerified = indepTrig.occurrence.executionStatus === 'completed'
  && indepTrig.occurrence.deliveryStatus === 'platform_accepted'
  && dtProactiveAfterIndep === dtProactiveAfterSelf + 1;
if (!creatorRemovalPreservedScheduleVerified) {
  throw new Error('Creator-independent DingTalk schedule failed after creator removal: ' + JSON.stringify(indepTrig));
}

// Installed dsh --profile octopus-cloud-cli reads + exit-3 CLI_ROLE_RESTRICTED check!
const cliStateDir = '/var/tmp/inst-p2-cli-state';
await mkdir(cliStateDir, { recursive: true, mode: 0o700 });
const runInstalledCli = async (args) => {
  const { stdout } = await execFile('/opt/octopus/current/bin/node', [
    '/opt/octopus/current/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '--profile', 'octopus-cloud-cli',
    ...args,
  ], {
    env: {
      PATH: process.env.PATH,
      TMPDIR: '/var/tmp',
      DSH_HOME: '/opt/octopus/current/examples',
      DSH_CLOUD_CLI_STATE_DIR: cliStateDir,
      DSH_TELEMETRY_DISABLED: '1',
      NODE_USE_ENV_PROXY: '0',
    },
    timeout: 45_000,
  });
  return JSON.parse(stdout);
};
const cliInv = await client.createInvitation(st.adminSessionToken, {
  intendedMemberId: 'bob-p2', intendedDisplayName: 'Bob CLI', authorizedProjects: [PROJECT],
});
const cliClaim = await runInstalledCli([
  'enroll-claim', '--endpoint', 'https://127.0.0.1:8444',
  '--ca-file', '/var/lib/dsh-im/a/state/admin-cert.pem',
  '--cert-sha256', st.certSha256,
  '--invite-code', cliInv.inviteCode, '--device-label', 'bob-inst-p2-cli',
]);
await client.confirmMemberEnrollment(st.adminSessionToken, {
  enrollmentId: cliClaim.enrollmentId, verificationCode: cliClaim.verificationCode,
});
await runInstalledCli(['enroll-complete']);

const cliSchedList = await runInstalledCli(['project-schedule-list', '--project', PROJECT]);
const cliIdView = await runInstalledCli(['project-schedule-identity', '--project', PROJECT]);
const cliOccList = await runInstalledCli(['project-schedule-occurrences', '--project', PROJECT]);
let cliMutExit3 = false;
try {
  await runInstalledCli(['project-schedule-create', '--project', PROJECT]);
} catch (err) {
  const combinedOut = String(err?.stdout ?? '') + '\\n' + String(err?.stderr ?? '');
  if (err && err.code === 3 && combinedOut.includes('CLI_ROLE_RESTRICTED')) {
    cliMutExit3 = true;
  }
}
const cliReadAndMutationGuardVerified = Boolean(cliSchedList.ok)
  && Array.isArray(cliSchedList.schedules) && cliSchedList.schedules.length >= 3
  && Boolean(cliIdView.ok) && cliIdView.identity?.identityId === st.identityId
  && Boolean(cliOccList.ok) && Array.isArray(cliOccList.occurrences) && cliOccList.occurrences.length >= 2
  && cliMutExit3;
if (!cliReadAndMutationGuardVerified) {
  throw new Error('Installed dsh CLI P2 read or exit-3 guard failed');
}

// Disable project agent execution identity BEFORE restart #3 -> verify persistence across restart #3!
await client.disableProjectIdentity(st.adminSessionToken, {
  identityId: st.identityId,
  reason: 'P2 identity disablement restart check',
});

await writeFile('/var/tmp/p2-stage3.json', JSON.stringify({
  ...st,
  autonomousTimerZeroDuplicatesAcrossRestart,
  autonomousTimerDeliveriesAfterSecondRestart: autoTimerDeliveriesAfterSecondRestart,
  uncertainSendHeldAcrossRestartVerified,
  removedCreatorDingTalkNullMemberIdBlocked,
  creatorRemovalPreservedScheduleVerified,
  cliReadAndMutationGuardVerified,
  dtProactiveBeforeDisableRestart: dtProactiveAfterIndep,
}), { mode: 0o600 });

console.log(JSON.stringify({ ok: true }));
`
  await runQualificationStage(SUITE_NAME, 'stage3_post_restart_reconcile_creator_removal_cli', async () => {
    const out = await insideWithTimeout(stageExecTimeoutMs, '/opt/octopus/current/bin/node', '--input-type=module', '-e', stage3PostRestartScript)
    const parsed = JSON.parse(out) as { readonly ok: boolean }
    if (!parsed.ok) throw new Error(`Stage 3 failed: ${out}`)
  })

  // 5. REAL SYSTEMD RESTART #3 -> Verify disabled identity & removed creator stay blocked across restart!
  await runQualificationStage(SUITE_NAME, 'systemd_restart_3_identity_disabled', async () => {
    await inside('systemctl', 'restart', 'dsh-im-a-resident.service')
    await waitForInstalledReady(45_000)
  })

  const finalReady = await waitForInstalledReady(45_000)

  const stage4FinalScript = `
import { readFile } from 'node:fs/promises';
import {
  RemoteResidentAdminClient,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const PROJECT = 'proj-inst-p2';
const FEISHU_LOG = '/var/lib/dsh-im/ingress/p2-feishu-outbound.jsonl';
const DT_LOG = '/var/lib/dsh-im/ingress/p2-dingtalk-outbound.jsonl';

const st = JSON.parse(await readFile('/var/tmp/p2-stage3.json', 'utf8'));
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const client = new RemoteResidentAdminClient({
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem,
  serverCertSha256: st.certSha256,
  timeoutMs: ${adminClientTimeoutMs},
});

async function readJsonl(path) {
  try { return (await readFile(path, 'utf8')).trim().split('\\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

const signAction = async (actor, action, payload) => {
  const ch = await client.requestProjectScheduleActionChallenge(actor.token, { projectCode: PROJECT, action, payload });
  return { challengeId: ch.challengeId, deviceId: actor.deviceId, signatureBase64: signDeviceProof(actor.privateKeyPem, ch.payloadToSign) };
};

// Triggering Bob's schedule while identity is disabled across restart MUST be blocked with 0 additional DingTalk sends!
const blockedTrigPayload = {
  projectCode: PROJECT,
  scheduleRuleId: st.indepDtScheduleRuleId,
  occurrenceAtOverride: '2026-12-20T20:00:00.000Z',
};
let blockedByDisabledIdentity = false;
try {
  const res = await client.triggerProjectSchedule(undefined, {
    ...blockedTrigPayload,
    actionProof: await signAction(st.bob, 'trigger_project_schedule', blockedTrigPayload),
  });
  if (res.occurrence.executionStatus === 'skipped_stopped' && res.occurrence.deliveryStatus === 'suppressed') {
    blockedByDisabledIdentity = true;
  }
} catch (err) {
  if (err && (err.code === 'IDENTITY_DISABLED' || err.statusCode === 403)) {
    blockedByDisabledIdentity = true;
  }
}
const dtProactiveFinal = (await readJsonl(DT_LOG)).filter(e => e.kind === 'proactive').length;
const identityDisablementBlockedRunsAcrossRestart = blockedByDisabledIdentity
  && dtProactiveFinal === st.dtProactiveBeforeDisableRestart;

// Removed creator Alice STILL denied across restart #3!
let concurrentRevocationAcrossRestartVerified = false;
try {
  await client.queryProjectPlan(st.alice.token, { projectCode: PROJECT });
} catch (err) {
  if (err && (err.statusCode === 401 || err.statusCode === 403)) {
    concurrentRevocationAcrossRestartVerified = true;
  }
}

const finalPlan = await client.queryProjectPlan(st.bob.token, { projectCode: PROJECT });
const finalAssets = await client.listProjectAssets(st.bob.token, { projectCode: PROJECT });
const finalSharedAsset = finalAssets.find(a => a.relativePath === 'notes/inst-shared.md');
const finalActivity = await client.listProjectActivity(st.bob.token, { projectCode: PROJECT, limit: 50 });
const channelsObserved = [...new Set(finalActivity.map(a => a.sourceChannel).filter(Boolean))];
const feishuOutboundCount = (await readJsonl(FEISHU_LOG)).length;
const dingTalkOutboundCount = (await readJsonl(DT_LOG)).length;

const feishuAndDingTalkCoentrySharedViewsVerified = finalPlan.revision >= 2
  && finalPlan.items[0]?.status === 'done'
  && channelsObserved.includes('feishu')
  && channelsObserved.includes('dingtalk');
const sharedKbAndAssetV2CoentryVerified = (finalSharedAsset?.versions.length ?? 0) >= 2
  && st.kbSearchMatchedV2 === true;

console.log(JSON.stringify({
  planRevisionAfterCoentry: finalPlan.revision,
  assetVersionsAfterCoentry: finalSharedAsset?.versions.length ?? 0,
  kbSearchMatchedV2: st.kbSearchMatchedV2,
  activityChannelsObserved: channelsObserved,
  autonomousTimerOccurrenceKey: st.autonomousTimerOccurrenceKey,
  autonomousTimerElapsedMs: st.autonomousTimerElapsedMs,
  autonomousTimerDeliveriesAfterSecondRestart: st.autonomousTimerDeliveriesAfterSecondRestart,
  projectDeliveryStoreRowCount: st.projectDeliveryStoreRowCount,
  legacyDeliveryStoreRowCount: st.legacyDeliveryStoreRowCount,
  uncertainOccurrenceKey: st.uncertainOccurrenceKey,
  feishuOutboundCount,
  dingTalkOutboundCount,
  checks: {
    separateProjectDeliveryIngressVerified: st.separateProjectDeliveryIngressVerified,
    deviceCredentialAndRevocationVerified: st.deviceCredentialAndRevocationVerified,
    hostAdminNotManagerRejected: st.hostAdminNotManagerRejected,
    ordinaryMemberScheduleMutationRejected: st.ordinaryMemberScheduleMutationRejected,
    projectIdentityLifecycleVerified: st.projectIdentityLifecycleVerified,
    narrowedAclToolIntersectionVerified: st.narrowedAclToolIntersectionVerified,
    autonomousTimerFiredWithoutManualTrigger: st.autonomousTimerFiredWithoutManualTrigger,
    autonomousTimerZeroDuplicatesAcrossRestart: st.autonomousTimerZeroDuplicatesAcrossRestart,
    managerScheduleEditVerified: st.managerScheduleEditVerified,
    creatorRemovalPreservedScheduleVerified: st.creatorRemovalPreservedScheduleVerified,
    removedCreatorDingTalkNullMemberIdBlocked: st.removedCreatorDingTalkNullMemberIdBlocked,
    identityDisablementBlockedRunsAcrossRestart,
    uncertainSendHeldAcrossRestartVerified: st.uncertainSendHeldAcrossRestartVerified,
    concurrentRevocationAcrossRestartVerified,
    dingTalkDmBeforeGroupEnforced: st.dingTalkDmBeforeGroupEnforced,
    feishuAndDingTalkCoentrySharedViewsVerified,
    sharedKbAndAssetV2CoentryVerified,
    freshDataPersistedAcrossRestartVerified: st.freshDataPersistedAcrossRestartVerified,
    cliReadAndMutationGuardVerified: st.cliReadAndMutationGuardVerified,
  },
}));
`
  const stage4Raw = await runQualificationStage(
    SUITE_NAME,
    'stage4_post_restart_identity_and_report',
    () => insideWithTimeout(stageExecTimeoutMs, '/opt/octopus/current/bin/node', '--input-type=module', '-e', stage4FinalScript),
  )
  const stage4 = JSON.parse(stage4Raw) as {
    readonly planRevisionAfterCoentry: number
    readonly assetVersionsAfterCoentry: number
    readonly kbSearchMatchedV2: boolean
    readonly activityChannelsObserved: readonly ('desktop' | 'feishu' | 'dingtalk' | 'project_schedule')[]
    readonly autonomousTimerOccurrenceKey: string
    readonly autonomousTimerElapsedMs: number
    readonly autonomousTimerDeliveriesAfterSecondRestart: number
    readonly projectDeliveryStoreRowCount: number
    readonly legacyDeliveryStoreRowCount: number
    readonly uncertainOccurrenceKey: string
    readonly feishuOutboundCount: number
    readonly dingTalkOutboundCount: number
    readonly checks: Record<string, boolean>
  }

  const rawReport = {
    ok: true as const,
    suite: SUITE_NAME,
    desktopClientsClosed: true as const,
    realWorldRecipientReceipt: 'pending' as const,
    schemaVersions: {
      im_cloud_deployment: finalReady.units.im_cloud_deployment ?? initialReady.units.im_cloud_deployment ?? 0,
      im_cloud_schedules: finalReady.units.im_cloud_schedules ?? initialReady.units.im_cloud_schedules ?? 0,
      im_cloud_project_workspace:
        finalReady.units.im_cloud_project_workspace ?? initialReady.units.im_cloud_project_workspace ?? 0,
      im_cloud_dingtalk: finalReady.units.im_cloud_dingtalk ?? initialReady.units.im_cloud_dingtalk ?? 0,
      im_ingress_deployment_routes:
        finalReady.ingressUnits.im_ingress_deployment_routes
        ?? initialReady.ingressUnits.im_ingress_deployment_routes
        ?? 0,
      im_ingress_scheduled_deliveries:
        finalReady.ingressUnits.im_ingress_scheduled_deliveries
        ?? initialReady.ingressUnits.im_ingress_scheduled_deliveries
        ?? 0,
      im_ingress_project_scheduled_deliveries:
        finalReady.ingressUnits.im_ingress_project_scheduled_deliveries
        ?? initialReady.ingressUnits.im_ingress_project_scheduled_deliveries
        ?? 0,
    },
    checks: {
      crossUidSecretDenied,
      ...stage4.checks,
    },
    observed: {
      planRevisionAfterCoentry: stage4.planRevisionAfterCoentry,
      assetVersionsAfterCoentry: stage4.assetVersionsAfterCoentry,
      kbSearchMatchedV2: stage4.kbSearchMatchedV2,
      activityChannelsObserved: stage4.activityChannelsObserved,
      autonomousTimerOccurrenceKey: stage4.autonomousTimerOccurrenceKey,
      autonomousTimerElapsedMs: stage4.autonomousTimerElapsedMs,
      autonomousTimerDeliveriesAfterSecondRestart: stage4.autonomousTimerDeliveriesAfterSecondRestart,
      projectDeliveryStoreRowCount: stage4.projectDeliveryStoreRowCount,
      legacyDeliveryStoreRowCount: stage4.legacyDeliveryStoreRowCount,
      uncertainOccurrenceKey: stage4.uncertainOccurrenceKey,
      feishuOutboundCount: stage4.feishuOutboundCount,
      dingTalkOutboundCount: stage4.dingTalkOutboundCount,
    },
  }

  const validated = assertP2InstalledQualificationReport(rawReport)
  process.stdout.write(`${JSON.stringify(validated, null, 2)}\n`)
}

const isEntrypoint = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isEntrypoint) {
  const startedAt = Date.now()
  let exitCode = 0
  try {
    await main()
  } catch (error) {
    exitCode = 1
    process.stderr.write(`${formatQualificationStageError({
      suite: SUITE_NAME,
      stage: 'run',
      elapsedMs: Date.now() - startedAt,
      error,
    }).message}\n`)
  } finally {
    if (containerLaunchAttempted) {
      await cleanupQualificationContainer({
        containerRef: container ?? containerName,
        timeoutMs: containerCleanupTimeoutMs,
        removeContainer: async (name, timeoutMs) => {
          await docker(['rm', '-f', name], timeoutMs)
        },
        onWarning: (message) => {
          process.stderr.write(`[${SUITE_NAME}] ${message}\n`)
        },
      })
    }
  }
  process.exit(exitCode)
}
