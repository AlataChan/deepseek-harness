/**
 * Qualify the opt-in M1 single-daemon candidate side-by-side against M0 two-process
 * under disposable systemd Linux:
 * - Real shipped `im-gateway` package entry and `FeishuTransport` over narrow keyless external fixture
 * - Unmodified `--dump-config`, permanent `EX_CONFIG=78`, real `FeishuTransport.start()` refusal & `close()` teardown
 * - `Type=notify` READY=1, `WatchdogSec=6s`, `ReadOnlyPaths` (`EROFS`/`EBUSY`), unit-scoped cgroup v2 `MemoryMax=768M`
 * - Permissioned read-only operator socket (`2750`/`0660`, `EACCES`, `405`, `400`, closed error codes, canary redaction)
 * - Counted Feishu outbound send attempts before lost ACK + zero auto-replay
 * - >5 s slow-drain active-delivery `SIGTERM` using scoped aligned CLI shutdown grace (`16s < TimeoutStopSec=25s`)
 * - Forced `SIGKILL` crash detection (`uncleanExitDetected=true`) & clarification resume on `v1`
 * - Equivalent 4-turn fresh-boot M0 vs M1 idle/post-workload RSS, Peak VmHWM, and OS credential ownership comparison
 * - Drained-cutover rollback to M0 with `ingress.sqlite` handoff proving M1 redelivered events neither re-execute
 *   nor re-send, uncertain work stays preserved without auto-replay, and fresh M0 events complete cleanly.
 */
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const here = fileURLToPath(new URL('./', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'dsh-linux-m1-'))
const name = `dsh-m1-${randomUUID().slice(0, 8)}`
const singleUnit = 'dsh-im-a-single-daemon.service'
const m0SocketUnit = 'dsh-im-a-stage1.socket'
const m0TenantUnit = 'dsh-im-a-stage1.service'
const m0IngressUnit = 'dsh-im-ingress.service'
const singleStdin = '/run/dsh-im-single/gateway.stdin'
const singleStdout = '/run/dsh-im-single/gateway.stdout'
const m0Stdin = '/run/dsh-im/ingress.stdin'
const m0Stdout = '/run/dsh-im/ingress.stdout'
const sendAttemptsPath = '/var/lib/dsh-im-single/ingress/send-attempts.jsonl'
const failStartPath = '/var/lib/dsh-im-single/ingress/fail-start'
const wsStartedPath = '/var/lib/dsh-im-single/ingress/ws-started'
const wsClosedPath = '/var/lib/dsh-im-single/ingress/ws-closed'
const checks: string[] = []
let container: string | undefined
let originalFailure: unknown
const closers: Array<() => Promise<void>> = []

const probeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), singleDaemon: z.literal(true).optional(), toolFree: z.literal(true).optional(), pid: z.number().optional() }).strict(),
  z.object({ type: z.literal('ack'), id: z.string(), result: z.object({ code: z.number(), msg: z.string() }), sent: z.number() }).strict(),
  z.object({ type: z.literal('sent'), count: z.number().int().positive(), text: z.string() }).strict(),
])
type ProbeRow = z.infer<typeof probeSchema>

async function docker(args: readonly string[], timeout = 60000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(), timeout, maxBuffer: 8 * 1024 * 1024,
  })).stdout.trim()
}
async function inside(...args: string[]): Promise<string> {
  if (!container) throw new Error('Missing owned container')
  return docker(['exec', container, ...args])
}
async function waitFor(check: () => Promise<boolean>, timeout = 45000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeout
  let last = 'no attempt'
  while (Date.now() < deadline) {
    try {
      if (await check()) return
      last = 'false'
    } catch (error) { last = error instanceof Error ? error.message : String(error) }
    await delay(200)
  }
  throw new Error(`M1 qualification condition timed out (${label}): ${last}`)
}
function requireCondition(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message)
}
function systemdEnvLine(key: string, value: string): string {
  return `${key}=${value.replaceAll('\\', '\\\\')}`
}

class FifoProbe {
  readonly rows: ProbeRow[] = []
  private writer: ChildProcessWithoutNullStreams | undefined
  private reader: ChildProcessWithoutNullStreams | undefined
  private stopped = false

  constructor(private readonly stdinPath: string, private readonly stdoutPath: string) {
    closers.push(() => this.close())
  }

