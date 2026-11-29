/** Qualify the stage 1 profile under disposable systemd. This does not accept live Feishu or an always-on host. */
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, writeFile, rm, copyFile, mkdir } from 'node:fs/promises'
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
const temporary = await mkdtemp(join(tmpdir(), 'dsh-linux-s4-'))
const name = `dsh-s4-${randomUUID().slice(0, 8)}`
const cli = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const unit = 'dsh-im-a-stage1.service'
const socketUnit = 'dsh-im-a-stage1.socket'
const residentSocket = '/run/dsh-im/a/rpc.sock'
const ingressUnit = 'dsh-im-ingress.service'
const ingressStdin = '/run/dsh-im/ingress.stdin'
const ingressStdout = '/run/dsh-im/ingress.stdout'
const combined: string[] = []
const rechecked: string[] = []
let container: string | undefined
let originalFailure: unknown
let unitsMounted = false
const clients: Array<{ close: () => Promise<void> }> = []
const inspectionSchema = z.object({
  deliveries: z.array(z.object({
    deliveryKey: z.string(), status: z.string(), requestId: z.string(), sessionId: z.string().nullable(),
    outboxStatus: z.string(), outboxMessageId: z.string().nullable(), outboxError: z.string().nullable().optional(),
  })),
  receipts: z.array(z.object({
    deliveryKey: z.string(), status: z.string(), requestId: z.string(), sessionId: z.string(),
  })),
  userMessages: z.number().int().nonnegative(),
  userRequestIds: z.array(z.string()),
  sessionFiles: z.number().int().nonnegative(),
  ready: z.boolean(),
})
type Inspection = z.infer<typeof inspectionSchema>
const probeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), toolFree: z.literal(true) }).strict(),
  z.object({ type: z.literal('ack'), id: z.string(), result: z.object({ code: z.number(), msg: z.string() }), sent: z.number() }).strict(),
  z.object({ type: z.literal('sent'), count: z.number().int().positive(), text: z.string() }).strict(),
])
type ProbeRow = z.infer<typeof probeSchema>

async function docker(args: readonly string[], timeout = 30000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(), timeout, maxBuffer: 8 * 1024 * 1024,
  })).stdout.trim()
}
async function inside(...args: string[]): Promise<string> {
  if (!container) throw new Error('Missing owned container')
  return docker(['exec', container, ...args])
}
async function insideFor(timeout: number, ...args: string[]): Promise<string> {
  if (!container) throw new Error('Missing owned container')
  return docker(['exec', container, ...args], timeout)
}
async function asUser(
  user: string, env: Readonly<Record<string, string>>, args: readonly string[], timeout = 60000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!container) throw new Error('Missing owned container')
  const flags = ['exec', '-u', user]
  for (const [key, value] of Object.entries(env)) flags.push('-e', `${key}=${value}`)
  flags.push(container)
  try {
    const result = await execute('docker', ['--context', context, ...flags, ...args], {
      env: scrubbedParentEnv(), timeout, maxBuffer: 8 * 1024 * 1024,
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    if (typeof failed.code !== 'number') throw error
    return { code: failed.code, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }
}
function dockerSpawn(args: readonly string[]): ChildProcessWithoutNullStreams {
  return spawn('docker', ['--context', context, ...args], { env: scrubbedParentEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
}
async function waitFor(check: () => Promise<boolean>, timeout = 30000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeout
  let last = 'no attempt'
  while (Date.now() < deadline) {
    try {
      if (await check()) return
      last = 'false'
    } catch (error) { last = error instanceof Error ? error.message : String(error) }
    await delay(250)
  }
  throw new Error(`Stage 1 deployment condition did not become true (${label}): ${last}`)
}
function requireCondition(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message)
}

class IngressProbe {
  readonly rows: ProbeRow[] = []
  readonly ready: Promise<void>
  private writer: ChildProcessWithoutNullStreams | undefined
  private reader: ChildProcessWithoutNullStreams | undefined
  private stderr = ''
  private protocolError: unknown
  private allowStop = false
  private closing: Promise<void> | undefined

  constructor() {
    if (!container) throw new Error('Missing owned container')
    clients.push({ close: () => this.stop() })
    this.ready = this.boot()
  }
  private async boot(): Promise<void> {
    const owned = container
    if (owned === undefined) throw new Error('Missing owned container')
    this.writer = dockerSpawn(['exec', '-i', owned, 'bash', '-c', `cat > ${ingressStdin}`])
    this.writer.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString() })
    this.writer.stdin.on('error', (error) => { this.protocolError ??= error })
    this.writer.once('exit', (code) => {
      if (!this.allowStop) this.protocolError ??= new Error(`Ingress fifo writer exited (${String(code)})`)
    })
    await inside('bash', '-c', `systemctl reset-failed ${ingressUnit} || true`)
    await inside('bash', '-c', `: > ${ingressStdout}`)
    await insideFor(90000, 'systemctl', 'start', ingressUnit)
    if (this.protocolError) throw this.protocolError
    this.reader = dockerSpawn(['exec', owned, 'node', '/opt/qualification/s4-follow.mjs', ingressStdout])
    this.reader.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString() })
    const lines = createInterface({ input: this.reader.stdout })
    lines.on('line', (line) => {
      if (line.trim() === '') return
      try { this.rows.push(probeSchema.parse(JSON.parse(line))) }
      catch (error) { this.protocolError ??= error }
    })
  }
  private assertRunning(): void {
    if (this.protocolError) throw this.protocolError
  }
  async waitFor(predicate: (row: ProbeRow) => boolean, label: string): Promise<ProbeRow> {
    await this.ready
    const deadline = Date.now() + 60000
    while (Date.now() < deadline) {
      const row = this.rows.find(predicate)
      if (row) return row
      this.assertRunning()
      await delay(50)
    }
    throw new Error(`Ingress response deadline exceeded (${label}): ${this.stderr.slice(-4000)}`)
  }
  async deliver(id: string, eventId: string, text: string): Promise<void> {
    await this.write(id, eventId, text)
    const row = await this.waitFor(candidate => candidate.type === 'ack' && candidate.id === id, id)
    if (row.type !== 'ack' || row.result.msg !== 'admitted') throw new Error(`${id} was not admitted`)
  }
  async deliverDenied(id: string, eventId: string, text: string): Promise<void> {
    await this.write(id, eventId, text)
    const row = await this.waitFor(candidate => candidate.type === 'ack' && candidate.id === id, id)
    if (row.type !== 'ack' || !row.result.msg.includes('No active operator binding')) throw new Error(`${id} was not denied`)
  }
  private async write(id: string, eventId: string, text: string): Promise<void> {
    await this.ready
    this.assertRunning()
    this.writer?.stdin.write(`${JSON.stringify({ type: 'deliver', id, eventId, messageId: `om-${id}`, text })}\n`)
  }
  async expectSend(count: number, label: string): Promise<string> {
    const row = await this.waitFor(candidate => candidate.type === 'sent' && candidate.count === count, label)
    if (row.type !== 'sent') throw new Error(label)
    return row.text
  }
  sentCount(): number {
    return this.rows.filter(row => row.type === 'sent').length
  }
  stop(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      this.allowStop = true
      await inside('bash', '-c', `systemctl stop ${ingressUnit} || true`)
      this.writer?.kill('SIGTERM')
      this.reader?.kill('SIGTERM')
      const writer = this.writer
      if (writer !== undefined && writer.exitCode === null) {
        await Promise.race([new Promise<void>((resolve) => { writer.once('exit', () => { resolve() }) }), delay(5000)])
      }
    })
    return this.closing
  }
}

