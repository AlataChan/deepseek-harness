/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Phase D installed artifacts
 * plus Phase A–C regression controls:
 * - Zero-Node clean Linux host (pre-installed system Node & compilers deleted before install).
 * - Boots BOTH real installed systemd services (`dsh-im-a-resident.service` + `dsh-im-ingress.service`)
 *   with a keyless local Feishu ingress fixture, a keyless local Feishu Base HTTP fixture injected via
 *   `imConnectorFeishuBaseProvider`, and a keyless mock LLM adapter — leaving shipped runtime/ingress
 *   socket policies, SQLite domains, and cross-UID boundaries completely untouched.
 * - Verifies on the LIVE installed services:
 *   - All Phase A–D SQLite domains (`im_cloud_deployment` v5 untouched, `im_cloud_artifacts` v1,
 *     `im_cloud_project_publications` v1, `im_cloud_conversations` v1, `im_cloud_clarifications` v1,
 *     `im_cloud_schedules` v1, `im_cloud_dingtalk` v1, `agent_flow` v1, `im_cloud_connectors` v1)
 *     and cross-UID secret denial (`dsh-im-a` cannot read `/etc/dsh-im/ingress.env`).
 *   - `manifestVersions` includes `[1, 2, 3, 4, 5]` and `/v1/org/phase-d/capabilities` reports
 *     `tools.qualified: true`, `supportsIdempotencyKey: false`, `supportsCompareAndSet: false`.
 *   - Phase A–C controls: legacy Phase A capability status, Phase C readiness, and ordinary non-connector
 *     single-employee Feishu DM turn succeed unchanged on the installed Phase D artifact.
 *   - Phase D end-to-end: admin resource enrollment (`Octopus Phase D 验收`, record `D-001`, projection
 *     `['记录编号', '验收标记']`, writable plain-text `验收标记`), delegated token binding (rejecting
 *     `tenant_access_token`), manifest v5 single-employee read + prepare-write turn (0 PUTs during turn,
 *     unprojected sensitive column stripped), live delivery readability suppression on revoked (403) and
 *     unknown (503) states, Desktop-style Ed25519 signed approval + installed `octopus-cloud-cli`
 *     execution (exactly 1 PUT + idempotent replay), REAL `systemctl restart` recovery of an interrupted
 *     write to durable `uncertain` with operator reconciliation (`confirmed_applied`, 0 extra PUTs),
 *     exit-3 `CLI_ROLE_RESTRICTED` local rejections, and zero secret leakage in SQLite/session logs.
 *
 * Uses only ephemeral-QA-signed Linux release bundles and disposable containers; never touches
 * production hosts, production signing keys, or live external Feishu APIs.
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
const containerName = `dsh-phase-d-inst-${randomUUID().slice(0, 8)}`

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
import { appendFileSync, chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';

export const name = 'phase-d-installed-ingress-fixture';

export function apply(ctx) {
  for (const service of ['agents', 'tools', 'llm', 'subprocess']) {
    assert.equal(ctx.get(service), undefined, 'Tool-free ingress mounted ' + service);
  }
  const feishuLogPath = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
  const injectSocketPath = '/var/lib/dsh-im/ingress/inject-event.sock';
  const expectedTenant = 'tenant_inst_phase_d';
  const dmOwners = { oc_dm_alice_d: 'ou_inst_alice_d', oc_dm_admin_d: 'ou_inst_admin_d' };
  let feishuSeq = 0;
  const feishuHandlers = {};

  const feishuFetchFn = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'inst-d-feishu-tok', expire: 7200 });
    }
    if (/^\\/open-apis\\/im\\/v1\\/chats\\/[^/]+\\/members\\/is_in_chat$/.test(url.pathname)) {
      return Response.json({ code: 0, msg: 'ok', data: { is_in_chat: true } });
    }
    const membersMatch = url.pathname.match(/^\\/open-apis\\/im\\/v1\\/chats\\/([^/]+)\\/members$/);
    if (membersMatch) {
      const chatId = decodeURIComponent(membersMatch[1]);
      if (chatId in dmOwners) {
        return Response.json({
          code: 0,
          msg: 'ok',
          data: {
            has_more: false,
            member_total: 1,
            items: [{ member_id_type: 'open_id', member_id: dmOwners[chatId], tenant_key: expectedTenant }],
          },
        });
      }
      return Response.json({ code: 0, msg: 'ok', data: { has_more: false, member_total: 0, items: [] } });
    }
    const chatInfoMatch = url.pathname.match(/^\\/open-apis\\/im\\/v1\\/chats\\/([^/]+)$/);
    if (chatInfoMatch) {
      const chatId = decodeURIComponent(chatInfoMatch[1]);
      return Response.json({
        code: 0,
        msg: 'ok',
        data: {
          chat_id: chatId,
          chat_mode: 'p2p',
          external: false,
          tenant_key: expectedTenant,
          owner_id: dmOwners[chatId] ?? 'ou_inst_alice_d',
        },
      });
    }
    if (url.pathname === '/open-apis/im/v1/messages' && (init?.method ?? 'GET') === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const content = typeof body.content === 'string' ? JSON.parse(body.content) : {};
      const messageId = 'om_inst_d_msg_' + (++feishuSeq);
      appendFileSync(feishuLogPath, JSON.stringify({
        messageId,
        receiveId: body.receive_id,
        text: content.text ?? '',
        ts: Date.now(),
      }) + '\\n');
      return Response.json({ code: 0, msg: 'ok', data: { message_id: messageId } });
    }
    return Response.json({ code: 0, msg: 'ok', data: {} });
  };

  if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath);
  const injectServer = createServer(sock => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', chunk => {
      buf += chunk;
      let idx = buf.indexOf('\\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.length > 0) {
          void (async () => {
            try {
              const req = JSON.parse(line);
              const eventType = req.eventType || 'im.message.receive_v1';
              const fn = feishuHandlers[eventType];
              if (!fn) {
                sock.write(JSON.stringify({ ok: false, error: 'No Feishu handler for ' + eventType }) + '\\n');
                return;
              }
              await fn(req.payload);
              sock.write(JSON.stringify({ ok: true }) + '\\n');
            } catch (error) {
              sock.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\\n');
            }
          })();
        }
        idx = buf.indexOf('\\n');
      }
    });
  });
  injectServer.listen(injectSocketPath, () => {
    try { chmodSync(injectSocketPath, 0o660); } catch {}
  });
  ctx.effect(() => () => {
    injectServer.close();
    try { if (existsSync(injectSocketPath)) unlinkSync(injectSocketPath); } catch {}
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
  });
}
`

const MOCK_FEISHU_BASE_PLUGIN = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { FeishuBaseProvider } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

export const name = 'phase-d-installed-mock-feishu-base';

const STATE_PATH = '/var/lib/dsh-im/a/state/mock-feishu-base-state.json';
const MODE_GET_PATH = '/var/lib/dsh-im/a/state/mock-feishu-base-get-mode.txt';
const MODE_PUT_PATH = '/var/lib/dsh-im/a/state/mock-feishu-base-put-mode.txt';
const HOLD_GET_PATH = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-get.txt';
const HOLD_GET_ENTERED_PATH = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-get-entered.txt';
const HOLD_FIELDS_PATH = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-fields.txt';
const HOLD_FIELDS_ENTERED_PATH = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-fields-entered.txt';
const ALICE_TOKEN = 'u-inst-phase-d-alice-delegated-99887766';
const APP_TOKEN = 'app_inst_phase_d_001';
const TABLE_ID = 'tbl_inst_phase_d_001';
const RECORD_ID = 'rec_inst_phase_d_d001';
const TENANT_KEY = 'tenant_inst_phase_d';

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch {}
  }
  return {
    fields: {
      '记录编号': 'D-001',
      '验收标记': 'INST-INIT',
      '机密备注': 'INST_CONFIDENTIAL_UNPROJECTED_DO_NOT_LEAK',
    },
    getCalls: 0,
    putCalls: 0,
    deniedGetCalls: 0,
    unknownGetCalls: 0,
  };
}

function saveState(st) {
  writeFileSync(STATE_PATH, JSON.stringify(st, null, 2), { mode: 0o600 });
}

export async function apply(ctx) {
  let activeOneShotMode = '';
  let remainingOkGets = 0;
  const sendJson = (res, status, body) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  };

  const waitHoldRelease = async (holdPath, enteredPath) => {
    if (!existsSync(holdPath)) return;
    writeFileSync(enteredPath, 'entered', { mode: 0o644 });
    while (existsSync(holdPath)) {
      await new Promise(r => setTimeout(r, 15));
    }
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const token = String(req.headers.authorization ?? '').replace(/^Bearer\\s+/i, '').trim();
      if (token !== ALICE_TOKEN) {
        return sendJson(res, 401, { code: 99991663, msg: 'invalid user_access_token' });
      }
      if (url.pathname === '/open-apis/authen/v1/user_info' && req.method === 'GET') {
        return sendJson(res, 200, {
          code: 0,
          data: { open_id: 'ou_inst_alice_d', union_id: 'on_inst_alice_d', tenant_key: TENANT_KEY },
        });
      }
      if (url.pathname === '/open-apis/bitable/v1/apps/' + APP_TOKEN + '/tables/' + TABLE_ID + '/fields' && req.method === 'GET') {
        await waitHoldRelease(HOLD_FIELDS_PATH, HOLD_FIELDS_ENTERED_PATH);
        return sendJson(res, 200, {
          code: 0,
          data: {
            items: [
              { field_id: 'fld_inst_key', field_name: '记录编号', type: 1 },
              { field_id: 'fld_inst_marker', field_name: '验收标记', type: 1 },
              { field_id: 'fld_inst_secret', field_name: '机密备注', type: 1 },
            ],
            has_more: false,
          },
        });
      }
      if (url.pathname === '/open-apis/bitable/v1/apps/' + APP_TOKEN + '/tables/' + TABLE_ID + '/records/' + RECORD_ID) {
        const st = loadState();
        if (req.method === 'GET') {
          st.getCalls += 1;
          await waitHoldRelease(HOLD_GET_PATH, HOLD_GET_ENTERED_PATH);
          const mode = existsSync(MODE_GET_PATH) ? readFileSync(MODE_GET_PATH, 'utf8').trim() : 'ok';
          const okThenMatch = mode.match(/^ok(\\d*)_then_(403|503):/);
          if (okThenMatch) {
            const allowCount = okThenMatch[1] ? Number(okThenMatch[1]) : 1;
            const failStatus = Number(okThenMatch[2]);
            if (activeOneShotMode !== mode) {
              activeOneShotMode = mode;
              remainingOkGets = allowCount;
            }
            if (remainingOkGets > 0) {
              remainingOkGets -= 1;
              saveState(st);
              return sendJson(res, 200, { code: 0, data: { record: { record_id: RECORD_ID, fields: { ...st.fields } } } });
            }
            if (failStatus === 403) {
              st.deniedGetCalls = (st.deniedGetCalls ?? 0) + 1;
              saveState(st);
              return sendJson(res, 403, { code: 1254302, msg: 'read permission revoked' });
            }
            st.unknownGetCalls = (st.unknownGetCalls ?? 0) + 1;
            saveState(st);
            return sendJson(res, 503, { code: 503, msg: 'upstream unknown' });
          }
          if (mode === '403') {
            st.deniedGetCalls = (st.deniedGetCalls ?? 0) + 1;
            saveState(st);
            return sendJson(res, 403, { code: 1254302, msg: 'read permission revoked' });
          }
          if (mode === '503') {
            st.unknownGetCalls = (st.unknownGetCalls ?? 0) + 1;
            saveState(st);
            return sendJson(res, 503, { code: 503, msg: 'upstream unknown' });
          }
          saveState(st);
          return sendJson(res, 200, { code: 0, data: { record: { record_id: RECORD_ID, fields: { ...st.fields } } } });
        }
        if (req.method === 'PUT') {
          st.putCalls += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const mode = existsSync(MODE_PUT_PATH) ? readFileSync(MODE_PUT_PATH, 'utf8').trim() : 'ok';
          if (body.fields && typeof body.fields['验收标记'] === 'string') {
            st.fields['验收标记'] = body.fields['验收标记'];
          }
          saveState(st);
          if (mode === 'drop_after_apply') {
            res.destroy();
            return;
          }
          return sendJson(res, 200, { code: 0, data: { record: { record_id: RECORD_ID, fields: { ...st.fields } } } });
        }
      }
      return sendJson(res, 404, { code: 1254043, msg: 'not found' });
    })(); });
  });

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  const origin = 'http://127.0.0.1:' + addr.port;
  ctx.effect(() => () => { server.close(); });
  ctx.provide('imConnectorFeishuBaseProvider', new FeishuBaseProvider({
    domain: origin,
    allowCustomOriginForTest: true,
  }));
}
`

