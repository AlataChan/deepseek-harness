/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Phase C installed artifacts:
 * - Zero-Node clean Linux host (pre-installed system Node & compilers deleted before install).
 * - Boots BOTH real installed systemd services (`dsh-im-a-resident.service` + `dsh-im-ingress.service`)
 *   with dual-channel keyless local Feishu + DingTalk Stream provider fixtures (`imIngressExternalFixture`)
 *   and keyless synthetic LLM adapter plugin — keeping shipped runtime/ingress socket policies, SQLite
 *   domains, and cross-UID boundaries completely untouched.
 * - Verifies on the LIVE installed services over `/run/dsh-im-routes/a/route.sock`,
 *   `/run/dsh-im/a/rpc.sock`, and `https://127.0.0.1:8444`:
 *   - All Phase A/B/C SQLite schema domains (`im_cloud_deployment` v5, `im_cloud_artifacts` v1,
 *     `im_cloud_project_publications` v1, `im_cloud_conversations` v1, `im_cloud_clarifications` v1,
 *     `im_cloud_schedules` v1, `im_cloud_dingtalk` v1, `agent_flow` v1) + cross-UID secret denial.
 *   - Honest `/v1/org/phase-c/capabilities` readiness (`scheduling`, `standingTeams`, `workflows` v4,
 *     and DingTalk `pending_qualification` attachments / `desktop_fallback_only` approval cards).
 *   - Cap 5: Scoped Feishu DM continuation & topic reset.
 *   - Cap 6: Durable follow-up clarification (`ask_user_question`) surviving REAL `systemctl restart`,
 *     rejecting wrong user Dave, and resuming the exact same task/session via installed `octopus-cloud-cli`.
 *   - Cap 9: Lifecycle-managed scheduler (Feishu single delivery + dedupe, DingTalk proactive `platform_accepted`
 *     distinct from `recipient_confirmed`, uncertain send held without auto-replay across `systemctl restart`
 *     until operator reconciliation, and permanent stop surviving `systemctl restart`).
 *   - Cap 10: Versioned v4 declarative workflow (`qinghe-application-checklist@1.0.0`) live execution.
 *   - Cap 12: Dual-channel Feishu + DingTalk Stream parity (challenge-bound DM member verification,
 *     live `sessionWebhook` reply, bound group `group_reply` with zero implicit permission expansion for
 *     unverified sender, and member revocation persisting across `systemctl restart`).
 *   - Installed `octopus-cloud-cli` Phase C reads + exit-3 `CLI_ROLE_RESTRICTED` local rejection.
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
const containerName = `dsh-phase-c-inst-${randomUUID().slice(0, 8)}`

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

export const name = 'phase-c-installed-ingress-fixture';

