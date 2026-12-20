/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Phase D populated connector
 * upgrade, fail-closed binary rollback to the pre-Phase-D legacy Phase C release,
 * idempotent repeat recovery, live legacy Phase C boot, and re-upgrade carry-forward
 * reconciliation.
 *
 * Uses only ephemeral-QA-signed Linux release bundles and disposable containers; never touches
 * production hosts, production signing keys, or live external Feishu APIs.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
let cachedLegacyPhaseCRef: string | undefined
const context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const tarballPath = resolve(
  process.argv[4] ?? join(repo, 'dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz'),
)
const containerName = `dsh-phase-d-rb-${randomUUID().slice(0, 8)}`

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

async function insideExit(
  command: readonly string[],
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, ...command],
      { env: scrubbedParentEnv(), timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    )
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    const err = error as { readonly code?: number; readonly stdout?: string; readonly stderr?: string }
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? '').trim(),
    }
  }
}

async function resolveLegacyPhaseCRef(): Promise<string> {
  if (cachedLegacyPhaseCRef !== undefined) return cachedLegacyPhaseCRef
  const explicit = process.env.DSH_LEGACY_PHASE_C_REF?.trim()
  let candidate = explicit && explicit.length > 0 ? explicit : ''
  if (candidate.length === 0) {
    const logOut = (await execute('git', [
      '-C', repo, 'log', '--reverse', '-S', 'CLOUD_RELEASE_MANIFEST_V5',
      '--format=%P', '--', 'packages/experimental/im-feishu/src/cloud-release.ts',
    ])).stdout
    candidate = logOut.trim().split(/\s+/)[0] ?? ''
  }
  requireCondition(candidate.length > 0, 'Unable to resolve pre-Phase-D legacy Phase C baseline git ref')
  const releaseSource = (await execute('git', [
    '-C', repo, 'show', `${candidate}:packages/experimental/im-feishu/src/cloud-release.ts`,
  ])).stdout
  requireCondition(
    releaseSource.includes('CLOUD_RELEASE_MANIFEST_V4') && !releaseSource.includes('CLOUD_RELEASE_MANIFEST_V5'),
    `Legacy Phase C ref '${candidate}' must implement v4 without v5`,
  )
  cachedLegacyPhaseCRef = candidate
  return candidate
}

async function stageRealLegacyPhaseCRelease(targetReleaseDir: string): Promise<string> {
  const phaseCRef = await resolveLegacyPhaseCRef()
  const hostStage = await mkdtemp(join(tmpdir(), 'pd-legacy-c-'))
  try {
    await execute('sh', [
      '-c',
      `git -C ${JSON.stringify(repo)} archive ${JSON.stringify(phaseCRef)} packages/experimental/im-feishu scripts/linux-release/octopus-linux-install.mjs scripts/linux-release/octopus-store-recovery.mjs | tar -x -C ${JSON.stringify(hostStage)}`,
    ])
    await symlink(join(repo, 'node_modules'), join(hostStage, 'node_modules'))
    await symlink(
      join(repo, 'packages/experimental/im-feishu/node_modules'),
      join(hostStage, 'packages/experimental/im-feishu/node_modules'),
    )
    const cPkgDir = join(hostStage, 'packages/experimental/im-feishu')
    await writeFile(
      join(cPkgDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2024', module: 'ESNext', moduleResolution: 'Bundler', strict: true } }),
    )
    const cTsdownCfg = join(cPkgDir, 'tsdown.phase-c.mjs')
    await writeFile(
      cTsdownCfg,
      `export default [
  'index', 'admin-register', 'store-recovery', 'runtime-plugin', 'ingress-plugin',
  'gateway-plugin', 'rollback-plugin', 'desktop', 'card-channel', 'cloud-cli-plugin', 'attachment-parser-worker',
].map(entry => ({
  entry: { [entry]: \`src/\${entry}.ts\` },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  outputOptions: { codeSplitting: false },
  dts: false,
  clean: false,
}));\n`,
    )
    await execute(join(repo, 'node_modules/.bin/tsdown'), ['--config', cTsdownCfg], {
      cwd: cPkgDir,
      timeout: 120_000,
    })

    await inside(
      'bash',
      '-lc',
      `rm -rf /var/tmp/unpack-legacy-c ${targetReleaseDir} && mkdir -p /var/tmp/unpack-legacy-c && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-legacy-c && mv /var/tmp/unpack-legacy-c/release ${targetReleaseDir}`,
    )
    await inside(
      'rm',
      '-rf',
      `${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib`,
    )
    await docker([
      'cp',
      join(cPkgDir, 'lib'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib`,
    ])
    await docker([
      'cp',
      join(cPkgDir, 'package.json'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/package.json`,
    ])
    await docker([
      'cp',
      join(hostStage, 'scripts/linux-release/octopus-linux-install.mjs'),
      `${container}:${targetReleaseDir}/scripts/octopus-linux-install.mjs`,
    ])
    await docker([
      'cp',
      join(hostStage, 'scripts/linux-release/octopus-store-recovery.mjs'),
      `${container}:${targetReleaseDir}/scripts/octopus-store-recovery.mjs`,
    ])
    await inside(`${targetReleaseDir}/bin/node`, '--input-type=module', '-e', `
      import { readFileSync, writeFileSync } from 'node:fs';
      const p = ${JSON.stringify(`${targetReleaseDir}/release-meta.json`)};
      const meta = JSON.parse(readFileSync(p, 'utf8'));
      meta.buildId = String(meta.buildId) + '-legacy-phase-c';
      writeFileSync(p, JSON.stringify(meta, null, 2) + '\\n');
    `)
    await inside('chmod', '-R', 'a+rX', targetReleaseDir)
    return phaseCRef
  } finally {
    await rm(hostStage, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function unpackPhaseDReleaseVariant(dir: string, suffix: string): Promise<void> {
  await inside('bash', '-lc', `rm -rf ${dir} && mkdir -p ${dir} && tar -xzf /var/tmp/bundle/release.tar.gz -C ${dir}`)
  await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    const p = ${JSON.stringify(`${dir}/release/release-meta.json`)};
    const meta = JSON.parse(readFileSync(p, 'utf8'));
    meta.buildId = String(meta.buildId) + ${JSON.stringify(suffix)};
    writeFileSync(p, JSON.stringify(meta, null, 2) + '\\n');
  `)
}

const INGRESS_FIXTURE_PLUGIN = `
import { appendFileSync, chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';

export const name = 'phase-d-rollback-ingress-fixture';

export function apply(ctx) {
  const feishuLogPath = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
  const injectSocketPath = '/var/lib/dsh-im/ingress/inject-event.sock';
  const expectedTenant = 'tenant_rb_phase_d';
  const dmOwners = { oc_dm_alice_rb: 'ou_rb_alice', oc_dm_admin_rb: 'ou_rb_admin' };
  let seq = 0;
  const handlers = {};

  const feishuFetchFn = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, msg: 'ok', tenant_access_token: 'rb-feishu-tok', expire: 7200 });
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
          owner_id: dmOwners[chatId] ?? 'ou_rb_alice',
        },
      });
    }
    if (url.pathname === '/open-apis/im/v1/messages' && (init?.method ?? 'GET') === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const content = typeof body.content === 'string' ? JSON.parse(body.content) : {};
      const messageId = 'om_rb_msg_' + (++seq);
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
              const fn = handlers[req.eventType || 'im.message.receive_v1'];
              if (!fn) {
                sock.write(JSON.stringify({ ok: false, error: 'Missing handler' }) + '\\n');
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
              if (typeof fn === 'function') handlers[k] = fn;
            }
            return this;
          },
          invoke: async (payload) => {
            const handler = handlers[payload?.header?.event_type || 'im.message.receive_v1'];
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

export const name = 'phase-d-rollback-mock-feishu-base';

const STATE_PATH = '/var/lib/dsh-im/a/state/mock-rb-base-state.json';
const MODE_PUT_PATH = '/var/lib/dsh-im/a/state/mock-rb-base-put-mode.txt';
const ALICE_TOKEN = 'u-rb-phase-d-alice-delegated-77665544';
const APP_TOKEN = 'app_rb_phase_d_001';
const TABLE_ID = 'tbl_rb_phase_d_001';
const RECORD_ID = 'rec_rb_phase_d_d001';
const TENANT_KEY = 'tenant_rb_phase_d';

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch {}
  }
  return {
    fields: { '记录编号': 'D-001', '验收标记': 'RB-INIT', '机密备注': 'RB_SECRET_UNPROJECTED' },
    getCalls: 0,
    putCalls: 0,
  };
}

function saveState(st) {
  writeFileSync(STATE_PATH, JSON.stringify(st, null, 2), { mode: 0o600 });
}

export async function apply(ctx) {
  const mod = await import('/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js');
  if (typeof mod.FeishuBaseProvider !== 'function') {
    // Legacy Phase C runtime does not use imConnectorFeishuBaseProvider.
    ctx.provide('imConnectorFeishuBaseProvider', {});
    return;
  }

  const sendJson = (res, status, body) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const token = String(req.headers.authorization ?? '').replace(/^Bearer\\s+/i, '').trim();
      if (token !== ALICE_TOKEN) {
        return sendJson(res, 401, { code: 99991663, msg: 'invalid user_access_token' });
      }
      if (url.pathname === '/open-apis/authen/v1/user_info' && req.method === 'GET') {
        return sendJson(res, 200, {
          code: 0,
          data: { open_id: 'ou_rb_alice', union_id: 'on_rb_alice', tenant_key: TENANT_KEY },
        });
      }
      if (url.pathname === '/open-apis/bitable/v1/apps/' + APP_TOKEN + '/tables/' + TABLE_ID + '/fields' && req.method === 'GET') {
        return sendJson(res, 200, {
          code: 0,
          data: {
            items: [
              { field_id: 'fld_rb_key', field_name: '记录编号', type: 1 },
              { field_id: 'fld_rb_marker', field_name: '验收标记', type: 1 },
              { field_id: 'fld_rb_secret', field_name: '机密备注', type: 1 },
            ],
            has_more: false,
          },
        });
      }
      if (url.pathname === '/open-apis/bitable/v1/apps/' + APP_TOKEN + '/tables/' + TABLE_ID + '/records/' + RECORD_ID) {
        const st = loadState();
        if (req.method === 'GET') {
          st.getCalls += 1;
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
    });
  });

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  const origin = 'http://127.0.0.1:' + addr.port;
  ctx.effect(() => () => { server.close(); });
  ctx.provide('imConnectorFeishuBaseProvider', new mod.FeishuBaseProvider({
    domain: origin,
    allowCustomOriginForTest: true,
  }));
}
`

const MOCK_LLM_PLUGIN = `
import { LlmAdapter, ToolCallId } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';