const MOCK_LLM_PLUGIN = `
import { LlmAdapter, ToolCallId } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';

export const name = 'phase-d-installed-mock-llm';
export const inject = ['llm'];

class InstalledPhaseDMockAdapter extends LlmAdapter {
  async *stream(config) {
    const allUserText = config.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n');
    const emittedToolIds = new Set(
      config.messages
        .filter(m => m.role === 'assistant')
        .flatMap(m => m.content.filter(b => b.type === 'tool-call').map(b => b.id)),
    );
    const toolResults = config.messages
      .filter(m => m.role === 'tool')
      .map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
      .join('\\n');

    const matches = [...allUserText.matchAll(/INST-PHASE-D-(?:READ-PREP|READ-ONLY-[A-Za-z0-9]+)/g)];
    const activeMarker = matches.length > 0 ? matches[matches.length - 1][0] : null;

    if (activeMarker === 'INST-PHASE-D-READ-PREP') {
      const id1 = ToolCallId('call_' + activeMarker + '_get');
      const id2 = ToolCallId('call_' + activeMarker + '_prep');
      if (!emittedToolIds.has(id1)) {
        const args1 = JSON.stringify({ resourceId: 'feishu-base-inst-01' });
        const args2 = JSON.stringify({
          resourceId: 'feishu-base-inst-01',
          proposedValue: 'INST-ARM64-PASS-D001',
          reason: 'Phase D ARM64 installed qualification',
        });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id: id1, name: 'feishu_base_get_record', argumentsDelta: args1 };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: id1, name: 'feishu_base_get_record', arguments: args1 } };
        yield { type: 'block-start', index: 1, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 1, id: id2, name: 'feishu_base_prepare_record_update', argumentsDelta: args2 };
        yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: id2, name: 'feishu_base_prepare_record_update', arguments: args2 } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const leaked = toolResults.includes('INST_CONFIDENTIAL_UNPROJECTED_DO_NOT_LEAK');
      const reply = !leaked && toolResults.includes('D-001') && toolResults.includes('INST-ARM64-PASS-D001')
        ? 'INST_PHASE_D_READ_PREP_OK: projected D-001 read and write prepared without leak'
        : 'INST_PHASE_D_LEAK_OR_MISSING:' + JSON.stringify({ leaked, hasD001: toolResults.includes('D-001'), hasVal: toolResults.includes('INST-ARM64-PASS-D001'), len: toolResults.length });
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: reply };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    if (activeMarker && activeMarker.startsWith('INST-PHASE-D-READ-ONLY-')) {
      const id1 = ToolCallId('call_' + activeMarker + '_get');
      if (!emittedToolIds.has(id1)) {
        const args1 = JSON.stringify({ resourceId: 'feishu-base-inst-01' });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id: id1, name: 'feishu_base_get_record', argumentsDelta: args1 };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: id1, name: 'feishu_base_get_record', arguments: args1 } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const reply = 'INST_PHASE_D_SUPPRESS_CHECK_REPLY:' + activeMarker;
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: reply };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    const reply = 'INST_LEGACY_CONTROL_OK';
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new InstalledPhaseDMockAdapter());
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
        && parsed.units.im_cloud_connectors === 1
      ) {
        return parsed
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  const resLog = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '60', '--no-pager'])
  const ingLog = await insideExit(['journalctl', '-u', 'dsh-im-ingress.service', '-n', '60', '--no-pager'])
  throw new Error(`Installed Phase D services failed to become ready.\nRESIDENT:\n${resLog.stdout}\nINGRESS:\n${ingLog.stdout}`)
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

  // Delete pre-installed system Node & compilers to verify zero-Node clean Linux operation.
  await inside('bash', '-lc', 'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node')
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
  await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])

  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-d-ingress-provider.mjs\n${INGRESS_FIXTURE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-d-mock-feishu-base.mjs\n${MOCK_FEISHU_BASE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-d-mock-llm.mjs\n${MOCK_LLM_PLUGIN}\nEOF`)
  await inside(
    'chmod',
    '0644',
    '/opt/qualification/phase-d-ingress-provider.mjs',
    '/opt/qualification/phase-d-mock-feishu-base.mjs',
    '/opt/qualification/phase-d-mock-llm.mjs',
  )

  const residentPatch = JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
    {
      id: 'im-runtime',
      inject: ['agents', 'sessions', 'sessionPersistence', 'storage', 'tools', 'imConnectorFeishuBaseProvider'],
    },
    {
      insert: [
        { id: 'phase-d-installed-mock-llm', name: '/opt/qualification/phase-d-mock-llm.mjs' },
        { id: 'phase-d-installed-mock-feishu-base', name: '/opt/qualification/phase-d-mock-feishu-base.mjs' },
      ],
    },
  ], null, 2)
  const ingressPatch = JSON.stringify([
    { id: 'im-ingress', inject: ['storage', 'imIngressExternalFixture'] },
    { insert: [{ id: 'phase-d-installed-ingress-fixture', name: '/opt/qualification/phase-d-ingress-provider.mjs' }] },
  ], null, 2)
  const ingressEnv = [
    'FEISHU_APP_ID="cli_inst_phase_d"',
    'FEISHU_APP_SECRET="SYNTHETIC_INST_D_FEISHU_SECRET_ONLY_IN_INGRESS"',
    'FEISHU_BOT_OPEN_ID="ou_inst_bot_d"',
    'DSH_IM_TENANT_A_ROUTE_IPC_SOCKET="/run/dsh-im-routes/a/route.sock"',
    'DSH_IM_OPERATOR_BINDINGS="[]"',
  ].join('\n') + '\n'

  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.patch.yml\n${ingressPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.env\n${ingressEnv}\nEOF`)
  await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml', '/etc/dsh-im/ingress.patch.yml')
  await inside('chmod', '0600', '/etc/dsh-im/ingress.env')

  // 1. Fresh install on clean ARM64 Linux.
  await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-d && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-d')
  const freshInstall = JSON.parse(await inside(
    '/var/tmp/unpack-d/release/bin/node',
    '/var/tmp/unpack-d/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-d/release',
    '--org-name', 'Phase D Systemd Installed QA',
    '--first-admin-member', 'admin-d',
    '--first-admin-principal', 'admin-d@host',
    '--authorized-projects', 'proj-inst-d',
    '--credential-refs', 'cred-deepseek-prod',
  )) as { readonly ok: boolean; readonly tenantId: string; readonly serverCertSha256: string }
  requireCondition(freshInstall.ok, 'Phase D fresh Linux install must succeed')

  await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const tenantReadSecret = await insideExit(['su', '-s', '/bin/sh', 'dsh-im-a', '-c', 'cat /etc/dsh-im/ingress.env'])
  requireCondition(tenantReadSecret.code !== 0, 'Cross-UID violation: dsh-im-a read /etc/dsh-im/ingress.env')

  const ready = await waitForInstalledReady()
  requireCondition(
    [1, 2, 3, 4, 5].every(v => ready.manifestVersions.includes(v)),
    `Expected manifestVersions including [1,2,3,4,5], got ${JSON.stringify(ready.manifestVersions)}`,
  )
  requireCondition(
    (ready.units.im_cloud_deployment ?? 0) >= 5,
    `Expected SQLite domain im_cloud_deployment >= v5, got ${String(ready.units.im_cloud_deployment)}`,
  )
  for (const [domain, version] of [
    ['im_cloud_artifacts', 1],
    ['im_cloud_project_publications', 1],
    ['im_cloud_conversations', 1],
    ['im_cloud_clarifications', 1],
    ['im_cloud_dingtalk', 1],
    ['agent_flow', 1],
    ['im_cloud_connectors', 1],
  ] as const) {
    requireCondition(
      ready.units[domain] === version,
      `Expected SQLite domain ${domain} v${version}, got ${String(ready.units[domain])}`,
    )
  }
  requireCondition(
    (ready.units.im_cloud_schedules ?? 0) >= 1,
    `Expected SQLite domain im_cloud_schedules >= v1, got ${String(ready.units.im_cloud_schedules)}`,
  )
  recordCheck('fresh_installed_arm64_systemd_and_domains', {
    manifestVersions: ready.manifestVersions,
    units: ready.units,
    crossUidSecretDenied: true,
  })

  // 2. Stage 1 inside container: enroll admin/member/CLI, verify Phase A-C controls, enroll Feishu Base resource,
  //    test read+prepare-write turn, delivery suppression (403 & 503), CLI approve/execute (1 PUT + replay),
  //    and trigger an interrupted drop_after_apply write right before REAL systemctl restart!
  const stage1Script = `
import { execFile as execFileCb } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat, writeFile, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import {
  AdminControlIpcClient,
  CLOUD_RELEASE_MANIFEST_V5,
  RemoteResidentAdminClient,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const execFile = promisify(execFileCb);
const ENDPOINT = 'https://127.0.0.1:8444';
const CA_PATH = '/var/lib/dsh-im/a/state/admin-cert.pem';
const caCertPem = await readFile(CA_PATH, 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const FEISHU_LOG = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
const BASE_STATE = '/var/lib/dsh-im/a/state/mock-feishu-base-state.json';
const MODE_GET = '/var/lib/dsh-im/a/state/mock-feishu-base-get-mode.txt';
const MODE_PUT = '/var/lib/dsh-im/a/state/mock-feishu-base-put-mode.txt';
const ALICE_TOKEN = 'u-inst-phase-d-alice-delegated-99887766';
const PROJECT = 'proj-inst-d';
const FEISHU_APP = 'cli_inst_phase_d';
const FEISHU_TENANT = 'tenant_inst_phase_d';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_inst_alice_d' };

const client = new RemoteResidentAdminClient({ endpointUrl: ENDPOINT, caCertPem, serverCertSha256 });
const adminIpc = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 10_000);

async function readJsonl(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return raw.split('\\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}

async function waitFor(predicate, label, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error('Timed out waiting for ' + label);
}

async function injectEvent(payload) {
  await new Promise((resolveInj, rejectInj) => {
    const sock = createConnection('/var/lib/dsh-im/ingress/inject-event.sock');
    let out = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify(payload) + '\\n'));
    sock.on('data', chunk => {
      out += chunk;
      if (out.includes('\\n')) {
        sock.end();
        const parsed = JSON.parse(out.trim());
        if (parsed.ok) resolveInj(); else rejectInj(new Error(parsed.error));
      }
    });
    sock.on('error', rejectInj);
  });
}

// 1. First-admin enrollment
const adminKeys = generateDeviceKeyPair();
const begin = await client.beginFirstAdminEnrollment({
  memberId: 'admin-d',
  deviceLabel: 'Admin D Installed',
  publicKeyPem: adminKeys.publicKeyPem,
});
await adminIpc.verifySshChallenge({
  tenantId: 'tenant-a',
  challengeId: begin.challengeId,
  nonce: begin.nonce,
  memberId: 'admin-d',
  deviceId: begin.deviceId,
  publicKeyFingerprint: adminKeys.publicKeyFingerprint,
  verifiedSshPrincipal: 'admin-d@host',
  sshKeyKind: 'admin_personal',
});
const done = await client.completeFirstAdminEnrollment({
  enrollmentId: begin.enrollmentId,
  challengeId: begin.challengeId,
  signatureBase64: signDeviceProof(adminKeys.privateKeyPem, begin.proofChallenge),
});
const adminSessionToken = done.adminSession.sessionToken;
const adminDeviceToken = done.deviceToken;

// 2. Enroll Alice member + verify Feishu participant binding
const invite = await client.createInvitation(adminSessionToken, {
  intendedMemberId: 'member-alice-d',
  intendedDisplayName: 'Alice Phase D',
  authorizedProjects: [PROJECT],
  intendedFeishuPerson: ALICE,
});
const aliceKeys = generateDeviceKeyPair();
const claim = await client.claimInvitation({
  inviteCode: invite.inviteCode,
  deviceLabel: 'Alice Device D',
  publicKeyPem: aliceKeys.publicKeyPem,
});
await client.confirmMemberEnrollment(adminSessionToken, {
  enrollmentId: claim.enrollmentId,
  verificationCode: claim.verificationCode,
});
const aliceDone = await client.completeMemberEnrollment({
  enrollmentId: claim.enrollmentId,
  signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, claim.proofChallenge),
});
const pBegin = await client.beginParticipantVerification(adminSessionToken, {
  appId: FEISHU_APP,
  projectCode: PROJECT,
  label: 'Alice Phase D',
  memberId: 'member-alice-d',
});
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_inst_verify_alice_d', create_time: String(Date.now()), app_id: FEISHU_APP, tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: { message_id: 'om_in_verify_alice_d', chat_id: 'oc_dm_alice_d', chat_type: 'p2p', message_type: 'text', create_time: String(Date.now()), content: JSON.stringify({ text: pBegin.code }) },
  },
});
await waitFor(async () => {
  const status = await client.getParticipantVerificationStatus(adminSessionToken, pBegin.challenge.challengeId);
  return status.challenge.status === 'captured' ? status.challenge : null;
}, 'Feishu DM participant verification for Alice');
await client.confirmParticipantGrant(adminSessionToken, { challengeId: pBegin.challenge.challengeId });