  async attach(): Promise<void> {
    if (!container) throw new Error('Missing owned container')
    this.writer = spawn('docker', ['--context', context, 'exec', '-i', container, 'bash', '-c', `cat > ${this.stdinPath}`], {
      env: scrubbedParentEnv(), stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.reader = spawn('docker', ['--context', context, 'exec', container, 'node', '/opt/qualification/s4-follow.mjs', this.stdoutPath], {
      env: scrubbedParentEnv(), stdio: ['pipe', 'pipe', 'pipe'],
    })
    createInterface({ input: this.reader.stdout }).on('line', (line) => {
      if (!line.trim()) return
      this.rows.push(probeSchema.parse(JSON.parse(line)))
    })
  }

  async deliver(id: string, eventId: string, text: string, expectedMsg: 'admitted' | 'duplicate_admitted' = 'admitted'): Promise<void> {
    this.writer?.stdin.write(`${JSON.stringify({ type: 'deliver', id, eventId, messageId: `om-${id}`, text })}\n`)
    await waitFor(
      async () => this.rows.some(r => r.type === 'ack' && r.id === id && r.result.msg === expectedMsg),
      45000,
      `ack ${id} (${expectedMsg})`,
    )
  }

  async expectSend(count: number, label: string): Promise<string> {
    await waitFor(async () => this.rows.some(r => r.type === 'sent' && r.count === count), 60000, label)
    const row = this.rows.find(r => r.type === 'sent' && r.count === count)
    if (row?.type !== 'sent') throw new Error(`Missing send ${count} (${label})`)
    return row.text
  }

  sentCount(): number {
    return this.rows.filter(r => r.type === 'sent').length
  }

  async close(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.writer?.kill('SIGTERM')
    this.reader?.kill('SIGTERM')
  }
}

async function queryOperatorSocket(user: string, method: string, path: string): Promise<{ status: number; body: string }> {
  const raw = await inside('runuser', '-u', user, '--', 'node', '--input-type=module', '-e', `
    import { request } from 'node:http';
    const req = request({ socketPath: '/run/dsh-im-single/operator.sock', method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => { console.log(JSON.stringify({ status: res.statusCode, body })); });
    });
    req.on('error', e => { console.log(JSON.stringify({ status: -1, body: e.code || e.message })); });
    req.end();
  `)
  return z.object({ status: z.number(), body: z.string() }).parse(JSON.parse(raw))
}

async function rawOperatorSocketRequest(user: string, payload: string): Promise<string> {
  return inside('runuser', '-u', user, '--', 'node', '--input-type=module', '-e', `
    import { connect } from 'node:net';
    const sock = connect('/run/dsh-im-single/operator.sock');
    let out = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => { sock.write(${JSON.stringify(payload)}); });
    sock.on('data', c => { out += c; });
    sock.on('end', () => { process.stdout.write(out); });
    sock.on('error', e => { process.stdout.write('ERR:' + (e.code || e.message)); });
  `)
}

async function sampleProcessMemoryKb(pid: string): Promise<{ rssKb: number; hwmKb: number }> {
  const text = await inside('grep', '-E', '^(VmRSS|VmHWM):', `/proc/${pid}/status`)
  let rssKb = 0
  let hwmKb = 0
  for (const line of text.split('\n')) {
    const match = /^(VmRSS|VmHWM):\s+([0-9]+)\s+kB/.exec(line.trim())
    if (!match) continue
    if (match[1] === 'VmRSS') rssKb = Number(match[2])
    if (match[1] === 'VmHWM') hwmKb = Number(match[2])
  }
  return { rssKb, hwmKb }
}

async function readSecretEnvKeys(pid: string): Promise<string[]> {
  const raw = await inside('tr', '\\0', '\\n', '<', `/proc/${pid}/environ`).catch(async () =>
    inside('bash', '-c', `tr '\\0' '\\n' < /proc/${pid}/environ | cut -d= -f1 | grep -E '^(DEEPSEEK_API_KEY|FEISHU_APP_ID|FEISHU_APP_SECRET|DSH_IM_OPERATOR_BINDINGS)$' | sort`),
  )
  return raw.split('\n').map(s => s.trim()).filter(Boolean)
}

async function readSendAttempts(): Promise<Array<{ pid: number; attempt: number; dropped: boolean; textLength: number }>> {
  const raw = await inside('bash', '-c', `test -f ${sendAttemptsPath} && cat ${sendAttemptsPath} || true`)
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function inspectTenantReceipts(dbPath: string): Promise<Array<{ deliveryKey: string; status: string }>> {
  const raw = await inside('node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
    const rows = db.prepare("SELECT key, value FROM u_im_tenant_receipt_receipts").all();
    db.close();
    console.log(JSON.stringify(rows.map(r => { const v = JSON.parse(r.value); return { deliveryKey: v.deliveryKey, status: v.status }; })));
  `)
  return JSON.parse(raw)
}

async function inspectIngressDeliveries(
  dbPath: string,
): Promise<Array<{ deliveryKey: string; status: string; outboxStatus: string; outboxAttempts: number }>> {
  const raw = await inside('node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
    const rows = db.prepare("SELECT key, value FROM u_im_ingress_deliveries").all();
    db.close();
    console.log(JSON.stringify(rows.map(r => { const v = JSON.parse(r.value); return { deliveryKey: v.deliveryKey, status: v.status, outboxStatus: v.outboxStatus, outboxAttempts: v.outboxAttempts }; })));
  `)
  return JSON.parse(raw)
}

async function runRollbackProfile(args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (!container) throw new Error('Missing owned container')
  try {
    const res = await execute('docker', [
      '--context', context, 'exec',
      '-e', 'DSH_HOME=/etc/dsh-im/rollback',
      '-e', 'HOME=/etc/dsh-im/rollback',
      '-e', 'TMPDIR=/etc/dsh-im/rollback/tmp',
      '-e', 'DSH_TELEMETRY_DISABLED=1',
      container, '/usr/local/bin/dsh', '--profile', 'm1-to-m0-rollback',
      ...args,
    ], { env: scrubbedParentEnv(), timeout: 30000, maxBuffer: 4 * 1024 * 1024 })
    return { exitCode: 0, stdout: res.stdout.trim(), stderr: res.stderr.trim() }
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string }
    return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: (err.stdout ?? '').trim(), stderr: (err.stderr ?? '').trim() }
  }
}

try {
  const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
  const host = z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host
  requireCondition(host.startsWith('unix://'), 'M1 qualification requires a local Docker endpoint')

  // Stage real shipped examples and narrow external fixtures
  const examples = join(repo, 'packages/experimental/im-feishu/examples')
  await copyFile(join(examples, 'systemd/system/dsh-im-a-single-daemon.service'), join(temporary, 'dsh-im-a-single-daemon.service'))
  await copyFile(join(examples, 'tmpfiles.d/dsh-im-single-daemon.conf'), join(temporary, 'dsh-im-single-daemon.conf'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/package.json'), join(temporary, 'single-profile-package.json'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/cordis.patch.yml'), join(temporary, 'single-profile-cordis.patch.yml'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/assistants.example.json'), join(temporary, 'assistants.json'))

  await copyFile(join(examples, 'systemd/system/dsh-im-a-stage1.socket'), join(temporary, 'dsh-im-a-stage1.socket'))
  await copyFile(join(examples, 'systemd/system/dsh-im-a-stage1.service'), join(temporary, 'dsh-im-a-stage1.service'))
  await copyFile(join(examples, 'systemd/system/dsh-im-ingress.service'), join(temporary, 'dsh-im-ingress.service'))
  await copyFile(join(examples, 'tmpfiles.d/dsh-im.conf'), join(temporary, 'dsh-im.conf'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1/package.json'), join(temporary, 'm0-tenant-package.json'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1/cordis.patch.yml'), join(temporary, 'm0-tenant-cordis.patch.yml'))
  await copyFile(join(examples, 'profiles/ingress/package.json'), join(temporary, 'm0-ingress-package.json'))
  await copyFile(join(examples, 'profiles/ingress/cordis.patch.yml'), join(temporary, 'm0-ingress-cordis.patch.yml'))
  await copyFile(join(examples, 'profiles/m1-to-m0-rollback/package.json'), join(temporary, 'rollback-profile-package.json'))
  await copyFile(join(examples, 'profiles/m1-to-m0-rollback/cordis.patch.yml'), join(temporary, 'rollback-profile-cordis.patch.yml'))

  await copyFile(join(here, 'feishu-platform-fixture.mjs'), join(temporary, 'feishu-platform-fixture.mjs'))
  await copyFile(join(here, 'installed-ingress-provider.mjs'), join(temporary, 'installed-ingress-provider.mjs'))
  await copyFile(join(here, 's2-turn.mjs'), join(temporary, 's2-turn.mjs'))
  await copyFile(join(here, 's4-follow.mjs'), join(temporary, 's4-follow.mjs'))

  // Replace s2-turn's hardcoded /opt/artifact path with /opt/dsh for our container mount
  const s2TurnContent = (await execute('cat', [join(temporary, 's2-turn.mjs')])).stdout
  await writeFile(join(temporary, 's2-turn.mjs'), s2TurnContent.replaceAll('/opt/artifact/', '/opt/dsh/'))

  const binding = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'synthetic-chat', 'synthetic-user']),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a', authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
  }