export const name = 'phase-d-rollback-mock-llm';
export const inject = ['llm'];

class RollbackMockAdapter extends LlmAdapter {
  async *stream(config) {
    const allUserText = (config?.messages ?? [])
      .filter(m => m.role === 'user')
      .flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text))
      .join('\\n');
    const emittedToolIds = new Set(
      (config?.messages ?? [])
        .filter(m => m.role === 'assistant')
        .flatMap(m => (m.content ?? []).filter(b => b.type === 'tool-call').map(b => b.id)),
    );
    const toolResults = (config?.messages ?? [])
      .filter(m => m.role === 'tool')
      .map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
      .join('\\n');
    const matches = [...allUserText.matchAll(/RB-MASK-(?:READ|SIBLING-WRITE)-CHECK/g)];
    const marker = matches.length > 0 ? matches[matches.length - 1][0] : null;

    if (marker === 'RB-MASK-READ-CHECK') {
      const callId = ToolCallId('call_rb_mask_read');
      if (!emittedToolIds.has(callId)) {
        const args = JSON.stringify({ resourceId: 'res-rb-active' });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'feishu_base_get_record', argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'feishu_base_get_record', arguments: args } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const reply = toolResults.includes('D-001') ? 'RB_MASK_READ_BYPASSED' : 'RB_MASK_READ_BLOCKED';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: reply };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    if (marker === 'RB-MASK-SIBLING-WRITE-CHECK') {
      const callId = ToolCallId('call_rb_mask_prep');
      if (!emittedToolIds.has(callId)) {
        const args = JSON.stringify({
          resourceId: 'res-rb-active',
          proposedValue: 'RB-SIBLING-PREP-OK',
          reason: 'Verify unmasked sibling update_field works after rollback/re-upgrade',
        });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'feishu_base_prepare_record_update', argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'feishu_base_prepare_record_update', arguments: args } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const reply = toolResults.includes('RB-SIBLING-PREP-OK') ? 'RB_SIBLING_PREP_OK' : ('RB_SIBLING_PREP_FAIL:' + toolResults);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: reply };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    const reply = 'RB_MOCK_OK';
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new RollbackMockAdapter());
}
`

async function waitForResidentReady(expectPhaseD: boolean): Promise<{
  readonly manifestVersions: readonly number[]
  readonly units: Record<string, number>
}> {
  for (let i = 0; i < 90; i += 1) {
    const probe = await insideExit([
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
       console.log(JSON.stringify({
         status: caps.status,
         manifestVersions: caps.body?.capabilities?.manifestVersions ?? [],
         units: Object.fromEntries(rows.map(r => [r.name, r.version])),
       }));`,
    ])
    if (probe.code === 0 && probe.stdout.length > 0) {
      const parsed = JSON.parse(probe.stdout) as {
        readonly status: number
        readonly manifestVersions: readonly number[]
        readonly units: Record<string, number>
      }
      const hasV5 = parsed.manifestVersions.includes(5)
      if (
        parsed.status === 200
        && (expectPhaseD ? (parsed.units.im_cloud_deployment ?? 0) >= 5 : parsed.units.im_cloud_deployment === 5)
        && (expectPhaseD ? hasV5 && parsed.units.im_cloud_connectors === 1 : !hasV5)
      ) {
        return { manifestVersions: parsed.manifestVersions, units: parsed.units }
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  const resLog = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '60', '--no-pager'])
  const ingLog = await insideExit(['journalctl', '-u', 'dsh-im-ingress.service', '-n', '40', '--no-pager'])
  throw new Error(
    `Services failed to reach ready state (expectPhaseD=${String(expectPhaseD)}).\nRESIDENT:\n${resLog.stdout}\nINGRESS:\n${ingLog.stdout}`,
  )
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

  // Zero-Node clean Linux host check.
  await inside('bash', '-lc', 'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node')
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
  await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])

  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-d-rb-ingress.mjs\n${INGRESS_FIXTURE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-d-rb-mock-base.mjs\n${MOCK_FEISHU_BASE_PLUGIN}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/phase-d-rb-mock-llm.mjs\n${MOCK_LLM_PLUGIN}\nEOF`)
  await inside(
    'chmod',
    '0644',
    '/opt/qualification/phase-d-rb-ingress.mjs',
    '/opt/qualification/phase-d-rb-mock-base.mjs',
    '/opt/qualification/phase-d-rb-mock-llm.mjs',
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
        { id: 'phase-d-rollback-mock-llm', name: '/opt/qualification/phase-d-rb-mock-llm.mjs' },
        { id: 'phase-d-rollback-mock-feishu-base', name: '/opt/qualification/phase-d-rb-mock-base.mjs' },
      ],
    },
  ], null, 2)
  const ingressPatch = JSON.stringify([
    { id: 'im-ingress', inject: ['storage', 'imIngressExternalFixture'] },
    { insert: [{ id: 'phase-d-rollback-ingress-fixture', name: '/opt/qualification/phase-d-rb-ingress.mjs' }] },
  ], null, 2)
  const ingressEnv = [
    'FEISHU_APP_ID="cli_rb_phase_d"',
    'FEISHU_APP_SECRET="SYNTHETIC_RB_FEISHU_SECRET_ONLY_IN_INGRESS"',
    'FEISHU_BOT_OPEN_ID="ou_rb_bot"',
    'DSH_IM_TENANT_A_ROUTE_IPC_SOCKET="/run/dsh-im-routes/a/route.sock"',
    'DSH_IM_OPERATOR_BINDINGS="[]"',
  ].join('\n') + '\n'

  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.patch.yml\n${ingressPatch}\nEOF`)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/ingress.env\n${ingressEnv}\nEOF`)
  await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml', '/etc/dsh-im/ingress.patch.yml')
  await inside('chmod', '0600', '/etc/dsh-im/ingress.env')

  // 1. Stage & fresh-install the pre-Phase-D legacy Phase C release.
  const phaseCStageDir = '/var/tmp/phase-c-release'
  const phaseCRef = await stageRealLegacyPhaseCRelease(phaseCStageDir)
  const phaseCInstall = JSON.parse(await inside(
    `${phaseCStageDir}/bin/node`,
    `${phaseCStageDir}/scripts/octopus-linux-install.mjs`,
    '--release-dir', phaseCStageDir,
    '--org-name', 'Phase D Rollback Recovery QA',
    '--first-admin-member', 'admin-rb',
    '--first-admin-principal', 'admin-rb@host',
    '--authorized-projects', 'proj-rb-d',
    '--credential-refs', 'cred-deepseek-prod',
  )) as { readonly ok: boolean; readonly serverCertSha256: string }
  requireCondition(phaseCInstall.ok, 'Real legacy Phase C fresh install must succeed')

  await inside('systemctl', 'restart', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const phaseCReady = await waitForResidentReady(false)
  requireCondition(
    !phaseCReady.manifestVersions.includes(5) && phaseCReady.units.im_cloud_connectors === undefined,
    `Legacy Phase C must not expose v5 or im_cloud_connectors: ${JSON.stringify(phaseCReady)}`,
  )
  const installedPhaseCDir = await inside('realpath', '/opt/octopus/current')

  // Enroll admin + Alice + verified Feishu bindings on live REAL legacy Phase C.
  const seedPhaseCScript = `
