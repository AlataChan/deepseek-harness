/** Qualify an opt-in resident runtime: ingress restart keeps one admitted turn, and Accept=yes EOF still cancels. */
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
import { ipcServerMessageSchema, type IpcClientMessage, type IpcServerMessage } from '../../src/ipc.ts'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const here = fileURLToPath(new URL('./', import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), 'dsh-linux-resident-'))
const name = `dsh-resident-${randomUUID().slice(0, 8)}`
const cli = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const checks: string[] = []
let container: string | undefined
let originalFailure: unknown
let unitsMounted = false
const clients: Array<{ close: () => Promise<void> }> = []
type RequestFields<T> = T extends { id: string } ? Omit<T, 'id'> : never
const inspectionSchema = z.object({
  deliveries: z.array(z.object({
    deliveryKey: z.string(), status: z.string(), requestId: z.string(), sessionId: z.string().nullable(),
    outboxStatus: z.string(), outboxMessageId: z.string().nullable(),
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
  z.object({ type: z.literal('sent'), count: z.number(), text: z.literal('PONG') }).strict(),
])
type ProbeRow = z.infer<typeof probeSchema>

async function docker(args: readonly string[], timeout = 30000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(), timeout, maxBuffer: 4 * 1024 * 1024,
  })).stdout.trim()
}
async function inside(...args: string[]): Promise<string> {
  if (!container) throw new Error('Missing owned container')
  return docker(['exec', container, ...args])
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
  throw new Error(`Installed resident condition did not become true (${label}): ${last}`)
}
function requireCondition(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message)
}
async function activeState(unit: string): Promise<string> {
  return inside('bash', '-c', `systemctl is-active ${unit} 2>/dev/null || true`)
}

class TenantProbe {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly exited: Promise<void>
  private readonly pending = new Map<string, {
    resolve: (row: IpcServerMessage) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  private sequence = 0
  private stderr = ''
  private ended = false
  private closing: Promise<void> | undefined

  constructor(socketPath: string) {
    if (!container) throw new Error('Missing owned container')
    this.child = spawn('docker', ['--context', context, 'exec', '-i', '-u', 'dsh-im-ingress', container,
      'node', '/opt/qualification/bridge.mjs', socketPath], { env: scrubbedParentEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString() })
    this.child.stdin.on('error', (error) => { this.rejectPending(error) })
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', (line) => {
      try {
        const row = ipcServerMessageSchema.parse(JSON.parse(line))
        const pending = this.pending.get(row.id)
        if (!pending) throw new Error(row.type === 'error' ? row.code : 'Unsolicited tenant response')
        this.pending.delete(row.id)
        clearTimeout(pending.timer)
        pending.resolve(row)
      } catch (error) { this.rejectPending(error instanceof Error ? error : new Error(String(error))) }
    })
    this.exited = new Promise((resolve) => {
      this.child.once('exit', () => { this.ended = true; this.rejectPending(new Error(`Tenant probe exited: ${this.stderr}`)); lines.close(); resolve() })
      this.child.once('error', (error) => { this.ended = true; this.rejectPending(error); lines.close(); resolve() })
    })
    clients.push(this)
  }
  private rejectPending(error: Error): void {
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error) }
    this.pending.clear()
  }
  request(fields: RequestFields<IpcClientMessage>): Promise<IpcServerMessage> {
    if (this.ended) return Promise.reject(new Error('Tenant probe is closed'))
    const id = String(++this.sequence)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Tenant request deadline exceeded')) }, 15000)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(`${JSON.stringify({ id, ...fields })}\n`)
    })
  }
  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      this.child.stdin.end()
      const terminate = setTimeout(() => { this.child.kill('SIGTERM') }, 5000)
      const force = setTimeout(() => { this.child.kill('SIGKILL') }, 8000)
      try { await this.exited } finally { clearTimeout(terminate); clearTimeout(force) }
    })
    return this.closing
  }
}

class IngressProbe {
  readonly rows: ProbeRow[] = []
  private readonly child: ChildProcessWithoutNullStreams
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  private stderr = ''
  private protocolError: unknown
  private ended = false
  private allowStop = false
  private closing: Promise<void> | undefined