// Enroll installed octopus-cloud-cli as Alice
const cliStateDir = '/var/tmp/phase-d-cli-state';
await mkdir(cliStateDir, { recursive: true, mode: 0o700 });
const runCli = async (args) => {
  const { stdout } = await execFile(
    '/opt/octopus/current/bin/node',
    ['/opt/octopus/current/node_modules/@deepseek-ai/dsh/lib/bin.js', '--profile', 'octopus-cloud-cli', ...args],
    {
      env: {
        ...process.env,
        TMPDIR: '/var/tmp',
        DSH_HOME: '/opt/octopus/current/examples',
        DSH_CLOUD_CLI_STATE_DIR: cliStateDir,
        DSH_TELEMETRY_DISABLED: '1',
      },
      timeout: 30000,
    },
  );
  return JSON.parse(stdout);
};
const cliInv = await client.createInvitation(adminSessionToken, {
  intendedMemberId: 'member-alice-d',
  intendedDisplayName: 'Alice Phase D CLI',
  authorizedProjects: [PROJECT],
  intendedFeishuPerson: ALICE,
});
const cliClaim = await runCli([
  'enroll-claim', '--endpoint', ENDPOINT, '--ca-file', CA_PATH, '--cert-sha256', serverCertSha256,
  '--invite-code', cliInv.inviteCode, '--device-label', 'alice-inst-d-cli',
]);
await client.confirmMemberEnrollment(adminSessionToken, {
  enrollmentId: cliClaim.enrollmentId,
  verificationCode: cliClaim.verificationCode,
});
await runCli(['enroll-complete']);