import { createHash, X509Certificate } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import {
  AdminControlIpcClient,
  RemoteResidentAdminClient,
  generateDeviceKeyPair,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const ENDPOINT = 'https://127.0.0.1:8444';
const CA_PATH = '/var/lib/dsh-im/a/state/admin-cert.pem';
const caCertPem = await readFile(CA_PATH, 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const PROJECT = 'proj-rb-d';
const FEISHU_APP = 'cli_rb_phase_d';
const FEISHU_TENANT = 'tenant_rb_phase_d';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_rb_alice' };

const client = new RemoteResidentAdminClient({ endpointUrl: ENDPOINT, caCertPem, serverCertSha256 });
const adminIpc = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 10_000);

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

async function waitFor(predicate, label) {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const val = await predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for ' + label);
}

const adminKeys = generateDeviceKeyPair();
const begin = await client.beginFirstAdminEnrollment({
  memberId: 'admin-rb',
  deviceLabel: 'Admin RB',
  publicKeyPem: adminKeys.publicKeyPem,
});
await adminIpc.verifySshChallenge({
  tenantId: 'tenant-a',
  challengeId: begin.challengeId,
  nonce: begin.nonce,
  memberId: 'admin-rb',
  deviceId: begin.deviceId,
  publicKeyFingerprint: adminKeys.publicKeyFingerprint,
  verifiedSshPrincipal: 'admin-rb@host',
  sshKeyKind: 'admin_personal',
});
const done = await client.completeFirstAdminEnrollment({
  enrollmentId: begin.enrollmentId,
  challengeId: begin.challengeId,
  signatureBase64: signDeviceProof(adminKeys.privateKeyPem, begin.proofChallenge),
});

const invite = await client.createInvitation(done.adminSession.sessionToken, {
  intendedMemberId: 'member-alice-rb',
  intendedDisplayName: 'Alice RB',
  authorizedProjects: [PROJECT],
  intendedFeishuPerson: ALICE,
});
const aliceKeys = generateDeviceKeyPair();
const claim = await client.claimInvitation({
  inviteCode: invite.inviteCode,
  deviceLabel: 'Alice Device RB',
  publicKeyPem: aliceKeys.publicKeyPem,
});
await client.confirmMemberEnrollment(done.adminSession.sessionToken, {
  enrollmentId: claim.enrollmentId,
  verificationCode: claim.verificationCode,
});
const aliceDone = await client.completeMemberEnrollment({
  enrollmentId: claim.enrollmentId,
  signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, claim.proofChallenge),
});

for (const [memberId, label, openId, chatId, evPrefix] of [
  ['member-alice-rb', 'Alice RB', 'ou_rb_alice', 'oc_dm_alice_rb', 'alice'],
  ['admin-rb', 'Admin RB', 'ou_rb_admin', 'oc_dm_admin_rb', 'admin'],
]) {
  const pBegin = await client.beginParticipantVerification(done.adminSession.sessionToken, {
    appId: FEISHU_APP,
    projectCode: PROJECT,
    label,
    memberId,
  });
  await injectEvent({
    channel: 'feishu',
    eventType: 'im.message.receive_v1',
    payload: {
      event_id: 'ev_rb_verify_' + evPrefix,
      create_time: String(Date.now()),
      app_id: FEISHU_APP,
      tenant_key: FEISHU_TENANT,
      sender: { sender_id: { open_id: openId }, sender_type: 'user', tenant_key: FEISHU_TENANT },
      message: {
        message_id: 'om_rb_verify_' + evPrefix,
        chat_id: chatId,
        chat_type: 'p2p',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: pBegin.code }),
      },
    },
  });
  await waitFor(async () => {
    const status = await client.getParticipantVerificationStatus(done.adminSession.sessionToken, pBegin.challenge.challengeId);
    return status.challenge.status === 'captured' ? status.challenge : null;
  }, 'DM verify ' + memberId);
  await client.confirmParticipantGrant(done.adminSession.sessionToken, { challengeId: pBegin.challenge.challengeId });
}

await writeFile('/var/tmp/rb-auth-state.json', JSON.stringify({
  adminSessionToken: done.adminSession.sessionToken,
  adminDeviceToken: done.deviceToken,
  adminDeviceId: done.device.deviceId,
  adminPrivateKeyPem: adminKeys.privateKeyPem,
  aliceDeviceToken: aliceDone.deviceToken,
}), { mode: 0o600 });

console.log(JSON.stringify({ ok: true, phaseCSeeded: true }));
`
  const phaseCSeed = JSON.parse(
    await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', seedPhaseCScript),
  ) as { readonly ok: boolean }
  requireCondition(phaseCSeed.ok, 'Seeding real legacy Phase C state failed')
  recordCheck('real_legacy_phase_c_installed_and_seeded', {
    phaseCRef,
    installedPhaseCDir,
    manifestVersions: phaseCReady.manifestVersions,
  })

  // 2. Upgrade REAL legacy Phase C -> Phase D via --upgrade-existing (takes verified Phase C backup automatically).
  await unpackPhaseDReleaseVariant('/var/tmp/unpack-phase-d-upg1', '-phase-d-upg1')
  const upg1Raw = await inside(
    '/var/tmp/unpack-phase-d-upg1/release/bin/node',
    '/var/tmp/unpack-phase-d-upg1/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-phase-d-upg1/release',
    '--upgrade-existing',
  )
  const upg1 = JSON.parse(upg1Raw) as {
    readonly ok: boolean
    readonly upgraded: boolean
    readonly sqliteUpgrade?: { readonly backupDir?: string }
  }
  const phaseCBackupDir = upg1.sqliteUpgrade?.backupDir
  requireCondition(
    upg1.ok && upg1.upgraded && typeof phaseCBackupDir === 'string' && phaseCBackupDir.length > 0,
    `Phase C -> Phase D upgrade failed or omitted verified backupDir: ${upg1Raw}`,
  )
  const phaseDReady1 = await waitForResidentReady(true)
  const installedPhaseDDir = await inside('realpath', '/opt/octopus/current')
  recordCheck('upgraded_real_phase_c_to_phase_d', {
    phaseCBackupDir,
    installedPhaseDDir,
    manifestVersions: phaseDReady1.manifestVersions,
  })

  // 3. Populate Phase D connector state (revoked resource, v5 employee + B4 wire diff check,
  //    live capability disablement, and durable uncertain write after dropped PUT).
  const populatePhaseDScript = `
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import {
  CLOUD_RELEASE_MANIFEST_V5,
  RemoteResidentAdminClient,
  deriveCloudReleaseFromLocalAuthoring,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const st = JSON.parse(await readFile('/var/tmp/rb-auth-state.json', 'utf8'));
const CA_PATH = '/var/lib/dsh-im/a/state/admin-cert.pem';
const caCertPem = await readFile(CA_PATH, 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const MODE_PUT = '/var/lib/dsh-im/a/state/mock-rb-base-put-mode.txt';
const PROJECT = 'proj-rb-d';
const FEISHU_APP = 'cli_rb_phase_d';
const FEISHU_TENANT = 'tenant_rb_phase_d';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_rb_alice' };
const ALICE_TOKEN = 'u-rb-phase-d-alice-delegated-77665544';

const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256 });