  constructor() {
    if (!container) throw new Error('Missing owned container')
    this.child = spawn('docker', ['--context', context, 'exec', '-i', '-u', 'dsh-im-ingress',
      '-e', 'DSH_HOME=/srv/ingress/home', '-e', 'HOME=/srv/ingress/home', '-e', 'TMPDIR=/srv/ingress/tmp',
      '-e', 'DSH_TELEMETRY_DISABLED=1', '-e', 'DSH_TEST_ARTIFACT_ROOT=/opt/dsh', '-e', 'NO_PROXY=*',
      container, 'node', cli, '--profile', 'im-installed-ingress', '--patch', '/etc/dsh-im/ingress.patch.yml'],
    { env: scrubbedParentEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString() })
    this.child.stdin.on('error', (error) => { this.protocolError ??= error })
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', (line) => {
      try { this.rows.push(probeSchema.parse(JSON.parse(line))) }
      catch (error) { this.protocolError ??= error }
    })
    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => { this.ended = true; lines.close(); resolve({ code, signal }) })
      this.child.once('error', (error) => { this.ended = true; this.protocolError ??= error; lines.close(); resolve({ code: null, signal: null }) })
    })
    clients.push({ close: () => this.stop() })
  }
  private assertRunning(): void {
    if (this.protocolError) throw this.protocolError
    if (this.ended && !this.allowStop) throw new Error(`Ingress exited unexpectedly: ${this.stderr.slice(-4000)}`)
  }
  async waitFor(predicate: (row: ProbeRow) => boolean, label: string): Promise<ProbeRow> {
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      this.assertRunning()
      const row = this.rows.find(predicate)
      if (row) return row
      await delay(50)
    }
    throw new Error(`Ingress response deadline exceeded (${label}): ${this.stderr.slice(-4000)}`)
  }
  async deliver(id: string, eventId: string, messageId: string): Promise<Extract<ProbeRow, { type: 'ack' }>> {
    this.assertRunning()
    this.child.stdin.write(`${JSON.stringify({ type: 'deliver', id, eventId, messageId })}\n`)
    const row = await this.waitFor(candidate => candidate.type === 'ack' && candidate.id === id, id)
    if (row.type !== 'ack') throw new Error('Missing delivery acknowledgement')
    return row
  }
  sentCount(): number {
    return this.rows.filter(row => row.type === 'sent').length
  }
  saw(text: string): boolean {
    return this.stderr.includes(text)
  }
  stop(allowed: readonly number[] = [0]): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      this.allowStop = true
      if (!this.ended) {
        const listed = await inside('bash', '-c', "ps -u dsh-im-ingress -o pid=,args= | awk '/im-installed-ingress/ { print $1; exit }'")
        if (/^\d+$/.test(listed)) await inside('kill', '-TERM', listed)
        else this.child.kill('SIGTERM')
      }
      const force = setTimeout(() => { this.child.kill('SIGKILL') }, 15000)
      const result = await this.exited.finally(() => { clearTimeout(force) })
      if (this.protocolError && result.code === null) throw this.protocolError
      if (result.code !== 0 && result.signal !== 'SIGTERM' && !allowed.includes(result.code ?? -1)) {
        throw new Error(`Ingress stop failed (${String(result.code)}/${String(result.signal)}): ${this.stderr.slice(-4000)}`)
      }
    })
    return this.closing
  }
}

const residentSocket = '/run/dsh-im/a/rpc.sock'
const legacySocket = '/run/dsh-im/b/rpc.sock'
async function connect(socketPath: string, tenant: 'a' | 'b', workspace: string): Promise<TenantProbe> {
  const client = new TenantProbe(socketPath)
  const ack = await client.request({ type: 'init', protocolVersion: 1, ingressId: 'fixture-ingress', targetTenantId: `tenant-${tenant}`, workspaceId: workspace })
  requireCondition(ack.type === 'init_ack' && ack.tenantId === `tenant-${tenant}` && ack.workspaceId === workspace, 'Installed runtime did not acknowledge exact tenant/workspace identity')
  return client
}
async function runtimeIdentity(): Promise<{ pid: string; startTime: string; restarts: string }> {
  const pid = z.string().regex(/^[1-9][0-9]*$/).parse(await inside('systemctl', 'show', '--value', '--property=MainPID', 'dsh-im-a-resident.service'))
  const startTime = await inside('node', '/opt/qualification/resident-inspect.mjs', 'starttime', pid)
  const restarts = await inside('systemctl', 'show', '--value', '--property=NRestarts', 'dsh-im-a-resident.service')
  return { pid, startTime, restarts }
}
async function inspect(): Promise<Inspection> {
  return inspectionSchema.parse(JSON.parse(await inside('node', '/opt/qualification/resident-inspect.mjs')))
}
function matchesEvent(deliveryKey: string, eventId: string): boolean {
  const parsed = z.array(z.string()).safeParse(JSON.parse(deliveryKey))
  // The event id stays at index 5. A ten-field key appends chat type and the three Feishu ids after it.
  if (!parsed.success || (parsed.data.length !== 6 && parsed.data.length !== 8 && parsed.data.length !== 10)) return false
  return parsed.data[5] === eventId
}
function delivery(snapshot: Inspection, eventId: string): Inspection['deliveries'][number] | undefined {
  return snapshot.deliveries.find(row => matchesEvent(row.deliveryKey, eventId))
}
function receipt(snapshot: Inspection, eventId: string): Inspection['receipts'][number] | undefined {
  return snapshot.receipts.find(row => matchesEvent(row.deliveryKey, eventId))
}
async function fileReady(path: string): Promise<boolean> {
  return (await inside('bash', '-c', `test -f ${path} && printf ready || true`)) === 'ready'
}