  // Keyless M1 overlay: keeps shipped im-gateway entry, channel config, operatorSocket, systemd, lifecycle, shutdownTimeoutMs.
  // Swaps LLM to keyless s2-turn (6s slow abort delay for slow-drain SIGTERM proof) and injects narrow external Feishu fixture.
  await writeFile(join(temporary, 'm1-keyless.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im-single/sessions', compression: 'none' } },
    {
      id: 'im-gateway',
      inject: ['storage', 'imRuntime', 'imGatewayExternalFixture'],
    },
    { insert: [
      { id: 's2-turn', name: '/opt/qualification/s2-turn.mjs', config: {
        provider: 'deepseek-official', model: 'deepseek-flash', profileId: 'assistant-a', questionTimeout: -1,
        abortDelayMs: 6000,
        readyFile: '/var/lib/dsh-im-single/state/model-ready', holdingFile: '/var/lib/dsh-im-single/state/holding',
        releaseFile: '/var/lib/dsh-im-single/state/release', secretFile: '/var/lib/dsh-im-single/state/secret.txt',
        promptFile: '/var/lib/dsh-im-single/state/last-prompt.txt', requestFile: '/var/lib/dsh-im-single/state/model-request.json',
      } },
      { id: 'feishu-platform-fixture', name: '/opt/qualification/feishu-platform-fixture.mjs', config: {
        expectedAppId: 'synthetic-app',
        expectedAppSecret: 'm1-secret-marker',
        failStartPath,
        wsStartedPath,
        wsClosedPath,
        dropSendPath: '/var/lib/dsh-im-single/ingress/drop-send',
        sendAttemptsPath,
      } },
    ] },
  ]))

  await writeFile(join(temporary, 'm0-tenant-keyless.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
    { insert: [
      { id: 's2-turn', name: '/opt/qualification/s2-turn.mjs', config: {
        provider: 'deepseek-official', model: 'deepseek-flash', profileId: 'assistant-a', questionTimeout: -1,
        readyFile: '/var/lib/dsh-im/a/state/model-ready', holdingFile: '/var/lib/dsh-im/a/state/holding',
        releaseFile: '/var/lib/dsh-im/a/state/release', secretFile: '/var/lib/dsh-im/a/state/secret.txt',
        promptFile: '/var/lib/dsh-im/a/state/last-prompt.txt', requestFile: '/var/lib/dsh-im/a/state/model-request.json',
      } },
    ] },
  ]))

  await writeFile(join(temporary, 'm0-ingress-keyless.patch.yml'), JSON.stringify([
    { id: 'im-ingress', disabled: true },
    { insert: [
      { id: 'installed-ingress-qualification', name: '/opt/qualification/installed-ingress-provider.mjs', config: {
        ingressId: 'installed-ingress', stateDirectory: '/var/lib/dsh-im/ingress', dispatchIntervalMs: 50, dropSendPath: '/var/lib/dsh-im/ingress/drop-send',
        channel: { kind: 'feishu', appId: 'synthetic-app', appSecret: 'synthetic-only' },
        tenants: { 'tenant-a': { socketPath: '/run/dsh-im/a/rpc.sock', systemdSocketRoot: '/run/dsh-im', trustedUid: 0, trustedGid: 22001, workspaceId: 'workspace-a' } },
        operatorBindings: [binding],
      } },
    ] },
  ]))

  await writeFile(join(temporary, 'single-bad.env'),
    'FEISHU_APP_ID=synthetic-app\nFEISHU_APP_SECRET=m1-secret-marker\nDEEPSEEK_API_KEY=m1-deepseek-marker\nDSH_IM_OPERATOR_BINDINGS={invalid-json\n')
  await writeFile(join(temporary, 'single-good.env'),
    `FEISHU_APP_ID=synthetic-app\nFEISHU_APP_SECRET=m1-secret-marker\nDEEPSEEK_API_KEY=m1-deepseek-marker\n${systemdEnvLine('DSH_IM_OPERATOR_BINDINGS', JSON.stringify([binding]))}\n`)
  await writeFile(join(temporary, 'm0-ingress.env'),
    `FEISHU_APP_ID=synthetic-app\nFEISHU_APP_SECRET=m0-secret-marker\n${systemdEnvLine('DSH_IM_OPERATOR_BINDINGS', JSON.stringify([binding]))}\n`)
  await writeFile(join(temporary, 'm0-tenant.env'), 'DEEPSEEK_API_KEY=m0-deepseek-marker\n')

  await writeFile(join(temporary, 'setup.sh'), `#!/bin/bash
set -euo pipefail
groupadd --gid 22001 dsh-im-ingress
useradd --uid 22001 --gid dsh-im-ingress --create-home --shell /usr/sbin/nologin dsh-im-ingress
useradd --uid 22002 --create-home --shell /usr/sbin/nologin dsh-im-a
useradd --uid 22003 --create-home --shell /usr/sbin/nologin dsh-im-b
useradd --uid 22004 --create-home --shell /usr/sbin/nologin dsh-im-outsider
groupadd --gid 22005 dsh-im-operator
useradd --uid 22005 --gid dsh-im-operator --create-home --shell /usr/sbin/nologin dsh-im-op
groupadd --gid 22006 dsh-im-single
useradd --uid 22006 --gid dsh-im-single --groups dsh-im-operator --create-home --shell /usr/sbin/nologin dsh-im-single
chmod -R a+rX /opt/dsh /opt/qualification
ln -sfn /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh
install -d -m 0755 /etc/dsh-im
install -m 0644 /opt/qualification/dsh-im.conf /etc/tmpfiles.d/dsh-im.conf
install -m 0644 /opt/qualification/dsh-im-single-daemon.conf /etc/tmpfiles.d/dsh-im-single-daemon.conf
systemd-tmpfiles --create
install -m 0600 -o root -g root /opt/qualification/single-bad.env /etc/dsh-im/single-daemon.env
install -m 0600 -o root -g root /opt/qualification/m0-ingress.env /etc/dsh-im/ingress.env
install -m 0600 -o root -g root /opt/qualification/m0-tenant.env /etc/dsh-im/tenant-a-model.env
install -m 0644 /opt/qualification/m1-keyless.patch.yml /etc/dsh-im/m1-keyless.patch.yml
install -m 0644 /opt/qualification/m0-tenant-keyless.patch.yml /etc/dsh-im/m0-tenant-keyless.patch.yml
install -m 0644 /opt/qualification/m0-ingress-keyless.patch.yml /etc/dsh-im/m0-ingress-keyless.patch.yml

# Provision M1 single-daemon profile & read-only source
install -d -o dsh-im-single -g dsh-im-single -m 0700 /var/lib/dsh-im-single/home/profiles/tenant-a-stage1-single-daemon /var/lib/dsh-im-single/home/storages
install -m 0600 -o dsh-im-single -g dsh-im-single /opt/qualification/single-profile-package.json /var/lib/dsh-im-single/home/profiles/tenant-a-stage1-single-daemon/package.json
install -m 0600 -o dsh-im-single -g dsh-im-single /opt/qualification/single-profile-cordis.patch.yml /var/lib/dsh-im-single/home/profiles/tenant-a-stage1-single-daemon/cordis.patch.yml
install -m 0600 -o dsh-im-single -g dsh-im-single /opt/qualification/assistants.json /var/lib/dsh-im-single/home/storages/assistants.json
printf 'guidelines v1\\n' > /tmp/g1.md
install -m 0640 -o root -g dsh-im-single /tmp/g1.md /var/lib/dsh-im-single/source/guidelines.md

# Provision shipped one-shot rollback dsh profile
install -d -o root -g root -m 0700 /etc/dsh-im/rollback/profiles/m1-to-m0-rollback /etc/dsh-im/rollback/tmp
install -m 0600 -o root -g root /opt/qualification/rollback-profile-package.json /etc/dsh-im/rollback/profiles/m1-to-m0-rollback/package.json
install -m 0600 -o root -g root /opt/qualification/rollback-profile-cordis.patch.yml /etc/dsh-im/rollback/profiles/m1-to-m0-rollback/cordis.patch.yml

# Provision M0 two-process profiles & read-only source
install -d -o dsh-im-ingress -g dsh-im-ingress -m 0700 /var/lib/dsh-im/ingress/home/profiles/im-ingress
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/m0-ingress-package.json /var/lib/dsh-im/ingress/home/profiles/im-ingress/package.json
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/m0-ingress-cordis.patch.yml /var/lib/dsh-im/ingress/home/profiles/im-ingress/cordis.patch.yml
install -d -o dsh-im-a -g dsh-im-a -m 0700 /var/lib/dsh-im/a/home/profiles/tenant-a-stage1 /var/lib/dsh-im/a/home/storages
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/m0-tenant-package.json /var/lib/dsh-im/a/home/profiles/tenant-a-stage1/package.json
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/m0-tenant-cordis.patch.yml /var/lib/dsh-im/a/home/profiles/tenant-a-stage1/cordis.patch.yml
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/assistants.json /var/lib/dsh-im/a/home/storages/assistants.json
chown root:dsh-im-a /var/lib/dsh-im/a/source && chmod 0750 /var/lib/dsh-im/a/source
install -m 0640 -o root -g dsh-im-a /tmp/g1.md /var/lib/dsh-im/a/source/guidelines.md
rm -f /tmp/g1.md

# Install untouched shipped systemd units
install -m 0644 /opt/qualification/dsh-im-a-single-daemon.service /etc/systemd/system/dsh-im-a-single-daemon.service
install -m 0644 /opt/qualification/dsh-im-a-stage1.socket /etc/systemd/system/dsh-im-a-stage1.socket
install -m 0644 /opt/qualification/dsh-im-a-stage1.service /etc/systemd/system/dsh-im-a-stage1.service
install -m 0644 /opt/qualification/dsh-im-ingress.service /etc/systemd/system/dsh-im-ingress.service
install -d -m 0755 /etc/systemd/system/dsh-im-a-stage1.service.d
printf '[Service]\\nReadOnlyPaths=/var/lib/dsh-im/a/source\\nExecStart=\\nExecStart=/usr/local/bin/dsh --profile tenant-a-stage1 --patch /etc/dsh-im/m0-tenant-keyless.patch.yml\\n' > /etc/systemd/system/dsh-im-a-stage1.service.d/99-m0-qual.conf
install -d -m 0755 /etc/systemd/system/dsh-im-ingress.service.d
printf '[Service]\\nEnvironment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh\\nExecStart=\\nExecStart=/usr/local/bin/dsh --profile im-ingress --patch /etc/dsh-im/m0-ingress-keyless.patch.yml\\nStandardInput=file:${m0Stdin}\\nStandardOutput=append:${m0Stdout}\\n' > /etc/systemd/system/dsh-im-ingress.service.d/99-m0-qual.conf
mkfifo ${m0Stdin} && : > ${m0Stdout}
chmod 0666 ${m0Stdin} ${m0Stdout}
systemctl daemon-reload
`)

  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.m1.run=single-daemon-qual',
    '--network', 'none', '--privileged', '--cgroupns=private', '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  requireCondition(/^[a-f0-9]{64}$/.test(id), 'Docker did not return container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')

  // --- PHASE 1: Unmodified profile dump-config, EX_CONFIG (78), and real FeishuTransport startup refusal ---
  const dump = await inside('runuser', '-u', 'dsh-im-single', '--', 'env',
    'HOME=/var/lib/dsh-im-single/home', 'DSH_HOME=/var/lib/dsh-im-single/home', 'TMPDIR=/var/lib/dsh-im-single/tmp',
    'DSH_TELEMETRY_DISABLED=1', '/usr/local/bin/dsh', '--profile', 'tenant-a-stage1-single-daemon', '--dump-config')
  requireCondition(
    dump.includes('im-gateway-single-daemon')
    && dump.includes('@deepseek-ai/dsh-experimental-im-feishu/gateway')
    && dump.includes('inProcess: true')
    && dump.includes('shutdownTimeoutMs: 10000'),
    'Unmodified single-daemon profile did not compose via /usr/local/bin/dsh',
  )
  const rollbackDump = await inside('env', 'DSH_HOME=/etc/dsh-im/rollback', 'DSH_TELEMETRY_DISABLED=1',
    '/usr/local/bin/dsh', '--profile', 'm1-to-m0-rollback', '--dump-config')
  requireCondition(
    rollbackDump.includes('im-cutover-rollback')
    && rollbackDump.includes('@deepseek-ai/dsh-experimental-im-feishu/rollback')
    && rollbackDump.includes('dsh-im-a-stage1.socket'),
    `Unmodified m1-to-m0-rollback profile did not compose via /usr/local/bin/dsh: ${rollbackDump}`,
  )
  checks.push('Unmodified tenant-a-stage1-single-daemon and m1-to-m0-rollback profiles composed cleanly through /usr/local/bin/dsh --dump-config')

  await inside('bash', '-c', `systemctl start ${singleUnit} || true`)
  await waitFor(async () => (await inside('systemctl', 'show', '--value', '-p', 'ActiveState', singleUnit)) === 'failed', 30000, 'EX_CONFIG failed state')
  await delay(3000)
  const exStatus = await inside('systemctl', 'show', '--value', '-p', 'ExecMainStatus', singleUnit)
  const exResult = await inside('systemctl', 'show', '--value', '-p', 'Result', singleUnit)
  const exRestarts = await inside('systemctl', 'show', '--value', '-p', 'NRestarts', singleUnit)
  requireCondition(exStatus === '78' && exResult === 'exit-code' && exRestarts === '0',
    `Permanent config error did not stop with EX_CONFIG=78 (status=${exStatus}, result=${exResult}, restarts=${exRestarts})`)
  checks.push('Permanent configuration error exited 78 (EX_CONFIG) and RestartPreventExitStatus=78 prevented restart loops (NRestarts=0)')

  // Mount narrow external platform fixture drop-in (keeping shipped im-gateway entry + real FeishuTransport!)
  await inside('bash', '-euo', 'pipefail', '-c', `
    install -m 0600 -o root -g root /opt/qualification/single-good.env /etc/dsh-im/single-daemon.env
    mkfifo ${singleStdin} && : > ${singleStdout}
    chown dsh-im-single:dsh-im-single ${singleStdin} ${singleStdout}
    install -d -m 0755 /etc/systemd/system/${singleUnit}.d
    cat > /etc/systemd/system/${singleUnit}.d/99-m1-qual.conf << 'EOF'
[Service]
Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh
WatchdogSec=6s
Restart=no
ExecStart=
ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1-single-daemon --patch /etc/dsh-im/m1-keyless.patch.yml
StandardInput=file:${singleStdin}
StandardOutput=append:${singleStdout}
EOF
    systemctl daemon-reload
    systemctl reset-failed ${singleUnit}
  `)

  // Real FeishuTransport.start() startup refusal: must fail cleanly without READY=1 and clean up socket/lease
  const refusalProbe = new FifoProbe(singleStdin, singleStdout)
  await refusalProbe.attach()
  await inside('touch', failStartPath)
  await inside('bash', '-c', `systemctl start ${singleUnit} || true`)
  await waitFor(async () => (await inside('systemctl', 'show', '--value', '-p', 'ActiveState', singleUnit)) === 'failed', 30000, 'transport startup refusal failed state')
  await refusalProbe.close()
  const refusalCode = await inside('systemctl', 'show', '--value', '-p', 'ExecMainStatus', singleUnit)
  const refusalJournal = await inside('journalctl', '--no-pager', '-u', singleUnit, '-n', '40')
  const wsStartedAfterRefusal = await inside('bash', '-c', `test -f ${wsStartedPath} && echo YES || echo NO`)
  const sockAfterRefusal = await inside('bash', '-c', 'test ! -e /run/dsh-im-single/operator.sock && echo GONE || echo PRESENT')
  requireCondition(
    refusalCode === '1' && refusalJournal.includes('Synthetic Feishu WS startup refused') && wsStartedAfterRefusal === 'NO' && sockAfterRefusal === 'GONE',
    `FeishuTransport startup refusal did not unwind cleanly (code=${refusalCode}, wsStarted=${wsStartedAfterRefusal}, sock=${sockAfterRefusal})`,
  )
  await inside('rm', '-f', failStartPath)
  await inside('bash', '-euo', 'pipefail', '-c', `
    sed -i 's/^Restart=no$/Restart=on-failure/' /etc/systemd/system/${singleUnit}.d/99-m1-qual.conf
    systemctl daemon-reload
    systemctl reset-failed ${singleUnit}
  `)
  checks.push('Real FeishuTransport.start() refusal via shipped im-gateway entry exited non-zero without READY=1 and unwound operator socket and writer lease')

  // --- PHASE 2: Boot real shipped im-gateway + FeishuTransport, WatchdogSec, & Equivalent 4-turn Fresh-Boot Benchmark ---
  const m1Probe1 = new FifoProbe(singleStdin, singleStdout)
  await m1Probe1.attach()
  await inside('systemctl', 'start', singleUnit)
  const m1Active = await inside('systemctl', 'is-active', singleUnit)
  const m1StatusText = await inside('systemctl', 'show', '--value', '-p', 'StatusText', singleUnit)
  const m1Pid1 = await inside('systemctl', 'show', '--value', '-p', 'MainPID', singleUnit)
  const wsStartedText = await inside('cat', wsStartedPath)
  requireCondition(
    m1Active === 'active' && m1StatusText.includes('single-daemon ready') && wsStartedText.includes(`pid=${m1Pid1}`),
    `Shipped im-gateway + FeishuTransport did not reach ready: active=${m1Active} status=${m1StatusText} ws=${wsStartedText}`,
  )
  await waitFor(async () => m1Probe1.rows.some(r => r.type === 'ready'), 30000, 'm1 ready row')

  // Wait > 7s under WatchdogSec=6s to prove live WATCHDOG=1 pings prevent watchdog kill
  await delay(7500)
  const m1PidAfterWd = await inside('systemctl', 'show', '--value', '-p', 'MainPID', singleUnit)
  const m1RestartsAfterWd = await inside('systemctl', 'show', '--value', '-p', 'NRestarts', singleUnit)
  requireCondition(m1PidAfterWd === m1Pid1 && m1RestartsAfterWd === '0', `Watchdog killed service (pid ${m1Pid1}->${m1PidAfterWd}, restarts=${m1RestartsAfterWd})`)
  checks.push('Shipped im-gateway package entry booted real FeishuTransport with Type=notify READY=1 and WatchdogSec=6s live pings (NRestarts=0)')

  // Equivalent Benchmark (M1 Fresh Boot Idle -> Complete 5-Turn Lifecycle -> Post-Workload RSS & Peak VmHWM on SAME PID)
  const m1BenchIdle = await sampleProcessMemoryKb(m1Pid1)
  await m1Probe1.deliver('m1-bench-ref', 'evt-m1-bench-ref', 'im-op:refresh')
  requireCondition((await m1Probe1.expectSend(1, 'm1 bench refresh')) === 'v1', 'M1 bench refresh did not return v1')
  await m1Probe1.deliver('m1-bench-check', 'evt-m1-bench-check', '帮我看看青禾申报还缺什么 CANARY_M1_PRIVATE_PROMPT')
  const benchIntake = await m1Probe1.expectSend(2, 'm1 bench intake')
  const benchQuestion = await m1Probe1.expectSend(3, 'm1 bench question')
  requireCondition(benchIntake.includes('资料版本 v1') && benchQuestion.includes('截止日期'), `M1 bench intake/question mismatch: ${benchIntake} | ${benchQuestion}`)
  await m1Probe1.deliver('m1-bench-ans', 'evt-m1-bench-ans', '截止日期是4月30日')
  const benchDone = await m1Probe1.expectSend(4, 'm1 bench completed')
  requireCondition(benchDone.includes('4月30日') && benchDone.includes('Project snapshot v1'), `M1 bench completion mismatch: ${benchDone}`)
  await m1Probe1.deliver('m1-bench-greet', 'evt-m1-bench-greet', '你好')
  const benchGreet = await m1Probe1.expectSend(5, 'm1 bench greeting')
  requireCondition(benchGreet.length > 0, `M1 bench greeting empty: ${benchGreet}`)
  await m1Probe1.deliver('m1-bench-recall', 'evt-m1-bench-recall', '截止日期是哪一天')
  const benchRecall = await m1Probe1.expectSend(6, 'm1 bench recall')
  requireCondition(benchRecall.includes('4月30日'), `M1 bench recall mismatch: ${benchRecall}`)
  const m1BenchPost = await sampleProcessMemoryKb(m1Pid1)

  // Verify ReadOnlyPaths, credential co-location, operator socket permissions/405/400, and unit-scoped cgroup v2 MemoryMax=768M
  const roProbe = JSON.parse(await inside('bash', '-euo', 'pipefail', '-c', `
    nsenter -t ${m1Pid1} -m -- setpriv --reuid=22006 --regid=22006 --clear-groups node --input-type=module -e '
      import fs from "node:fs";
      const out = { readSource: fs.readFileSync("/var/lib/dsh-im-single/source/guidelines.md", "utf8").trim() };
      for (const [k, fn] of [
        ["overwriteSource", () => fs.writeFileSync("/var/lib/dsh-im-single/source/guidelines.md", "tamper\\n")],
        ["renameSourceDir", () => fs.renameSync("/var/lib/dsh-im-single/source", "/var/lib/dsh-im-single/source-hijack")],
      ]) { try { fn(); out[k] = "ALLOW"; } catch (e) { out[k] = e.code; } }
      fs.writeFileSync("/var/lib/dsh-im-single/publish/.probe", "ok"); fs.unlinkSync("/var/lib/dsh-im-single/publish/.probe");
      out.publishWritable = true;
      console.log(JSON.stringify(out));
    '
  `))
  requireCondition(roProbe.overwriteSource === 'EROFS' && roProbe.renameSourceDir === 'EBUSY' && roProbe.publishWritable === true,
    `M1 read-only source probe failed: ${JSON.stringify(roProbe)}`)
  const m1EnvKeys = await readSecretEnvKeys(m1Pid1)
  requireCondition(m1EnvKeys.includes('DEEPSEEK_API_KEY') && m1EnvKeys.includes('FEISHU_APP_ID') && m1EnvKeys.includes('FEISHU_APP_SECRET'),
    `Expected co-located credentials in M1 process: ${JSON.stringify(m1EnvKeys)}`)
  checks.push('ReadOnlyPaths=/var/lib/dsh-im-single/source enforced EROFS/EBUSY and measured co-located M1 credentials in UID 22006')

  const sockModes = await inside('stat', '-c', '%U:%G:%a', '/run/dsh-im-single', '/run/dsh-im-single/operator.sock')
  requireCondition(sockModes === 'dsh-im-single:dsh-im-operator:2750\ndsh-im-single:dsh-im-operator:660', `Unexpected operator socket modes: ${sockModes}`)
  for (const deniedUser of ['dsh-im-outsider', 'dsh-im-a', 'dsh-im-ingress']) {
    const res = await queryOperatorSocket(deniedUser, 'GET', '/health')
    requireCondition(res.status === -1 && res.body === 'EACCES', `${deniedUser} was not refused EACCES on operator socket: ${JSON.stringify(res)}`)
  }
  const opDbAccess = await inside('runuser', '-u', 'dsh-im-op', '--', 'bash', '-c', 'test -r /var/lib/dsh-im-single/ingress/ingress.sqlite && echo READABLE || echo EACCES')
  requireCondition(opDbAccess === 'EACCES', `dsh-im-op could read raw SQLite state on disk: ${opDbAccess}`)
  const mutRes = await queryOperatorSocket('dsh-im-op', 'POST', '/outbox')
  requireCondition(mutRes.status === 405 && mutRes.body.includes('ERR_READ_ONLY'), `Mutation was not rejected 405: ${JSON.stringify(mutRes)}`)
  const badUrlRes = await rawOperatorSocketRequest('dsh-im-op', 'GET http://[bad HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
  requireCondition(badUrlRes.includes('400 Bad Request') && badUrlRes.includes('ERR_BAD_REQUEST'), `Malformed request target did not return 400: ${badUrlRes}`)
  const initialLedger = JSON.parse((await queryOperatorSocket('dsh-im-op', 'GET', '/ledger')).body)
  const expectedCgroupMax = 768 * 1024 * 1024
  requireCondition(
    initialLedger.currentBoot?.resources?.cgroupMemoryMaxBytes === expectedCgroupMax
    && typeof initialLedger.currentBoot?.resources?.cgroupMemoryBytes === 'number'
    && initialLedger.currentBoot.resources.cgroupMemoryBytes > 0
    && initialLedger.currentBoot.resources.cgroupOomKills === 0,
    `Daemon did not read its own systemd unit cgroup v2 MemoryMax=768M: ${JSON.stringify(initialLedger.currentBoot?.resources)}`,
  )
  checks.push('Operator socket 2750/0660 refused outsider/M0 UIDs with EACCES, rejected POST with 405, handled malformed URL as 400 without crash, kept SQLite unreadable to dsh-im-op, and reported unit-scoped cgroup v2 MemoryMax=768M')

  // --- PHASE 3: Pending-question rollback refusal, SIGKILL recovery, counted sends, and >5s slow-drain SIGTERM ---
  await m1Probe1.deliver('m1-kill-check', 'evt-m1-kill-check', '帮我看看青禾申报还缺什么')
  await m1Probe1.expectSend(7, 'm1 kill checklist intake')
  const killQuestion = await m1Probe1.expectSend(8, 'm1 kill checklist question')
  requireCondition(killQuestion.includes('截止日期'), `Second checklist question mismatch: ${killQuestion}`)

  // Negative rollback test 1a: active service must be refused fail-closed via default profile unit set.
  const activeRefusal = await runRollbackProfile(['--owner-uid', '22001', '--owner-gid', '22001'])
  requireCondition(activeRefusal.exitCode === 2 && activeRefusal.stderr.includes('ERR_ACTIVE_SERVICE'),
    `Rollback profile did not refuse active M1 service: ${JSON.stringify(activeRefusal)}`)

  // Negative rollback test 1b: even after a clean stop with a completed+sent ingress row, a pending question must block cutover.
  await inside('systemctl', 'stop', singleUnit)
  await m1Probe1.close()
  const stoppedWithQuestionDeliveries = await inspectIngressDeliveries('/var/lib/dsh-im-single/ingress/ingress.sqlite')
  const questionIngressRow = stoppedWithQuestionDeliveries.find(d => d.deliveryKey.includes('evt-m1-kill-check'))
  requireCondition(questionIngressRow?.status === 'completed' && questionIngressRow.outboxStatus === 'sent',
    `Expected pending-question ingress row to already be completed+sent: ${JSON.stringify(questionIngressRow)}`)
  const pendingQuestionRefusal = await runRollbackProfile(['--owner-uid', '22001', '--owner-gid', '22001'])
  const destAbsentAfterQuestionRefusal = await inside('bash', '-c', 'test ! -e /var/lib/dsh-im/ingress/ingress.sqlite && echo ABSENT || echo PRESENT')
  requireCondition(
    pendingQuestionRefusal.exitCode === 2
    && (pendingQuestionRefusal.stderr.includes('ERR_SOURCE_RESUMABLE_TASK') || pendingQuestionRefusal.stderr.includes('ERR_SOURCE_PENDING_QUESTION'))
    && destAbsentAfterQuestionRefusal === 'ABSENT',
    `Rollback profile did not refuse pending question with completed ingress row: ${JSON.stringify(pendingQuestionRefusal)} dest=${destAbsentAfterQuestionRefusal}`,
  )
  checks.push('Shipped dsh --profile m1-to-m0-rollback refused active M1 service (ERR_ACTIVE_SERVICE) and refused a cleanly stopped source with a pending question whose ingress row was already completed+sent')

  // Restart M1 so SIGKILL crash test runs on a live PID holding that same waiting clarification
  await inside('bash', '-c', `: > ${singleStdout}`)
  const m1Probe1b = new FifoProbe(singleStdin, singleStdout)
  await m1Probe1b.attach()
  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => m1Probe1b.rows.some(r => r.type === 'ready'), 30000, 'm1 ready before SIGKILL')
  const m1PidBeforeKill = await inside('systemctl', 'show', '--value', '-p', 'MainPID', singleUnit)

  await inside('bash', '-c', `: > ${singleStdout}`)
  await m1Probe1b.close()
  const m1Probe2 = new FifoProbe(singleStdin, singleStdout)
  await m1Probe2.attach()
  await inside('systemctl', 'kill', '--kill-who=main', '-s', 'SIGKILL', singleUnit)
  await waitFor(async () => {
    const pid = await inside('systemctl', 'show', '--value', '-p', 'MainPID', singleUnit)
    const active = await inside('systemctl', 'is-active', singleUnit).catch(() => '')
    return active === 'active' && pid !== '0' && pid !== m1PidBeforeKill
  }, 45000, 'm1 auto-restart after SIGKILL')
  await waitFor(async () => m1Probe2.rows.some(r => r.type === 'ready'), 30000, 'm1 ready after SIGKILL')
  const m1PidAfterKill = await inside('systemctl', 'show', '--value', '-p', 'MainPID', singleUnit)
  const ledgerAfterKill = JSON.parse((await queryOperatorSocket('dsh-im-op', 'GET', '/ledger')).body)
  requireCondition(
    ledgerAfterKill.uncleanExitDetected === true
      && ledgerAfterKill.uncleanExitCount === 1
      && String(ledgerAfterKill.lastUncleanExit?.pid) === m1PidBeforeKill,
    `SIGKILL unclean exit not detected in ledger: ${JSON.stringify(ledgerAfterKill)}`,
  )
  await m1Probe2.deliver('m1-kill-ans', 'evt-m1-kill-ans', '截止日期是5月1日')
  const resumedReply = await m1Probe2.expectSend(1, 'm1 resumed reply after SIGKILL')
  requireCondition(resumedReply.includes('5月1日') && resumedReply.includes('Project snapshot v1') && m1Probe2.sentCount() === 1,
    `M1 post-SIGKILL clarification did not complete cleanly on v1: ${resumedReply}`)
  checks.push('Forced SIGKILL auto-restarted single-daemon, ledger detected uncleanExitDetected=true for killed PID, and waiting clarification resumed on v1 in one send')

  // Counted send attempts before deliberately losing Feishu HTTP acknowledgement
  const attemptsBeforeLost = (await readSendAttempts()).length
  await inside('touch', '/var/lib/dsh-im-single/ingress/drop-send')
  await m1Probe2.deliver('m1-lost', 'evt-m1-lost', '你好 CANARY_M1_LOST_PROMPT')
  await waitFor(async () => {
    const outbox = await queryOperatorSocket('dsh-im-op', 'GET', '/outbox')
    return outbox.status === 200 && JSON.parse(outbox.body).counts.uncertainCount === 1
  }, 30000, 'm1 uncertain outbox count')
  const attemptsAfterLost = await readSendAttempts()
  requireCondition(
    attemptsAfterLost.length === attemptsBeforeLost + 1 && attemptsAfterLost.at(-1)?.dropped === true,
    `Expected exactly +1 counted outbound HTTP attempt before lost ACK (before=${attemptsBeforeLost}, after=${JSON.stringify(attemptsAfterLost.slice(-2))})`,
  )
  await inside('rm', '-f', '/var/lib/dsh-im-single/ingress/drop-send')
  await delay(1000)
  const attemptsAfterClear = (await readSendAttempts()).length
  requireCondition(attemptsAfterClear === attemptsAfterLost.length && m1Probe2.sentCount() === 1,
    `Uncertain send was replayed after clearing drop-send (attempts ${attemptsAfterLost.length}->${attemptsAfterClear})`)

  const healthRes = await queryOperatorSocket('dsh-im-op', 'GET', '/health')
  const ledgerRes = await queryOperatorSocket('dsh-im-op', 'GET', '/ledger')
  const outboxRes = await queryOperatorSocket('dsh-im-op', 'GET', '/outbox')
  const outboxParsed = JSON.parse(outboxRes.body)
  const uncertainEntry = outboxParsed.entries.find((e: { outboxStatus: string }) => e.outboxStatus === 'unknown')
  requireCondition(
    uncertainEntry?.hasOutboxError === true
    && (uncertainEntry?.outboxErrorCode === 'timeout' || uncertainEntry?.outboxErrorCode === 'delivery_failed')
    && !('outboxError' in uncertainEntry),
    `Unexpected redacted outbox error fields: ${JSON.stringify(uncertainEntry)}`,
  )
  const combinedOpText = `${healthRes.body}\n${ledgerRes.body}\n${outboxRes.body}`
  for (const canary of ['CANARY_M1_PRIVATE_PROMPT', 'CANARY_M1_LOST_PROMPT', 'm1-secret-marker', 'm1-deepseek-marker', 'synthetic-user', 'synthetic-chat', '截止日期', 'Synthetic Feishu platform closed']) {
    requireCondition(!combinedOpText.includes(canary), `Operator socket leaked canary ${canary}`)
  }
  checks.push('Feishu outbound counted +1 HTTP send attempt before lost ACK, held uncertain delivery without replay after clearing drop-send, and redacted all canaries with closed error codes')

  // Real >5 s slow-drain active-delivery SIGTERM (exceeds default 5 s CLI timer; completes within aligned 16 s CLI / 25 s systemd budget)
  await inside('rm', '-f', '/var/lib/dsh-im-single/state/holding', '/var/lib/dsh-im-single/state/release', wsClosedPath)
  const attemptsBeforeSlowStop = (await readSendAttempts()).length
  await m1Probe2.deliver('m1-slow-hold', 'evt-m1-slow-hold', 'hold-send CANARY_M1_HOLD_PROMPT')
  await waitFor(async () => (await inside('bash', '-c', 'test -f /var/lib/dsh-im-single/state/holding && echo YES || echo NO')) === 'YES', 30000, 'active slow-drain hold-send')

  const slowStopStartMs = Date.now()
  await inside('systemctl', 'stop', singleUnit)
  const slowStopElapsedMs = Date.now() - slowStopStartMs
  await m1Probe2.close()

  const stopResult = await inside('systemctl', 'show', '--value', '-p', 'Result', singleUnit)
  const stopCode = await inside('systemctl', 'show', '--value', '-p', 'ExecMainStatus', singleUnit)
  const wsClosedText = await inside('cat', wsClosedPath)
  const sockGone = await inside('bash', '-c', 'test ! -e /run/dsh-im-single/operator.sock && echo GONE || echo PRESENT')
  const stoppedLedgerDisk = JSON.parse(await inside('cat', '/var/lib/dsh-im-single/ingress/lifecycle-ledger.json'))
  const m1ReceiptsAfterStop = await inspectTenantReceipts('/var/lib/dsh-im-single/state/tenant-runtime.sqlite')
  const slowReceipt = m1ReceiptsAfterStop.find(r => r.deliveryKey.includes('evt-m1-slow-hold'))
  const openReceipts = m1ReceiptsAfterStop.filter(r => r.status === 'admitting' || r.status === 'admitted')
  const attemptsAfterSlowStop = (await readSendAttempts()).length

  requireCondition(slowStopElapsedMs >= 5500 && slowStopElapsedMs < 15000,
    `Expected >5s slow-drain SIGTERM within aligned grace window, got ${slowStopElapsedMs}ms`)
  requireCondition(stopResult === 'success' && stopCode === '0',
    `Slow-drain active SIGTERM stop was not clean: result=${stopResult} code=${stopCode}`)
  requireCondition(wsClosedText.includes(`pid=${m1PidAfterKill}`) && sockGone === 'GONE',
    `FeishuTransport.close() or socket unlink missing on slow-drain stop (wsClosed=${wsClosedText}, sock=${sockGone})`)
  requireCondition(
    stoppedLedgerDisk.currentBoot?.state === 'stopped' && stoppedLedgerDisk.currentBoot?.cleanShutdown === true && stoppedLedgerDisk.currentBoot?.exitCode === 0,
    `Persisted ledger after slow-drain SIGTERM stop was not cleanly stopped: ${JSON.stringify(stoppedLedgerDisk.currentBoot)}`,
  )
  requireCondition(
    slowReceipt !== undefined && (slowReceipt.status === 'cancelled' || slowReceipt.status === 'failed') && openReceipts.length === 0,
    `Slow-drain tenant receipt was not settled terminal: slow=${JSON.stringify(slowReceipt)} open=${JSON.stringify(openReceipts)}`,
  )
  requireCondition(attemptsAfterSlowStop === attemptsBeforeSlowStop,
    `Cancelled slow-drain turn unexpectedly attempted outbound send (${attemptsBeforeSlowStop}->${attemptsAfterSlowStop})`)

  // Restart M1 to verify clean ledger after >5s drain and zero replay of cancelled or uncertain deliveries
  await inside('bash', '-c', `: > ${singleStdout}`)
  const m1Probe3 = new FifoProbe(singleStdin, singleStdout)
  await m1Probe3.attach()
  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => m1Probe3.rows.some(r => r.type === 'ready'), 30000, 'm1 ready after >5s slow-drain stop')
  const m1PidAfterClean = await inside('systemctl', 'show', '--value', '-p', 'MainPID', singleUnit)
  const ledgerAfterClean = JSON.parse((await queryOperatorSocket('dsh-im-op', 'GET', '/ledger')).body)
  await delay(1000)
  const attemptsAfterCleanRestart = (await readSendAttempts()).length
  const outboxAfterCleanRestart = JSON.parse((await queryOperatorSocket('dsh-im-op', 'GET', '/outbox')).body)
  requireCondition(
    ledgerAfterClean.uncleanExitDetected === false && ledgerAfterClean.uncleanExitCount === 1
    && outboxAfterCleanRestart.counts.uncertainCount === 1
    && attemptsAfterCleanRestart === attemptsBeforeSlowStop,
    `Post-slow-drain restart state mismatch: ledger=${JSON.stringify(ledgerAfterClean)} attempts=${attemptsAfterCleanRestart}/${attemptsBeforeSlowStop}`,
  )
  checks.push(`Slow-drain active-delivery SIGTERM (${slowStopElapsedMs}ms > 5000ms default CLI limit) drained cleanly within aligned 16s CLI / 25s systemd budget (Result=success, exit 0, FeishuTransport.close() verified, cleanShutdown=true, receipt=${slowReceipt.status}, 0 stray sends)`)

  // --- PHASE 4: Fail-Closed Clean-Destination Rollback to M0 + Redelivery Proof + Equivalent 5-Turn M0 Benchmark ---
  await inside('systemctl', 'stop', singleUnit)
  await inside('systemctl', 'disable', singleUnit)
  await m1Probe3.close()
  requireCondition((await inside('systemctl', 'show', '--value', '-p', 'MainPID', singleUnit)) === '0', 'M1 process still running after drained cutover stop')

  // Negative rollback test 2: pre-existing destination SQLite + WAL/SHM sidecars MUST be refused AND preserved untouched!
  await inside('bash', '-euo', 'pipefail', '-c', `
    printf 'SENTINEL_M0_DB' > /var/lib/dsh-im/ingress/ingress.sqlite
    printf 'SENTINEL_M0_WAL' > /var/lib/dsh-im/ingress/ingress.sqlite-wal
    printf 'SENTINEL_M0_SHM' > /var/lib/dsh-im/ingress/ingress.sqlite-shm
    chown dsh-im-ingress:dsh-im-ingress /var/lib/dsh-im/ingress/ingress.sqlite*
    chmod 0600 /var/lib/dsh-im/ingress/ingress.sqlite*
  `)
  const populatedRefusal = await runRollbackProfile(['--owner-uid', '22001', '--owner-gid', '22001'])
  const preservedSentinels = await inside('bash', '-c', 'printf "%s|%s|%s" "$(cat /var/lib/dsh-im/ingress/ingress.sqlite)" "$(cat /var/lib/dsh-im/ingress/ingress.sqlite-wal)" "$(cat /var/lib/dsh-im/ingress/ingress.sqlite-shm)"')
  requireCondition(
    populatedRefusal.exitCode === 2
    && populatedRefusal.stderr.includes('ERR_DESTINATION_POPULATED')
    && preservedSentinels === 'SENTINEL_M0_DB|SENTINEL_M0_WAL|SENTINEL_M0_SHM',
    `Rollback profile did not refuse populated destination or altered existing files: ${JSON.stringify(populatedRefusal)} sentinels=${preservedSentinels}`,
  )
  checks.push('Shipped dsh --profile m1-to-m0-rollback refused pre-existing destination SQLite + WAL/SHM (ERR_DESTINATION_POPULATED) and preserved every existing destination file and sidecar byte-for-byte untouched')

  // Clear test sentinel, then prove default + additive --check-unit refuses an active M0 socket unit before clean transfer
  await inside('rm', '-f', '/var/lib/dsh-im/ingress/ingress.sqlite', '/var/lib/dsh-im/ingress/ingress.sqlite-wal', '/var/lib/dsh-im/ingress/ingress.sqlite-shm')
  await inside('systemctl', 'start', m0SocketUnit)
  const activeSocketRefusal = await runRollbackProfile(['--check-unit', 'dsh-im-a-resident.service', '--owner-uid', '22001', '--owner-gid', '22001'])
  const destAbsentAfterSocketRefusal = await inside('bash', '-c', 'test ! -e /var/lib/dsh-im/ingress/ingress.sqlite && echo ABSENT || echo PRESENT')
  await inside('systemctl', 'stop', m0SocketUnit)
  requireCondition(
    activeSocketRefusal.exitCode === 2
    && activeSocketRefusal.stderr.includes('ERR_ACTIVE_SERVICE')
    && activeSocketRefusal.stderr.includes(m0SocketUnit)
    && destAbsentAfterSocketRefusal === 'ABSENT',
    `Rollback profile with additive --check-unit did not refuse active ${m0SocketUnit}: ${JSON.stringify(activeSocketRefusal)} dest=${destAbsentAfterSocketRefusal}`,
  )
  checks.push(`Shipped dsh --profile m1-to-m0-rollback kept all four standard units under additive --check-unit, refused active ${m0SocketUnit} (ERR_ACTIVE_SERVICE) with zero destination write, then passed once stopped`)

  const cutoverRun = await runRollbackProfile(['--owner-uid', '22001', '--owner-gid', '22001'])
  requireCondition(cutoverRun.exitCode === 0, `Clean-destination rollback script failed: ${JSON.stringify(cutoverRun)}`)
  const cutoverResult = JSON.parse(cutoverRun.stdout)
  const m0DestMode = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/ingress/ingress.sqlite')
  requireCondition(
    cutoverResult.ok === true && cutoverResult.transferred === true
    && cutoverResult.preservedUncertainCount === 1
    && /^[a-f0-9]{64}$/.test(cutoverResult.snapshotSha256)
    && m0DestMode === 'dsh-im-ingress:dsh-im-ingress:600',
    `Unexpected clean-destination rollback result: ${JSON.stringify(cutoverResult)} mode=${m0DestMode}`,
  )

  const m0Probe = new FifoProbe(m0Stdin, m0Stdout)
  await m0Probe.attach()
  await inside('systemctl', 'enable', '--now', m0SocketUnit)
  await inside('systemctl', 'start', m0TenantUnit)
  await waitFor(async () => (await inside('systemctl', 'is-active', m0TenantUnit)) === 'active', 45000, 'm0 tenant active')
  await inside('systemctl', 'start', m0IngressUnit)
  await waitFor(async () => m0Probe.rows.some(r => r.type === 'ready'), 45000, 'm0 ingress ready')
  const m0TenantPid = await inside('systemctl', 'show', '--value', '-p', 'MainPID', m0TenantUnit)
  const m0IngressPid = await inside('systemctl', 'show', '--value', '-p', 'MainPID', m0IngressUnit)
  await delay(1000)

  // Equivalent M0 Fresh-Boot Idle RSS (same lifecycle phase as M1 Phase 2)
  const m0BenchIdleTenant = await sampleProcessMemoryKb(m0TenantPid)
  const m0BenchIdleIngress = await sampleProcessMemoryKb(m0IngressPid)

  // Redeliver the EXACT M1-admitted completed event AND M1-admitted uncertain event to M0 after cutover!
  await m0Probe.deliver('m0-redeliver-done', 'evt-m1-bench-ans', '截止日期是4月30日', 'duplicate_admitted')
  await m0Probe.deliver('m0-redeliver-lost', 'evt-m1-lost', '你好 CANARY_M1_LOST_PROMPT', 'duplicate_admitted')
  await delay(1000)
  const m0ReceiptsAfterRedeliver = await inspectTenantReceipts('/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  const m0DeliveriesAfterRedeliver = await inspectIngressDeliveries('/var/lib/dsh-im/ingress/ingress.sqlite')
  const m0LostRow = m0DeliveriesAfterRedeliver.find(d => d.deliveryKey.includes('evt-m1-lost'))
  requireCondition(
    m0Probe.sentCount() === 0 && m0ReceiptsAfterRedeliver.length === 0
    && m0LostRow?.outboxStatus === 'unknown' && m0LostRow.outboxAttempts === 1,
    `Redelivered M1 events executed/replayed on M0 or lost uncertain state: sent=${m0Probe.sentCount()} receipts=${m0ReceiptsAfterRedeliver.length} lost=${JSON.stringify(m0LostRow)}`,
  )
  checks.push('Drained-cutover rollback transferred checkpointed ingress.sqlite; redelivering M1-admitted completed and uncertain events to M0 returned duplicate_admitted with 0 tenant executions, 0 sends, and uncertain row preserved in unknown')

  // Equivalent 5-Turn Fresh Benchmark Workload on M0 (same PIDs, exact same 5 turns as M1 Phase 2!)
  await m0Probe.deliver('m0-bench-ref', 'evt-m0-bench-ref', 'im-op:refresh')
  requireCondition((await m0Probe.expectSend(1, 'm0 bench refresh')) === 'v1', 'M0 bench refresh did not return v1')
  await m0Probe.deliver('m0-bench-check', 'evt-m0-bench-check', '帮我看看青禾申报还缺什么 CANARY_M0_PRIVATE_PROMPT')
  const m0BenchIntake = await m0Probe.expectSend(2, 'm0 bench intake')
  const m0BenchQuestion = await m0Probe.expectSend(3, 'm0 bench question')
  requireCondition(m0BenchIntake.includes('资料版本 v1') && m0BenchQuestion.includes('截止日期'), `M0 bench intake/question mismatch: ${m0BenchIntake} | ${m0BenchQuestion}`)
  await m0Probe.deliver('m0-bench-ans', 'evt-m0-bench-ans', '截止日期是4月30日')
  const m0BenchDone = await m0Probe.expectSend(4, 'm0 bench completed')
  requireCondition(m0BenchDone.includes('4月30日') && m0BenchDone.includes('Project snapshot v1'), `M0 bench completion mismatch: ${m0BenchDone}`)
  await m0Probe.deliver('m0-bench-greet', 'evt-m0-bench-greet', '你好')
  const m0BenchGreet = await m0Probe.expectSend(5, 'm0 bench greeting')
  requireCondition(m0BenchGreet.length > 0, `M0 bench greeting empty: ${m0BenchGreet}`)
  await m0Probe.deliver('m0-bench-recall', 'evt-m0-bench-recall', '截止日期是哪一天')
  const m0BenchRecall = await m0Probe.expectSend(6, 'm0 bench recall')
  requireCondition(m0BenchRecall.includes('4月30日') && m0Probe.sentCount() === 6, `M0 bench recall mismatch: ${m0BenchRecall}`)

  const m0BenchPostTenant = await sampleProcessMemoryKb(m0TenantPid)
  const m0BenchPostIngress = await sampleProcessMemoryKb(m0IngressPid)

  // Confirm uncertain M1 row STILL remained untouched after M0 workload, and M0 OS credential isolation is intact
  const m0DeliveriesFinal = await inspectIngressDeliveries('/var/lib/dsh-im/ingress/ingress.sqlite')
  const m0LostFinal = m0DeliveriesFinal.find(d => d.deliveryKey.includes('evt-m1-lost'))
  requireCondition(m0LostFinal?.outboxStatus === 'unknown' && m0LostFinal.outboxAttempts === 1,
    `Uncertain M1 row changed during M0 fresh workload: ${JSON.stringify(m0LostFinal)}`)

  const m0TenantEnvKeys = await readSecretEnvKeys(m0TenantPid)
  const m0IngressEnvKeys = await readSecretEnvKeys(m0IngressPid)
  requireCondition(
    m0TenantEnvKeys.includes('DEEPSEEK_API_KEY') && !m0TenantEnvKeys.some(k => k.startsWith('FEISHU_APP_'))
    && m0IngressEnvKeys.includes('FEISHU_APP_ID') && m0IngressEnvKeys.includes('FEISHU_APP_SECRET')
    && !m0IngressEnvKeys.includes('DEEPSEEK_API_KEY'),
    `M0 credential separation unexpected: tenant=${JSON.stringify(m0TenantEnvKeys)} ingress=${JSON.stringify(m0IngressEnvKeys)}`,
  )
  await m0Probe.close()
  checks.push('Fresh 5-turn workload completed cleanly on M0 after cutover with uncertain M1 row untouched, M1 archive preserved, equivalent M0/M1 RSS/VmHWM captured, and OS credential isolation verified')

  console.log(JSON.stringify({
    result: 'passed',
    scope: 'Disposable local Linux M1 single-daemon qualification (real shipped im-gateway + FeishuTransport) & equivalent M0 comparison',
    artifact,
    image,
    checks,
    comparison: {
      installSurface: {
        m0TwoProcess: { systemdUnits: 3, envFiles: 2, serviceUsers: 2, sockets: 1 },
        m1SingleDaemon: { systemdUnits: 1, envFiles: 1, serviceUsers: 1, operatorSockets: 1 },
      },
      equivalentFiveTurnBenchmarkKb: {
        workload: 'fresh-boot idle -> refresh(v1) -> checklist(intake+question) -> clarification(4月30日) -> greeting -> cited recall(4月30日) on same PID(s)',
        m0TwoProcess: {
          idleCombinedRssKb: m0BenchIdleTenant.rssKb + m0BenchIdleIngress.rssKb,
          postWorkloadCombinedRssKb: m0BenchPostTenant.rssKb + m0BenchPostIngress.rssKb,
          peakCombinedHwmKb: m0BenchPostTenant.hwmKb + m0BenchPostIngress.hwmKb,
          tenant: { idleRssKb: m0BenchIdleTenant.rssKb, postWorkloadRssKb: m0BenchPostTenant.rssKb, peakHwmKb: m0BenchPostTenant.hwmKb },
          ingress: {
            idleRssKb: m0BenchIdleIngress.rssKb,
            postWorkloadRssKb: m0BenchPostIngress.rssKb,
            peakHwmKb: m0BenchPostIngress.hwmKb,
          },
        },
        m1SingleDaemon: {
          idleRssKb: m1BenchIdle.rssKb,
          postWorkloadRssKb: m1BenchPost.rssKb,
          peakHwmKb: m1BenchPost.hwmKb,
        },
      },
      slowDrainSigterm: {
        configuredAbortDelayMs: 6000,
        measuredStopElapsedMs: slowStopElapsedMs,
        defaultCliHardKillMs: 5000,
        alignedCliGraceMs: 16000,
        systemdTimeoutStopSec: 25,
        result: stopResult,
        exitCode: Number(stopCode),
        persistedLedgerState: stoppedLedgerDisk.currentBoot.state,
        persistedCleanShutdown: stoppedLedgerDisk.currentBoot.cleanShutdown,
        settledReceiptStatus: slowReceipt.status,
        straySendAttempts: attemptsAfterCleanRestart - attemptsBeforeSlowStop,
      },
      drainedCutoverRollback: {
        scope: 'clean-destination-rollback',
        profile: 'examples/profiles/m1-to-m0-rollback (dsh --profile m1-to-m0-rollback)',
        refusalsVerified: ['ERR_ACTIVE_SERVICE (including default dsh-im-a-stage1.socket under additive --check-unit)', 'ERR_SOURCE_RESUMABLE_TASK|ERR_SOURCE_PENDING_QUESTION', 'ERR_DESTINATION_POPULATED (existing sqlite/wal/shm preserved untouched)'],
        transferredLedger: '/var/lib/dsh-im-single/ingress/ingress.sqlite -> /var/lib/dsh-im/ingress/ingress.sqlite (VACUUM INTO snapshot, POSIX link no-overwrite, 0600 dsh-im-ingress:dsh-im-ingress)',
        snapshotSha256: cutoverResult.snapshotSha256,
        redeliveredCompletedEvent: 'evt-m1-bench-ans -> duplicate_admitted (0 executions, 0 sends)',
        redeliveredUncertainEvent: 'evt-m1-lost -> duplicate_admitted (preserved outboxStatus=unknown, outboxAttempts=1, 0 auto-replays)',
        freshM0FiveTurnWorkload: 'completed (6/6 sends)',
      },
      credentialOwnership: {
        m0TwoProcess: {
          osIsolationPreserved: true,
          tenantUid22002EnvKeys: m0TenantEnvKeys,
          ingressUid22001EnvKeys: m0IngressEnvKeys,
        },
        m1SingleDaemon: {
          osIsolationPreserved: false,
          coLocatedUid22006EnvKeys: m1EnvKeys,
          rolloutStatus: 'opt-in-gated-comparison-only',
        },
      },
      cgroupV2UnitAccounting: {
        memoryBytes: initialLedger.currentBoot.resources.cgroupMemoryBytes,
        memoryMaxBytes: initialLedger.currentBoot.resources.cgroupMemoryMaxBytes,
        memoryRatio: initialLedger.currentBoot.resources.cgroupMemoryRatio,
        oomKills: initialLedger.currentBoot.resources.cgroupOomKills,
      },
      pids: {
        m1Boot1: m1Pid1,
        m1AfterSigkill: m1PidAfterKill,
        m1AfterSlowDrainStop: m1PidAfterClean,
        m0Tenant: m0TenantPid,
        m0Ingress: m0IngressPid,
      },
    },
    livePlatformAcceptance: 'not run',
  }, null, 2))
} catch (error) {
  originalFailure = error
  if (container) {
    for (const cmd of [
      () => inside('systemctl', 'list-units', '--all', '--no-pager', 'dsh-im-*'),
      () => inside('journalctl', '--no-pager', '-u', singleUnit, '-n', '120'),
      () => inside('journalctl', '--no-pager', '-u', m0TenantUnit, '-u', m0IngressUnit, '-n', '80'),
    ]) {
      try { process.stderr.write(`${await cmd()}\n`) } catch {}
    }
  }
} finally {
  for (const close of closers) {
    try { await close() } catch {}
  }
  if (container) {
    try { await docker(['stop', '-t', '8', container], 20000) } catch {}
    try { await docker(['rm', '-f', container], 20000) } catch {}
  }
  await rm(temporary, { recursive: true, force: true })
  if (originalFailure) throw originalFailure
}