// Enroll two resources and revoke the second one.
for (const [resourceId, label] of [
  ['res-rb-active', 'Octopus Phase D 验收 (Active)'],
  ['res-rb-revoked', 'Octopus Phase D 验收 (Revoked)'],
]) {
  await client.enrollConnectorResource(st.adminSessionToken, {
    resourceId,
    label,
    projectCode: PROJECT,
    feishuAppId: FEISHU_APP,
    feishuTenantKey: FEISHU_TENANT,
    appToken: 'app_rb_phase_d_001',
    tableId: 'tbl_rb_phase_d_001',
    recordId: 'rec_rb_phase_d_d001',
    readProjectionFields: [
      { fieldId: 'fld_rb_key', fieldName: '记录编号' },
      { fieldId: 'fld_rb_marker', fieldName: '验收标记' },
    ],
    writableField: { fieldId: 'fld_rb_marker', fieldName: '验收标记', fieldType: 'text', maxLength: 256 },
    authMode: 'delegated_user_token',
    readEnabled: true,
    writeEnabled: true,
    allowedApproverMemberIds: ['admin-rb'],
  });
}

await client.bindConnectorCredential(st.adminSessionToken, {
  kind: 'delegated_user_token',
  resourceId: 'res-rb-active',
  memberId: 'member-alice-rb',
  feishuOpenId: ALICE.value,
  tokenType: 'user_access_token',
  accessToken: ALICE_TOKEN,
  scopes: ['bitable:app:readonly', 'bitable:app'],
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
});

await client.revokeConnectorResource(st.adminSessionToken, {
  resourceId: 'res-rb-revoked',
  reason: 'Revoked prior to Phase D -> Phase C rollback',
});

// Publish manifest v5 employee and verify B4 includeConnectorDetails wire gate on live installed HTTPS!
const workDir = await mkdtemp('/var/tmp/rb-ws-');
await writeFile(workDir + '/guidelines.md', '# Rollback QA\\n', 'utf8');
const caps = (await client.probeCapabilities()).capabilities;
const route = caps.availableModelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-flash' };
const v5Derived = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'employee',
    profile: { id: 'emp-rb-d', name: 'RB Phase D Employee', responsibility: 'Connector RB test', description: 'RB', revision: 1, instructions: 'Use connectors.' },
  },
  tenantId: 'tenant-a',
  projectCode: PROJECT,
  workspaceDir: workDir,
  selectedRelativePaths: ['guidelines.md'],
  guidelinesFile: 'guidelines.md',
  defaultModelRoute: route,
  defaultModelCredentialRef: 'cred-deepseek-prod',
  connectorGrants: {
    private: {
      resources: [{ resourceId: 'res-rb-active', connectorKind: 'feishu_base', readRecord: true, updateField: true }],
    },
    group: { resources: [] },
  },
  desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE], approvers: [ALICE] },
  inventory: caps,
});
if (v5Derived.manifest.manifestVersion !== CLOUD_RELEASE_MANIFEST_V5) {
  throw new Error('Expected v5 manifest');
}

const subLegacyWire = await client.submitPublicationRequest(st.aliceDeviceToken, {
  submissionRequestId: 'rb-v5-sub-1',
  manifest: v5Derived.manifest,
  files: v5Derived.files,
  audienceScope: 'narrow',
  includeCapabilityDetails: true,
});
if ('connectorCapabilityDiffs' in subLegacyWire.request.diffSummary) {
  throw new Error('Legacy wire request without includeConnectorDetails must NOT emit diffSummary.connectorCapabilityDiffs');
}
const listedV5Wire = await client.listPublicationRequests(st.adminDeviceToken, {
  includeCapabilityDetails: true,
  includeConnectorDetails: true,
});
const matchedReq = listedV5Wire.requests.find(r => r.requestId === subLegacyWire.request.requestId);
const privateConnDiff = matchedReq?.diffSummary?.connectorCapabilityDiffs?.private;
if (
  !privateConnDiff
  || !privateConnDiff.added.includes('res-rb-active:read_record')
  || !privateConnDiff.added.includes('res-rb-active:update_field')
) {
  throw new Error('Expected diffSummary.connectorCapabilityDiffs.private.added when includeConnectorDetails is true: ' + JSON.stringify(matchedReq));
}

await client.decidePublicationRequest(st.adminSessionToken, {
  requestId: subLegacyWire.request.requestId,
  decision: 'approve',
  expectedCandidateRevisionId: subLegacyWire.request.candidateRevisionId,
  expectedManifestDigest: subLegacyWire.request.manifestDigest,
  expectedAudienceDigest: subLegacyWire.request.requestedAudienceDigest,
  expectedAudienceScope: 'narrow',
  autoActivate: true,
  enableIngress: true,
  includeCapabilityDetails: true,
});

// Live-disable (emp-rb-d, res-rb-active, read_record, private)
const readinessPreDisable = await client.getPhaseDAdminReadiness(st.adminSessionToken);
const disableRes = await client.disableConnectorCapability(st.adminSessionToken, {
  operationId: 'op-rb-disable-read-1',
  employeeId: 'emp-rb-d',
  resourceId: 'res-rb-active',
  operation: 'read_record',
  audience: 'private',
  expectedConnectorAuthSeq: readinessPreDisable.connectorAuthSeq,
  reason: 'B5 installed rollback disablement check',
});
const readinessBefore = await client.getPhaseDAdminReadiness(st.adminSessionToken);
if (
  !readinessBefore.disabledCapabilities.some(d => d.employeeId === 'emp-rb-d' && d.resourceId === 'res-rb-active' && d.operation === 'read_record' && d.audience === 'private')
  || readinessBefore.activeEmployeeGrants?.employeeId !== 'emp-rb-d'
  || !readinessBefore.activeEmployeeGrants.private.some(g => g.resourceId === 'res-rb-active' && !g.readRecord && g.updateField)
) {
  throw new Error('Readiness missing disabledCapabilities or activeEmployeeGrants: ' + JSON.stringify(readinessBefore));
}

// Prepare, approve, and interrupt a write -> durable uncertain!
const prep = await client.prepareConnectorWriteWithDevice(st.aliceDeviceToken, {
  resourceId: 'res-rb-active',
  proposedValue: 'RB-UNCERTAIN-MARKER-001',
  reason: 'Trigger uncertain write before rollback',
});
const ch = await client.issueConnectorWriteChallengeWithDevice(st.adminDeviceToken, {
  writeId: prep.write.writeId,
  action: 'approve',
  expectedBindingDigest: prep.write.bindingDigest,
});
await client.decideConnectorWriteWithProof({
  writeId: prep.write.writeId,
  decision: 'approve',
  expectedBindingDigest: prep.write.bindingDigest,
  expectedResourceId: prep.write.resourceId,
  expectedRecordId: prep.write.recordId,
  expectedFieldId: prep.write.fieldId,
  expectedFieldName: prep.write.fieldName,
  expectedProposedValueSha256: prep.write.proposedValueSha256,
  expectedAudience: prep.write.audience,
  actionProof: {
    deviceId: st.adminDeviceId,
    challengeId: ch.challengeId,
    signatureBase64: signDeviceProof(st.adminPrivateKeyPem, ch.canonicalMessage),
  },
});