try {
  const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
  requireCondition(z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host.startsWith('unix://'), 'Qualification requires a local Docker endpoint')
  await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh/lib/bin.js'))
  const fixture = await readFile(join(repo, 'snapshots/im/human-turn/session.v4.jsonl'))
  await writeFile(join(temporary, 'session.v4.jsonl'), fixture)
  await writeFile(join(temporary, 'legacy-replay.json'), JSON.stringify([{ kind: 'hang', readyFile: '/srv/b/state/replay-waiting' }]))
  await writeFile(join(temporary, 'bridge.mjs'), `import {createConnection} from 'node:net';
const socket=createConnection(process.argv[2]);
socket.on('error',error=>{process.stderr.write(String(error.code)+'\\n');process.exitCode=1;socket.destroy();process.stdin.destroy()});
process.stdin.pipe(socket);socket.pipe(process.stdout);socket.on('close',()=>{process.stdin.destroy()});\n`)
  await copyFile(join(here, 'resident-turn.mjs'), join(temporary, 'resident-turn.mjs'))
  await copyFile(join(here, 'resident-inspect.mjs'), join(temporary, 'resident-inspect.mjs'))
  await copyFile(join(here, 'installed-ingress-provider.mjs'), join(temporary, 'installed-ingress-provider.mjs'))
  const assetRoot = join(repo, 'packages/experimental/im-feishu/examples/systemd/system')
  await writeFile(join(temporary, 'dsh-im-b.socket'), await readFile(join(assetRoot, 'dsh-im-b.socket')))
  await writeFile(join(temporary, 'dsh-im-b.service'), (await readFile(join(assetRoot, 'dsh-im-b@.service'), 'utf8'))
    .replaceAll('/var/lib/dsh-im/b', '/srv/b')
    .replace('/usr/local/bin/dsh --profile tenant-b', `/usr/local/bin/node ${cli} --profile headless --patch /etc/dsh-im/b.patch.yml`))
  await writeFile(join(temporary, 'dsh-im-a-resident.socket'), await readFile(join(assetRoot, 'dsh-im-a-resident.socket')))
  await writeFile(join(temporary, 'dsh-im-a-resident.service'), (await readFile(join(assetRoot, 'dsh-im-a-resident.service'), 'utf8'))
    .replaceAll('/var/lib/dsh-im/a', '/srv/a')
    .replace('/usr/local/bin/dsh --profile tenant-a-resident', `/usr/local/bin/node ${cli} --profile tenant-a-resident --patch /etc/dsh-im/resident.patch.yml`))
  await writeFile(join(temporary, 'dsh-im.conf'), (await readFile(join(repo, 'packages/experimental/im-feishu/examples/tmpfiles.d/dsh-im.conf'), 'utf8')).replaceAll('/var/lib/dsh-im', '/srv'))
  const disabled = ['headless-startup', 'headless-runner', 'llm-deepseek', 'plugin-package-inventory-deepseek', 'session-title-llm'].map(id => ({ id, disabled: true }))
  await writeFile(join(temporary, 'legacy.patch.yml'), JSON.stringify([
    ...disabled,
    { id: 'session-persistence-jsonl', config: { root: '/srv/b/sessions', compression: 'none' } },
    { insert: [
      { id: 'fixture-replay', name: '/opt/dsh/node_modules/@deepseek-ai/dsh-llm-replay/lib/index.js', config: {
        file: '/opt/qualification/session.v4.jsonl', overrideFile: '/opt/qualification/legacy-replay.json',
        providers: [{ id: 'deepseek-official', models: [{ id: 'deepseek-v4-flash' }] }],
      } },
      { id: 'im-runtime', name: '/opt/dsh/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/runtime-plugin.js', config: {
        tenantId: 'tenant-b', operatorIds: ['operator-b'], workspaceId: 'workspace-b', stateDirectory: '/srv/b/state', cwd: '/srv/b/workspace',
        useSystemdStdio: true, modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      } },
    ] },
  ]))
  const profileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/tenant-a-resident')
  await mkdir(join(temporary, 'tenant-a-resident'), { recursive: true })
  await writeFile(join(temporary, 'tenant-a-resident/package.json'), await readFile(join(profileDir, 'package.json')))
  await writeFile(join(temporary, 'tenant-a-resident/cordis.patch.yml'),
    (await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/a', '/srv/a'))
  await writeFile(join(temporary, 'resident.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/srv/a/sessions', compression: 'none' } },
    { insert: [
      { id: 'resident-turn', name: '/opt/qualification/resident-turn.mjs', config: {
        provider: 'deepseek-official', readyFile: '/srv/a/state/model-ready', releaseFile: '/srv/a/state/model-release',
      } },
    ] },
  ]))
  const binding = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', chatId: 'synthetic-chat', senderId: 'synthetic-user',
    bindingKey: JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'synthetic-chat', 'synthetic-user']),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a', authorizedAt: '2026-11-28T00:00:00.000Z', revokedAt: null,
  }
  await writeFile(join(temporary, 'ingress.patch.yml'), JSON.stringify([{ insert: [
    { id: 'storage', name: '/opt/dsh/node_modules/@deepseek-ai/dsh-storage/lib/index.js' },
    { id: 'installed-ingress-qualification', name: '/opt/qualification/installed-ingress-provider.mjs', config: {
      ingressId: 'installed-ingress', stateDirectory: '/srv/ingress/state', dispatchIntervalMs: 50, dropSendPath: '/srv/ingress/drop-send',
      channel: { kind: 'feishu', appId: 'synthetic-app', appSecret: 'synthetic-only' },
      tenants: { 'tenant-a': { socketPath: residentSocket, systemdSocketRoot: '/run/dsh-im', trustedUid: 0, trustedGid: 22001, workspaceId: 'workspace-a' } },
      operatorBindings: [binding],
    } },
  ] }]))
  await mkdir(join(temporary, 'ingress-profile'), { recursive: true })
  await writeFile(join(temporary, 'ingress-profile/package.json'), JSON.stringify({
    name: 'dsh-installed-ingress-test', private: true, type: 'module', dependencies: {}, dsh: { profile: { bundles: [] } },
  }))
  await writeFile(join(temporary, 'ingress-profile/cordis.patch.yml'), '[]\n')
  await writeFile(join(temporary, 'setup.sh'), `#!/bin/bash
set -euo pipefail
groupadd --gid 22001 dsh-im-ingress
useradd --uid 22001 --gid dsh-im-ingress --create-home --shell /usr/sbin/nologin dsh-im-ingress
useradd --uid 22002 --create-home --shell /usr/sbin/nologin dsh-im-a
useradd --uid 22003 --create-home --shell /usr/sbin/nologin dsh-im-b
useradd --uid 22004 --create-home --shell /usr/sbin/nologin dsh-im-outsider
chmod -R a+rX /opt/dsh /opt/qualification
install -d -m 0755 /etc/dsh-im
install -m 0644 /opt/qualification/dsh-im-b.socket /etc/systemd/system/dsh-im-b.socket
install -m 0644 /opt/qualification/dsh-im-b.service /etc/systemd/system/dsh-im-b@.service
install -m 0644 /opt/qualification/dsh-im-a-resident.socket /etc/systemd/system/dsh-im-a-resident.socket
install -m 0644 /opt/qualification/dsh-im-a-resident.service /etc/systemd/system/dsh-im-a-resident.service
install -m 0644 /opt/qualification/dsh-im.conf /etc/tmpfiles.d/dsh-im-real.conf
install -m 0644 /opt/qualification/resident.patch.yml /etc/dsh-im/resident.patch.yml
install -m 0644 /opt/qualification/legacy.patch.yml /etc/dsh-im/b.patch.yml
install -m 0644 /opt/qualification/ingress.patch.yml /etc/dsh-im/ingress.patch.yml
systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im-real.conf
install -d -o dsh-im-ingress -g dsh-im-ingress -m 0700 /srv/ingress/home/profiles/im-installed-ingress /srv/ingress/state /srv/ingress/tmp
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/package.json /srv/ingress/home/profiles/im-installed-ingress/package.json
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/cordis.patch.yml /srv/ingress/home/profiles/im-installed-ingress/cordis.patch.yml
install -d -o dsh-im-a -g dsh-im-a -m 0700 /srv/a/home/profiles/tenant-a-resident
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-resident/package.json /srv/a/home/profiles/tenant-a-resident/package.json
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-resident/cordis.patch.yml /srv/a/home/profiles/tenant-a-resident/cordis.patch.yml
runuser -u dsh-im-a -- env TMPDIR=/srv/a/tmp node -e "try { require('/opt/dsh/node_modules/node-addon-require-builtin') } catch (error) { console.error(require('node:util').inspect(error,{depth:12})); process.exit(1) }"
systemctl daemon-reload
systemctl enable --now dsh-im-b.socket dsh-im-a-resident.socket
systemctl start dsh-im-a-resident.service
`)
  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.expansion.run=run_defe54996fc5',
    '--network', 'none', '--privileged', '--cgroupns=private', '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  requireCondition(/^[a-f0-9]{64}$/.test(id), 'Docker did not return an owned container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')
  unitsMounted = true
  await inside('runuser', '-u', 'dsh-im-a', '--', 'env', 'TMPDIR=/srv/a/tmp', 'node', '-e',
    "try { require('/opt/dsh/node_modules/node-addon-require-builtin') } catch (error) { console.error(require('node:util').inspect(error,{depth:12})); process.exitCode=1 }")
  await waitFor(async () => (await activeState('dsh-im-a-resident.service')) === 'active', 60000, 'resident service')
  const booted = await runtimeIdentity()
  const status = await inside('cat', `/proc/${booted.pid}/status`)
  requireCondition(status.includes('Uid:\t22002\t22002\t22002\t22002'), 'Resident runtime is not the tenant UID')
  const command = await inside('bash', '-c', `tr '\\0' ' ' < /proc/${booted.pid}/cmdline`)
  requireCondition(command.includes('--profile tenant-a-resident'), `Resident process did not launch the shipped profile: ${command}`)
  const envText = await inside('bash', '-c', `tr '\\0' '\\n' < /proc/${booted.pid}/environ`)
  requireCondition(!envText.split('\n').some(line => line.startsWith('DSH_IM_RESIDENT=') || line.startsWith('DSH_IM_SYSTEMD_LISTEN=') || line.startsWith('DSH_IM_SOCKET_PATH=')),
    'Resident activation came from bundle environment overrides')
  const profileText = await inside('cat', '/srv/a/home/profiles/tenant-a-resident/cordis.patch.yml')
  requireCondition(profileText.includes('resident: true') && profileText.includes('systemdListenFd: true')
    && profileText.includes('operator-feishu-a') && profileText.includes('provider: deepseek-official')
    && profileText.includes('model: deepseek-flash'),
  'Installed profile does not carry the shipped resident options')
  const modes = await inside('stat', '-c', '%U:%G:%a', '/run/dsh-im/a', residentSocket)
  requireCondition(modes === 'root:dsh-im-ingress:750\nroot:dsh-im-ingress:660', `Resident socket inventory differs: ${modes}`)
  for (const user of ['dsh-im-outsider', 'dsh-im-a', 'dsh-im-b']) {
    const result = await inside('runuser', '-u', user, '--', 'node', '--input-type=module', '-e',
      `import{createConnection}from'node:net';const s=createConnection('${residentSocket}');s.on('connect',()=>{s.destroy();process.exitCode=1});s.on('error',e=>{if(e.code!=='EACCES')process.exitCode=1;else console.log('EACCES')});`)
    requireCondition(result === 'EACCES', `${user} connected to the resident socket`)
  }
  requireCondition((await runtimeIdentity()).pid === booted.pid, 'Socket refusal changed the resident process')
  checks.push('Resident socket is root:dsh-im-ingress 0660 and refuses tenant and outsider UIDs before protocol access')
  const legacyKey = JSON.stringify(['feishu', 'fixture-app', 'fixture-org', 'chat-b', 'sender-b', 'legacy-eof'])
  const legacy = await connect(legacySocket, 'b', 'workspace-b')
  const legacyRequest = randomUUID()
  const legacyAck = await legacy.request({ type: 'submit_delivery', deliveryKey: legacyKey, requestId: legacyRequest,
    operatorId: 'operator-b', prompt: 'Reply with exactly the word: PONG. Do not use any tools.', sessionId: null })
  requireCondition(legacyAck.type === 'submit_delivery_ack' && legacyAck.status === 'admitted', 'Legacy runtime did not admit the hanging turn')
  await waitFor(async () => fileReady('/srv/b/state/replay-waiting'), 60000, 'legacy model')
  await legacy.close()
  await waitFor(async () => !(await inside('systemctl', 'list-units', '--type=service', '--state=running', '--plain', '--no-legend', 'dsh-im-b@*.service')).trim(), 30000, 'legacy service exit')
  const legacyResumed = await connect(legacySocket, 'b', 'workspace-b')
  const cancelled = await legacyResumed.request({ type: 'get_delivery', deliveryKey: legacyKey })
  requireCondition(cancelled.type === 'get_delivery_ack' && cancelled.reconciliation.state === 'cancelled', `Accept=yes EOF did not cancel the turn: ${JSON.stringify(cancelled)}`)
  await legacyResumed.close()
  checks.push('Accept=yes EOF still cancels the active turn and a new runtime reads that cancellation')
  const first = new IngressProbe()
  await first.waitFor(row => row.type === 'ready', 'ingress ready')
  const admitted = await first.deliver('primary', 'synthetic-event', 'synthetic-message')
  requireCondition(admitted.result.msg === 'admitted', `Primary event was not admitted: ${admitted.result.msg}`)
  await waitFor(async () => fileReady('/srv/a/state/model-ready'), 60000, 'resident model')
  const duplicate = await first.deliver('duplicate', 'synthetic-event', 'synthetic-message')
  requireCondition(duplicate.result.msg === 'duplicate_admitted', `Duplicate event was admitted again: ${duplicate.result.msg}`)
  const secondWriter = new TenantProbe(residentSocket)
  let refused = ''
  try { await secondWriter.request({ type: 'init', protocolVersion: 1, ingressId: 'other-ingress', targetTenantId: 'tenant-a', workspaceId: 'workspace-a' }) }
  catch (error) { refused = error instanceof Error ? error.message : String(error) }
  await secondWriter.close()
  requireCondition(refused.includes('ERR_SECOND_WRITER_REFUSED'), `Second writer was not refused: ${refused}`)
  const duringTurn = await runtimeIdentity()
  requireCondition(duringTurn.pid === booted.pid && duringTurn.startTime === booted.startTime && duringTurn.restarts === '0', 'Runtime identity changed before ingress restart')
  await first.stop()
  const refusedHandshake = async (workspaceId: string, tenant: string, code: string): Promise<boolean> => {
    const probe = new TenantProbe(residentSocket)
    try {
      const refusal = await probe.request({ type: 'init', protocolVersion: 1, ingressId: 'fixture-ingress', targetTenantId: tenant, workspaceId })
      return refusal.type === 'error' && refusal.code === code
    } catch (error) {
      if (error instanceof Error && error.message.includes('ERR_SECOND_WRITER_REFUSED')) return false
      throw error
    } finally { await probe.close() }
  }
  await waitFor(async () => refusedHandshake('workspace-b', 'tenant-a', 'ERR_WORKSPACE_MISMATCH'), 30000, 'wrong workspace')
  await waitFor(async () => refusedHandshake('workspace-a', 'tenant-b', 'ERR_TENANT_MISMATCH'), 30000, 'wrong tenant')
  const afterRefusal = await runtimeIdentity()
  requireCondition(afterRefusal.pid === booted.pid && afterRefusal.startTime === booted.startTime && await fileReady('/srv/a/state/model-ready'), 'Wrong handshake settled or replaced the resident turn')
  checks.push('Wrong workspace and tenant handshakes are refused without cancelling the admitted turn')
  const admittedSnapshot = await inspect()
  const admittedReceipt = receipt(admittedSnapshot, 'synthetic-event')
  const admittedDelivery = delivery(admittedSnapshot, 'synthetic-event')
  requireCondition(admittedReceipt?.status === 'admitted'
    && (admittedDelivery?.status === 'in_flight' || admittedDelivery?.status === 'unknown')
    && admittedReceipt.requestId === admittedDelivery.requestId
    && admittedReceipt.sessionId === admittedDelivery.sessionId
    && admittedSnapshot.userRequestIds.filter(id => id === admittedReceipt.requestId).length === 1,
  `Primary identity was not admitted: ${JSON.stringify(admittedSnapshot)}`)
  const holder = await connect(residentSocket, 'a', 'workspace-a')
  const second = new IngressProbe()
  await second.waitFor(row => row.type === 'ready', 'replacement ingress')
  await waitFor(async () => second.saw('ERR_SECOND_WRITER_REFUSED'), 30000, 'observed writer refusal')
  requireCondition(second.saw('ERR_SECOND_WRITER_REFUSED'), 'Replacement ingress did not observe the writer refusal')
  const duringRefusal = await runtimeIdentity()
  requireCondition(duringRefusal.pid === booted.pid && duringRefusal.startTime === booted.startTime && duringRefusal.restarts === '0', 'Writer refusal replaced the runtime')
  const refusedSnapshot = await inspect()
  const refusedReceipt = receipt(refusedSnapshot, 'synthetic-event')
  const refusedDelivery = delivery(refusedSnapshot, 'synthetic-event')
  requireCondition(refusedReceipt?.status === 'admitted' && refusedReceipt.requestId === admittedReceipt.requestId
    && refusedReceipt.sessionId === admittedReceipt.sessionId
    && refusedDelivery?.requestId === admittedReceipt.requestId
    && (refusedDelivery.status === 'in_flight' || refusedDelivery.status === 'unknown')
    && refusedSnapshot.userRequestIds.filter(id => id === admittedReceipt.requestId).length === 1,
  `Writer refusal changed the admitted identity: ${JSON.stringify(refusedSnapshot)}`)
  await holder.close()
  const reattached = await runtimeIdentity()
  requireCondition(reattached.pid === booted.pid && reattached.startTime === booted.startTime && reattached.restarts === '0', `Ingress restart did not keep the runtime process: ${JSON.stringify(reattached)}`)
  checks.push('A replacement ingress observed ERR_SECOND_WRITER_REFUSED while running, then reattached to the same resident PID')
  await inside('touch', '/srv/a/state/model-release')
  await second.waitFor(row => row.type === 'sent' && row.count === 1, 'primary send')
  requireCondition(second.sentCount() === 1, 'Primary turn produced more than one outbox send')
  const primary = await waitFor(async () => {
    const snapshot = await inspect()
    const row = delivery(snapshot, 'synthetic-event')
    const stored = receipt(snapshot, 'synthetic-event')
    return row?.status === 'completed' && row.outboxStatus === 'sent' && row.outboxMessageId === 'synthetic-reply-1'
      && stored?.status === 'completed' && stored.requestId === admittedReceipt.requestId
      && stored.sessionId === admittedReceipt.sessionId
      && snapshot.userMessages === 1 && snapshot.sessionFiles === 1
  }, 30000, 'primary receipt').then(async () => inspect())
  const primaryReceipt = receipt(primary, 'synthetic-event')
  const primaryDelivery = delivery(primary, 'synthetic-event')
  requireCondition(primaryReceipt?.status === 'completed' && primaryReceipt.requestId === admittedReceipt.requestId
    && primaryReceipt.sessionId === admittedReceipt.sessionId
    && primaryDelivery?.status === 'completed' && primaryDelivery.requestId === admittedReceipt.requestId
    && primaryDelivery.sessionId === admittedReceipt.sessionId
    && primaryDelivery.outboxMessageId === 'synthetic-reply-1' && primary.userMessages === 1
    && primary.userRequestIds.filter(id => id === admittedReceipt.requestId).length === 1,
  'Primary durable dispatch was not singular')
  checks.push('One durable dispatch, one session user message, one completed result and one outbox send survive the ingress restart')
  await inside('touch', '/srv/ingress/drop-send')
  const unknownAck = await second.deliver('unknown', 'unknown-send', 'unknown-message')
  requireCondition(unknownAck.result.msg === 'admitted', 'Unknown-send event was not admitted')
  await waitFor(async () => {
    const row = delivery(await inspect(), 'unknown-send')
    return row?.status === 'completed' && row.outboxStatus === 'unknown'
  }, 30000, 'unknown outbox')
  await delay(1000)
  requireCondition(second.sentCount() === 1, 'Unacknowledged send was replayed')
  await inside('rm', '-f', '/srv/ingress/drop-send')
  await delay(1000)
  const unknownSnapshot = await inspect()
  requireCondition(second.sentCount() === 1 && delivery(unknownSnapshot, 'unknown-send')?.outboxStatus === 'unknown'
    && unknownSnapshot.deliveries.filter(row => row.outboxStatus === 'sent').length === 1, 'Removing the drop flag replayed the unknown send')
  checks.push('An unacknowledged send stays unknown and is not retried')
  await inside('rm', '-f', '/srv/a/state/model-release', '/srv/a/state/model-ready')
  const shutdownAck = await second.deliver('shutdown', 'shutdown-event', 'shutdown-message')
  requireCondition(shutdownAck.result.msg === 'admitted', 'Shutdown event was not admitted')
  await waitFor(async () => fileReady('/srv/a/state/model-ready'), 60000, 'shutdown model')
  const beforeStop = await inspect()
  const shutdownReceipt = receipt(beforeStop, 'shutdown-event')
  const shutdownDelivery = delivery(beforeStop, 'shutdown-event')
  requireCondition(beforeStop.userMessages === 3 && shutdownReceipt?.status === 'admitted'
    && shutdownDelivery?.requestId === shutdownReceipt.requestId
    && shutdownDelivery.sessionId === shutdownReceipt.sessionId
    && beforeStop.userRequestIds.filter(id => id === shutdownReceipt.requestId).length === 1,
  `Shutdown turn was not admitted under one identity: ${JSON.stringify(beforeStop)}`)
  await docker(['exec', container, 'systemctl', 'stop', 'dsh-im-a-resident.service', 'dsh-im-a-resident.socket'], 40000)
  await waitFor(async () => (await inside('systemctl', 'show', '--value', '--property=MainPID', 'dsh-im-a-resident.service')) === '0', 20000, 'resident stop')
  const stopResult = await inside('systemctl', 'show', '--value', '--property=Result', 'dsh-im-a-resident.service')
  requireCondition(stopResult === 'success', `Resident shutdown did not exit cleanly: ${stopResult}`)
  // The stopped process must already have stored cancellation. Startup reconciliation is a crash repair, not this check.
  const stopped = await inspect()
  const stoppedReceipt = receipt(stopped, 'shutdown-event')
  const stoppedDelivery = delivery(stopped, 'shutdown-event')
  requireCondition(stoppedReceipt?.status === 'cancelled' && stoppedReceipt.requestId === shutdownReceipt.requestId
    && stoppedReceipt.sessionId === shutdownReceipt.sessionId
    && stopped.userMessages === beforeStop.userMessages
    && stopped.userRequestIds.filter(id => id === shutdownReceipt.requestId).length === 1
    && stopped.sessionFiles === beforeStop.sessionFiles
    && stoppedDelivery?.outboxStatus !== 'sent'
    && stopped.deliveries.filter(row => row.outboxStatus === 'sent').length === 1,
  `Graceful stop did not cancel the original receipt before restart: ${JSON.stringify(stopped)}`)
  checks.push('Explicit runtime shutdown persists cancellation on the original receipt before the process starts again')
  await second.stop([0, 1])
  await inside('rm', '-f', '/srv/a/state/model-ready')
  await docker(['exec', container, 'systemctl', 'start', 'dsh-im-a-resident.socket', 'dsh-im-a-resident.service'], 40000)
  await waitFor(async () => (await activeState('dsh-im-a-resident.service')) === 'active', 60000, 'resident restart')
  const restarted = await runtimeIdentity()
  requireCondition(restarted.pid !== booted.pid, 'Explicit shutdown reused the stopped runtime PID')
  await waitFor(async () => {
    const probe = new TenantProbe(residentSocket)
    try { return (await probe.request({ type: 'init', protocolVersion: 1, ingressId: 'post-stop', targetTenantId: 'tenant-a', workspaceId: 'workspace-a' })).type === 'init_ack' }
    catch (error) { if (!(error instanceof Error)) throw error; return false }
    finally { await probe.close() }
  }, 30000, 'post-stop slot')
  const third = new IngressProbe()
  await third.waitFor(row => row.type === 'ready', 'post-stop ingress')
  const afterShutdown = await waitFor(async () => {
    const snapshot = await inspect()
    const row = delivery(snapshot, 'shutdown-event')
    const stored = receipt(snapshot, 'shutdown-event')
    return stored?.status === 'cancelled' && stored.requestId === shutdownReceipt.requestId
      && stored.sessionId === shutdownReceipt.sessionId && row?.status === 'failed' && row.outboxStatus !== 'sent'
  }, 30000, 'cancelled receipt').then(async () => inspect())
  const shutdownRow = delivery(afterShutdown, 'shutdown-event')
  const shutdownStored = receipt(afterShutdown, 'shutdown-event')
  requireCondition(!afterShutdown.ready && afterShutdown.userMessages === beforeStop.userMessages
    && shutdownStored?.status === 'cancelled' && shutdownStored.requestId === shutdownReceipt.requestId
    && shutdownStored.sessionId === shutdownReceipt.sessionId
    && shutdownRow?.status === 'failed' && shutdownRow.requestId === shutdownReceipt.requestId
    && shutdownRow.outboxStatus !== 'sent'
    && afterShutdown.userRequestIds.filter(id => id === shutdownReceipt.requestId).length === 1
    && afterShutdown.deliveries.filter(row => row.outboxStatus === 'sent').length === 1
    && third.sentCount() === 0, `Shutdown replayed work: ${JSON.stringify(afterShutdown)}`)
  await third.stop()
  checks.push('Explicit runtime shutdown leaves the original receipt cancelled and the replacement ingress does not re-execute or send it')
  console.log(JSON.stringify({
    result: 'passed', scope: 'Disposable local Linux installed resident runtime', artifact, checks,
    runtimePid: booted.pid, runtimeStartTime: booted.startTime, runtimePidAfterShutdown: restarted.pid,
    livePlatformAcceptance: 'not run', alwaysOnHost: 'not run',
  }, null, 2))
} catch (error) {
  originalFailure = error
  if (container) {
    const diagnostics = [
      () => inside('systemctl', 'list-units', '--all', '--no-pager', 'dsh-im-*'),
      () => inside('journalctl', '--no-pager', '-u', 'dsh-im-a-resident.service', '-u', 'dsh-im-b@*', '-n', '200'),
      () => inside('bash', '-c', 'find /srv/a/sessions -name "*.v4.jsonl" -print -exec tail -n 30 {} \\;'),
      () => inside('node', '/opt/qualification/resident-inspect.mjs'),
    ]
    for (const diagnostic of diagnostics) {
      try { process.stderr.write(`${await diagnostic()}\n`) }
      catch (diagnosticError) { process.stderr.write(`Diagnostic unavailable: ${String(diagnosticError)}\n`) }
    }
  }
} finally {
  const failures: unknown[] = []
  if (container && unitsMounted) {
    try { await inside('bash', '-c', 'systemctl stop dsh-im-a-resident.service dsh-im-a-resident.socket dsh-im-b.socket "dsh-im-b@*.service" || true') }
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
  if (failures.length) throw new AggregateError(failures, 'Installed resident qualification failed')
}