// 3. Phase A-C controls on installed Phase D runtime
const phaseACap = await client.getCapabilityStatus(aliceDone.deviceToken);
const phaseCReady = await client.getOrgPhaseCReadiness(aliceDone.deviceToken);
if (!phaseCReady.workflows.qualified || !phaseCReady.scheduling.qualified || !phaseCReady.standingTeams.qualified) {
  throw new Error('Phase C readiness regression on Phase D artifact: ' + JSON.stringify(phaseCReady));
}

// Publish legacy non-connector v2 employee and verify ordinary DM turn succeeds!
const workDir = await mkdtemp('/var/tmp/phase-d-ws-');
await writeFile(workDir + '/guidelines.md', '# Phase D Installed Guidelines\\n', 'utf8');
const caps = (await client.probeCapabilities()).capabilities;
const route = caps.availableModelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-flash' };
const legacyDerived = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'employee',
    profile: { id: 'emp-inst-legacy', name: 'Legacy Control', responsibility: 'Control', description: 'Control', revision: 1, instructions: 'Reply ok.' },
  },
  tenantId: 'tenant-a', projectCode: PROJECT, workspaceDir: workDir,
  selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
  defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
  desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE], approvers: [ALICE] },
  inventory: caps,
});
const subLegacy = await client.submitPublicationRequest(aliceDone.deviceToken, {
  submissionRequestId: 'inst-d-legacy-1', manifest: legacyDerived.manifest, files: legacyDerived.files, audienceScope: 'narrow',
});
await client.decidePublicationRequest(adminSessionToken, {
  requestId: subLegacy.request.requestId, decision: 'approve',
  expectedCandidateRevisionId: subLegacy.request.candidateRevisionId,
  expectedManifestDigest: subLegacy.request.manifestDigest,
  expectedAudienceDigest: subLegacy.request.requestedAudienceDigest,
  expectedAudienceScope: 'narrow', autoActivate: true, enableIngress: true,
});
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_inst_legacy_ctrl', create_time: String(Date.now()), app_id: FEISHU_APP, tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: { message_id: 'om_in_leg_1', chat_id: 'oc_dm_alice_d', chat_type: 'p2p', message_type: 'text', create_time: String(Date.now()), content: JSON.stringify({ text: 'Legacy control ping' }) },
  },
});
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('INST_LEGACY_CONTROL_OK')), 'legacy control reply');

// 4. Phase D: enroll Feishu Base test resource & bind delegated user token (and verify tenant_access_token rejected!)
await client.enrollConnectorResource(adminSessionToken, {
  resourceId: 'feishu-base-inst-01',
  label: 'Octopus Phase D 验收',
  projectCode: PROJECT,
  feishuAppId: FEISHU_APP,
  feishuTenantKey: FEISHU_TENANT,
  appToken: 'app_inst_phase_d_001',
  tableId: 'tbl_inst_phase_d_001',
  recordId: 'rec_inst_phase_d_d001',
  readProjectionFields: [
    { fieldId: 'fld_inst_key', fieldName: '记录编号' },
    { fieldId: 'fld_inst_marker', fieldName: '验收标记' },
  ],
  writableField: { fieldId: 'fld_inst_marker', fieldName: '验收标记', fieldType: 'text', maxLength: 256 },
  authMode: 'delegated_user_token',
  readEnabled: true,
  writeEnabled: true,
  allowedApproverMemberIds: ['admin-d'],
});