await writeFile(MODE_PUT, 'drop_after_apply', 'utf8');
const execUnc = await client.executeConnectorWriteWithDevice(st.aliceDeviceToken, {
  writeId: prep.write.writeId,
  expectedBindingDigest: prep.write.bindingDigest,
});
await unlink(MODE_PUT).catch(() => undefined);
if (execUnc.write.state !== 'uncertain') {
  throw new Error('Expected uncertain write after dropped PUT: ' + JSON.stringify(execUnc));
}

const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
const metaRow = db.prepare('SELECT value FROM "u_im_cloud_connectors_meta" WHERE key = ?').get('singleton');
db.close();
const meta = JSON.parse(metaRow.value);

console.log(JSON.stringify({
  ok: true,
  connectorAuthSeq: meta.connectorAuthSeq,
  auditSeq: meta.auditSeq,
  disabledAtSeq: disableRes.disabled.disabledAtSeq,
  uncertainWriteId: prep.write.writeId,
  uncertainBindingDigest: prep.write.bindingDigest,
  b4PrivateAddedCount: privateConnDiff.added.length,
  legacyWireOmittedDiffs: true,
}));
`
  const populated = JSON.parse(
    await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', populatePhaseDScript),
  ) as {
    readonly ok: boolean
    readonly connectorAuthSeq: number
    readonly auditSeq: number
    readonly disabledAtSeq: number
    readonly uncertainWriteId: string
    readonly uncertainBindingDigest: string
    readonly b4PrivateAddedCount: number
    readonly legacyWireOmittedDiffs: boolean
  }
  requireCondition(populated.ok, 'Populating Phase D state failed')
  recordCheck('populated_phase_d_connector_state_and_b4_wire', populated)

  // 4. Stop services & verify unacknowledged downgrade FAILS CLOSED with zero mutation.
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const sqliteHashBefore = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  const currentBefore = await inside('realpath', '/opt/octopus/current')

  const unackRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', phaseCBackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--target-release-dir', installedPhaseCDir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  const sqliteHashAfterUnack = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  const currentAfterUnack = await inside('realpath', '/opt/octopus/current')
  const connLedgerAfterUnack = await insideExit(['test', '-e', '/var/lib/dsh-im/a/state/connector-revocations-carryforward.json'])
  requireCondition(
    unackRes.code !== 0
      && `${unackRes.stdout}\n${unackRes.stderr}`.includes('ROLLBACK_PROJECTION_UNSAFE')
      && sqliteHashAfterUnack === sqliteHashBefore
      && currentAfterUnack === currentBefore
      && connLedgerAfterUnack.code !== 0,
    `Unacknowledged rollback must fail closed with ROLLBACK_PROJECTION_UNSAFE and zero mutation: ${JSON.stringify({ unackRes, sqliteHashBefore, sqliteHashAfterUnack, currentBefore, currentAfterUnack, connLedgerAfterUnack })}`,
  )
  recordCheck('unacknowledged_phase_d_downgrade_blocked_zero_mutation', {
    exitCode: unackRes.code,
    sqliteUnchanged: true,
    currentUnchanged: true,
  })

  // 5. Acknowledged downgrade (--acknowledge-connector-reconciliation) to REAL legacy Phase C.
  const ackRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', phaseCBackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--target-release-dir', installedPhaseCDir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
    '--acknowledge-connector-reconciliation',
  ])
  requireCondition(ackRes.code === 0, `Acknowledged Phase D -> Phase C rollback failed: ${ackRes.stderr || ackRes.stdout}`)
  const ackParsed = JSON.parse(ackRes.stdout) as {
    readonly ok: boolean
    readonly connectorReconciliation?: {
      readonly acknowledgedUncertainWrites: boolean
      readonly revokedResourceIds: readonly string[]
      readonly capabilityDisables: readonly unknown[]
      readonly uncertainWriteIds: readonly string[]
      readonly highestConnectorAuthSeq: number
      readonly projectedIntoRestoredStore: boolean
    }
    readonly hostRollback?: { readonly switchedCurrentSymlink: boolean }
  }
  requireCondition(
    ackParsed.ok
      && ackParsed.connectorReconciliation?.acknowledgedUncertainWrites === true
      && !ackParsed.connectorReconciliation.projectedIntoRestoredStore
      && ackParsed.connectorReconciliation.revokedResourceIds.includes('res-rb-revoked')
      && ackParsed.connectorReconciliation.capabilityDisables.length === 1
      && ackParsed.connectorReconciliation.uncertainWriteIds.includes(populated.uncertainWriteId)
      && ackParsed.connectorReconciliation.highestConnectorAuthSeq >= populated.connectorAuthSeq
      && ackParsed.hostRollback?.switchedCurrentSymlink === true,
    `Unexpected acknowledged rollback summary: ${ackRes.stdout}`,
  )

  // Verify permissions (0600, dsh-im-a:dsh-im-a), Phase C ledger purity, and symlink switch.
  const ledgerAudit = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync, statSync } from 'node:fs';
     const connPath = '/var/lib/dsh-im/a/state/connector-revocations-carryforward.json';
     const legPath = '/var/lib/dsh-im/a/state/revocations-carryforward.json';
     const connStat = statSync(connPath);
     const legStat = statSync(legPath);
     const conn = JSON.parse(readFileSync(connPath, 'utf8'));
     const leg = JSON.parse(readFileSync(legPath, 'utf8'));
     console.log(JSON.stringify({
       connMode: (connStat.mode & 0o777).toString(8),
       legMode: (legStat.mode & 0o777).toString(8),
       lifecycleState: conn.lifecycleState,
       acknowledged: conn.acknowledgedUncertainWrites,
       revokedIds: conn.revokedResources.map(r => r.resourceId),
       disablesCount: conn.capabilityDisables.length,
       uncertainIds: conn.uncertainWrites.map(w => w.writeId),
       highestConnectorAuthSeq: conn.highestConnectorAuthSeq,
       legacyKeysClean: !('connectorReconciliation' in leg) && !('revokedResources' in leg),
     }));`,
  )) as {
    readonly connMode: string
    readonly legMode: string
    readonly lifecycleState: string
    readonly acknowledged: boolean
    readonly revokedIds: readonly string[]
    readonly disablesCount: number
    readonly uncertainIds: readonly string[]
    readonly highestConnectorAuthSeq: number
    readonly legacyKeysClean: boolean
  }
  const connOwner = (await inside('stat', '-c', '%U:%G', '/var/lib/dsh-im/a/state/connector-revocations-carryforward.json')).trim()
  const currentAfterAck = await inside('realpath', '/opt/octopus/current')
  requireCondition(
    ledgerAudit.connMode === '600'
      && ledgerAudit.legMode === '600'
      && connOwner === 'dsh-im-a:dsh-im-a'
      && ledgerAudit.lifecycleState === 'active_rollback'
      && ledgerAudit.acknowledged
      && ledgerAudit.revokedIds.includes('res-rb-revoked')
      && ledgerAudit.disablesCount === 1
      && ledgerAudit.uncertainIds.includes(populated.uncertainWriteId)
      && ledgerAudit.highestConnectorAuthSeq >= populated.connectorAuthSeq
      && ledgerAudit.legacyKeysClean
      && currentAfterAck === installedPhaseCDir,
    `Rollback ledger/owner/symlink verification failed: ${JSON.stringify({ ledgerAudit, connOwner, currentAfterAck, installedPhaseCDir })}`,
  )
  recordCheck('acknowledged_downgrade_and_sibling_ledger_verified', { ...ledgerAudit, connOwner })

  // 5b. R2 (pre-boot): Manual backup of rolled-back Phase C BEFORE repeat recovery MUST be completely
  //     side-effect-free for SQLite (no im_cloud_connectors) and active carry-forward ledgers so
  //     repeat idempotent recover-rollback immediately afterward still succeeds!
  const preBootBackupSqliteHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  const preBootBackupConnHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/connector-revocations-carryforward.json')).split(/\s+/)[0]
  const preBootManualBkp = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--backup-dir', '/var/lib/dsh-im/backups/a/manual-rolled-back-pre-boot',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    preBootManualBkp.code === 0
      && (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0] === preBootBackupSqliteHash
      && (await inside('sha256sum', '/var/lib/dsh-im/a/state/connector-revocations-carryforward.json')).split(/\s+/)[0] === preBootBackupConnHash,
    `Pre-boot manual backup on rolled-back Phase C failed or mutated state: ${preBootManualBkp.stderr || preBootManualBkp.stdout}`,
  )

  // 6. Repeat idempotent recovery (WITHOUT --acknowledge-connector-reconciliation) MUST succeed even after manual backup.
  const repeatRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', phaseCBackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--target-release-dir', installedPhaseCDir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(repeatRes.code === 0, `Idempotent repeat recovery failed: ${repeatRes.stderr || repeatRes.stdout}`)
  const repeatParsed = JSON.parse(repeatRes.stdout) as {
    readonly ok: boolean
    readonly connectorReconciliation?: {
      readonly acknowledgedUncertainWrites: boolean
      readonly revokedResourceIds: readonly string[]
      readonly capabilityDisables: readonly unknown[]
      readonly uncertainWriteIds: readonly string[]
      readonly highestConnectorAuthSeq: number
    }
  }
  requireCondition(
    repeatParsed.ok
      && repeatParsed.connectorReconciliation?.acknowledgedUncertainWrites === true
      && repeatParsed.connectorReconciliation.revokedResourceIds.includes('res-rb-revoked')
      && repeatParsed.connectorReconciliation.capabilityDisables.length === 1
      && repeatParsed.connectorReconciliation.uncertainWriteIds.includes(populated.uncertainWriteId)
      && repeatParsed.connectorReconciliation.highestConnectorAuthSeq >= populated.connectorAuthSeq,
    `Repeat recovery dropped connector carry-forward state: ${repeatRes.stdout}`,
  )
  recordCheck('repeat_idempotent_recovery_without_flag_succeeded', repeatParsed.connectorReconciliation)

  // 7. Start REAL legacy Phase C binary on rolled-back state and confirm ordinary Phase C operation works!
  await inside('systemctl', 'start', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const legacyPhaseCBooted = await waitForResidentReady(false)
  const legacyControlOut = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { createHash, X509Certificate } from 'node:crypto';
     import { readFile } from 'node:fs/promises';
     import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const st = JSON.parse(await readFile('/var/tmp/rb-auth-state.json', 'utf8'));
     const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
     const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256 });
     const phaseC = await client.getOrgPhaseCReadiness(st.aliceDeviceToken);
     const caps = (await client.probeCapabilities()).capabilities;
     console.log(JSON.stringify({
       ok: phaseC.workflows.qualified && phaseC.scheduling.qualified && phaseC.standingTeams.qualified,
       manifestVersions: caps.manifestVersions,
     }));`,
  )) as { readonly ok: boolean; readonly manifestVersions: readonly number[] }
  requireCondition(
    legacyControlOut.ok && !legacyControlOut.manifestVersions.includes(5) && legacyPhaseCBooted.units.im_cloud_connectors === undefined,
    `Real legacy Phase C control failed after rollback: ${JSON.stringify({ legacyControlOut, legacyPhaseCBooted })}`,
  )
  recordCheck('real_legacy_phase_c_booted_cleanly_after_rollback', legacyControlOut)

  // 7b. R2: Manual backup on active rolled-back REAL Phase C MUST be side-effect-free for both
  //     tenant-runtime.sqlite (no im_cloud_connectors materialized) and connector-revocations-carryforward.json
  //     (lifecycleState remains active_rollback), leaving repeat rollback AND restore + re-upgrade intact!
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service', 'dsh-im-ingress.service')
  const preManualBackupHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  const preManualConnLedgerHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/connector-revocations-carryforward.json')).split(/\s+/)[0]
  const preManualLegLedgerHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/revocations-carryforward.json')).split(/\s+/)[0]
  const manualRolledBackBkpDir = '/var/lib/dsh-im/backups/a/manual-rolled-back-phase-c'
  const manualBkpRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--backup-dir', manualRolledBackBkpDir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(manualBkpRes.code === 0, `Manual backup on rolled-back Phase C failed: ${manualBkpRes.stderr || manualBkpRes.stdout}`)
  const postManualBackupHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  const postManualConnLedgerHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/connector-revocations-carryforward.json')).split(/\s+/)[0]
  const postManualLegLedgerHash = (await inside('sha256sum', '/var/lib/dsh-im/a/state/revocations-carryforward.json')).split(/\s+/)[0]
  const manualBkpAudit = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync } from 'node:fs';
     import { DatabaseSync } from 'node:sqlite';
     const bkpDb = new DatabaseSync(${JSON.stringify(`${manualRolledBackBkpDir}/store-backup.sqlite`)}, { readOnly: true });
     const bkpConnUnit = bkpDb.prepare("SELECT version FROM units WHERE name = 'im_cloud_connectors'").get();
     bkpDb.close();
     const liveDb = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const liveConnUnit = liveDb.prepare("SELECT version FROM units WHERE name = 'im_cloud_connectors'").get();
     liveDb.close();
     const connLedger = JSON.parse(readFileSync('/var/lib/dsh-im/a/state/connector-revocations-carryforward.json', 'utf8'));
     console.log(JSON.stringify({
       backupHasConnectors: bkpConnUnit !== undefined,
       liveHasConnectors: liveConnUnit !== undefined,
       lifecycleState: connLedger.lifecycleState,
     }));`,
  )) as { readonly backupHasConnectors: boolean; readonly liveHasConnectors: boolean; readonly lifecycleState: string }
  requireCondition(
    postManualBackupHash === preManualBackupHash
      && postManualConnLedgerHash === preManualConnLedgerHash
      && postManualLegLedgerHash === preManualLegLedgerHash
      && !manualBkpAudit.backupHasConnectors
      && !manualBkpAudit.liveHasConnectors
      && manualBkpAudit.lifecycleState === 'active_rollback',
    `Manual backup on rolled-back Phase C mutated state or consumed connector carry-forward ledger: ${JSON.stringify({
      preManualBackupHash, postManualBackupHash,
      preManualConnLedgerHash, postManualConnLedgerHash,
      preManualLegLedgerHash, postManualLegLedgerHash,
      manualBkpAudit,
    })}`,
  )
  // Restore the manual post-boot Phase C backup snapshot onto tenant-runtime.sqlite before re-upgrading to Phase D
  // to prove backup/restore + re-upgrade preserves all pending revocations, disables, seq floors, and uncertain writes.
  await inside('cp', `${manualRolledBackBkpDir}/store-backup.sqlite`, '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  await inside('chown', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  await inside('chmod', '0600', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  recordCheck('manual_backup_on_rolled_back_phase_c_side_effect_free_and_recoverable', {
    ...manualBkpAudit,
    preBootManualBackupFollowedByRepeatRecoveryOk: true,
    sqliteUnchanged: true,
    ledgersUnchanged: true,
    restoredManualBackupBeforeReupgrade: true,
  })

  // 8. Re-upgrade REAL legacy Phase C -> Phase D via --upgrade-existing and verify full durability,
  //    R1 canonical `::` disable key + runtime masking + exact scope + idempotent replay, and R3 audit seq floor!
  await unpackPhaseDReleaseVariant('/var/tmp/unpack-phase-d-reup', '-phase-d-reup')
  const reupRaw = await inside(
    '/var/tmp/unpack-phase-d-reup/release/bin/node',
    '/var/tmp/unpack-phase-d-reup/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-phase-d-reup/release',
    '--upgrade-existing',
  )
  const reup = JSON.parse(reupRaw) as { readonly ok: boolean; readonly upgraded: boolean }
  requireCondition(reup.ok && reup.upgraded, `Phase C -> Phase D re-upgrade failed: ${reupRaw}`)
  await waitForResidentReady(true)

  const verifyPostReupgradeScript = `
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import {
  RemoteResidentAdminClient,
  connectorCapabilityDisableKey,
  deriveCloudReleaseFromLocalAuthoring,
  signDeviceProof,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const st = JSON.parse(await readFile('/var/tmp/rb-auth-state.json', 'utf8'));
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const FEISHU_LOG = '/var/lib/dsh-im/ingress/feishu-outbound.jsonl';
const BASE_STATE = '/var/lib/dsh-im/a/state/mock-rb-base-state.json';
const FEISHU_APP = 'cli_rb_phase_d';
const FEISHU_TENANT = 'tenant_rb_phase_d';
const ALICE = { provider: 'feishu', appId: FEISHU_APP, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_rb_alice' };
const ALICE_TOKEN = 'u-rb-phase-d-alice-delegated-77665544';
const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256 });

async function readJsonl(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return raw.split('\\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}

async function waitFor(predicate, label) {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const val = await predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, 250));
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

const ledger = JSON.parse(await readFile('/var/lib/dsh-im/a/state/connector-revocations-carryforward.json', 'utf8'));
if (ledger.lifecycleState !== 'consumed_by_upgrade' || typeof ledger.consumedAt !== 'string') {
  throw new Error('Expected connector carry-forward ledger consumed_by_upgrade: ' + JSON.stringify(ledger));
}

const listed = await client.listConnectorResourcesWithDevice(st.adminDeviceToken);
const revoked = listed.resources.find(r => r.resourceId === 'res-rb-revoked');
if (!revoked || revoked.status !== 'revoked') {
  throw new Error('Revoked connector resource lost across rollback/re-upgrade: ' + JSON.stringify(listed));
}

const readiness = await client.getPhaseDAdminReadiness(st.adminSessionToken);
const preservedDisable = readiness.disabledCapabilities.find(
  d => d.employeeId === 'emp-rb-d' && d.resourceId === 'res-rb-active' && d.operation === 'read_record' && d.audience === 'private',
);
if (!preservedDisable || preservedDisable.disabledAtSeq < ${JSON.stringify(populated.disabledAtSeq)}) {
  throw new Error('Live capability disablement lost across rollback/re-upgrade: ' + JSON.stringify(readiness));
}

// R1 & R3: verify canonical double-colon disable key AND monotonic connectorAuthSeq/auditSeq floors in SQLite!
const expectedCanonicalDisableKey = connectorCapabilityDisableKey('emp-rb-d', 'res-rb-active', 'read_record', 'private');
const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
const metaRow = db.prepare('SELECT value FROM "u_im_cloud_connectors_meta" WHERE key = ?').get('singleton');
const disableKeys = db.prepare('SELECT key FROM "u_im_cloud_connectors_capability_disables"').all().map(r => r.key);
db.close();
const meta = JSON.parse(metaRow.value);
if (meta.connectorAuthSeq < ${JSON.stringify(populated.connectorAuthSeq)} || meta.auditSeq < ${JSON.stringify(populated.auditSeq)}) {
  throw new Error('Monotonic connectorAuthSeq or auditSeq regressed: ' + JSON.stringify(meta));
}
if (disableKeys.length !== 1 || disableKeys[0] !== expectedCanonicalDisableKey) {
  throw new Error('R1 canonical disable key mismatch after re-upgrade: ' + JSON.stringify({ disableKeys, expectedCanonicalDisableKey }));
}

const putBefore = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
const uncGet = await client.getConnectorWriteWithDevice(st.adminDeviceToken, ${JSON.stringify(populated.uncertainWriteId)});
if (uncGet.write.state !== 'uncertain') {
  throw new Error('Uncertain write lost across rollback/re-upgrade: ' + JSON.stringify(uncGet));
}

// Retry execute must stay uncertain without issuing any duplicate provider PUT.
const replayUnc = await client.executeConnectorWriteWithDevice(st.aliceDeviceToken, {
  writeId: ${JSON.stringify(populated.uncertainWriteId)},
  expectedBindingDigest: ${JSON.stringify(populated.uncertainBindingDigest)},
});
const putAfterReplay = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
if (replayUnc.write.state !== 'uncertain' || !replayUnc.idempotentReplay || putAfterReplay !== putBefore) {
  throw new Error('Uncertain write replayed PUT after re-upgrade: ' + JSON.stringify({ replayUnc, putBefore, putAfterReplay }));
}

// Reconcile uncertain write with Ed25519 actionProof -> settled with zero extra PUTs.
const chRec = await client.issueConnectorWriteChallengeWithDevice(st.adminDeviceToken, {
  writeId: ${JSON.stringify(populated.uncertainWriteId)},
  action: 'reconcile',
  expectedBindingDigest: ${JSON.stringify(populated.uncertainBindingDigest)},
});
const reconciled = await client.reconcileConnectorWriteWithProof({
  writeId: ${JSON.stringify(populated.uncertainWriteId)},
  expectedBindingDigest: ${JSON.stringify(populated.uncertainBindingDigest)},
  outcome: 'confirmed_applied',
  reason: 'Verified RB-UNCERTAIN-MARKER-001 applied on record D-001 after re-upgrade',
  observedValue: 'RB-UNCERTAIN-MARKER-001',
  actionProof: {
    deviceId: st.adminDeviceId,
    challengeId: chRec.challengeId,
    signatureBase64: signDeviceProof(st.adminPrivateKeyPem, chRec.canonicalMessage),
  },
});
const putAfterReconcile = JSON.parse(await readFile(BASE_STATE, 'utf8')).putCalls;
if (reconciled.write.state !== 'settled' || putAfterReconcile !== putBefore) {
  throw new Error('Reconciliation after re-upgrade failed: ' + JSON.stringify({ reconciled, putBefore, putAfterReconcile }));
}

// R1 live enforcement on actual re-upgraded Phase D runtime:
// Re-enroll res-rb-active + bind Alice delegated token + activate emp-rb-d (without explicit restore),
// then verify: (1) activeEmployeeGrants shows readRecord=false & updateField=true,
// (2) idempotent retry of original op-rb-disable-read-1 returns idempotentReplay=true with 1 canonical key,
// (3) live DM turn invoking feishu_base_get_record is masked (0 GETs, blocked),
// (4) live DM turn invoking unmasked sibling feishu_base_prepare_record_update succeeds!
await client.enrollConnectorResource(st.adminSessionToken, {
  resourceId: 'res-rb-active',
  label: 'Octopus Phase D 验收 (Active Post-Reup)',
  projectCode: 'proj-rb-d',
  feishuAppId: FEISHU_APP,
  feishuTenantKey: FEISHU_TENANT,
  appToken: 'app_rb_phase_d_001',
  tableId: 'tbl_rb_phase_d_001',
  recordId: 'rec_rb_phase_d_d001',
  readProjectionFields: [
    { fieldId: 'fld_rb_key', fieldName: '记录编号' },
    { fieldId: 'fld_rb_marker', fieldName: '验收标记' },
  ],
  writableField: { fieldId: 'fld_rb_marker', fieldName: '验收标记', fieldType: 'text', maxLength: 256 },
  authMode: 'delegated_user_token',
  readEnabled: true,
  writeEnabled: true,
  allowedApproverMemberIds: ['admin-rb'],
});
await client.bindConnectorCredential(st.adminSessionToken, {
  kind: 'delegated_user_token',
  resourceId: 'res-rb-active',
  memberId: 'member-alice-rb',
  feishuOpenId: ALICE.value,
  tokenType: 'user_access_token',
  accessToken: ALICE_TOKEN,
  scopes: ['bitable:app:readonly', 'bitable:app'],
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
});
const workDir2 = await mkdtemp('/var/tmp/rb-ws-post-');
await writeFile(workDir2 + '/guidelines.md', '# Rollback Post-Reupgrade R1 Check\\n', 'utf8');
const caps2 = (await client.probeCapabilities()).capabilities;
const route2 = caps2.availableModelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-flash' };
const v5Post = await deriveCloudReleaseFromLocalAuthoring({
  source: {
    kind: 'employee',
    profile: { id: 'emp-rb-d', name: 'RB Phase D Employee', responsibility: 'R1 post-reup check', description: 'RB', revision: 2, instructions: 'Use connectors.' },
  },
  tenantId: 'tenant-a',
  projectCode: 'proj-rb-d',
  workspaceDir: workDir2,
  selectedRelativePaths: ['guidelines.md'],
  guidelinesFile: 'guidelines.md',
  defaultModelRoute: route2,
  defaultModelCredentialRef: 'cred-deepseek-prod',
  connectorGrants: {
    private: {
      resources: [{ resourceId: 'res-rb-active', connectorKind: 'feishu_base', readRecord: true, updateField: true }],
    },
    group: { resources: [] },
  },
  desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE], approvers: [ALICE] },
  inventory: caps2,
});
const subPost = await client.submitPublicationRequest(st.aliceDeviceToken, {
  submissionRequestId: 'rb-v5-post-reup-r1',
  manifest: v5Post.manifest,
  files: v5Post.files,
  audienceScope: 'narrow',
  includeCapabilityDetails: true,
  includeConnectorDetails: true,
});
if (!subPost.request.diffSummary.connectorCapabilityDiffs?.private.masked.includes('res-rb-active:read_record')) {
  throw new Error('Expected carried-forward disable to mask res-rb-active:read_record in post-reupgrade diff: ' + JSON.stringify(subPost.request.diffSummary));
}
await client.decidePublicationRequest(st.adminSessionToken, {
  requestId: subPost.request.requestId,
  decision: 'approve',
  expectedCandidateRevisionId: subPost.request.candidateRevisionId,
  expectedManifestDigest: subPost.request.manifestDigest,
  expectedAudienceDigest: subPost.request.requestedAudienceDigest,
  expectedAudienceScope: 'narrow',
  autoActivate: true,
  enableIngress: true,
  includeCapabilityDetails: true,
});
const readinessPost = await client.getPhaseDAdminReadiness(st.adminSessionToken);
if (!readinessPost.activeEmployeeGrants?.private.some(g => g.resourceId === 'res-rb-active' && !g.readRecord && g.updateField)) {
  throw new Error('Expected activeEmployeeGrants to enforce carried-forward read_record mask while preserving update_field: ' + JSON.stringify(readinessPost.activeEmployeeGrants));
}
const replayDisable = await client.disableConnectorCapability(st.adminSessionToken, {
  operationId: 'op-rb-disable-read-1',
  employeeId: 'emp-rb-d',
  resourceId: 'res-rb-active',
  operation: 'read_record',
  audience: 'private',
  expectedConnectorAuthSeq: 0,
  reason: 'R1 idempotent retry after rollback/re-upgrade',
});
if (!replayDisable.idempotentReplay || replayDisable.disabled.disabledAtSeq !== ${JSON.stringify(populated.disabledAtSeq)}) {
  throw new Error('Expected idempotentReplay=true for carried-forward op-rb-disable-read-1: ' + JSON.stringify(replayDisable));
}

// Live DM turn 1: read_record is masked -> 0 provider GETs, reply reports RB_MASK_READ_BLOCKED!
const getsBeforeMaskTurn = JSON.parse(await readFile(BASE_STATE, 'utf8')).getCalls;
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_rb_r1_mask_read',
    create_time: String(Date.now()),
    app_id: FEISHU_APP,
    tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: {
      message_id: 'om_rb_r1_mask_read',
      chat_id: 'oc_dm_alice_rb',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: 'RB-MASK-READ-CHECK' }),
    },
  },
});
await waitFor(
  async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('RB_MASK_READ_BLOCKED') || e.text.includes('RB_MASK_READ_BYPASSED')),
  'R1 masked read DM reply',
);
const readMaskReply = (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('RB_MASK_READ_'));
const getsAfterMaskTurn = JSON.parse(await readFile(BASE_STATE, 'utf8')).getCalls;
if (!readMaskReply?.text.includes('RB_MASK_READ_BLOCKED') || getsAfterMaskTurn !== getsBeforeMaskTurn) {
  throw new Error('Carried-forward read_record mask was bypassed on live re-upgraded runtime: ' + JSON.stringify({ readMaskReply, getsBeforeMaskTurn, getsAfterMaskTurn }));
}

// Live DM turn 2: sibling unmasked update_field STILL works (exact scope)!
await injectEvent({
  channel: 'feishu',
  eventType: 'im.message.receive_v1',
  payload: {
    event_id: 'ev_rb_r1_sibling_prep',
    create_time: String(Date.now()),
    app_id: FEISHU_APP,
    tenant_key: FEISHU_TENANT,
    sender: { sender_id: { open_id: ALICE.value }, sender_type: 'user', tenant_key: FEISHU_TENANT },
    message: {
      message_id: 'om_rb_r1_sibling_prep',
      chat_id: 'oc_dm_alice_rb',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: 'RB-MASK-SIBLING-WRITE-CHECK' }),
    },
  },
});
await waitFor(
  async () => (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('RB_SIBLING_PREP_OK') || e.text.includes('RB_SIBLING_PREP_FAIL')),
  'R1 sibling prepare DM reply',
);
const siblingReply = (await readJsonl(FEISHU_LOG)).find(e => e.text.includes('RB_SIBLING_PREP_'));
if (!siblingReply?.text.includes('RB_SIBLING_PREP_OK')) {
  throw new Error('Sibling unmasked update_field failed after rollback/re-upgrade: ' + JSON.stringify(siblingReply));
}

// Ordinary control: enrolling a fresh resource succeeds cleanly post-reupgrade & audit seq advances monotonically above pre-rollback floor.
const freshRes = await client.enrollConnectorResource(st.adminSessionToken, {
  resourceId: 'res-rb-post-reup',
  label: 'Octopus Phase D Post-Reupgrade Control',
  projectCode: 'proj-rb-d',
  feishuAppId: FEISHU_APP,
  feishuTenantKey: FEISHU_TENANT,
  appToken: 'app_rb_phase_d_001',
  tableId: 'tbl_rb_phase_d_001',
  recordId: 'rec_rb_phase_d_d001',
  readProjectionFields: [{ fieldId: 'fld_rb_key', fieldName: '记录编号' }],
  writableField: { fieldId: 'fld_rb_marker', fieldName: '验收标记', fieldType: 'text', maxLength: 256 },
  authMode: 'delegated_user_token',
  readEnabled: true,
  writeEnabled: false,
  allowedApproverMemberIds: ['admin-rb'],
});
const finalReadiness = await client.getPhaseDAdminReadiness(st.adminSessionToken);
const postAuditSeqs = finalReadiness.audit.map(entry => entry.seq);
if (postAuditSeqs.length === 0 || Math.min(...postAuditSeqs) <= ${JSON.stringify(populated.auditSeq)}) {
  throw new Error('R3 post-reupgrade audit seq did not stay strictly above pre-rollback audit floor: ' + JSON.stringify({ preFloor: ${JSON.stringify(populated.auditSeq)}, postAuditSeqs }));
}

console.log(JSON.stringify({
  ok: true,
  ledgerConsumed: true,
  revokedResourcePreserved: true,
  canonicalDisableKeyVerified: expectedCanonicalDisableKey,
  liveDisablementPreservedAtSeq: preservedDisable.disabledAtSeq,
  idempotentDisableReplayOk: replayDisable.idempotentReplay,
  liveMaskedReadBlockedZeroGets: true,
  liveSiblingUpdateFieldAllowed: true,
  monotonicConnectorAuthSeq: meta.connectorAuthSeq,
  monotonicAuditSeqFloor: meta.auditSeq,
  postReupgradeMinAuditSeq: Math.min(...postAuditSeqs),
  uncertainWritePreservedAndReconciledZeroExtraPuts: true,
  postReupgradeEnrollId: freshRes.resource.resourceId,
  totalProviderPuts: putAfterReconcile,
}));
`
  const postReup = JSON.parse(
    await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', verifyPostReupgradeScript),
  ) as { readonly ok: boolean }
  requireCondition(postReup.ok, 'Post-reupgrade verification failed')
  recordCheck('reupgraded_phase_d_preserved_revocations_disables_seq_and_reconciled_uncertain', postReup)

  console.log(JSON.stringify({ ok: true, arch: await inside('uname', '-m'), passedChecks: checks.length, checks, report }, null, 2))
}

try {
  await main()
} finally {
  if (container) {
    await docker(['rm', '-f', container]).catch(() => undefined)
  }
}