export function apply(ctx) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, 'Tool-free ingress mounted ' + service);
  }
  const feishuLogPath = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
  const dtLogPath = '/var/lib/dsh-im/ingress/dingtalk-outbound.jsonl';
  const failFlagPath = '/var/lib/dsh-im/ingress/force-feishu-uncertain.flag';
  const injectSocketPath = '/var/lib/dsh-im/ingress/inject-event.sock';
  const expectedTenant = 'org_inst_phase_c';
  const dmOwners = {
    oc_dm_alice: 'ou_inst_alice_c',
    oc_dm_dave: 'ou_inst_dave_c',
  };
  let feishuSeq = 0;
  let dtSeq = 0;
  const feishuHandlers = {};
  const dtListeners = new Map();

  const feishuFetchFn = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'inst-c-feishu-tok', expire: 7200 });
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
        data: { has_more: false, member_total: 1, items: [{ member_id_type: 'open_id', member_id: 'ou_inst_alice_c', tenant_key: expectedTenant }] },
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
      const messageId = 'om_inst_c_' + String(feishuSeq);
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
      return { status: 200, ok: true, text: async () => JSON.stringify({ accessToken: 'inst-c-dt-tok', expireIn: 7200 }) };
    }
    if (url.pathname === '/v1.0/robot/oToMessages/batchSend' || url.pathname === '/v1.0/robot/groupMessages/send') {
      dtSeq += 1;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const processQueryKey = 'pqk_inst_c_' + String(dtSeq);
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
            if (req.channel === 'dingtalk') {
              const topic = '/v1.0/im/bot/messages/get';
              const listener = dtListeners.get(topic);
              if (!listener) {
                socket.write(JSON.stringify({ ok: false, error: 'No DingTalk stream listener registered' }) + '\\n');
                return;
              }
              const ack = await listener({
                headers: { messageId: req.messageId || 'dt_stream_' + Date.now(), topic },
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
    if (server) server.close();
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

const MOCK_LLM_PLUGIN = `
import { createHash } from 'node:crypto';
import { LlmAdapter, ToolCallId } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';

export const name = 'phase-c-installed-mock-llm';
export const inject = ['llm'];

const GUIDELINES_CONTENT = '# Installed Phase C Guidelines\\nUpstream basin threshold: 500k RMB.\\n';
const GUIDELINES_SHA = createHash('sha256').update(GUIDELINES_CONTENT, 'utf8').digest('hex');

class InstalledPhaseCMockAdapter extends LlmAdapter {
  async *stream(config) {
    const toolNames = (config.tools ?? []).map(t => t.name);
    const userText = config.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n');
    const toolResults = config.messages
      .filter(m => m.role === 'tool')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n');
    const turn = config.messages.filter(m => m.role === 'assistant').length;

    if (turn === 0 && toolNames.includes('ask_user_question') && userText.includes('INST-CLAR-ASK') && !userText.includes('North Basin Answer') && !userText.includes('INST-POST-CLAR-FOLLOWUP')) {
      const id = ToolCallId('call_inst_c_ask');
      const args = JSON.stringify({
        questions: [{
          id: 'q-inst-basin',
          question: 'Which basin section should be inspected?',
          header: 'Basin',
          multi_select: false,
          options: [{ label: 'North Basin Answer', description: 'Upstream station' }],
        }],
      });
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id, name: 'ask_user_question', argumentsDelta: args };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'ask_user_question', arguments: args } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }

    let reply = 'Default installed Phase C reply.';
    if (userText.includes('INST-POST-CLAR-FOLLOWUP')) {
      reply = userText.includes('INST_CLAR_RESUMED_OK') && !userText.includes('"deliveryKey"') && !userText.includes('org-clarify:')
        ? 'INST_POST_CLAR_CONT_OK: Carried resumed clarification.'
        : 'INST_POST_CLAR_CONT_MISSING';
    } else if (userText.includes('North Basin Answer')) {
      reply = 'INST_CLAR_RESUMED_OK: Completed for North Basin Answer.';
    } else if (turn > 0 && toolResults.length > 0 && userText.includes('INST-CLAR-ASK')) {
      reply = 'Saved follow-up question: Which basin section should be inspected?';
    } else if (userText.includes('INST_CONT_MARKER_88') && userText.includes('INST-FOLLOWUP')) {
      reply = 'INST_CONT_CONFIRMED: Carried INST_CONT_MARKER_88 cleanly.';
    } else if (userText.includes('INST-INIT-CONT')) {
      reply = 'Recorded INST_CONT_MARKER_88 from guidelines.md.';
    } else if (userText.includes('INST-DT-DM')) {
      reply = 'INST_DT_DM_REPLY_OK: DingTalk DM handled with isolated scope.';
    } else if (userText.includes('INST-DT-GROUP')) {
      reply = 'INST_DT_GROUP_REPLY_OK: DingTalk group reply authorized for verified member.';
    } else if (userText.includes('INST-SCHED-FEISHU')) {
      reply = 'INST_SCHED_FEISHU_BODY: Feishu scheduled digest.';
    } else if (userText.includes('INST-SCHED-DT')) {
      reply = 'INST_SCHED_DT_BODY: DingTalk proactive digest.';
    } else if (userText.includes('INST-WORKFLOW-V4')) {
      reply = JSON.stringify({
        summary: 'INST_WF_V4_VERIFIED: Qinghe checklist verified on ARM64 systemd.',
        items: [{
          id: 'C-INST-1',
          requirement: 'Upstream basin threshold',
          status: 'present',
          notes: 'Verified against installed snapshot.',
          citations: [{
            path: 'guidelines.md',
            quote: 'Upstream basin threshold: 500k RMB.',
            sha256: GUIDELINES_SHA,
          }],
        }],
        missingMaterials: [],
      });
    }

    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new InstalledPhaseCMockAdapter());
}
`

async function waitForInstalledReady(): Promise<{
  readonly status: number
  readonly manifestVersions: readonly number[]
  readonly units: Record<string, number>
  readonly ingressUnits: Record<string, number>
}> {
  for (let i = 0; i < 90; i += 1) {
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
        && (parsed.units.im_cloud_deployment ?? 0) >= 5
        && parsed.units.im_cloud_dingtalk === 1
        && parsed.ingressUnits.im_ingress_scheduled_deliveries === 1
      ) {
        return parsed
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  const resLog = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '60', '--no-pager'])
  const ingLog = await insideExit(['journalctl', '-u', 'dsh-im-ingress.service', '-n', '60', '--no-pager'])
  throw new Error(`Installed Phase C services failed to become ready.\nRESIDENT:\n${resLog.stdout}\nINGRESS:\n${ingLog.stdout}`)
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

  // Delete pre-installed system Node and compilers to prove zero-Node clean Linux operation.
  await inside('bash', '-lc', 'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node')
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
  await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])

  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-c-ingress-provider.mjs\n${INGRESS_FIXTURE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-c-mock-llm.mjs\n${MOCK_LLM_PLUGIN}\nEOF`)
  await inside('chmod', '0644', '/opt/qualification/phase-c-ingress-provider.mjs', '/opt/qualification/phase-c-mock-llm.mjs')

  const residentPatch = JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
    { insert: [{ id: 'phase-c-installed-mock-llm', name: '/opt/qualification/phase-c-mock-llm.mjs' }] },
  ], null, 2)
  const ingressPatch = JSON.stringify([
    { id: 'im-ingress', inject: ['storage', 'imIngressExternalFixture'] },
    { insert: [{ id: 'phase-c-installed-ingress-fixture', name: '/opt/qualification/phase-c-ingress-provider.mjs' }] },
  ], null, 2)
  const ingressEnv = [
    'FEISHU_APP_ID="cli_inst_phase_c"',
    'FEISHU_APP_SECRET="SYNTHETIC_INST_FEISHU_SECRET_ONLY_IN_INGRESS"',
    'FEISHU_BOT_OPEN_ID="ou_inst_bot_c"',
    'DSH_IM_DINGTALK_CLIENT_ID="ding_inst_phase_c"',
    'DSH_IM_DINGTALK_CLIENT_SECRET="SYNTHETIC_INST_DT_SECRET_ONLY_IN_INGRESS"',
    'DSH_IM_DINGTALK_CORP_ID="corp_inst_phase_c"',
    'DSH_IM_DINGTALK_ALLOW_GROUP_CHAT="true"',
    'DSH_IM_DINGTALK_PROACTIVE_ENABLED="true"',
    'DSH_IM_DINGTALK_ROBOT_CODE="robot_inst_phase_c"',
    'DSH_IM_DINGTALK_TARGET_TENANT_ID="tenant-a"',
    'DSH_IM_TENANT_A_ROUTE_IPC_SOCKET="/run/dsh-im-routes/a/route.sock"',
    'DSH_IM_OPERATOR_BINDINGS="[]"',
  ].join('\n') + '\n'

  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.patch.yml\n${ingressPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.env\n${ingressEnv}\nEOF`)
  await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml', '/etc/dsh-im/ingress.patch.yml')
  await inside('chmod', '0600', '/etc/dsh-im/ingress.env')

  // 1. Fresh install on clean ARM64 Linux.
  await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-c && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-c')
  const freshInstall = JSON.parse(await inside(
    '/var/tmp/unpack-c/release/bin/node',
    '/var/tmp/unpack-c/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-c/release',
    '--org-name', 'Phase C Systemd Installed QA',
    '--first-admin-member', 'admin-c',
    '--first-admin-principal', 'admin-c@host',
    '--authorized-projects', 'proj-inst-c',
    '--credential-refs', 'cred-deepseek-prod',
  )) as { readonly ok: boolean; readonly tenantId: string; readonly serverCertSha256: string }
  requireCondition(freshInstall.ok, 'Phase C fresh Linux install must succeed')

  await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const tenantReadSecret = await insideExit(['su', '-s', '/bin/sh', 'dsh-im-a', '-c', 'cat /etc/dsh-im/ingress.env'])
  requireCondition(tenantReadSecret.code !== 0, 'Cross-UID violation: dsh-im-a was able to read /etc/dsh-im/ingress.env')

  const ready = await waitForInstalledReady()
  requireCondition(
    [1, 2, 3, 4].every(v => ready.manifestVersions.includes(v)),
    `Expected manifestVersions including [1,2,3,4], got ${JSON.stringify(ready.manifestVersions)}`,
  )
  requireCondition(
    (ready.units.im_cloud_deployment ?? 0) >= 5,
    `Missing or mismatched domain im_cloud_deployment: ${JSON.stringify(ready.units)}`,
  )
  for (const [domain, version] of [
    ['im_cloud_artifacts', 1],
    ['im_cloud_project_publications', 1],
    ['im_cloud_conversations', 1],
    ['im_cloud_clarifications', 1],
    ['im_cloud_dingtalk', 1],
    ['agent_flow', 1],
  ] as const) {
    requireCondition(ready.units[domain] === version, `Missing or mismatched domain ${domain}: ${JSON.stringify(ready.units)}`)
  }
  requireCondition(
    (ready.units.im_cloud_schedules ?? 0) >= 1,
    `Missing or mismatched domain im_cloud_schedules: ${JSON.stringify(ready.units)}`,
  )
  requireCondition(
    (ready.ingressUnits.im_ingress_deployment_routes ?? 0) >= 2,
    `Missing or mismatched ingress domain im_ingress_deployment_routes: ${JSON.stringify(ready.ingressUnits)}`,
  )
  requireCondition(
    ready.ingressUnits.im_ingress_scheduled_deliveries === 1,
    `Missing or mismatched ingress domain im_ingress_scheduled_deliveries: ${JSON.stringify(ready.ingressUnits)}`,
  )
  recordCheck('installed_systemd_and_phase_c_domains_ready', {
    manifestVersions: ready.manifestVersions,
    units: ready.units,
    ingressUnits: ready.ingressUnits,
    crossUidSecretDenied: true,
  })

  // 2. Stage 1 live systemd exercise (enroll, readiness, Cap 5 continuation, Cap 6 clarification pause,
  //    Cap 9 schedule single-delivery + uncertain hold + stop, Cap 12 DingTalk member/group/non-expansion + revoke).
  const stage1Script = `
import { createHash, X509Certificate } from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  AdminControlIpcClient,
  RemoteResidentAdminClient,
  deriveCloudReleaseFromLocalAuthoring,
  dingTalkPersonKey,
  generateDeviceKeyPair,
  personKey,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const execFile = promisify(execFileCb);
const FEISHU_APP = 'cli_inst_phase_c';
const FEISHU_TENANT = 'org_inst_phase_c';
const DT_CLIENT = 'ding_inst_phase_c';
const DT_CORP = 'corp_inst_phase_c';
const PROJECT = 'proj-inst-c';
const INJECT_SOCK = '/var/lib/dsh-im/ingress/inject-event.sock';
const FEISHU_LOG = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
const DT_LOG = '/var/lib/dsh-im/ingress/dingtalk-outbound.jsonl';
const FAIL_FLAG = '/var/lib/dsh-im/ingress/force-feishu-uncertain.flag';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_alice_c' };
const DAVE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_dave_c' };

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

async function waitFor(fn, label, timeoutMs = 25_000) {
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
const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256: certSha256 });
const control = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 10_000);

// Enroll Admin C
const adminKp = generateDeviceKeyPair();
const beginAdmin = await client.beginFirstAdminEnrollment({ memberId: 'admin-c', deviceLabel: 'QA Admin C', publicKeyPem: adminKp.publicKeyPem });
await control.verifySshChallenge({
  tenantId: 'tenant-a', challengeId: beginAdmin.challengeId, nonce: beginAdmin.nonce,
  memberId: 'admin-c', deviceId: beginAdmin.deviceId, publicKeyFingerprint: adminKp.publicKeyFingerprint,
  verifiedSshPrincipal: 'admin-c@host', sshKeyKind: 'admin_personal',
});
const adminDone = await client.completeFirstAdminEnrollment({
  enrollmentId: beginAdmin.enrollmentId, challengeId: beginAdmin.challengeId,
  signatureBase64: signDeviceProof(adminKp.privateKeyPem, beginAdmin.proofChallenge),
});
const adminSessionToken = adminDone.adminSession.sessionToken;

// Truthful Phase C readiness check
const readiness = await client.getOrgPhaseCReadiness(adminDone.deviceToken);
if (!readiness.scheduling.qualified || !readiness.standingTeams.qualified || !readiness.workflows.qualified) {
  throw new Error('Phase C readiness not qualified: ' + JSON.stringify(readiness));
}
if (readiness.channels.dingtalk.attachmentsStatus !== 'pending_qualification' || readiness.channels.dingtalk.approvalCardsStatus !== 'desktop_fallback_only') {
  throw new Error('Unexpected DingTalk feature status: ' + JSON.stringify(readiness.channels.dingtalk));
}

let evSeq = 0;
const makeFeishuMsg = (chatId, senderOpenId, text) => {
  evSeq += 1;
  const now = String(Date.now());
  return {
    channel: 'feishu',
    eventType: 'im.message.receive_v1',
    payload: {
      event_id: 'ev_inst_c_' + evSeq,
      create_time: now,
      app_id: FEISHU_APP,
      tenant_key: FEISHU_TENANT,
      sender: { sender_id: { open_id: senderOpenId }, sender_type: 'user', tenant_key: FEISHU_TENANT },
      message: { message_id: 'om_in_c_' + evSeq, chat_id: chatId, chat_type: 'p2p', message_type: 'text', create_time: now, content: JSON.stringify({ text }) },
    },
  };
};

const makeDtMsg = ({ conversationId, conversationType, senderId, senderStaffId, text, botMentioned }) => {
  evSeq += 1;
  const now = Date.now();
  return {
    channel: 'dingtalk',
    messageId: 'dt_stream_c_' + evSeq,
    payload: {
      msgId: 'dt_msg_c_' + evSeq,
      msgtype: 'text',
      text: { content: text },
      robotCode: DT_CLIENT,
      senderId,
      senderStaffId,
      senderCorpId: DT_CORP,
      conversationId,
      conversationType,
      chatbotUserId: '$:LWCP:dt_bot_c',
      isInAtList: Boolean(botMentioned),
      atUsers: botMentioned ? [{ dingtalkId: '$:LWCP:dt_bot_c', staffId: 'bot_staff' }] : [],
      createAt: now,
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=inst_c_' + evSeq,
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
  await injectEvent(makeFeishuMsg(dmChatId, person.value, pBegin.code));
  await waitFor(async () => {
    const st = await client.getParticipantVerificationStatus(adminSessionToken, pBegin.challenge.challengeId);
    return st.challenge.status === 'captured' ? st.challenge : null;
  }, 'Feishu DM verification ' + memberId);
  await client.confirmParticipantGrant(adminSessionToken, { challengeId: pBegin.challenge.challengeId });
  return { token: dn.deviceToken };
};

const alice = await enrollMember('alice-c', 'Alice C', ALICE, 'oc_dm_alice');
const dave = await enrollMember('dave-c', 'Dave C', DAVE, 'oc_dm_dave');

// Activate single-employee revision
const work = await mkdtemp(join(tmpdir(), 'inst-c-ws-'));
await writeFile(join(work, 'guidelines.md'), '# Installed Phase C Guidelines\\nUpstream basin threshold: 500k RMB.\\n', 'utf8');
const caps = (await client.probeCapabilities()).capabilities;
const route = caps.availableModelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-chat' };
const derivedEmp = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'employee',
    profile: {
      id: 'emp-inst-c', name: 'Installed Phase C Assistant', responsibility: 'Handle Phase C QA',
      instructions: 'Cite guidelines.md', revision: 1,
      capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
    },
  },
  tenantId: 'tenant-a', projectCode: PROJECT, workspaceDir: work,
  selectedRelativePaths: ['guidelines.md'], groupReadablePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
  defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod', enableProjectMaterialTools: true,
  desiredAudience: { dmMode: 'verified_grant_only', groupReadable: true, groupDeliveryPolicy: 'dm_only', readers: [ALICE, DAVE], approvers: [ALICE] },
  inventory: caps,
});
const subEmp = await client.submitPublicationRequest(alice.token, {
  submissionRequestId: 'inst-c-emp-1', manifest: derivedEmp.manifest, files: derivedEmp.files, audienceScope: 'narrow',
});
await client.decidePublicationRequest(adminSessionToken, {
  requestId: subEmp.request.requestId, decision: 'approve',
  expectedCandidateRevisionId: subEmp.request.candidateRevisionId,
  expectedManifestDigest: subEmp.request.manifestDigest,
  expectedAudienceDigest: subEmp.request.requestedAudienceDigest,
  expectedAudienceScope: 'narrow', autoActivate: true, enableIngress: true,
});

// Cap 5: Scoped Feishu DM continuation Turn 1 -> Turn 2
await injectEvent(makeFeishuMsg('oc_dm_alice', ALICE.value, 'INST-INIT-CONT start baseline'));
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('INST_CONT_MARKER_88')), 'Cap 5 Turn 1');
await injectEvent(makeFeishuMsg('oc_dm_alice', ALICE.value, 'INST-FOLLOWUP check carried marker'));
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('INST_CONT_CONFIRMED')), 'Cap 5 Turn 2 continuation');

// Cap 6: Trigger durable follow-up clarification (will survive systemctl restart!)
await injectEvent(makeFeishuMsg('oc_dm_alice', ALICE.value, 'INST-CLAR-ASK check grant basin'));
const savedClar = await waitFor(async () => {
  const list = await client.listCloudClarifications(alice.token, { state: 'pending' });
  return list[0] ?? null;
}, 'Cap 6 saved clarification');

// Cap 12: DingTalk Stream route config + challenge-bound member + DM reply + bound group non-expansion!
await client.configureDingTalkRoute(adminSessionToken, {
  clientId: DT_CLIENT, corpId: DT_CORP, enabled: true,
  allowGroupOriginalReply: true, proactiveDeliveryQualified: true, robotCode: 'robot_inst_phase_c',
});
const dtMemBegin = await client.beginDingTalkParticipant(adminSessionToken, {
  projectCode: PROJECT, label: 'Alice DingTalk Inst', memberId: 'alice-c',
});
await injectEvent(makeDtMsg({
  conversationId: 'cid_inst_dm_alice', conversationType: '1',
  senderId: '$:LWCP:inst_alice', senderStaffId: 'staff_inst_alice',
  text: dtMemBegin.verificationCode, botMentioned: false,
}));
await waitFor(async () => {
  const st = await client.getDingTalkParticipantStatus(adminSessionToken, dtMemBegin.challenge.challengeId);
  return st.challenge.status === 'captured' ? st.challenge : null;
}, 'DingTalk member challenge capture');
const dtMemConfirmed = await client.confirmDingTalkParticipant(adminSessionToken, dtMemBegin.challenge.challengeId);

await injectEvent(makeDtMsg({
  conversationId: 'cid_inst_dm_alice', conversationType: '1',
  senderId: '$:LWCP:inst_alice', senderStaffId: 'staff_inst_alice',
  text: 'INST-DT-DM verify DingTalk private turn', botMentioned: false,
}));
await waitFor(async () => (await readJsonl(DT_LOG)).find(e => e.kind === 'session_webhook' && JSON.stringify(e.body).includes('INST_DT_DM_REPLY_OK')), 'DingTalk DM reply');

// DingTalk bound group: opt-in group_reply, verified Alice allowed, unverified Dave rejected (no permission expansion!)
const dtGrpBegin = await client.beginDingTalkGroupBinding(adminSessionToken, {
  projectCode: PROJECT, recipientPolicy: 'group_reply', groupReadable: false,
});
await injectEvent(makeDtMsg({
  conversationId: 'cid_inst_grp_c', conversationType: '2',
  senderId: '$:LWCP:inst_alice', senderStaffId: 'staff_inst_alice',
  text: dtGrpBegin.verificationCode, botMentioned: true,
}));
await waitFor(async () => {
  const st = await client.getDingTalkGroupBindingStatus(adminSessionToken, dtGrpBegin.challenge.challengeId);
  return st.challenge.status === 'captured' ? st.challenge : null;
}, 'DingTalk group challenge capture');
await client.confirmDingTalkGroupBinding(adminSessionToken, dtGrpBegin.challenge.challengeId);

await injectEvent(makeDtMsg({
  conversationId: 'cid_inst_grp_c', conversationType: '2',
  senderId: '$:LWCP:inst_alice', senderStaffId: 'staff_inst_alice',
  text: 'INST-DT-GROUP verified member group query', botMentioned: true,
}));
await waitFor(async () => (await readJsonl(DT_LOG)).find(e => e.kind === 'session_webhook' && JSON.stringify(e.body).includes('INST_DT_GROUP_REPLY_OK')), 'DingTalk group reply for verified Alice');

const dtLogBeforeUnverified = (await readJsonl(DT_LOG)).length;
await injectEvent(makeDtMsg({
  conversationId: 'cid_inst_grp_c', conversationType: '2',
  senderId: '$:LWCP:inst_dave_unverified', senderStaffId: 'staff_inst_dave',
  text: 'INST-DT-GROUP unverified intruder attempt', botMentioned: true,
}));
await new Promise(r => setTimeout(r, 1200));
const dtLogAfterUnverified = (await readJsonl(DT_LOG)).filter(e => JSON.stringify(e.body).includes('INST_DT_GROUP_REPLY_OK'));
if (dtLogAfterUnverified.length !== 1) {
  throw new Error('Unverified DingTalk group sender received an unauthorized reply!');
}
void dtLogBeforeUnverified;

// Cap 9: Scheduler — Feishu single delivery + dedupe, DingTalk proactive platform_accepted, uncertain hold, and stop!
const { schedule: feishuSched } = await client.createSchedule(adminSessionToken, {
  projectCode: PROJECT, title: 'Inst Feishu Sched', prompt: 'INST-SCHED-FEISHU',
  timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' } }, clientTimeZone: 'UTC',
  recipient: { channel: 'feishu', appId: FEISHU_APP, enterpriseId: FEISHU_TENANT, personKey: personKey(ALICE), memberId: 'alice-c', destinationChatId: 'oc_dm_alice', destinationType: 'p2p' },
  stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
});
const { occurrence: fOcc1 } = await client.triggerSchedule(adminSessionToken, { scheduleRuleId: feishuSched.scheduleRuleId, occurrenceAtOverride: '2026-12-15T09:00:00.000Z' });
if (fOcc1.deliveryStatus !== 'sent') throw new Error('Feishu schedule occ1 failed: ' + JSON.stringify(fOcc1));
const feishuCountBeforeDup = (await readJsonl(FEISHU_LOG)).filter(e => e.text.includes('INST_SCHED_FEISHU_BODY')).length;
await client.triggerSchedule(adminSessionToken, { scheduleRuleId: feishuSched.scheduleRuleId, occurrenceAtOverride: '2026-12-15T09:00:00.000Z' });
const feishuCountAfterDup = (await readJsonl(FEISHU_LOG)).filter(e => e.text.includes('INST_SCHED_FEISHU_BODY')).length;
if (feishuCountBeforeDup !== 1 || feishuCountAfterDup !== 1) throw new Error('Duplicate schedule occurrence sent twice!');

// Trigger uncertain Feishu delivery (held without auto-replay across systemctl restart!)
await writeFile(FAIL_FLAG, '1', 'utf8');
const { occurrence: fOccUncertain } = await client.triggerSchedule(adminSessionToken, { scheduleRuleId: feishuSched.scheduleRuleId, occurrenceAtOverride: '2026-12-16T09:00:00.000Z' });
if (fOccUncertain.deliveryStatus !== 'uncertain') throw new Error('Expected uncertain delivery, got: ' + JSON.stringify(fOccUncertain));

// DingTalk proactive schedule -> platform_accepted (receiptConfirmed: false), then explicit confirm_recipient_receipt!
const { schedule: dtSched } = await client.createSchedule(adminSessionToken, {
  projectCode: PROJECT, title: 'Inst DingTalk Proactive Sched', prompt: 'INST-SCHED-DT',
  timing: { kind: 'cron', cron: { expression: '0 10 * * *', time_zone: 'UTC' } }, clientTimeZone: 'UTC',
  recipient: { channel: 'dingtalk', appId: DT_CLIENT, enterpriseId: DT_CORP, personKey: dingTalkPersonKey(DT_CLIENT, DT_CORP, '$:LWCP:inst_alice'), memberId: 'alice-c', destinationChatId: 'cid_inst_dm_alice', destinationType: 'p2p' },
  stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
});
const { occurrence: dtOcc } = await client.triggerSchedule(adminSessionToken, { scheduleRuleId: dtSched.scheduleRuleId, occurrenceAtOverride: '2026-12-15T10:00:00.000Z' });
if (dtOcc.deliveryStatus !== 'platform_accepted' || dtOcc.deliveryReceiptKind !== 'platform_accepted') {
  throw new Error('Expected DingTalk proactive platform_accepted, got: ' + JSON.stringify(dtOcc));
}
const dtReconciled = await client.reconcileScheduleOccurrence(adminSessionToken, {
  occurrenceKey: dtOcc.occurrenceKey, action: 'confirm_recipient_receipt', note: 'Verified by QA fixture',
});
if (dtReconciled.occurrence.deliveryReceiptKind !== 'recipient_confirmed') throw new Error('Recipient receipt reconciliation failed');

// Permanently stop DingTalk schedule & revoke Alice's DingTalk grant before systemctl restart!
await client.stopSchedule(adminSessionToken, { scheduleRuleId: dtSched.scheduleRuleId, reason: 'QA stop verification' });
await client.revokeDingTalkParticipant(adminSessionToken, { grantId: dtMemConfirmed.grant.grantId, reason: 'QA revocation check' });

// Save state for stage 2 after REAL systemctl restart!
await writeFile('/var/tmp/phase-c-stage1.json', JSON.stringify({
  adminSessionToken,
  adminDeviceToken: adminDone.deviceToken,
  aliceToken: alice.token,
  daveToken: dave.token,
  clarificationId: savedClar.clarificationId,
  clarificationTaskId: savedClar.taskId,
  clarificationSessionId: savedClar.sessionId,
  uncertainOccurrenceKey: fOccUncertain.occurrenceKey,
  stoppedScheduleRuleId: dtSched.scheduleRuleId,
  workDir: work,
}), { mode: 0o600 });
console.log(JSON.stringify({ ok: true, clarificationId: savedClar.clarificationId, uncertainOccurrenceKey: fOccUncertain.occurrenceKey }));
`
  const stage1Out = await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', stage1Script)
  const stage1Json = JSON.parse(stage1Out) as {
    readonly ok: boolean
    readonly clarificationId: string
    readonly uncertainOccurrenceKey: string
  }
  requireCondition(stage1Json.ok, `Stage 1 failed: ${stage1Out}`)
  recordCheck('live_phase_c_stage1_before_restart', stage1Json)

  // 3. REAL SYSTEMD RESTART OF RESIDENT SERVICE!
  await inside('systemctl', 'restart', 'dsh-im-a-resident.service')
  await waitForInstalledReady()

  // 4. Stage 2 AFTER real systemd restart:
  //    - Clarification still pending, Dave rejected, installed `octopus-cloud-cli clarification-answer` resumes exact task/session!
  //    - Uncertain delivery was NOT auto-replayed across restart -> operator reconciles confirm_delivered!
  //    - Stopped schedule stays stopped across restart!
  //    - Revoked DingTalk member stays blocked across restart!
  //    - Versioned v4 declarative workflow (`qinghe-application-checklist@1.0.0`) activates & runs live!
  const stage2Script = `
import { createHash, X509Certificate } from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import {
  RemoteResidentAdminClient,
  CLOUD_RELEASE_MANIFEST_V4,
  deriveCloudReleaseFromLocalAuthoring,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const execFile = promisify(execFileCb);
const FEISHU_APP = 'cli_inst_phase_c';
const FEISHU_TENANT = 'org_inst_phase_c';
const DT_CLIENT = 'ding_inst_phase_c';
const DT_CORP = 'corp_inst_phase_c';
const PROJECT = 'proj-inst-c';
const INJECT_SOCK = '/var/lib/dsh-im/ingress/inject-event.sock';
const FEISHU_LOG = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
const DT_LOG = '/var/lib/dsh-im/ingress/dingtalk-outbound.jsonl';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_alice_c' };

const st = JSON.parse(await readFile('/var/tmp/phase-c-stage1.json', 'utf8'));
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const certSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256: certSha256 });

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
  try { return (await readFile(path, 'utf8')).trim().split('\\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

async function waitFor(fn, label, timeoutMs = 25_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for ' + label);
}

// 1) F1: Uncertain occurrence MUST NOT have auto-replayed across systemd restart & must have persisted sendStartedAt!
const feishuSchedSendsAfterRestart = (await readJsonl(FEISHU_LOG)).filter(e => e.text.includes('INST_SCHED_FEISHU_BODY')).length;
if (feishuSchedSendsAfterRestart !== 1) {
  throw new Error('Uncertain scheduled delivery auto-replayed across restart! count=' + feishuSchedSendsAfterRestart);
}
const uncList = await client.listOrgScheduleOccurrences(st.aliceToken, { deliveryStatus: 'uncertain' });
const uncOcc = uncList.occurrences.find(o => o.occurrenceKey === st.uncertainOccurrenceKey);
if (!uncOcc) {
  throw new Error('Uncertain occurrence did not survive systemd restart');
}
if (typeof uncOcc.sendStartedAt !== 'string' || uncOcc.sendStartedAt.length === 0) {
  throw new Error('F1 violation: uncertain occurrence missing durable pre-send sendStartedAt: ' + JSON.stringify(uncOcc));
}
const reconciledUnc = await client.reconcileScheduleOccurrence(st.adminSessionToken, {
  occurrenceKey: st.uncertainOccurrenceKey, action: 'confirm_delivered', note: 'Verified after systemd restart',
});
if (reconciledUnc.occurrence.deliveryStatus !== 'sent') throw new Error('Uncertain reconciliation failed');

// 2) Stopped schedule stays stopped across systemd restart
const stoppedAttempt = await client.triggerSchedule(st.adminSessionToken, {
  scheduleRuleId: st.stoppedScheduleRuleId, occurrenceAtOverride: '2026-12-17T10:00:00.000Z',
});
if (stoppedAttempt.occurrence.executionStatus !== 'skipped_stopped') {
  throw new Error('Stopped schedule executed after restart: ' + JSON.stringify(stoppedAttempt));
}

// 3) Revoked DingTalk member stays rejected after systemd restart
const dtBeforeRevoked = (await readJsonl(DT_LOG)).length;
const now = Date.now();
await injectEvent({
  channel: 'dingtalk',
  messageId: 'dt_stream_revoked_post_restart',
  payload: {
    msgId: 'dt_msg_revoked_post_restart', msgtype: 'text', text: { content: 'INST-DT-DM after revocation' },
    robotCode: DT_CLIENT, senderId: '$:LWCP:inst_alice', senderStaffId: 'staff_inst_alice',
    senderCorpId: DT_CORP, conversationId: 'cid_inst_dm_alice', conversationType: '1',
    createAt: now, sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=revoked_1', sessionWebhookExpiredTime: now + 120_000,
  },
});
await new Promise(r => setTimeout(r, 1200));
if ((await readJsonl(DT_LOG)).length !== dtBeforeRevoked) {
  throw new Error('Revoked DingTalk member received reply after systemd restart!');
}

// 4) Clarification survived systemd restart -> Dave rejected -> Alice answers via INSTALLED octopus-cloud-cli!
let daveRejected = false;
try {
  await client.answerCloudClarification(st.daveToken, { clarificationId: st.clarificationId, answerText: 'Spoof' });
} catch { daveRejected = true; }
if (!daveRejected) throw new Error('Wrong user Dave was allowed to answer Alice clarification!');

const cliStateDir = '/var/tmp/inst-cli-state';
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
  intendedMemberId: 'alice-c', intendedDisplayName: 'Alice C', authorizedProjects: [PROJECT], intendedFeishuPerson: ALICE,
});
const cliClaim = await runInstalledCli([
  'enroll-claim', '--endpoint', 'https://127.0.0.1:8444',
  '--ca-file', '/var/lib/dsh-im/a/state/admin-cert.pem',
  '--cert-sha256', certSha256,
  '--invite-code', cliInv.inviteCode, '--device-label', 'alice-inst-cli',
]);
await client.confirmMemberEnrollment(st.adminSessionToken, {
  enrollmentId: cliClaim.enrollmentId, verificationCode: cliClaim.verificationCode,
});
await runInstalledCli(['enroll-complete']);

const cliCap = await runInstalledCli(['capabilities-phase-c']);
if (!cliCap.ok || !cliCap.readiness.workflows.qualified) throw new Error('Installed CLI capabilities-phase-c failed');
const cliDt = await runInstalledCli(['dingtalk-status']);
if (!cliDt.ok || cliDt.routeConfig.attachmentsStatus !== 'pending_qualification') throw new Error('Installed CLI dingtalk-status failed');
const cliAns = await runInstalledCli(['clarification-answer', '--clarification-id', st.clarificationId, '--answer', 'North Basin Answer']);
if (
  !cliAns.ok
  || cliAns.taskId !== st.clarificationTaskId
  || cliAns.sessionId !== st.clarificationSessionId
  || cliAns.executionStatus !== 'completed'
  || cliAns.deliveryStatus !== 'sent'
  || cliAns.deliveryReceiptKind !== 'platform_message_id'
  || cliAns.deliveryDestination !== 'oc_dm_alice'
  || !String(cliAns.resultText).includes('INST_CLAR_RESUMED_OK')
) {
  throw new Error('F3 Installed CLI clarification-answer failed: ' + JSON.stringify(cliAns));
}
const resumedFeishuEntry = await waitFor(
  async () => (await readJsonl(FEISHU_LOG)).find(e => e.chatId === 'oc_dm_alice' && e.text.includes('INST_CLAR_RESUMED_OK')),
  'F3 resumed clarification Feishu DM delivery',
);
const clarTask = await client.getCloudTask(st.aliceToken, st.clarificationTaskId);
if (
  clarTask.executionStatus !== 'completed'
  || clarTask.deliveryStatus !== 'sent'
  || clarTask.deliveryReceiptKind !== 'platform_message_id'
  || clarTask.deliveryDestination !== 'oc_dm_alice'
  || clarTask.deliveryMessageId !== resumedFeishuEntry.messageId
  || clarTask.recipientConfirmedAt !== null
  || clarTask.clarificationStatus !== 'answered'
) {
  throw new Error('F3/F3-R2 task execution/delivery settlement mismatch: ' + JSON.stringify(clarTask));
}
const cliAnsReplay = await runInstalledCli(['clarification-answer', '--clarification-id', st.clarificationId, '--answer', '  North Basin Answer  ']);
if (!cliAnsReplay.ok || cliAnsReplay.replayed !== true || cliAnsReplay.executionStatus !== 'completed' || cliAnsReplay.deliveryStatus !== 'sent') {
  throw new Error('F3-R1 matching clarification-answer replay failed: ' + JSON.stringify(cliAnsReplay));
}
let cliConflictRejected = false;
try {
  await runInstalledCli(['clarification-answer', '--clarification-id', st.clarificationId, '--answer', 'South Basin Conflicting']);
} catch (err) {
  const e = err;
  const parsedErr = e && e.stderr ? JSON.parse(String(e.stderr)) : null;
  if (e && e.code === 2 && parsedErr && parsedErr.code === 'TASK_ADMISSION_DUPLICATE' && parsedErr.statusCode === 409) {
    cliConflictRejected = true;
  }
}
if (!cliConflictRejected) {
  throw new Error('F3-R1 installed CLI did not reject conflicting repeat clarification answer with exit 2 / 409 TASK_ADMISSION_DUPLICATE');
}
const clarFeishuDeliveries = (await readJsonl(FEISHU_LOG)).filter(e => e.chatId === 'oc_dm_alice' && e.text.includes('INST_CLAR_RESUMED_OK')).length;
if (clarFeishuDeliveries !== 1) {
  throw new Error('F3/F3-R1 clarification replay/conflict duplicated Feishu DM delivery! count=' + clarFeishuDeliveries);
}
// F3-R2: Post-clarification Feishu DM continuation MUST see the CLI-resumed turn cleanly!
const postClarNow = String(Date.now());
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_inst_post_clar_cont_1', create_time: postClarNow, app_id: FEISHU_APP, tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: {
      message_id: 'om_in_post_clar_cont_1', chat_id: 'oc_dm_alice', chat_type: 'p2p', message_type: 'text',
      create_time: postClarNow, content: JSON.stringify({ text: 'INST-POST-CLAR-FOLLOWUP verify resumed clarification history' }),
    },
  },
});
await waitFor(
  async () => (await readJsonl(FEISHU_LOG)).find(e => e.chatId === 'oc_dm_alice' && e.text.includes('INST_POST_CLAR_CONT_OK')),
  'F3-R2 post-clarification DM continuation reply',
);
let cliRoleRestricted = false;
try {
  await runInstalledCli(['schedule-stop', '--schedule-rule-id', st.stoppedScheduleRuleId]);
} catch (err) {
  const e = err;
  if (e && e.code === 3 && String(e.stderr ?? '').includes('CLI_ROLE_RESTRICTED')) {
    cliRoleRestricted = true;
  }
}
if (!cliRoleRestricted) throw new Error('Installed CLI did not reject privileged schedule-stop with exit 3 CLI_ROLE_RESTRICTED');

// 5) Versioned v4 declarative workflow (qinghe-application-checklist@1.0.0) live activation & execution!
const caps = (await client.probeCapabilities()).capabilities;
const route = caps.availableModelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-chat' };
const wfDerived = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'workflow',
    workflowId: 'qinghe-application-checklist',
    workflowVersion: '1.0.0',
    profile: { id: 'emp-inst-wf-c', name: 'Installed Checklist WF', responsibility: 'Run checklist', instructions: 'Cite guidelines.md', revision: 1 },
  },
  tenantId: 'tenant-a', projectCode: PROJECT, workspaceDir: st.workDir,
  selectedRelativePaths: ['guidelines.md'], groupReadablePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
  defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
  desiredAudience: { dmMode: 'verified_grant_only', groupReadable: true, groupDeliveryPolicy: 'dm_only', readers: [ALICE], approvers: [ALICE] },
  supportedWorkflows: cliCap.readiness.workflows.supportedWorkflows,
  inventory: caps,
});
if (wfDerived.manifest.manifestVersion !== CLOUD_RELEASE_MANIFEST_V4 || !wfDerived.validation.ok) {
  throw new Error('v4 workflow manifest invalid: ' + JSON.stringify(wfDerived.validation.issues));
}
const subWf = await client.submitPublicationRequest(st.aliceToken, {
  submissionRequestId: 'inst-c-wf-1', manifest: wfDerived.manifest, files: wfDerived.files, audienceScope: 'narrow',
});
await client.decidePublicationRequest(st.adminSessionToken, {
  requestId: subWf.request.requestId, decision: 'approve',
  expectedCandidateRevisionId: subWf.request.candidateRevisionId,
  expectedManifestDigest: subWf.request.manifestDigest,
  expectedAudienceDigest: subWf.request.requestedAudienceDigest,
  expectedAudienceScope: 'narrow', autoActivate: true, enableIngress: true,
});
const wfNow = String(Date.now());
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_inst_wf_v4_1', create_time: wfNow, app_id: FEISHU_APP, tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: { message_id: 'om_in_wf_v4_1', chat_id: 'oc_dm_alice', chat_type: 'p2p', message_type: 'text', create_time: wfNow, content: JSON.stringify({ text: 'INST-WORKFLOW-V4 run Qinghe checklist' }) },
  },
});
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('INST_WF_V4_VERIFIED')), 'v4 workflow verified reply');
const wfReadiness = await client.getOrgPhaseCReadiness(st.aliceToken);
if (wfReadiness.activeTarget.dispatchKind !== 'flow' || wfReadiness.activeTarget.workflowId !== 'qinghe-application-checklist') {
  throw new Error('Active target did not reflect v4 workflow: ' + JSON.stringify(wfReadiness.activeTarget));
}
// F2: Negotiated v4 active capability status vs legacy strict Phase A response + CLI inspect
const v4CapStatus = await client.getCapabilityStatus(st.aliceToken, { includeWorkflowDetails: true });
if (
  v4CapStatus?.activeRevision?.sourceKind !== 'workflow'
  || v4CapStatus?.activeRevision?.workflowTarget?.workflowId !== 'qinghe-application-checklist'
  || v4CapStatus?.activeRevision?.workflowTarget?.workflowVersion !== '1.0.0'
) {
  throw new Error('F2 v4 capability status missing workflowTarget: ' + JSON.stringify(v4CapStatus));
}
const legacyCapStatus = await client.getCapabilityStatus(st.aliceToken);
if (
  legacyCapStatus?.activeRevision?.sourceKind !== null
  || (legacyCapStatus?.activeRevision !== null && 'workflowTarget' in legacyCapStatus.activeRevision)
) {
  throw new Error('F2 legacy capability status broke Phase A compatibility: ' + JSON.stringify(legacyCapStatus));
}
const cliInspect = await runInstalledCli(['inspect']);
if (
  !cliInspect.ok
  || cliInspect.capabilityStatus?.activeRevision?.sourceKind !== 'workflow'
  || cliInspect.capabilityStatus?.activeRevision?.workflowTarget?.workflowId !== 'qinghe-application-checklist'
) {
  throw new Error('F2 installed CLI inspect missing v4 workflow active status: ' + JSON.stringify(cliInspect.capabilityStatus));
}

await rm(st.workDir, { recursive: true, force: true }).catch(() => undefined);
console.log(JSON.stringify({
  ok: true,
  uncertainHeldAndReconciled: true,
  f1SendStartedAtPersisted: true,
  stoppedPersisted: true,
  dingTalkRevocationPersisted: true,
  clarificationResumedViaCliAfterRestart: true,
  f3ClarificationDeliverySettledAndDeduplicated: true,
  f3R1ConflictRejectedWith409AndExit2: true,
  f3R2PostClarificationDmContinuationVerified: true,
  v4WorkflowVerified: true,
  f2NegotiatedV4StatusAndLegacyCompatVerified: true,
}));
`
  const stage2Out = await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', stage2Script)
  const stage2Json = JSON.parse(stage2Out) as { readonly ok: boolean }
  requireCondition(stage2Json.ok, `Stage 2 failed: ${stage2Out}`)
  recordCheck('live_phase_c_stage2_after_systemd_restart', stage2Json)

  // 5. Verify installed `octopus-cloud-cli` locally rejects privileged Phase C mutations with exit 3!
  for (const verb of ['schedule-create', 'schedule-stop', 'dingtalk-configure', 'dingtalk-participant-confirm']) {
    const cliReject = await insideExit([
      'env', 'TMPDIR=/var/tmp', 'DSH_HOME=/opt/octopus/current/examples', 'DSH_TELEMETRY_DISABLED=1',
      '/opt/octopus/current/bin/node',
      '/opt/octopus/current/node_modules/@deepseek-ai/dsh/lib/bin.js',
      '--profile', 'octopus-cloud-cli',
      verb,
    ])
    requireCondition(
      cliReject.code === 3 && `${cliReject.stdout}\n${cliReject.stderr}`.includes('CLI_ROLE_RESTRICTED'),
      `Installed CLI did not locally reject ${verb}: code=${cliReject.code} out=${cliReject.stdout} err=${cliReject.stderr}`,
    )
  }
  recordCheck('installed_cli_phase_c_role_restricted', {
    rejectedVerbs: ['schedule-create', 'schedule-stop', 'dingtalk-configure', 'dingtalk-participant-confirm'],
    exitCode: 3,
  })

  console.log(JSON.stringify({ ok: true, arch: await inside('uname', '-m'), checks, report }, null, 2))
}

try {
  await main()
} finally {
  if (container) {
    await docker(['rm', '-f', container]).catch(() => undefined)
  }
}