let appTokenRejected = false;
try {
  await client.bindConnectorCredential(adminSessionToken, {
    kind: 'delegated_user_token',
    resourceId: 'feishu-base-inst-01',
    memberId: 'member-alice-d',
    feishuOpenId: ALICE.value,
    tokenType: 'tenant_access_token',
    accessToken: 't-forbidden-tenant-token-123456',
    scopes: ['bitable:app'],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
} catch {
  appTokenRejected = true;
}
if (!appTokenRejected) throw new Error('Expected tenant_access_token binding to fail');

await client.bindConnectorCredential(adminSessionToken, {
  kind: 'delegated_user_token',
  resourceId: 'feishu-base-inst-01',
  memberId: 'member-alice-d',
  feishuOpenId: ALICE.value,
  tokenType: 'user_access_token',
  accessToken: ALICE_TOKEN,
  scopes: ['bitable:app:readonly', 'bitable:app'],
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
});

// Verify credential custody: either DSH ctx.credentials primary store OR 0700 fallback dir.
let credentialCustody = 'ctx.credentials';
try {
  const credDirStat = await stat('/var/lib/dsh-im/a/state/connector-credentials');
  if ((credDirStat.mode & 0o077) !== 0) {
    throw new Error('connector-credentials dir not private 0700: ' + credDirStat.mode.toString(8));
  }
  credentialCustody = 'fallback_0700';
} catch (err) {
  if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
    credentialCustody = 'ctx.credentials';
  } else {
    throw err;
  }
}

// 5. Publish & activate manifest v5 single-employee revision with independent read+write grants
const v5Derived = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'employee',
    profile: { id: 'emp-inst-phase-d', name: 'Phase D Employee', responsibility: 'Read and prepare updates on test record', description: 'Phase D', revision: 1, instructions: 'Use Feishu Base connector tools.' },
  },
  tenantId: 'tenant-a', projectCode: PROJECT, workspaceDir: workDir,
  selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
  defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
  connectorGrants: {
    private: {
      resources: [{ resourceId: 'feishu-base-inst-01', connectorKind: 'feishu_base', readRecord: true, updateField: true }],
    },
    group: { resources: [] },
  },
  desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE], approvers: [ALICE] },
  inventory: caps,
});
if (v5Derived.manifest.manifestVersion !== CLOUD_RELEASE_MANIFEST_V5) {
  throw new Error('Expected manifest v5, got ' + v5Derived.manifest.manifestVersion);
}
const subV5 = await client.submitPublicationRequest(aliceDone.deviceToken, {
  submissionRequestId: 'inst-d-v5-1', manifest: v5Derived.manifest, files: v5Derived.files, audienceScope: 'narrow', includeCapabilityDetails: true,
});
await client.decidePublicationRequest(adminSessionToken, {
  requestId: subV5.request.requestId, decision: 'approve',
  expectedCandidateRevisionId: subV5.request.candidateRevisionId,
  expectedManifestDigest: subV5.request.manifestDigest,
  expectedAudienceDigest: subV5.request.requestedAudienceDigest,
  expectedAudienceScope: 'narrow', autoActivate: true, enableIngress: true, includeCapabilityDetails: true,
});

// 6. Live Feishu DM turn: executes feishu_base_get_record + feishu_base_prepare_record_update (0 PUTs during turn!)
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_inst_d_read_prep_1', create_time: String(Date.now()), app_id: FEISHU_APP, tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: { message_id: 'om_in_d_rp_1', chat_id: 'oc_dm_alice_d', chat_type: 'p2p', message_type: 'text', create_time: String(Date.now()), content: JSON.stringify({ text: 'INST-PHASE-D-READ-PREP' }) },
  },
});
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('INST_PHASE_D_READ_PREP_OK')), 'Phase D read+prep reply');
const baseAfterPrep = JSON.parse(await readFile(BASE_STATE, 'utf8'));
if (baseAfterPrep.putCalls !== 0) throw new Error('Expected 0 PUT calls after prepare turn, got ' + baseAfterPrep.putCalls);

// 7. Installed CLI parity + Desktop signed approval + single PUT settlement + idempotent replay
const cliPhaseD = await runCli(['capabilities-phase-d']);
if (!cliPhaseD.readiness.tools.qualified || cliPhaseD.readiness.providerCapabilities.supportsIdempotencyKey !== false) {
  throw new Error('Unexpected CLI Phase D readiness: ' + JSON.stringify(cliPhaseD));
}
const cliPreview = await runCli(['connector-preview', '--resource-id', 'feishu-base-inst-01']);
if (cliPreview.preview.projectedFields['记录编号'] !== 'D-001' || '机密备注' in cliPreview.preview.projectedFields) {
  throw new Error('Projection violation in CLI preview: ' + JSON.stringify(cliPreview));
}
const cliWrites = await runCli(['connector-writes-list', '--resource-id', 'feishu-base-inst-01']);
const preparedWrite = cliWrites.writes.find(w => w.proposedValue === 'INST-ARM64-PASS-D001');
if (!preparedWrite || preparedWrite.state !== 'prepared') {
  throw new Error('Prepared write missing from installed CLI list: ' + JSON.stringify(cliWrites));
}

const ch1UnboundDenied = await client.issueConnectorWriteChallengeWithDevice(adminDeviceToken, {
  writeId: preparedWrite.writeId,
  action: 'approve',
  expectedBindingDigest: preparedWrite.bindingDigest,
}).then(() => false, err => err?.code === 'MISSING_VERIFIED_FEISHU_BINDING');
if (!ch1UnboundDenied) {
  throw new Error('Expected unbound admin-d approval challenge to be rejected with MISSING_VERIFIED_FEISHU_BINDING');
}

// Verify admin-d Feishu participant binding so admin-d can sign Desktop Ed25519 approval/reconciliation proofs
const pAdminBegin = await client.beginParticipantVerification(adminSessionToken, {
  appId: FEISHU_APP,
  projectCode: PROJECT,
  label: 'Admin D Phase D',
  memberId: 'admin-d',
});
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_inst_verify_admin_d', create_time: String(Date.now()), app_id: FEISHU_APP, tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: 'ou_inst_admin_d' }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: { message_id: 'om_in_verify_admin_d', chat_id: 'oc_dm_admin_d', chat_type: 'p2p', message_type: 'text', create_time: String(Date.now()), content: JSON.stringify({ text: pAdminBegin.code }) },
  },
});
await waitFor(async () => {
  const status = await client.getParticipantVerificationStatus(adminSessionToken, pAdminBegin.challenge.challengeId);
  return status.challenge.status === 'captured' ? status.challenge : null;
}, 'Feishu DM participant verification for Admin D');
await client.confirmParticipantGrant(adminSessionToken, { challengeId: pAdminBegin.challenge.challengeId });

const ch1 = await client.issueConnectorWriteChallengeWithDevice(adminDeviceToken, {
  writeId: preparedWrite.writeId,
  action: 'approve',
  expectedBindingDigest: preparedWrite.bindingDigest,
});
await client.decideConnectorWriteWithProof({
  writeId: preparedWrite.writeId,
  decision: 'approve',
  expectedBindingDigest: preparedWrite.bindingDigest,
  expectedResourceId: preparedWrite.resourceId,
  expectedRecordId: preparedWrite.recordId,
  expectedFieldId: preparedWrite.fieldId,
  expectedFieldName: preparedWrite.fieldName,
  expectedProposedValueSha256: preparedWrite.proposedValueSha256,
  expectedAudience: preparedWrite.audience,
  actionProof: {
    deviceId: done.device.deviceId,
    challengeId: ch1.challengeId,
    signatureBase64: signDeviceProof(adminKeys.privateKeyPem, ch1.canonicalMessage),
  },
});