async function openIngress(): Promise<IngressProbe> {
  const probe = new IngressProbe()
  await probe.ready
  return probe
}

async function runtimeIdentity(): Promise<{ pid: string; startTime: string }> {
  const pid = z.string().regex(/^[1-9][0-9]*$/).parse(await inside('systemctl', 'show', '--value', '--property=MainPID', unit))
  const startTime = await inside('node', '/opt/qualification/resident-inspect.mjs', 'starttime', pid)
  return { pid, startTime }
}
async function inspect(): Promise<Inspection> {
  return inspectionSchema.parse(JSON.parse(await inside('node', '/opt/qualification/resident-inspect.mjs')))
}
function matchesEvent(deliveryKey: string, eventId: string): boolean {
  const parsed = z.array(z.string()).safeParse(JSON.parse(deliveryKey))
  if (!parsed.success || (parsed.data.length !== 6 && parsed.data.length !== 8 && parsed.data.length !== 10)) return false
  return parsed.data[5] === eventId
}
async function taskVersions(): Promise<string[]> {
  const text = await inside('node', '--input-type=module', '-e',
    'import { DatabaseSync } from \'node:sqlite\'; const db = new DatabaseSync(\'/srv/a/state/tenant-runtime.sqlite\', { readOnly: true }); const rows = db.prepare(\'SELECT value FROM u_im_tenant_task_tasks\').all(); console.log(rows.map(row => JSON.parse(row.value).snapshotVersion).join(\' \')); db.close()')
  return text.split(/\s+/).filter(Boolean)
}
async function fileReady(path: string): Promise<boolean> {
  return (await inside('bash', '-c', `test -f ${path} && printf ready || true`)) === 'ready'
}
function systemdEnvironmentLine(key: string, value: string): string {
  // EnvironmentFile treats `\` as an escape. Doubling each backslash leaves the JSON text unchanged in the process.
  return `${key}=${value.replaceAll('\\', '\\\\')}`
}
function operatorBinding(chatId: string, senderId: string, operatorId: string, revokedAt: string | null, targetTenantId = 'tenant-a') {
  return {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', chatId, senderId,
    bindingKey: JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', chatId, senderId]),
    operatorId, targetTenantId, authorizedAt: '2026-11-28T00:00:00.000Z', revokedAt,
  }
}
function ingressConfig(bindings: readonly ReturnType<typeof operatorBinding>[], extraTenants: Record<string, unknown> = {}): string {
  const tenant = { socketPath: residentSocket, systemdSocketRoot: '/run/dsh-im', trustedUid: 0, trustedGid: 22001, workspaceId: 'workspace-a' }
  // The shipped Feishu client opens a network connection, and this container has none.
  // The patch disables that row and mounts the synthetic transport. Unmodified dump-config stays a separate check.
  return JSON.stringify([
    { id: 'im-ingress', disabled: true },
    { insert: [
      { id: 'installed-ingress-qualification', name: '/opt/qualification/installed-ingress-provider.mjs', config: {
        ingressId: 'installed-ingress', stateDirectory: '/srv/ingress/state', dispatchIntervalMs: 50, dropSendPath: '/srv/ingress/drop-send',
        channel: { kind: 'feishu', appId: 'synthetic-app', appSecret: 'synthetic-only' },
        tenants: { 'tenant-a': tenant, ...extraTenants },
        operatorBindings: bindings,
      } },
    ] },
  ])
}
const bindingView = z.array(z.object({
  bindingKey: z.string(),
  operatorId: z.string(),
  targetTenantId: z.string(),
  revokedAt: z.string().nullable(),
  senderFamily: z.string().optional(),
}))