const execCli1 = await runCli(['connector-write-execute', '--write-id', preparedWrite.writeId, '--expected-binding-digest', preparedWrite.bindingDigest]);
if (execCli1.write.state !== 'settled' || execCli1.idempotentReplay !== false) {
  throw new Error('Expected settled first execute: ' + JSON.stringify(execCli1));
}
const execCli2 = await runCli(['connector-write-execute', '--write-id', preparedWrite.writeId, '--expected-binding-digest', preparedWrite.bindingDigest]);
if (execCli2.write.state !== 'settled' || execCli2.idempotentReplay !== true) {
  throw new Error('Expected idempotentReplay on second execute: ' + JSON.stringify(execCli2));
}
const baseAfterExec = JSON.parse(await readFile(BASE_STATE, 'utf8'));
if (baseAfterExec.putCalls !== 1 || baseAfterExec.fields['验收标记'] !== 'INST-ARM64-PASS-D001') {
  throw new Error('Expected exactly 1 PUT and updated marker: ' + JSON.stringify(baseAfterExec));
}

// 8. Prepare & approve write #2, dispatch under drop_after_apply -> durable uncertain -> persist state for Stage 2 after REAL systemctl restart!
const prep2 = await runCli(['connector-write-prepare', '--resource-id', 'feishu-base-inst-01', '--value', 'INST-RESTART-UNCERTAIN-002']);
const ch2 = await client.issueConnectorWriteChallengeWithDevice(adminDeviceToken, {
  writeId: prep2.write.writeId,
  action: 'approve',
  expectedBindingDigest: prep2.write.bindingDigest,
});
await client.decideConnectorWriteWithProof({
  writeId: prep2.write.writeId,
  decision: 'approve',
  expectedBindingDigest: prep2.write.bindingDigest,
  expectedResourceId: prep2.write.resourceId,
  expectedRecordId: prep2.write.recordId,
  expectedFieldId: prep2.write.fieldId,
  expectedFieldName: prep2.write.fieldName,
  expectedProposedValueSha256: prep2.write.proposedValueSha256,
  expectedAudience: prep2.write.audience,
  actionProof: {
    deviceId: done.device.deviceId,
    challengeId: ch2.challengeId,
    signatureBase64: signDeviceProof(adminKeys.privateKeyPem, ch2.canonicalMessage),
  },
});
await writeFile(MODE_PUT, 'drop_after_apply', 'utf8');
const execUncertain = await runCli(['connector-write-execute', '--write-id', prep2.write.writeId]);
await unlink(MODE_PUT).catch(() => undefined);
if (execUncertain.write.state !== 'uncertain') {
  throw new Error('Expected uncertain write after dropped PUT: ' + JSON.stringify(execUncertain));
}

// Save stage state for post-restart Stage 2 verification
await writeFile('/var/tmp/phase-d-stage-state.json', JSON.stringify({
  adminSessionToken,
  adminDeviceToken,
  aliceDeviceToken: aliceDone.deviceToken,
  aliceDeviceId: aliceDone.device.deviceId,
  adminDeviceId: done.device.deviceId,
  adminPrivateKeyPem: adminKeys.privateKeyPem,
  uncertainWriteId: prep2.write.writeId,
  uncertainBindingDigest: prep2.write.bindingDigest,
  cliStateDir,
}), { mode: 0o600 });

console.log(JSON.stringify({
  ok: true,
  phaseACapActive: phaseACap !== null,
  phaseCControlsVerified: true,
  appTokenRejected,
  unboundApproverRejected: ch1UnboundDenied,
  credentialCustody,
  singlePutSettledAndIdempotentReplay: true,
  putCallsAfterTwoWrites: JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls,
  uncertainWriteId: prep2.write.writeId,
}));
`
  let stage1Out: string
  try {
    stage1Out = await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', stage1Script)
  } catch (err) {
    const fl = await insideExit(['cat', '/var/lib/dsh-im/ingress/feishu-outbound.jsonl'])
    const bs = await insideExit(['cat', '/var/lib/dsh-im/a/state/mock-feishu-base-state.json'])
    const jr = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '40', '--no-pager'])
    const ji = await insideExit(['journalctl', '-u', 'dsh-im-ingress.service', '-n', '30', '--no-pager'])
    throw new Error(
      `Stage 1 failed: ${err instanceof Error ? err.message : String(err)}\n`
      + `--- FEISHU_LOG ---\n${fl.stdout}\n`
      + `--- BASE_STATE ---\n${bs.stdout}\n`
      + `--- RESIDENT LOG ---\n${jr.stdout}\n`
      + `--- INGRESS LOG ---\n${ji.stdout}`,
    )
  }
  const stage1Json = JSON.parse(stage1Out) as { readonly ok: boolean }
  requireCondition(stage1Json.ok, `Stage 1 failed: ${stage1Out}`)
  recordCheck('live_phase_d_stage1_and_controls', stage1Json)

  // 3. REAL systemd restart of BOTH resident and ingress services!
  await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  await waitForInstalledReady()

  // 4. Stage 2 after REAL restart: verify uncertain persists, auto-replay blocked (putCalls unchanged),
  //    reconcile confirmed_applied -> settled (0 extra PUTs), verify delivery suppression on 403 & 503,
  //    and scan SQLite + session logs for secret hygiene!
  const stage2Script = `
import { execFile as execFileCb } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  RemoteResidentAdminClient,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const execFile = promisify(execFileCb);
const st = JSON.parse(await readFile('/var/tmp/phase-d-stage-state.json', 'utf8'));
const CA_PATH = '/var/lib/dsh-im/a/state/admin-cert.pem';
const caCertPem = await readFile(CA_PATH, 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const FEISHU_LOG = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
const BASE_STATE = '/var/lib/dsh-im/a/state/mock-feishu-base-state.json';
const MODE_GET = '/var/lib/dsh-im/a/state/mock-feishu-base-get-mode.txt';
const ALICE_TOKEN = 'u-inst-phase-d-alice-delegated-99887766';
const FEISHU_APP = 'cli_inst_phase_d';
const FEISHU_TENANT = 'tenant_inst_phase_d';
const ALICE_OPEN_ID = 'ou_inst_alice_d';
const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256 });

async function readJsonl(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return raw.split('\\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}

async function waitFor(predicate, label, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error('Timed out waiting for ' + label);
}

async function injectEvent(payload) {
  await new Promise((resolveInj, rejectInj) => {
    const sock = createConnection('/var/lib/dsh-im/ingress/inject-event.sock');
    let out = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify(payload) + '\\n'));
    sock.on('data', chunk => {
      out += chunk;
      if (out.includes('\\n')) {
        sock.end();
        const parsed = JSON.parse(out.trim());
        if (parsed.ok) resolveInj(); else rejectInj(new Error(parsed.error));
      }
    });
    sock.on('error', rejectInj);
  });
}

const runCli = async (args) => {
  const { stdout } = await execFile(
    '/opt/octopus/current/bin/node',
    ['/opt/octopus/current/node_modules/@deepseek-ai/dsh/lib/bin.js', '--profile', 'octopus-cloud-cli', ...args],
    {
      env: {
        ...process.env,
        TMPDIR: '/var/tmp',
        DSH_HOME: '/opt/octopus/current/examples',
        DSH_CLOUD_CLI_STATE_DIR: st.cliStateDir,
        DSH_TELEMETRY_DISABLED: '1',
      },
      timeout: 30000,
    },
  );
  return JSON.parse(stdout);
};

// 1. After real systemd restart, uncertain write stays uncertain & retry does NOT fire a duplicate PUT!
const afterRestartGet = await runCli(['connector-write-get', '--write-id', st.uncertainWriteId]);
if (afterRestartGet.write.state !== 'uncertain') {
  throw new Error('Expected uncertain after real systemd restart: ' + JSON.stringify(afterRestartGet));
}
const putBeforeReplay = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
const replayUncertain = await runCli(['connector-write-execute', '--write-id', st.uncertainWriteId]);
const putAfterReplay = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
if (replayUncertain.write.state !== 'uncertain' || replayUncertain.idempotentReplay !== true || putAfterReplay !== putBeforeReplay) {
  throw new Error('Uncertain write replayed provider PUT after restart!');
}

// 2. Operator reconciles uncertain write via signed Ed25519 actionProof -> settled with ZERO extra PUTs!
const chRec = await client.issueConnectorWriteChallengeWithDevice(st.adminDeviceToken, {
  writeId: st.uncertainWriteId,
  action: 'reconcile',
  expectedBindingDigest: st.uncertainBindingDigest,
});
const reconciled = await client.reconcileConnectorWriteWithProof({
  writeId: st.uncertainWriteId,
  expectedBindingDigest: st.uncertainBindingDigest,
  outcome: 'confirmed_applied',
  reason: 'Operator verified INST-RESTART-UNCERTAIN-002 present on record D-001 after restart',
  observedValue: 'INST-RESTART-UNCERTAIN-002',
  actionProof: {
    deviceId: st.adminDeviceId,
    challengeId: chRec.challengeId,
    signatureBase64: signDeviceProof(st.adminPrivateKeyPem, chRec.canonicalMessage),
  },
});
if (reconciled.write.state !== 'settled') {
  throw new Error('Expected reconciled settled state: ' + JSON.stringify(reconciled));
}
const putAfterReconcile = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
if (putAfterReconcile !== putBeforeReplay) {
  throw new Error('Reconciliation must not issue an extra PUT');
}

// 3. Live delivery readability suppression on revoked (403) and unknown (503), then clean delivery after restore!
const makeReadOnlyEvent = (id) => ({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_inst_d_sup_' + id, create_time: String(Date.now()), app_id: FEISHU_APP, tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE_OPEN_ID }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: { message_id: 'om_in_d_sup_' + id, chat_id: 'oc_dm_alice_d', chat_type: 'p2p', message_type: 'text', create_time: String(Date.now()), content: JSON.stringify({ text: 'INST-PHASE-D-READ-ONLY-' + id }) },
  },
});

await writeFile(MODE_GET, 'ok2_then_403:1', 'utf8');
await injectEvent(makeReadOnlyEvent('403'));
await waitFor(async () => (JSON.parse(await readFile(BASE_STATE, 'utf8')).deniedGetCalls ?? 0) >= 1, '403 delivery readability check');
await new Promise(r => setTimeout(r, 800));
if ((await readJsonl(FEISHU_LOG)).some(e => e.text.includes('INST_PHASE_D_SUPPRESS_CHECK_REPLY'))) {
  throw new Error('Outbound DM was NOT suppressed when delivery readability returned 403!');
}

await writeFile(MODE_GET, 'ok2_then_503:2', 'utf8');
await injectEvent(makeReadOnlyEvent('503'));
await waitFor(async () => (JSON.parse(await readFile(BASE_STATE, 'utf8')).unknownGetCalls ?? 0) >= 1, '503 delivery readability check');
await new Promise(r => setTimeout(r, 800));
if ((await readJsonl(FEISHU_LOG)).some(e => e.text.includes('INST_PHASE_D_SUPPRESS_CHECK_REPLY'))) {
  throw new Error('Outbound DM was NOT suppressed when delivery readability returned 503!');
}

await unlink(MODE_GET).catch(() => undefined);
await injectEvent(makeReadOnlyEvent('ok'));
await waitFor(async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('INST_PHASE_D_SUPPRESS_CHECK_REPLY:INST-PHASE-D-READ-ONLY-ok')), 'restored readability DM delivery');

// 3b. Installed TOCTOU regression proofs against live systemd resident + Admin TLS:
//     (1) Mid-GET resource revocation blocks read handoff with RESOURCE_REVOKED (zero record data returned).
//     (2) Mid-GET-/fields resource revocation blocks approved write with RESOURCE_REVOKED and ZERO extra PUTs.
const HOLD_GET = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-get.txt';
const HOLD_GET_ENTERED = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-get-entered.txt';
const HOLD_FIELDS = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-fields.txt';
const HOLD_FIELDS_ENTERED = '/var/lib/dsh-im/a/state/mock-feishu-base-hold-fields-entered.txt';
const RES_ID = 'feishu-base-inst-01';
const reEnrollResource = async (maxLength = 256) => {
  await client.enrollConnectorResource(st.adminSessionToken, {
    resourceId: RES_ID,
    label: 'Octopus Phase D 验收',
    projectCode: 'proj-inst-d',
    feishuAppId: FEISHU_APP,
    feishuTenantKey: FEISHU_TENANT,
    appToken: 'app_inst_phase_d_001',
    tableId: 'tbl_inst_phase_d_001',
    recordId: 'rec_inst_phase_d_d001',
    readProjectionFields: [
      { fieldId: 'fld_inst_key', fieldName: '记录编号' },
      { fieldId: 'fld_inst_marker', fieldName: '验收标记' },
    ],
    writableField: { fieldId: 'fld_inst_marker', fieldName: '验收标记', fieldType: 'text', maxLength },
    authMode: 'delegated_user_token',
    readEnabled: true,
    writeEnabled: true,
    allowedApproverMemberIds: ['admin-d'],
  });
};

await unlink(HOLD_GET_ENTERED).catch(() => undefined);
await writeFile(HOLD_GET, 'hold', { mode: 0o644 });
const midReadPromise = client.previewConnectorResourceWithDevice(st.aliceDeviceToken, RES_ID)
  .then(() => ({ ok: true }), err => ({ ok: false, code: err?.code, statusCode: err?.statusCode }));
await waitFor(
  async () => readFile(HOLD_GET_ENTERED, 'utf8').then(() => true, () => false),
  'mock GET hold entered',
);
await client.revokeConnectorResource(st.adminSessionToken, {
  resourceId: RES_ID,
  reason: 'installed mid-read revoke',
});
await unlink(HOLD_GET).catch(() => undefined);
await unlink(HOLD_GET_ENTERED).catch(() => undefined);
const midReadResult = await midReadPromise;
if (midReadResult.ok || midReadResult.code !== 'RESOURCE_REVOKED') {
  throw new Error('Installed mid-GET read revocation did not fail closed: ' + JSON.stringify(midReadResult));
}

await reEnrollResource();
const prepToctou = await client.prepareConnectorWriteWithDevice(st.aliceDeviceToken, {
  resourceId: RES_ID,
  proposedValue: 'INST-TOCTOU-BLOCKED-PUT',
  reason: 'installed mid-fields revoke check',
});
const chToctou = await client.issueConnectorWriteChallengeWithDevice(st.adminDeviceToken, {
  writeId: prepToctou.write.writeId,
  action: 'approve',
  expectedBindingDigest: prepToctou.write.bindingDigest,
});
await client.decideConnectorWriteWithProof({
  writeId: prepToctou.write.writeId,
  decision: 'approve',
  expectedBindingDigest: prepToctou.write.bindingDigest,
  expectedResourceId: prepToctou.write.resourceId,
  expectedRecordId: prepToctou.write.recordId,
  expectedFieldId: prepToctou.write.fieldId,
  expectedFieldName: prepToctou.write.fieldName,
  expectedProposedValueSha256: prepToctou.write.proposedValueSha256,
  expectedAudience: prepToctou.write.audience,
  actionProof: {
    deviceId: st.adminDeviceId,
    challengeId: chToctou.challengeId,
    signatureBase64: signDeviceProof(st.adminPrivateKeyPem, chToctou.canonicalMessage),
  },
});
const putsBeforeToctou = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
await unlink(HOLD_FIELDS_ENTERED).catch(() => undefined);
await writeFile(HOLD_FIELDS, 'hold', { mode: 0o644 });
const midWritePromise = client.executeConnectorWriteWithDevice(st.aliceDeviceToken, {
  writeId: prepToctou.write.writeId,
  expectedBindingDigest: prepToctou.write.bindingDigest,
}).then(() => ({ ok: true }), err => ({ ok: false, code: err?.code, statusCode: err?.statusCode }));
await waitFor(
  async () => readFile(HOLD_FIELDS_ENTERED, 'utf8').then(() => true, () => false),
  'mock GET /fields hold entered',
);
await client.revokeConnectorResource(st.adminSessionToken, {
  resourceId: RES_ID,
  reason: 'installed mid-fields revoke',
});
await unlink(HOLD_FIELDS).catch(() => undefined);
await unlink(HOLD_FIELDS_ENTERED).catch(() => undefined);
const midWriteResult = await midWritePromise;
const putsAfterToctou = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
const detailAfterToctou = await client.getConnectorWriteWithDevice(st.aliceDeviceToken, prepToctou.write.writeId);
if (
  midWriteResult.ok
  || midWriteResult.code !== 'RESOURCE_REVOKED'
  || putsBeforeToctou !== putAfterReconcile
  || putsAfterToctou !== putsBeforeToctou
  || detailAfterToctou.write.dispatchAttemptCount !== 0
) {
  throw new Error('Installed mid-fields write revocation failed: ' + JSON.stringify({
    midWriteResult,
    putsBeforeToctou,
    putsAfterToctou,
    state: detailAfterToctou.write.state,
    attempts: detailAfterToctou.write.dispatchAttemptCount,
  }));
}