try {
  const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
  requireCondition(z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host.startsWith('unix://'), 'Qualification requires a local Docker endpoint')
  const inspected = await docker(['image', 'inspect', image, '--format', '{{.Os}}'])
  requireCondition(inspected === 'linux', `Qualification image ${image} is ${inspected}`)
  const catalog = await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js'), 'utf8')
  const adapter = await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh-llm-deepseek-api-key/lib/index.js'), 'utf8')
  requireCondition(catalog.includes('deepseek-flash') && adapter.includes('deepseek-official'), 'Installed model route is not deepseek-official / deepseek-flash')
  for (const file of ['resident-inspect.mjs', 'installed-ingress-provider.mjs', 's4-follow.mjs', 's4-binding-seed.mjs', 's4-secret-check.mjs', 's4-request-check.mjs']) {
    await copyFile(join(here, file), join(temporary, file))
  }
  const turn = (await readFile(join(here, 's2-turn.mjs'), 'utf8')).replaceAll('/opt/artifact', '/opt/dsh')
  await writeFile(join(temporary, 's2-turn.mjs'), turn)
  const assetRoot = join(repo, 'packages/experimental/im-feishu/examples/systemd/system')
  await writeFile(join(temporary, 'dsh-im-a-stage1.socket'), await readFile(join(assetRoot, 'dsh-im-a-stage1.socket')))
  const tenantUnit = await readFile(join(assetRoot, 'dsh-im-a-stage1.service'), 'utf8')
  requireCondition(tenantUnit.includes('EnvironmentFile=/etc/dsh-im/tenant-a-model.env') && tenantUnit.includes('ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1'),
    'Stage 1 unit is missing its executable or model env file')
  const stage1Exec = 'ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1 --patch /etc/dsh-im/stage1.patch.yml'
  const rewrittenTenant = tenantUnit
    .replaceAll('/var/lib/dsh-im/a', '/srv/a')
    .replace('ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1', stage1Exec)
  requireCondition(rewrittenTenant.includes(stage1Exec) && !rewrittenTenant.includes('/usr/local/bin/node'), 'Stage 1 unit dropped the linked CLI')
  await writeFile(join(temporary, 'dsh-im-a-stage1.service'), rewrittenTenant)
  const shippedIngress = await readFile(join(assetRoot, 'dsh-im-ingress.service'), 'utf8')
  requireCondition(shippedIngress.includes('User=dsh-im-ingress') && shippedIngress.includes('Restart=on-failure')
    && shippedIngress.includes('EnvironmentFile=/etc/dsh-im/ingress.env')
    && shippedIngress.includes('ExecStart=/usr/local/bin/dsh --profile im-ingress'),
  'Ingress unit is missing its user, restart, env file, or executable')
  const ingressExec = 'ExecStart=/usr/local/bin/dsh --profile im-ingress --patch /etc/dsh-im/ingress.patch.yml'
  const rewrittenIngress = shippedIngress
    .replaceAll('/var/lib/dsh-im/ingress', '/srv/ingress')
    .replace('Environment=DSH_HOME=', 'Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh DSH_HOME=')
    .replace('ExecStart=/usr/local/bin/dsh --profile im-ingress', ingressExec)
    .replace('[Install]', `StandardInput=file:${ingressStdin}\nStandardOutput=append:${ingressStdout}\n\n[Install]`)
  requireCondition(rewrittenIngress.includes(ingressExec) && rewrittenIngress.includes('--profile im-ingress')
    && !rewrittenIngress.includes('im-installed-ingress') && !rewrittenIngress.includes('/usr/local/bin/node'),
  'Ingress unit dropped the linked CLI or its profile')
  await writeFile(join(temporary, 'dsh-im-ingress.service'), rewrittenIngress)
  await writeFile(join(temporary, 'dsh-im.conf'), (await readFile(join(repo, 'packages/experimental/im-feishu/examples/tmpfiles.d/dsh-im.conf'), 'utf8')).replaceAll('/var/lib/dsh-im', '/srv'))
  const profileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/tenant-a-stage1')
  await mkdir(join(temporary, 'tenant-a-stage1'), { recursive: true })
  await writeFile(join(temporary, 'tenant-a-stage1/package.json'), await readFile(join(profileDir, 'package.json')))
  await writeFile(join(temporary, 'tenant-a-stage1/cordis.patch.yml'),
    (await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/a', '/srv/a'))
  await writeFile(join(temporary, 'assistants.json'), await readFile(join(profileDir, 'assistants.example.json')))
  await writeFile(join(temporary, 'stage1.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/srv/a/sessions', compression: 'none' } },
    { insert: [
      { id: 's2-turn', name: '/opt/qualification/s2-turn.mjs', config: {
        provider: 'deepseek-official', model: 'deepseek-flash', profileId: 'assistant-a', questionTimeout: -1,
        readyFile: '/srv/a/state/model-ready', holdingFile: '/srv/a/state/holding',
        releaseFile: '/srv/a/state/release', secretFile: '/srv/a/state/secret.txt',
        promptFile: '/srv/a/state/last-prompt.txt', requestFile: '/srv/a/state/model-request.json',
      } },
    ] },
  ]))
  const primary = operatorBinding('synthetic-chat', 'synthetic-user', 'operator-feishu-a', null)
  const unrelated = operatorBinding('synthetic-other', 'synthetic-other-user', 'operator-other', null)
  const configuredBindings = [primary, unrelated]
  await writeFile(join(temporary, 'ingress.patch.yml'), ingressConfig(configuredBindings))
  await writeFile(join(temporary, 'ingress.env'),
    `${systemdEnvironmentLine('FEISHU_APP_ID', 's4-ingress-marker')}\n${systemdEnvironmentLine('FEISHU_APP_SECRET', 's4-ingress-marker')}\n${systemdEnvironmentLine('DSH_IM_OPERATOR_BINDINGS', JSON.stringify(configuredBindings))}\n`)
  const ingressProfileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/ingress')
  await mkdir(join(temporary, 'ingress-profile'), { recursive: true })
  await writeFile(join(temporary, 'ingress-profile/package.json'), await readFile(join(ingressProfileDir, 'package.json')))
  await writeFile(join(temporary, 'ingress-profile/cordis.patch.yml'),
    (await readFile(join(ingressProfileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/ingress', '/srv/ingress'))
  await writeFile(join(temporary, 'setup.sh'), `#!/bin/bash
set -euo pipefail
groupadd --gid 22001 dsh-im-ingress
useradd --uid 22001 --gid dsh-im-ingress --create-home --shell /usr/sbin/nologin dsh-im-ingress
useradd --uid 22002 --create-home --shell /usr/sbin/nologin dsh-im-a
useradd --uid 22003 --create-home --shell /usr/sbin/nologin dsh-im-b
useradd --uid 22004 --create-home --shell /usr/sbin/nologin dsh-im-outsider
chmod -R a+rX /opt/dsh /opt/qualification
install -d -m 0755 /etc/dsh-im
# Node resolves imports from the real path, so the service launcher stays inside the installed tree.
ln -sfn /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh
install -m 0755 /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js /opt/qualification/copied-dsh
install -m 0644 /opt/qualification/dsh-im-a-stage1.socket /etc/systemd/system/dsh-im-a-stage1.socket
install -m 0644 /opt/qualification/dsh-im-a-stage1.service /etc/systemd/system/dsh-im-a-stage1.service
install -m 0644 /opt/qualification/dsh-im-ingress.service /etc/systemd/system/dsh-im-ingress.service
install -m 0644 /opt/qualification/dsh-im.conf /etc/tmpfiles.d/dsh-im-real.conf
install -m 0644 /opt/qualification/stage1.patch.yml /etc/dsh-im/stage1.patch.yml
install -m 0644 /opt/qualification/ingress.patch.yml /etc/dsh-im/ingress.patch.yml
systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im-real.conf
umask 077
printf '%s\\n' 'DEEPSEEK_API_KEY=s4-model-marker' > /etc/dsh-im/tenant-a-model.env
install -m 0600 /opt/qualification/ingress.env /etc/dsh-im/ingress.env
chown root:root /etc/dsh-im/tenant-a-model.env /etc/dsh-im/ingress.env
chmod 0600 /etc/dsh-im/tenant-a-model.env /etc/dsh-im/ingress.env
mkfifo ${ingressStdin}
: > ${ingressStdout}
install -d -o dsh-im-ingress -g dsh-im-ingress -m 0700 /srv/ingress/home/profiles/im-ingress /srv/ingress/state /srv/ingress/tmp
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/package.json /srv/ingress/home/profiles/im-ingress/package.json
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/cordis.patch.yml /srv/ingress/home/profiles/im-ingress/cordis.patch.yml
install -d -o dsh-im-a -g dsh-im-a -m 0700 /srv/a/home/profiles/tenant-a-stage1 /srv/a/home/storages
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-stage1/package.json /srv/a/home/profiles/tenant-a-stage1/package.json
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-stage1/cordis.patch.yml /srv/a/home/profiles/tenant-a-stage1/cordis.patch.yml
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/assistants.json /srv/a/home/storages/assistants.json
printf '%s\\n' 'guidelines v1' > /srv/a/source/guidelines.md
chown dsh-im-a:dsh-im-a /srv/a/source/guidelines.md
chmod 0644 /srv/a/source/guidelines.md
systemctl daemon-reload
systemctl enable --now ${socketUnit}
`)
  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.s4.run=stage1-deployment',
    '--network', 'none', '--privileged', '--cgroupns=private', '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  requireCondition(/^[a-f0-9]{64}$/.test(id), 'Docker did not return an owned container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')
  unitsMounted = true
  const resolved = await inside('readlink', '-f', '/usr/local/bin/dsh')
  requireCondition(resolved === cli, `CLI link does not stay inside the installed package: ${resolved}`)
  const tenantLaunchEnv = {
    HOME: '/srv/a/home', DSH_HOME: '/srv/a/home', TMPDIR: '/srv/a/tmp', PATH: '/usr/local/bin:/usr/bin:/bin',
    DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 's4-model-marker',
  }
  const ingressLaunchEnv = {
    HOME: '/srv/ingress/home', DSH_HOME: '/srv/ingress/home', TMPDIR: '/srv/ingress/tmp', PATH: '/usr/local/bin:/usr/bin:/bin',
    DSH_TELEMETRY_DISABLED: '1', FEISHU_APP_ID: 's4-ingress-marker', FEISHU_APP_SECRET: 's4-ingress-marker',
    DSH_IM_OPERATOR_BINDINGS: JSON.stringify(configuredBindings),
  }
  for (const [user, env] of [['dsh-im-a', tenantLaunchEnv], ['dsh-im-ingress', ingressLaunchEnv]] as const) {
    const copied = await asUser(user, env, ['/opt/qualification/copied-dsh', '--help'])
    const copiedText = `${copied.stdout}\n${copied.stderr}`
    requireCondition(copied.code !== 0 && copiedText.includes('ERR_MODULE_NOT_FOUND') && copiedText.includes('@deepseek-ai/dsh-app-boot'),
      `Copied launcher did not fail entry resolution as ${user} (${copied.code})`)
    const help = await asUser(user, env, ['/usr/local/bin/dsh', '--help'])
    requireCondition(help.code === 0, `Linked launcher --help exited ${help.code} as ${user}: ${help.stderr.slice(0, 300)}`)
  }
  const ingressDump = await asUser('dsh-im-ingress', ingressLaunchEnv, ['/usr/local/bin/dsh', '--profile', 'im-ingress', '--dump-config'], 120000)
  requireCondition(ingressDump.code === 0 && ingressDump.stdout.includes('im-ingress-production')
    && ingressDump.stdout.includes('@deepseek-ai/dsh-experimental-im-feishu/ingress')
    && ingressDump.stdout.includes('DSH_IM_OPERATOR_BINDINGS') && !ingressDump.stdout.includes('installed-ingress-qualification'),
  `Shipped ingress profile did not bootstrap through the linked CLI (${ingressDump.code}): ${ingressDump.stderr.slice(0, 400)}`)
  const ingressQualified = await asUser('dsh-im-ingress', ingressLaunchEnv, [
    '/usr/local/bin/dsh', '--profile', 'im-ingress', '--patch', '/etc/dsh-im/ingress.patch.yml', '--dump-config',
  ], 120000)
  requireCondition(ingressQualified.code === 0 && ingressQualified.stdout.includes('im-ingress-production')
    && ingressQualified.stdout.includes('@deepseek-ai/dsh-experimental-im-feishu/ingress')
    && ingressQualified.stdout.includes('installed-ingress-qualification')
    && ingressQualified.stdout.includes('/opt/qualification/installed-ingress-provider.mjs'),
  `Ingress production config plus synthetic transport did not compose through the linked CLI (${ingressQualified.code}): ${ingressQualified.stderr.slice(0, 400)}`)
  const tenantDump = await asUser('dsh-im-a', tenantLaunchEnv, ['/usr/local/bin/dsh', '--profile', 'tenant-a-stage1', '--dump-config'], 120000)
  requireCondition(tenantDump.code === 0 && tenantDump.stdout.includes('assistant-a') && tenantDump.stdout.includes('deepseek-flash'),
    `Stage 1 profile did not bootstrap through the linked CLI (${tenantDump.code}): ${tenantDump.stderr.slice(0, 400)}`)
  combined.push('Linked CLI resolved for both service UIDs; a copied launcher failed; dump-config loaded the shipped profiles and the ingress synthetic overlay')
  await inside('systemctl', 'start', unit)
  await waitFor(async () => (await inside('bash', '-c', `systemctl is-active ${unit} 2>/dev/null || true`)) === 'active', 60000, 'stage1 service')
  await waitFor(async () => fileReady('/srv/a/state/model-ready'), 30000, 'fixture model')
  const booted = await runtimeIdentity()
  const status = await inside('cat', `/proc/${booted.pid}/status`)
  requireCondition(status.includes('Uid:\t22002\t22002\t22002\t22002'), 'Stage 1 runtime is not the tenant UID')
  const command = await inside('bash', '-c', `tr '\\0' ' ' < /proc/${booted.pid}/cmdline`)
  requireCondition(command.includes('/usr/local/bin/dsh') && command.includes('--profile tenant-a-stage1')
    && command.includes('--patch /etc/dsh-im/stage1.patch.yml') && !command.includes('lib/bin.js'),
  `Runtime launcher is not the linked CLI: ${command}`)
  const envText = await inside('bash', '-c', `tr '\\0' '\\n' < /proc/${booted.pid}/environ`)
  const envLines = envText.split('\n')
  requireCondition(envLines.includes('DEEPSEEK_API_KEY=s4-model-marker') && !envLines.some(line => line.startsWith('FEISHU_APP_ID=') || line.startsWith('FEISHU_APP_SECRET=')),
    'Stage 1 process is missing its model marker or received the ingress env file')
  requireCondition(!envLines.some(line => line.startsWith('DSH_IM_RESIDENT=') || line.startsWith('DSH_IM_SYSTEMD_LISTEN=') || line.startsWith('DSH_IM_SOCKET_PATH=')),
    'Stage 1 activation came from bundle environment overrides')
  const profileText = await inside('cat', '/srv/a/home/profiles/tenant-a-stage1/cordis.patch.yml')
  requireCondition(profileText.includes('resident: true') && profileText.includes('systemdListenFd: true')
    && profileText.includes('assistantId: assistant-a') && profileText.includes('projectCode: project-a')
    && profileText.includes('assistant-registry') && profileText.includes('tool-ask-user')
    && profileText.includes('deploymentAllowedTools') && profileText.includes('ask_user_question')
    && profileText.includes('provider: deepseek-official') && profileText.includes('model: deepseek-flash'),
  'Installed profile does not carry the stage 1 route')
  const assistantText = await inside('cat', '/srv/a/home/storages/assistants.json')
  requireCondition(assistantText.includes('Assistant A') && assistantText.includes('one free-text question') && assistantText.includes('ask_user_question'),
    'Installed assistant profile does not carry the stage 1 instructions')
  combined.push('Linked CLI launched tenant-a-stage1 as UID dsh-im-a with the assistant, project, registry and question tool')
  const modes = await inside('stat', '-c', '%U:%G:%a', '/run/dsh-im/a', residentSocket)
  requireCondition(modes === 'root:dsh-im-ingress:750\nroot:dsh-im-ingress:660', `Stage 1 socket inventory differs: ${modes}`)
  for (const user of ['dsh-im-outsider', 'dsh-im-a']) {
    const result = await inside('runuser', '-u', user, '--', 'node', '--input-type=module', '-e',
      `import{createConnection}from'node:net';const s=createConnection('${residentSocket}');s.on('connect',()=>{s.destroy();process.exitCode=1});s.on('error',e=>{if(e.code!=='EACCES')process.exitCode=1;else console.log('EACCES')});`)
    requireCondition(result === 'EACCES', `${user} connected to the stage 1 socket`)
  }
  requireCondition((await runtimeIdentity()).pid === booted.pid, 'Socket refusal changed the stage 1 process')
  rechecked.push('Socket ownership root:dsh-im-ingress 0660 and tenant/outsider refusal match the accepted resident lane')
  const desktop = await inside('bash', '-c', 'if [ -e /Applications ] || [ -e /usr/bin/dsh-desktop ]; then echo present; else ps -eo comm= | grep -x dsh-desktop || echo absent; fi')
  requireCondition(desktop === 'absent', `Desktop was present in the deployment container: ${desktop}`)
  combined.push('Desktop application is absent on this Linux host')
  const ingress = await openIngress()
  await ingress.waitFor(row => row.type === 'ready', 'ingress ready')
  const ingressPid = z.string().regex(/^[1-9][0-9]*$/).parse(await inside('systemctl', 'show', '--value', '--property=MainPID', ingressUnit))
  const ingressStatus = await inside('cat', `/proc/${ingressPid}/status`)
  requireCondition(ingressStatus.includes('Uid:\t22001\t22001\t22001\t22001'), 'Ingress is not the ingress UID')
  const ingressCommand = await inside('bash', '-c', `tr '\\0' ' ' < /proc/${ingressPid}/cmdline`)
  requireCondition(ingressCommand.includes('/usr/local/bin/dsh') && ingressCommand.includes('--profile im-ingress')
    && ingressCommand.includes('--patch /etc/dsh-im/ingress.patch.yml') && !ingressCommand.includes('lib/bin.js')
    && !ingressCommand.includes('im-installed-ingress'),
  `Ingress launcher is not the linked CLI: ${ingressCommand}`)
  const ingressEnv = await inside('bash', '-c', `tr '\\0' '\\n' < /proc/${ingressPid}/environ`)
  const ingressEnvLines = ingressEnv.split('\n')
  requireCondition(ingressEnvLines.includes('FEISHU_APP_ID=s4-ingress-marker') && ingressEnvLines.includes('FEISHU_APP_SECRET=s4-ingress-marker')
    && !ingressEnvLines.some(line => line.startsWith('DEEPSEEK_API_KEY=')),
  'Ingress process is missing its env markers or received the tenant model file')
  requireCondition((await inside('bash', '-c', `systemctl is-active ${unit} && systemctl is-active ${ingressUnit}`)) === 'active\nactive',
    'Tenant and ingress are not both independently active before the case matrix')
  combined.push('Both supervised units kept /usr/local/bin/dsh and their shipped profile names')
  const secret = await inside('node', '/opt/qualification/s4-secret-check.mjs', booted.pid, ingressPid)
  requireCondition(secret === 'tenant-own=yes tenant-other=no ingress-own=yes ingress-other=no journal=clean', `Secret file check failed: ${secret}`)
  combined.push('Model and ingress env files reached only their own supervised process')
  await inside('rm', '-f', '/srv/a/state/holding', '/srv/a/state/release')
  const heldPid = await runtimeIdentity()
  await ingress.deliver('hold', 'evt-hold', 'hold-send')
  await waitFor(async () => fileReady('/srv/a/state/holding'), 30000, 'held turn')
  await ingress.stop()
  requireCondition((await inside('systemctl', 'show', '--value', '--property=MainPID', ingressUnit)) === '0', 'Stopping the ingress unit left a process')
  const duringRestart = await runtimeIdentity()
  requireCondition(duringRestart.pid === heldPid.pid && duringRestart.startTime === heldPid.startTime, 'Ingress restart replaced the runtime')
  const replacement = await openIngress()
  await replacement.waitFor(row => row.type === 'ready', 'replacement ingress')
  const restartedIngress = await inside('systemctl', 'show', '--value', '--property=MainPID', ingressUnit)
  requireCondition(restartedIngress !== ingressPid && restartedIngress !== '0', 'Ingress unit did not start a new process')
  requireCondition((await inside('systemctl', 'show', '--value', '--property=NRestarts', ingressUnit)) === '0', 'Ingress unit crashed and restarted itself')
  await inside('touch', '/srv/a/state/release')
  const released = await replacement.expectSend(1, 'held completion')
  requireCondition(released.includes('process-read=no') && replacement.sentCount() === 1, `Held turn did not finish in one send: ${released.slice(0, 300)}`)
  const afterIngress = await runtimeIdentity()
  requireCondition(afterIngress.pid === heldPid.pid, 'Completion after ingress restart changed the runtime PID')
  combined.push('Ingress restart during a held turn kept one runtime PID and one completion send')
  await replacement.deliver('miss', 'evt-miss', '还记得青禾备查口令')
  const miss = await replacement.expectSend(2, 'negative recall')
  requireCondition(miss.includes('我没有在可读取的记录里找到答案'), `Negative recall was not the private miss: ${miss.slice(0, 300)}`)
  combined.push('A recall before any saved answer returns the private miss')
  await replacement.deliver('refresh-v1', 'evt-refresh-1', 'im-op:refresh')
  const refreshed = await replacement.expectSend(3, 'refresh v1')
  requireCondition(refreshed === 'v1', `First refresh did not publish v1: ${refreshed}`)
  await replacement.deliver('checklist', 'evt-checklist', '帮我看看青禾申报还缺什么')
  const intake = await replacement.expectSend(4, 'checklist intake acknowledgement')
  requireCondition(/任务编号 [0-9a-f-]{36}/.test(intake) && intake.includes('处理目标 assistant-a')
    && intake.includes('项目 project-a') && intake.includes('资料版本 v1'), 'Checklist acknowledgement did not identify its task and source')
  const question = await replacement.expectSend(5, 'checklist question')
  requireCondition(question.includes('截止日期') && !question.includes('4月30日'), `Checklist did not ask for the date: ${question.slice(0, 300)}`)
  const captured = await inside('node', '/opt/qualification/s4-request-check.mjs')
  requireCondition(captured === 'names=ask_user_question,edit,read,write names-ok=yes params=yes assistant=yes phrase=yes root=yes draft=yes route=yes secrets=no',
    `Model request check failed: ${captured}`)
  combined.push('The checklist request advertised only the four pilot tools on the production model route')
  combined.push('The fresh checklist sent a separate intake acknowledgement before its question')
  await inside('mv', '/srv/a/source/guidelines.md', '/srv/a/state/guidelines-backup.md')
  await replacement.deliver('refresh-failed', 'evt-refresh-failed', 'im-op:refresh')
  const importFailure = await replacement.expectSend(6, 'project import failure')
  requireCondition(importFailure.includes('导入失败') && !importFailure.includes('/srv/a'), 'Import failure was not safe and visible to the owner')
  requireCondition(await inside('cat', '/srv/a/publish/current') === 'v1', 'Failed import displaced the last published snapshot')
  await inside('mv', '/srv/a/state/guidelines-backup.md', '/srv/a/source/guidelines.md')
  combined.push('A failed import notified the owner and left the previous snapshot available')
  await inside('bash', '-c', 'printf "%s\\n" "guidelines v2" > /srv/a/source/guidelines.md && chown dsh-im-a:dsh-im-a /srv/a/source/guidelines.md')
  await replacement.deliver('refresh-v2', 'evt-refresh-2', 'im-op:refresh')
  const nextVersion = await replacement.expectSend(7, 'refresh v2')
  requireCondition(nextVersion === 'v2', `Refresh during the waiting task did not publish v2: ${nextVersion}`)
  requireCondition((await taskVersions()).join(' ') === 'v1', `Waiting task did not stay on v1: ${(await taskVersions()).join(' ')}`)
  combined.push('Refresh during the waiting task published v2 and left that task pinned to v1')
  await inside('bash', '-c', `systemctl kill -s SIGKILL ${unit} || true`)
  await waitFor(async () => (await inside('systemctl', 'show', '--value', '--property=MainPID', unit)) === '0', 20000, 'stage1 stop')
  await inside('systemctl', 'reset-failed', unit)
  await inside('systemctl', 'start', unit)
  await waitFor(async () => (await inside('bash', '-c', `systemctl is-active ${unit} 2>/dev/null || true`)) === 'active', 60000, 'stage1 restart')
  const restarted = await runtimeIdentity()
  requireCondition(restarted.pid !== booted.pid, 'Systemd restart reused the stopped runtime PID')
  await replacement.deliver('answer', 'evt-answer', '截止日期是4月30日')
  const answer = await replacement.expectSend(8, 'answer after restart')
  requireCondition(answer.includes('截止日期是4月30日') && answer.includes('还缺预算说明') && answer.includes('Project snapshot v1'),
    `Restarted answer did not cite v1: ${answer.slice(0, 400)}`)
  requireCondition(replacement.sentCount() === 8, 'The restarted answer produced more than one send')
  combined.push('systemd SIGKILL and start preserved the question, then one resume send cited snapshot v1')
  await replacement.deliver('recall', 'evt-recall', '还记得截止日期')
  const cited = await replacement.expectSend(9, 'authorized recall')
  requireCondition(cited.includes('来源是「帮我看看青禾申报还缺什么」') && cited.includes('4月30日') && !cited.includes('青禾备查口令'),
    `Authorized recall was not the private citation: ${cited.slice(0, 400)}`)
  combined.push('The same private route cited the saved checklist and did not invent the absent token')
  await inside('touch', '/srv/ingress/drop-send')
  await replacement.deliver('lost', 'evt-lost', '你好')
  await waitFor(async () => {
    const row = (await inspect()).deliveries.find(item => matchesEvent(item.deliveryKey, 'evt-lost'))
    return row?.status === 'completed' && row.outboxStatus === 'unknown'
  }, 30000, 'unknown outbox')
  await delay(1000)
  requireCondition(replacement.sentCount() === 9, 'Unacknowledged send was replayed')
  await inside('rm', '-f', '/srv/ingress/drop-send')
  await delay(1000)
  const lost = (await inspect()).deliveries.find(item => matchesEvent(item.deliveryKey, 'evt-lost'))
  requireCondition(replacement.sentCount() === 9 && lost?.outboxStatus === 'unknown', 'Removing the drop flag replayed the unknown send')
  rechecked.push('An unacknowledged send stays unknown on the stage 1 profile; this is the accepted resident mechanism')
  await replacement.deliver('next', 'evt-next', '帮我看看附件还缺什么')
  const nextAck = await replacement.expectSend(10, 'new checklist intake acknowledgement')
  requireCondition(nextAck.includes('资料版本 v2') && !nextAck.includes(intake.split('\n')[1] ?? 'missing task line'), 'New checklist acknowledgement did not identify a fresh v2 task')
  const nextQuestion = await replacement.expectSend(11, 'pinned next checklist')
  requireCondition(nextQuestion.includes('截止日期'), `New checklist did not ask a question: ${nextQuestion.slice(0, 300)}`)
  const versions = await taskVersions()
  const sessions = await inside('bash', '-c', 'grep -R "Project snapshot v2" /srv/a/sessions')
  requireCondition(versions.includes('v1') && versions.includes('v2') && sessions.includes('Project snapshot v2'),
    `New task did not take v2 while retaining v1: ${versions.join(' ')}`)
  combined.push('Only the new checklist received snapshot v2')
  await replacement.stop()
  const seeded = { ...operatorBinding('synthetic-revoked', 'synthetic-revoked-user', 'operator-revoked', '2020-01-01T00:00:00.000Z'), authorizedAt: '2020-01-01T00:00:00.000Z' }
  requireCondition((await inside('node', '/opt/qualification/s4-binding-seed.mjs', 'insert', JSON.stringify(seeded))) === 'inserted', 'Already revoked row was not seeded')
  requireCondition((await inside('node', '/opt/qualification/s4-binding-seed.mjs', 'pending', 'evt-answer')) === 'pending', 'Completed answer was not held')
  const otherTenant = { socketPath: residentSocket, systemdSocketRoot: '/run/dsh-im', trustedUid: 0, trustedGid: 22001, workspaceId: 'workspace-a' }
  await writeFile(join(temporary, 'ingress-revoked.patch.yml'), ingressConfig([
    operatorBinding('synthetic-chat', 'synthetic-user', 'operator-changed', '2026-11-28T00:00:00.000Z', 'tenant-other'),
    { ...seeded, revokedAt: null, operatorId: 'operator-rewritten', targetTenantId: 'tenant-other' },
  ], { 'tenant-other': otherTenant }))
  await docker(['cp', join(temporary, 'ingress-revoked.patch.yml'), `${container}:/etc/dsh-im/ingress.patch.yml`])
  const revoked = await openIngress()
  await revoked.waitFor(row => row.type === 'ready', 'revoked ingress')
  await delay(500)
  requireCondition(revoked.sentCount() === 0, 'Revoked ingress sent a held reply')
  const heldAnswer = (await inspect()).deliveries.find(item => matchesEvent(item.deliveryKey, 'evt-answer'))
  const stillUnknown = (await inspect()).deliveries.find(item => matchesEvent(item.deliveryKey, 'evt-lost'))
  requireCondition(heldAnswer?.outboxStatus === 'failed' && heldAnswer?.outboxError === 'Operator binding revoked' && stillUnknown?.outboxStatus === 'unknown',
    `Revocation did not record suppression on held outbox or altered unknown outbox: ${JSON.stringify({ heldAnswer, stillUnknown })}`)
  const stored = bindingView.parse(JSON.parse(await inside('node', '/opt/qualification/s4-binding-seed.mjs', 'dump')))
  const storedPrimary = stored.find(row => row.bindingKey === primary.bindingKey)
  const storedOther = stored.find(row => row.bindingKey === unrelated.bindingKey)
  const storedRevoked = stored.find(row => row.bindingKey === seeded.bindingKey)
  requireCondition(storedPrimary?.operatorId === 'operator-feishu-a' && storedPrimary.targetTenantId === 'tenant-a' && storedPrimary.revokedAt !== null,
    'Configured revocation rewrote the stored identity or left the binding active')
  requireCondition(storedOther?.operatorId === 'operator-other' && storedOther.revokedAt === null, 'An omitted binding changed on restart')
  requireCondition(storedRevoked?.operatorId === 'operator-revoked' && storedRevoked.revokedAt === '2020-01-01T00:00:00.000Z',
    'A stored revocation was cleared or retargeted')
  await revoked.deliverDenied('denied', 'evt-denied', '你好')
  requireCondition(revoked.sentCount() === 0, 'A denied delivery produced a send')
  requireCondition((await inside('systemctl', 'show', '--value', '--property=NRestarts', ingressUnit)) === '0', 'Denied ingress crashed and restarted')
  combined.push('Restart revoked the active binding, held its outbox, and left the omitted and already revoked rows unchanged')
  await revoked.stop()
  console.log(JSON.stringify({
    result: 'passed', scope: 'Disposable local Linux stage 1 deployment preparation',
    accepted: false, artifact, image, combined, rechecked,
    desktop: 'absent', livePlatformAcceptance: 'not run', alwaysOnHost: 'not run',
    runtimePid: booted.pid, runtimePidAfterKill: restarted.pid,
  }, null, 2))
} catch (error) {
  originalFailure = error
  if (container) {
    const diagnostics = [
      () => inside('systemctl', 'list-units', '--all', '--no-pager', 'dsh-im-*'),
      () => inside('journalctl', '--no-pager', '-u', unit, '-n', '160'),
      () => inside('bash', '-c', 'find /srv/a/sessions -name "*.v4.jsonl" -print -exec tail -n 20 {} \\;'),
    ]
    for (const diagnostic of diagnostics) {
      try { process.stderr.write(`${await diagnostic()}\n`) }
      catch (diagnosticError) { process.stderr.write(`Diagnostic unavailable: ${String(diagnosticError)}\n`) }
    }
  }
} finally {
  const failures: unknown[] = []
  if (container && unitsMounted) {
    try { await inside('bash', '-c', `systemctl stop ${ingressUnit} ${unit} ${socketUnit} || true`) }
    catch (error) { failures.push(error) }
  }
  for (const client of clients) {
    try { await client.close() } catch (error) { failures.push(error) }
  }
  if (container) {
    try { await docker(['stop', '-t', '8', container], 20000) } catch (error) { failures.push(error) }
    try { await docker(['rm', '-f', container]) } catch (error) { failures.push(error) }
  }
  await rm(temporary, { recursive: true, force: true })
  if (originalFailure) failures.unshift(originalFailure)
  if (failures.length) throw new AggregateError(failures, 'Stage 1 deployment qualification failed')
}