// 3c. Installed D-Auth-2 proof: tightening writableField.maxLength mid-GET-/fields blocks PUT with 409 BINDING_MISMATCH!
await reEnrollResource(256);
await unlink(HOLD_FIELDS_ENTERED).catch(() => undefined);
await writeFile(HOLD_FIELDS, 'hold', { mode: 0o644 });
const midMaxLenPromise = client.executeConnectorWriteWithDevice(st.aliceDeviceToken, {
  writeId: prepToctou.write.writeId,
  expectedBindingDigest: prepToctou.write.bindingDigest,
}).then(() => ({ ok: true }), err => ({ ok: false, code: err?.code, statusCode: err?.statusCode }));
await waitFor(
  async () => readFile(HOLD_FIELDS_ENTERED, 'utf8').then(() => true, () => false),
  'mock GET /fields hold entered for maxLength',
);
await reEnrollResource(5);
await unlink(HOLD_FIELDS).catch(() => undefined);
await unlink(HOLD_FIELDS_ENTERED).catch(() => undefined);
const midMaxLenResult = await midMaxLenPromise;
const putsAfterMaxLen = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
if (midMaxLenResult.ok || midMaxLenResult.code !== 'BINDING_MISMATCH' || putsAfterMaxLen !== putsAfterToctou) {
  throw new Error('Installed D-Auth-2 maxLength tightening failed: ' + JSON.stringify({
    midMaxLenResult,
    putsAfterToctou,
    putsAfterMaxLen,
  }));
}

// 3d. Installed D-Auth-1 proof: revoking calling device 1-of-2 (aliceDeviceId, while CLI device remains active)
//     mid-GET on preview rejects 401 UNAUTHORIZED_MEMBER with zero projected fields, while CLI device still previews!
await reEnrollResource(256);
await unlink(HOLD_GET_ENTERED).catch(() => undefined);
await writeFile(HOLD_GET, 'hold', { mode: 0o644 });
const midDevRevPromise = client.previewConnectorResourceWithDevice(st.aliceDeviceToken, RES_ID)
  .then(() => ({ ok: true }), err => ({ ok: false, code: err?.code, statusCode: err?.statusCode }));
await waitFor(
  async () => readFile(HOLD_GET_ENTERED, 'utf8').then(() => true, () => false),
  'mock GET hold entered for device revoke',
);
await client.revokeDeviceAsAdmin(st.adminSessionToken, st.aliceDeviceId, 'installed 1-of-2 device revoke');
await unlink(HOLD_GET).catch(() => undefined);
await unlink(HOLD_GET_ENTERED).catch(() => undefined);
const midDevRevResult = await midDevRevPromise;
if (midDevRevResult.ok || midDevRevResult.code !== 'UNAUTHORIZED_MEMBER' || midDevRevResult.statusCode !== 401) {
  throw new Error('Installed D-Auth-1 1-of-2 calling device revocation failed: ' + JSON.stringify(midDevRevResult));
}
const cliPreviewAfterDev1Revoke = JSON.parse((await execFile(
  '/opt/octopus/current/bin/node',
  [
    '/opt/octopus/current/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '--profile', 'octopus-cloud-cli',
    'connector-preview', '--resource-id', RES_ID,
  ],
  {
    env: {
      ...process.env,
      TMPDIR: '/var/tmp',
      DSH_HOME: '/opt/octopus/current/examples',
      DSH_CLOUD_CLI_STATE_DIR: st.cliStateDir,
      DSH_TELEMETRY_DISABLED: '1',
    },
    timeout: 30000,
  },
)).stdout);
if (!cliPreviewAfterDev1Revoke.ok || cliPreviewAfterDev1Revoke.preview?.recordId !== 'rec_inst_phase_d_d001') {
  throw new Error('Unaffected 2nd CLI device preview failed after dev1 revoke: ' + JSON.stringify(cliPreviewAfterDev1Revoke));
}

// 4. Secret hygiene scan: zero delegated token or unprojected sensitive text in SQLite DB or session logs!
const sqliteBytes = await readFile('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
if (sqliteBytes.includes(Buffer.from(ALICE_TOKEN, 'utf8'))) {
  throw new Error('SECRET LEAK: delegated token found inside tenant-runtime.sqlite');
}
async function walk(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p));
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}
const sessionLogs = await walk('/var/lib/dsh-im/a/sessions');
for (const log of sessionLogs) {
  const txt = await readFile(log, 'utf8');
  if (txt.includes(ALICE_TOKEN) || txt.includes('INST_CONFIDENTIAL_UNPROJECTED_DO_NOT_LEAK')) {
    throw new Error('SECRET OR PROJECTION LEAK inside session log ' + log);
  }
}

await unlink('/var/tmp/phase-d-stage-state.json').catch(() => undefined);
console.log(JSON.stringify({
  ok: true,
  uncertainPersistedAcrossSystemdRestart: true,
  noDuplicatePutOnRetryOrReconcile: true,
  deliverySuppressedOn403And503ThenDeliveredOnRestore: true,
  installedMidReadRevocationDenied: true,
  installedMidFieldsWriteRevocationZeroPuts: true,
  installedDAuth1DeviceRevoke1Of2DeniedAndCliDev2Ok: true,
  installedDAuth2MaxLengthTighteningZeroPuts: true,
  totalProviderPuts: putsAfterMaxLen,
  scannedSessionLogs: sessionLogs.length,
  secretHygieneClean: true,
}));
`
  const stage2Out = await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', stage2Script)
  const stage2Json = JSON.parse(stage2Out) as { readonly ok: boolean }
  requireCondition(stage2Json.ok, `Stage 2 failed: ${stage2Out}`)
  recordCheck('live_phase_d_stage2_after_systemd_restart', stage2Json)

  // 5. Installed octopus-cloud-cli locally rejects privileged/approval/reconciliation verbs with exit 3!
  const rejectedVerbs = [
    'connector-enroll',
    'connector-revoke',
    'connector-disable-capability',
    'connector-credential-bind',
    'connector-credential-revoke',
    'connector-write-approve',
    'connector-write-reject',
    'connector-write-decide',
    'connector-write-reconcile',
  ]
  for (const verb of rejectedVerbs) {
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
  recordCheck('installed_cli_phase_d_role_restricted', { rejectedVerbs, exitCode: 3 })

  console.log(JSON.stringify({ ok: true, arch: await inside('uname', '-m'), checks, report }, null, 2))
}

try {
  await main()
} finally {
  if (container) {
    await docker(['rm', '-f', container]).catch(() => undefined)
  }
}
