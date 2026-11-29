/** Qualify the installed Stage 2 team, Feishu membership, and TLS 1.3 Participant Room with a keyless provider. */
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, writeFile, rm, copyFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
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
const temporary = await mkdtemp(join(tmpdir(), 'dsh-linux-stage2-'))
const name = `dsh-stage2-${randomUUID().slice(0, 8)}`
const unit = 'dsh-im-a-stage2.service'
const socketUnit = 'dsh-im-a-stage2.socket'
const residentSocket = '/run/dsh-im/a/rpc.sock'
const ingressUnit = 'dsh-im-ingress.service'
const ingressStdin = '/run/dsh-im/ingress.stdin'
const ingressStdout = '/run/dsh-im/ingress.stdout'
const membersFile = '/run/dsh-im/feishu-members.json'
const roomEndpoint = 'https://127.0.0.1:18443'

let container: string | undefined
let originalFailure: unknown
const clients: Array<{ close: () => Promise<void> }> = []

const probeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), toolFree: z.literal(true) }).strict(),
  z.object({
    type: z.literal('ack'),
    id: z.string(),
    result: z.object({ code: z.number(), msg: z.string() }),
    sent: z.number(),
    memberLookups: z.number().optional(),
  }).strict(),
  z.object({
    type: z.literal('sent'),
    count: z.number().int().positive(),
    chatId: z.string(),
    text: z.string(),
    messageId: z.string(),
    memberLookups: z.number().optional(),
  }).strict(),
])
type ProbeRow = z.infer<typeof probeSchema>

const inspectionSchema = z.object({
  deliveries: z.array(z.object({
    deliveryKey: z.string(),
    status: z.string(),
    requestId: z.string(),
    sessionId: z.string().nullable(),
    outboxStatus: z.string(),
    outboxMessageId: z.string().nullable(),
  })),
  receipts: z.array(z.object({
    deliveryKey: z.string(),
    status: z.string(),
    requestId: z.string(),
    sessionId: z.string(),
  })),
  teamTasks: z.array(z.object({
    taskId: z.string(),
    deliveryKey: z.string(),
    audience: z.string(),
    audienceChatId: z.string(),
    snapshotVersion: z.string(),
    leadSessionId: z.string(),
    seatSessions: z.record(z.string(), z.string()),
    provisionStep: z.string(),
    queue: z.string(),
    state: z.string(),
    sendStatus: z.string(),
    sendReason: z.string().nullable(),
    resultText: z.string().nullable(),
    linkedDeliveryKeys: z.array(z.string()),
  })),
  llmEvents: z.array(z.record(z.string(), z.unknown())),
  leadSessions: z.record(z.string(), z.object({
    userMessages: z.array(z.object({
      sourceKind: z.string().nullable(),
      text: z.string(),
    })),
    toolStarts: z.array(z.string()),
  })).optional(),
})
type Stage2Inspection = z.infer<typeof inspectionSchema>

async function docker(args: readonly string[], timeout = 30000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(), timeout, maxBuffer: 16 * 1024 * 1024,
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
      env: scrubbedParentEnv(), timeout, maxBuffer: 16 * 1024 * 1024,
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
function requireCondition(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message)
}
async function waitFor(check: () => Promise<boolean>, timeout = 45000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeout
  let last = 'no attempt'
  while (Date.now() < deadline) {
    try {
      if (await check()) return
      last = 'false'
    } catch (error) { last = error instanceof Error ? error.message : String(error) }
    await delay(250)
  }
  throw new Error(`Stage 2 deployment condition did not become true (${label}): ${last}`)
}
function systemdEnvironmentLine(key: string, value: string): string {
  return `${key}=${value.replaceAll('\\', '\\\\')}`
}

async function setFeishuMembers(spec: unknown): Promise<void> {
  const encoded = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')
  await inside('bash', '-c', `printf '%s' '${encoded}' | base64 -d > ${membersFile} && chmod 0644 ${membersFile}`)
}

const CLEAN_MULTIPAGE_MEMBERS = {
  pages: [
    {
      has_more: true,
      page_token: 'p1',
      member_total: 2,
      items: [{ member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' }],
    },
    {
      has_more: false,
      member_total: 2,
      items: [{ member_id_type: 'open_id', member_id: 'synthetic-reader', tenant_key: 'synthetic-org' }],
    },
  ],
}

const OUTSIDER_MEMBERS = {
  pages: [
    {
      has_more: false,
      member_total: 3,
      items: [
        { member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' },
        { member_id_type: 'open_id', member_id: 'synthetic-reader', tenant_key: 'synthetic-org' },
        { member_id_type: 'open_id', member_id: 'synthetic-outsider', tenant_key: 'synthetic-org' },
      ],
    },
  ],
}

const INCOMPLETE_MEMBERS = {
  pages: [
    {
      has_more: true,
      member_total: 2,
      items: [{ member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' }],
    },
  ],
}

class Stage2IngressProbe {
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
    await this.waitFor(row => row.type === 'ready', 'ingress ready')
  }

  private assertRunning(): void {
    if (this.protocolError) throw this.protocolError
  }

  async waitFor(predicate: (row: ProbeRow) => boolean, label: string, timeoutMs = 35000): Promise<ProbeRow> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const row = this.rows.find(predicate)
      if (row) return row
      this.assertRunning()
      await delay(50)
    }
    throw new Error(`Stage 2 ingress deadline exceeded (${label}): ${this.stderr.slice(-4000)}`)
  }

  async deliver(command: {
    readonly id: string
    readonly eventId: string
    readonly messageId?: string
    readonly chatType: 'p2p' | 'group'
    readonly chatId: string
    readonly senderId: string
    readonly text: string
    readonly mentions?: readonly { readonly key: string; readonly name: string; readonly id: { readonly open_id?: string } }[]
    readonly parentId?: string
    readonly tenantKey?: string
  }): Promise<{ readonly code: number; readonly msg: string; readonly sent: number }> {
    await this.ready
    this.assertRunning()
    this.writer?.stdin.write(`${JSON.stringify({ type: 'deliver', ...command })}\n`)
    const row = await this.waitFor(candidate => candidate.type === 'ack' && candidate.id === command.id, command.id)
    if (row.type !== 'ack') throw new Error(`Expected ack for ${command.id}`)
    return { code: row.result.code, msg: row.result.msg, sent: row.sent }
  }

  async syncAudience(id: string): Promise<void> {
    await this.ready
    this.assertRunning()
    this.writer?.stdin.write(`${JSON.stringify({ type: 'sync-audience', id })}\n`)
    const row = await this.waitFor(candidate => candidate.type === 'ack' && candidate.id === id, id)
    if (row.type !== 'ack' || row.result.code !== 0) throw new Error(`Audience sync failed: ${JSON.stringify(row)}`)
  }

  async expectSend(count: number, label: string): Promise<Extract<ProbeRow, { type: 'sent' }>> {
    const row = await this.waitFor(candidate => candidate.type === 'sent' && candidate.count === count, label)
    if (row.type !== 'sent') throw new Error(label)
    return row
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

async function inspect(): Promise<Stage2Inspection> {
  return inspectionSchema.parse(JSON.parse(await inside('node', '/opt/qualification/stage2-inspect.mjs')))
}

function operatorBinding(chatId: string, senderId: string, operatorId: string) {
  return {
    provider: 'feishu',
    appId: 'synthetic-app',
    tenantId: 'synthetic-org',
    chatId,
    senderId,
    bindingKey: JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', chatId, senderId]),
    operatorId,
    targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-28T00:00:00.000Z',
    revokedAt: null,
  }
}

const botMention = [{ key: '@_user_1', name: '文书组', id: { open_id: 'synthetic-bot' } }]
const otherBotMention = [{ key: '@_user_1', name: '其他机器人', id: { open_id: 'synthetic-other-bot' } }]
const allMention = [{ key: '@_all', name: '所有人', id: {} }]

try {
  const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
  requireCondition(z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host.startsWith('unix://'),
    'Stage 2 qualification requires a local Docker endpoint')
  const inspectedOs = await docker(['image', 'inspect', image, '--format', '{{.Os}}'])
  requireCondition(inspectedOs === 'linux', `Qualification image ${image} is ${inspectedOs}`)

  // Copy helper scripts into staging dir.
  for (const file of ['stage2-ingress-provider.mjs', 'stage2-turn.mjs', 'stage2-room-probe.mjs', 'stage2-inspect.mjs', 's4-follow.mjs']) {
    await copyFile(join(here, file), join(temporary, file))
  }

  // Generate ephemeral TLS 1.3 cert/key for ParticipantRoomTlsServer.
  const certPath = join(temporary, 'room-server.crt')
  const keyPath = join(temporary, 'room-server.key')
  await execute('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  const certPem = await readFile(certPath, 'utf8')
  const certSha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')

  // Prepare shipped systemd units and Stage 2 profile.
  const assetRoot = join(repo, 'packages/experimental/im-feishu/examples/systemd/system')
  await writeFile(join(temporary, socketUnit), await readFile(join(assetRoot, socketUnit)))
  const shippedTenantUnit = await readFile(join(assetRoot, unit), 'utf8')
  requireCondition(shippedTenantUnit.includes('ExecStart=/usr/local/bin/dsh --profile tenant-a-stage2'),
    'Stage 2 systemd unit is missing /usr/local/bin/dsh --profile tenant-a-stage2')
  const stage2Exec = 'ExecStart=/usr/local/bin/dsh --profile tenant-a-stage2 --patch /etc/dsh-im/stage2.patch.yml'
  const rewrittenTenantUnit = shippedTenantUnit
    .replaceAll('/var/lib/dsh-im/a', '/srv/a')
    .replace('ExecStart=/usr/local/bin/dsh --profile tenant-a-stage2', stage2Exec)
  await writeFile(join(temporary, unit), rewrittenTenantUnit)

  const shippedIngress = await readFile(join(assetRoot, 'dsh-im-ingress.service'), 'utf8')
  const ingressExec = 'ExecStart=/usr/local/bin/dsh --profile im-ingress --patch /etc/dsh-im/ingress.patch.yml'
  const rewrittenIngress = shippedIngress
    .replaceAll('/var/lib/dsh-im/ingress', '/srv/ingress')
    .replace('Environment=DSH_HOME=', 'Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh DSH_HOME=')
    .replace('ExecStart=/usr/local/bin/dsh --profile im-ingress', ingressExec)
    .replace('[Install]', `StandardInput=file:${ingressStdin}\nStandardOutput=append:${ingressStdout}\n\n[Install]`)
  await writeFile(join(temporary, 'dsh-im-ingress.service'), rewrittenIngress)
  await writeFile(join(temporary, 'dsh-im.conf'),
    (await readFile(join(repo, 'packages/experimental/im-feishu/examples/tmpfiles.d/dsh-im.conf'), 'utf8')).replaceAll('/var/lib/dsh-im', '/srv'))

  const stage2ProfileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/tenant-a-stage2')
  await mkdir(join(temporary, 'tenant-a-stage2'), { recursive: true })
  await writeFile(join(temporary, 'tenant-a-stage2/package.json'), await readFile(join(stage2ProfileDir, 'package.json')))
  const baseStage2Patch = (await readFile(join(stage2ProfileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/a', '/srv/a')
  await writeFile(join(temporary, 'tenant-a-stage2/cordis.patch.yml'), baseStage2Patch)
  const baseAssistants = JSON.parse(await readFile(join(stage2ProfileDir, 'assistants.example.json'), 'utf8')) as {
    unit: { name: string; version: number }
    global: null
    tables: Record<string, Record<string, unknown>>
  }
  // Seed a synthetic profile memory canary to verify enableMemoryInjection: false keeps it out of every model prompt.
  baseAssistants.tables.memory = {
    'mem-canary-1': {
      id: 'mem-canary-1',
      scope: { kind: 'profile', profileId: 'assistant-a' },
      text: 'CANARY_PROFILE_MEMORY_9911',
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
    },
  }
  await writeFile(join(temporary, 'assistants.json'), `${JSON.stringify(baseAssistants, null, 2)}\n`)

  const readerPerson = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-reader',
  }
  const readerPersonKey = JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'open_id', 'synthetic-reader'])
  const noDmReaderPerson = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-nodm',
  }

  const ownerPerson = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-user',
  }
  const route = { provider: 'deepseek-official', model: 'deepseek-flash' }

  // Overlay for keyless Stage 2 qualification: keeps shipped profile & adds reader/TLS/deterministic LLM adapter.
  await writeFile(join(temporary, 'stage2.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/srv/a/sessions', compression: 'none' } },
    {
      id: 'im-runtime',
      config: {
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        operatorIds: ['operator-feishu-a'],
        stateDirectory: '/srv/a/state',
        cwd: '/srv/a/workspace',
        useSystemdStdio: false,
        resident: true,
        systemdListenFd: true,
        shutdownTimeoutMs: 10000,
        maxActiveDeliveries: 1,
        modelSelection: route,
        assistant: {
          assistantId: 'assistant-a',
          chatId: 'synthetic-chat',
          projectCode: 'project-a',
          person: ownerPerson,
        },
        project: {
          projectCode: 'project-a',
          sourcePath: '/srv/a/source',
          publishRoot: '/srv/a/publish',
          guidelinesFile: 'guidelines.md',
          owners: [ownerPerson],
          readers: [readerPerson, noDmReaderPerson],
          groupReadable: true,
          groupReadableFiles: ['guidelines.md', 'public.md'],
        },
        team: {
          workspaceId: 'workspace-a',
          groupChatId: 'synthetic-group',
          audienceSource: 'ingress',
          audienceMaxAgeMs: 60000,
          provisionWaitMs: 1200,
          providerRequestLimit: 1,
          maxRateLimitRetries: 2,
          rateLimitRetryDelayMs: 20,
          leadRoute: route,
          seatRoutes: {
            archivist: route,
            drafter: route,
            'metric-checker': route,
            reviewer: route,
          },
          participantChats: [{ personKey: readerPersonKey, chatId: 'synthetic-reader-dm' }],
          participantRoomTls: {
            host: '127.0.0.1',
            port: 18443,
            certPath: '/srv/a/tls/room-server.crt',
            keyPath: '/srv/a/tls/room-server.key',
          },
        },
      },
    },
    {
      insert: [
        {
          id: 'stage2-turn',
          name: '/opt/qualification/stage2-turn.mjs',
          config: {
            provider: 'deepseek-official',
            readyFile: '/srv/a/state/model-ready',
            logFile: '/srv/a/state/stage2-llm.ndjson',
            holdingFile: '/srv/a/state/stage2.holding',
            releaseFile: '/srv/a/state/stage2.release',
            seatHoldFile: '/srv/a/state/stage2.seat-hold',
            seatHoldingFile: '/srv/a/state/stage2.seat-holding',
            seatReleaseFile: '/srv/a/state/stage2.seat-release',
          },
        },
      ],
    },
  ]))

  const ownerBinding = operatorBinding('synthetic-chat', 'synthetic-user', 'operator-feishu-a')
  const readerBinding = operatorBinding('synthetic-reader-dm', 'synthetic-reader', 'operator-feishu-a')
  const bindings = [ownerBinding, readerBinding]

  const ingressProfileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/ingress')
  await mkdir(join(temporary, 'ingress-profile'), { recursive: true })
  await writeFile(join(temporary, 'ingress-profile/package.json'), await readFile(join(ingressProfileDir, 'package.json')))
  await writeFile(join(temporary, 'ingress-profile/cordis.patch.yml'),
    (await readFile(join(ingressProfileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/ingress', '/srv/ingress'))

  await writeFile(join(temporary, 'ingress.patch.yml'), JSON.stringify([
    { id: 'im-ingress', disabled: true },
    {
      insert: [
        {
          id: 'stage2-ingress-qualification',
          name: '/opt/qualification/stage2-ingress-provider.mjs',
          config: {
            ingressId: 'installed-ingress',
            stateDirectory: '/srv/ingress/state',
            dispatchIntervalMs: 50,
            audienceRefreshIntervalMs: 60000,
            membersFile,
            dropSendPath: '/srv/ingress/drop-send',
            channel: {
              kind: 'feishu',
              appId: 'synthetic-app',
              appSecret: 'synthetic-only',
              projectGroup: {
                appId: 'synthetic-app',
                tenantId: 'synthetic-org',
                chatId: 'synthetic-group',
                botOpenId: 'synthetic-bot',
                operatorId: 'operator-feishu-a',
                targetTenantId: 'tenant-a',
                memberIdType: 'open_id',
              },
            },
            tenants: {
              'tenant-a': {
                socketPath: residentSocket,
                systemdSocketRoot: '/run/dsh-im',
                trustedUid: 0,
                trustedGid: 22001,
                workspaceId: 'workspace-a',
              },
            },
            operatorBindings: bindings,
          },
        },
      ],
    },
  ]))

  await writeFile(join(temporary, 'ingress.env'),
    `${systemdEnvironmentLine('FEISHU_APP_ID', 'stage2-ingress-secret')}\n`
    + `${systemdEnvironmentLine('FEISHU_APP_SECRET', 'stage2-ingress-secret')}\n`
    + `${systemdEnvironmentLine('DSH_IM_OPERATOR_BINDINGS', JSON.stringify(bindings))}\n`)

  await writeFile(join(temporary, 'setup.sh'), `#!/bin/bash
set -euo pipefail
groupadd --gid 22001 dsh-im-ingress
useradd --uid 22001 --gid dsh-im-ingress --create-home --shell /usr/sbin/nologin dsh-im-ingress
useradd --uid 22002 --create-home --shell /usr/sbin/nologin dsh-im-a
useradd --uid 22003 --create-home --shell /usr/sbin/nologin dsh-im-b
useradd --uid 22004 --create-home --shell /usr/sbin/nologin dsh-im-outsider
chmod -R a+rX /opt/dsh /opt/qualification
install -d -m 0755 /etc/dsh-im
ln -sfn /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh
install -m 0644 /opt/qualification/${socketUnit} /etc/systemd/system/${socketUnit}
install -m 0644 /opt/qualification/${unit} /etc/systemd/system/${unit}
install -m 0644 /opt/qualification/dsh-im-ingress.service /etc/systemd/system/dsh-im-ingress.service
install -m 0644 /opt/qualification/dsh-im.conf /etc/tmpfiles.d/dsh-im-real.conf
install -m 0644 /opt/qualification/stage2.patch.yml /etc/dsh-im/stage2.patch.yml
install -m 0644 /opt/qualification/ingress.patch.yml /etc/dsh-im/ingress.patch.yml
systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im-real.conf
umask 077
printf '%s\\n' 'DEEPSEEK_API_KEY=stage2-model-secret' > /etc/dsh-im/tenant-a-model.env
install -m 0600 /opt/qualification/ingress.env /etc/dsh-im/ingress.env
chown root:root /etc/dsh-im/tenant-a-model.env /etc/dsh-im/ingress.env
chmod 0600 /etc/dsh-im/tenant-a-model.env /etc/dsh-im/ingress.env
mkfifo ${ingressStdin}
: > ${ingressStdout}
chown dsh-im-ingress:dsh-im-ingress ${ingressStdin} ${ingressStdout}
install -d -o dsh-im-ingress -g dsh-im-ingress -m 0700 /srv/ingress/home/profiles/im-ingress /srv/ingress/state /srv/ingress/tmp
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/package.json /srv/ingress/home/profiles/im-ingress/package.json
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/cordis.patch.yml /srv/ingress/home/profiles/im-ingress/cordis.patch.yml
install -d -o dsh-im-a -g dsh-im-a -m 0700 /srv/a/home/profiles/tenant-a-stage2 /srv/a/home/storages /srv/a/tls /srv/a/sessions
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-stage2/package.json /srv/a/home/profiles/tenant-a-stage2/package.json
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-stage2/cordis.patch.yml /srv/a/home/profiles/tenant-a-stage2/cordis.patch.yml
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/assistants.json /srv/a/home/storages/assistants.json
install -m 0644 -o dsh-im-a -g dsh-im-a /opt/qualification/room-server.crt /srv/a/tls/room-server.crt
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/room-server.key /srv/a/tls/room-server.key
printf '%s\\n' 'guidelines v1' > /srv/a/source/guidelines.md
printf '%s\\n' 'public project data 2026' > /srv/a/source/public.md
printf '%s\\n' 'owner-only confidential note' > /srv/a/source/private-only.md
chown dsh-im-a:dsh-im-a /srv/a/source/guidelines.md /srv/a/source/public.md /srv/a/source/private-only.md
chmod 0644 /srv/a/source/guidelines.md /srv/a/source/public.md /srv/a/source/private-only.md
install -d -o dsh-im-outsider -g dsh-im-outsider -m 0700 /tmp/desktop-probe
install -m 0644 -o dsh-im-outsider -g dsh-im-outsider /opt/qualification/room-server.crt /tmp/desktop-probe/room-server.crt
systemctl daemon-reload
systemctl enable --now ${socketUnit}
`)

  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.stage2.run=stage2-deployment',
    '--network', 'none', '--privileged', '--cgroupns=private', '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  requireCondition(/^[a-f0-9]{64}$/.test(id), 'Docker did not return an owned container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await insideFor(60000, 'bash', '/opt/qualification/setup.sh')

  // Verify unmodified shipped Stage 2 profile parses cleanly via dsh --dump-config.
  const dumped = await asUser('dsh-im-a', {
    DSH_HOME: '/srv/a/home', HOME: '/srv/a/home', TMPDIR: '/srv/a/tmp', DSH_TELEMETRY_DISABLED: '1', PATH: '/usr/local/bin:/usr/bin:/bin',
  }, ['/usr/local/bin/dsh', '--profile', 'tenant-a-stage2', '--dump-config'], 120000)
  requireCondition(dumped.code === 0, `Unmodified tenant-a-stage2 --dump-config failed: ${dumped.stderr}`)
  requireCondition(dumped.stdout.includes('agent-team') && dumped.stdout.includes('tool-agent-team')
    && dumped.stdout.includes('enableMemoryInjection: false'),
  'Unmodified tenant-a-stage2 --dump-config is missing agent-team, tool-agent-team, or enableMemoryInjection: false')

  // Secret & process isolation checks.
  const tenantReadIngress = await asUser('dsh-im-a', {}, ['cat', '/etc/dsh-im/ingress.env'])
  requireCondition(tenantReadIngress.code !== 0, 'Tenant user must not read ingress.env')
  const ingressReadModel = await asUser('dsh-im-ingress', {}, ['cat', '/etc/dsh-im/tenant-a-model.env'])
  requireCondition(ingressReadModel.code !== 0, 'Ingress user must not read tenant-a-model.env')
  const outsiderReadState = await asUser('dsh-im-outsider', {}, ['ls', '/srv/a/state'])
  requireCondition(outsiderReadState.code !== 0, 'Outsider user must not read tenant state directory')

  // Start the Stage 2 resident tenant service and verify readiness before starting ingress.
  await inside('systemctl', 'start', unit)
  await waitFor(async () => (await inside('bash', '-c', `systemctl is-active ${unit} 2>/dev/null || true`)) === 'active', 60000, 'stage2 service active')
  await waitFor(async () => (await inside('bash', '-c', 'test -f /srv/a/state/model-ready && echo ready || true')) === 'ready', 45000, 'stage2 fixture model ready')

  // Boot ingress service.
  await setFeishuMembers(CLEAN_MULTIPAGE_MEMBERS)
  const ingress = new Stage2IngressProbe()
  await ingress.ready

  // 1. Owner DM im-op:refresh publishes snapshot v1.
  const refreshAck = await ingress.deliver({
    id: 'refresh-1', eventId: 'evt-refresh-1', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: 'im-op:refresh',
  })
  requireCondition(refreshAck.msg === 'admitted', `Refresh was not admitted: ${JSON.stringify(refreshAck)}`)
  const refreshReply = await ingress.expectSend(1, 'refresh v1 reply')
  requireCondition(refreshReply.chatId === 'synthetic-chat' && refreshReply.text.includes('v1'),
    `Unexpected refresh reply: ${JSON.stringify(refreshReply)}`)

  // 2. Group intake filtering negatives: casual chatter, @all, other bot, unregistered group -> all ignored!
  const beforeNegatives = (await inspect()).deliveries.length
  const neg1 = await ingress.deliver({
    id: 'neg-casual', eventId: 'evt-neg-1', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '大家中午吃什么',
  })
  const neg2 = await ingress.deliver({
    id: 'neg-all', eventId: 'evt-neg-2', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_all 通知一下', mentions: allMention,
  })
  const neg3 = await ingress.deliver({
    id: 'neg-other-bot', eventId: 'evt-neg-3', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 帮我查一下', mentions: otherBotMention,
  })
  const neg4 = await ingress.deliver({
    id: 'neg-unregistered', eventId: 'evt-neg-4', chatType: 'group', chatId: 'synthetic-other-group',
    senderId: 'synthetic-user', text: '@_user_1 帮我起草', mentions: botMention,
  })
  requireCondition([neg1, neg2, neg3, neg4].every(r => r.code === 0 && r.msg.toLowerCase().startsWith('ignored')),
    `Expected all 4 group negatives ignored: ${JSON.stringify([neg1, neg2, neg3, neg4])}`)
  requireCondition((await inspect()).deliveries.length === beforeNegatives && ingress.sentCount() === 1,
    'Ignored group messages created deliveries or sends')

  // 3. Authoritative Feishu membership fail-closed: incomplete pagination & outsider present -> refused!
  await setFeishuMembers(INCOMPLETE_MEMBERS)
  await ingress.deliver({
    id: 'fail-incomplete', eventId: 'evt-fail-incomplete', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 帮我看看这份申报材料还缺什么 tag:fail1', mentions: botMention,
  })
  await waitFor(async () => {
    const row = (await inspect()).deliveries.find(d => d.deliveryKey.includes('evt-fail-incomplete'))
    return row !== undefined && row.status === 'failed'
  }, 30000, 'incomplete membership fail closed')
  requireCondition(ingress.sentCount() === 1, 'Incomplete membership must not send')

  await setFeishuMembers(OUTSIDER_MEMBERS)
  await ingress.deliver({
    id: 'fail-outsider', eventId: 'evt-fail-outsider', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 帮我看看这份申报材料还缺什么 tag:fail2', mentions: botMention,
  })
  await waitFor(async () => {
    const row = (await inspect()).deliveries.find(d => d.deliveryKey.includes('evt-fail-outsider'))
    return row !== undefined && row.status === 'failed'
  }, 30000, 'outsider membership fail closed')
  requireCondition(ingress.sentCount() === 1, 'Outsider membership must not send')

  // 4. Valid cold-start group task with deliberate standby-seat busy deferral through installed ingress,
  //    4 real standing seats, zero pre-admission Lead turns/asks, zero ingress restarts, multi-page Feishu membership,
  //    429 retry, normal post-admission child settlement, and path/role bounds!
  await setFeishuMembers(CLEAN_MULTIPAGE_MEMBERS)
  const ingressPidBeforeCold = await inside('systemctl', 'show', '-p', 'MainPID', '--value', ingressUnit)
  const ingressRestartsBeforeCold = await inside('systemctl', 'show', '-p', 'NRestarts', '--value', ingressUnit)
  await inside('rm', '-f', '/srv/a/state/stage2.seat-holding', '/srv/a/state/stage2.seat-release')
  await inside('touch', '/srv/a/state/stage2.seat-hold')

  const g1Ack = await ingress.deliver({
    id: 'group-1', eventId: 'evt-group-1', messageId: 'om-group-1', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 simulate:429 simulate:team-work tag:group1 帮我看看这份申报材料还缺什么',
    mentions: botMention,
  })
  requireCondition(g1Ack.msg === 'admitted', `Group 1 not admitted: ${JSON.stringify(g1Ack)}`)
  await waitFor(async () => (await inside('bash', '-c', 'test -f /srv/a/state/stage2.seat-holding && echo yes || true')) === 'yes',
    30000, 'drafter initial standby turn holding')

  // Wait until installed ingress observes ERR_NOT_ADMITTED and defers cleanly without crashing or restarting!
  await waitFor(async () => {
    const journal = await inside('journalctl', '-u', ingressUnit, '--no-pager', '-n', '100')
    return journal.includes('IM ingress deferred dispatch:') && journal.includes('ERR_NOT_ADMITTED:')
  }, 15000, 'installed ingress deferred ERR_NOT_ADMITTED while standby seat held')

  // Allow at least one more retry tick while provisionStep === 'ready' and drafter is still held.
  await delay(1400)
  const duringHold = await inspect()
  const g1DuringHold = duringHold.teamTasks.find(t => t.deliveryKey.includes('evt-group-1'))
  const g1DeliveryDuringHold = duringHold.deliveries.find(d => d.deliveryKey.includes('evt-group-1'))
  requireCondition(g1DuringHold !== undefined && g1DuringHold.provisionStep === 'ready'
    && Object.keys(g1DuringHold.seatSessions).length === 4,
  `Cold-start task did not persist all 4 seats before busy deferral: ${JSON.stringify(g1DuringHold)}`)
  requireCondition(duringHold.receipts.filter(r => r.deliveryKey.includes('evt-group-1')).length === 0,
    `Pre-receipt busy deferral unexpectedly created a receipt: ${JSON.stringify(duringHold.receipts)}`)
  requireCondition(duringHold.llmEvents.filter(e => e.event === 'call' && e.sessionId === g1DuringHold.leadSessionId).length === 0,
    `Spurious pre-admission Lead turn ran while standby seats settled: ${JSON.stringify(duringHold.llmEvents)}`)
  requireCondition(ingress.sentCount() === 1, 'Busy deferral prematurely sent a reply')
  const ingressPidDuringHold = await inside('systemctl', 'show', '-p', 'MainPID', '--value', ingressUnit)
  const ingressRestartsDuringHold = await inside('systemctl', 'show', '-p', 'NRestarts', '--value', ingressUnit)
  requireCondition(ingressPidDuringHold === ingressPidBeforeCold && ingressRestartsDuringHold === ingressRestartsBeforeCold,
    `Installed ingress restarted during busy deferral: pid ${ingressPidBeforeCold}->${ingressPidDuringHold} restarts ${ingressRestartsBeforeCold}->${ingressRestartsDuringHold}`)

  // Release drafter standby hold -> same ingress process admits the exact same delivery/Lead/4 seats and sends once!
  await inside('touch', '/srv/a/state/stage2.seat-release')
  await inside('rm', '-f', '/srv/a/state/stage2.seat-hold')

  const g1Reply = await ingress.expectSend(2, 'group 1 reply')
  requireCondition(g1Reply.chatId === 'synthetic-group', `Group 1 replied to wrong chat: ${g1Reply.chatId}`)
  requireCondition(g1Reply.text.includes('STAGE2_OK') && g1Reply.text.includes('tag=group1') && g1Reply.text.includes('roster=document'),
    `Unexpected group 1 reply: ${g1Reply.text}`)
  requireCondition(g1Reply.text.includes('maxConcurrent=1'), `Provider concurrency bound exceeded: ${g1Reply.text}`)
  requireCondition(g1Reply.text.includes('public project data 2026'), `Lead did not read group-readable public.md: ${g1Reply.text}`)
  requireCondition(!g1Reply.text.includes('owner-only confidential note'), 'Confidential file leaked into group reply!')

  const afterG1 = await inspect()
  const g1Task = afterG1.teamTasks.find(t => t.deliveryKey.includes('evt-group-1'))
  const g1Delivery = afterG1.deliveries.find(d => d.deliveryKey.includes('evt-group-1'))
  const g1Receipts = afterG1.receipts.filter(r => r.deliveryKey.includes('evt-group-1'))
  requireCondition(g1Task !== undefined && g1Task.provisionStep === 'ready' && Object.keys(g1Task.seatSessions).length === 4,
    `Group 1 task missing 4 seats: ${JSON.stringify(g1Task)}`)
  requireCondition(g1Task.taskId === g1DuringHold.taskId && g1Task.leadSessionId === g1DuringHold.leadSessionId
    && JSON.stringify(g1Task.seatSessions) === JSON.stringify(g1DuringHold.seatSessions),
  `Deferred recovery changed task/Lead/seats: before=${JSON.stringify(g1DuringHold)} after=${JSON.stringify(g1Task)}`)
  requireCondition(g1Delivery !== undefined && g1DeliveryDuringHold !== undefined
    && g1Delivery.requestId === g1DeliveryDuringHold.requestId && g1Delivery.sessionId === g1Task.leadSessionId,
  `Deferred recovery changed request/session identity: before=${JSON.stringify(g1DeliveryDuringHold)} after=${JSON.stringify(g1Delivery)}`)
  requireCondition(g1Receipts.length === 1 && g1Receipts[0]?.sessionId === g1Task.leadSessionId
    && g1Receipts[0]?.requestId === g1Delivery.requestId && g1Receipts[0]?.status === 'completed',
  `Expected exactly one completed receipt matching deferred delivery: ${JSON.stringify(g1Receipts)}`)
  const ingressPidAfterG1 = await inside('systemctl', 'show', '-p', 'MainPID', '--value', ingressUnit)
  const ingressRestartsAfterG1 = await inside('systemctl', 'show', '-p', 'NRestarts', '--value', ingressUnit)
  requireCondition(ingressPidAfterG1 === ingressPidBeforeCold && ingressRestartsAfterG1 === ingressRestartsBeforeCold,
    `Installed ingress restarted after recovery: pid ${ingressPidBeforeCold}->${ingressPidAfterG1} restarts ${ingressRestartsBeforeCold}->${ingressRestartsAfterG1}`)
  const g1LeadLog = afterG1.leadSessions?.[g1Task.leadSessionId]
  requireCondition(g1LeadLog !== undefined && g1LeadLog.userMessages.length >= 2,
    `Expected Lead session log with real user turn and post-admission child settlement: ${JSON.stringify(g1LeadLog)}`)
  requireCondition(g1LeadLog.userMessages[0]?.sourceKind === 'user'
    && g1LeadLog.userMessages[0]?.text.includes('帮我看看这份申报材料还缺什么'),
  `Lead Turn 1 was not the real user prompt: ${JSON.stringify(g1LeadLog.userMessages[0])}`)
  requireCondition(!g1LeadLog.toolStarts.includes('ask_user_question'),
    `Unexpected ask_user_question tool call on cold-start Lead: ${JSON.stringify(g1LeadLog.toolStarts)}`)
  requireCondition(g1LeadLog.userMessages.slice(1).some(m => m.sourceKind === 'subagent-settled'),
    `Post-admission child settlement notice was missing from Lead log: ${JSON.stringify(g1LeadLog.userMessages)}`)
  requireCondition(afterG1.llmEvents.filter(e => e.event === 'rate_limit_emitted').length === 2,
    'Expected 2 real dsh-llm RATE_LIMIT retries before success')
  const seatCall = afterG1.llmEvents.find(e => e.role === 'seat' && e.phase === 'seat-work')
  requireCondition(seatCall !== undefined, 'Child seat did not run during team-work')
  requireCondition(Array.isArray(seatCall.tools) && !seatCall.tools.includes('ask_user_question') && !seatCall.tools.includes('bash'),
    `Child seat exposed forbidden tools: ${JSON.stringify(seatCall.tools)}`)

  // Duplicate event replay of group-1 must be idempotent (zero extra sends).
  await ingress.deliver({
    id: 'group-1-dup', eventId: 'evt-group-1', messageId: 'om-group-1', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 simulate:429 simulate:team-work tag:group1 帮我看看这份申报材料还缺什么',
    mentions: botMention,
  })
  await delay(300)
  requireCondition(ingress.sentCount() === 2, 'Duplicate group ingress triggered a second send')

  // 5. Follow-up on SAME group task (quotes g1Reply.messageId) -> same taskId, same Lead, same 4 seats!
  await ingress.deliver({
    id: 'group-1-follow', eventId: 'evt-group-1-follow', messageId: 'om-group-1-follow', chatType: 'group',
    chatId: 'synthetic-group', senderId: 'synthetic-user', parentId: g1Reply.messageId,
    text: '@_user_1 tag:follow1 请补充风险说明', mentions: botMention,
  })
  const followReply = await ingress.expectSend(3, 'group 1 follow-up reply')
  requireCondition(followReply.chatId === 'synthetic-group' && followReply.text.includes('tag=follow1'),
    `Unexpected follow-up reply: ${JSON.stringify(followReply)}`)
  const afterFollow = await inspect()
  const g1AfterFollow = afterFollow.teamTasks.find(t => t.taskId === g1Task.taskId)
  requireCondition(g1AfterFollow !== undefined && g1AfterFollow.leadSessionId === g1Task.leadSessionId
    && JSON.stringify(g1AfterFollow.seatSessions) === JSON.stringify(g1Task.seatSessions)
    && afterFollow.teamTasks.length === 1,
  `Follow-up did not reuse exact same task/Lead/seats: ${JSON.stringify(afterFollow.teamTasks)}`)

  // 6. Sensitive group follow-up WITHOUT DM binding -> withheld, zero private recall leak!
  await setFeishuMembers({
    pages: [{
      has_more: false, member_total: 3,
      items: [
        { member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' },
        { member_id_type: 'open_id', member_id: 'synthetic-reader', tenant_key: 'synthetic-org' },
        { member_id_type: 'open_id', member_id: 'synthetic-nodm', tenant_key: 'synthetic-org' },
      ],
    }],
  })
  await ingress.deliver({
    id: 'nodm-sensitive', eventId: 'evt-nodm-sensitive', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-nodm', text: '@_user_1 还记得上次说的截止日期吗', mentions: botMention,
  })
  const withholdReply = await ingress.expectSend(4, 'sensitive group withhold without DM binding')
  requireCondition(withholdReply.chatId === 'synthetic-group' && !withholdReply.text.includes('owner-only'),
    `Unexpected sensitive withhold reply: ${JSON.stringify(withholdReply)}`)
  await setFeishuMembers(CLEAN_MULTIPAGE_MEMBERS)

  // 7. Private invocation of the same standing roster (文书组) -> private DM only, ZERO group sends!
  await ingress.deliver({
    id: 'private-roster', eventId: 'evt-private-roster', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: '文书组 帮我看看清单 tag:priv1',
  })
  const privReply = await ingress.expectSend(5, 'private roster DM reply')
  requireCondition(privReply.chatId === 'synthetic-chat' && privReply.text.includes('tag=priv1') && privReply.text.includes('roster=document'),
    `Private roster leaked or failed: ${JSON.stringify(privReply)}`)

  // 8. One running team task + explicit durable queue + fresh Lead/seats on task 2!
  await inside('rm', '-f', '/srv/a/state/stage2.holding', '/srv/a/state/stage2.release')
  await ingress.deliver({
    id: 'queue-a', eventId: 'evt-queue-a', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 hold-team tag:queueA 帮我看看月报甲还缺什么', mentions: botMention,
  })
  await waitFor(async () => (await inside('bash', '-c', 'test -f /srv/a/state/stage2.holding && echo yes || true')) === 'yes',
    45000, 'queue-a holding active slot')

  await ingress.deliver({
    id: 'queue-b', eventId: 'evt-queue-b', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 tag:queueB 帮我看看结项乙还缺什么', mentions: botMention,
  })
  await waitFor(async () => {
    const snap = await inspect()
    const a = snap.teamTasks.find(t => t.deliveryKey.includes('evt-queue-a'))
    const b = snap.teamTasks.find(t => t.deliveryKey.includes('evt-queue-b'))
    return a?.queue === 'running' && b?.queue === 'queued'
  }, 30000, 'queue-b explicitly queued behind queue-a')

  // Release queue-a -> both queue-a and queued successor queue-b finish with distinct fresh Lead/seats!
  await inside('touch', '/srv/a/state/stage2.release')
  const qAReply = await ingress.expectSend(6, 'queue-a reply')
  const qBReply = await ingress.expectSend(7, 'queue-b promoted successor reply')
  requireCondition(qAReply.chatId === 'synthetic-group' && qAReply.text.includes('tag=queueA'), `Unexpected queue-a reply: ${qAReply.text}`)
  requireCondition(qBReply.chatId === 'synthetic-group' && qBReply.text.includes('tag=queueB'), `Unexpected queue-b reply: ${qBReply.text}`)
  const afterQueue = await inspect()
  const taskA = afterQueue.teamTasks.find(t => t.deliveryKey.includes('evt-queue-a'))
  const taskB = afterQueue.teamTasks.find(t => t.deliveryKey.includes('evt-queue-b'))
  requireCondition(taskA !== undefined && taskB !== undefined && taskA.taskId !== taskB.taskId
    && taskA.leadSessionId !== taskB.leadSessionId
    && Object.values(taskA.seatSessions).every(sid => !Object.values(taskB.seatSessions).includes(sid)),
  'Queued successor did not get fresh Lead and seat sessions')

  // 9. Delivery-time recheck withholds send when outsider joins mid-turn!
  await inside('rm', '-f', '/srv/a/state/stage2.holding', '/srv/a/state/stage2.release')
  await ingress.deliver({
    id: 'withhold-c', eventId: 'evt-withhold-c', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1 hold-team tag:withholdC 帮我看看预算申报清单', mentions: botMention,
  })
  await waitFor(async () => (await inside('bash', '-c', 'test -f /srv/a/state/stage2.holding && echo yes || true')) === 'yes',
    45000, 'withhold-c holding active slot')
  // Outsider joins group BEFORE delivery!
  await setFeishuMembers(OUTSIDER_MEMBERS)
  await inside('touch', '/srv/a/state/stage2.release')
  await waitFor(async () => {
    const snap = await inspect()
    const c = snap.teamTasks.find(t => t.deliveryKey.includes('evt-withhold-c'))
    return c?.sendStatus === 'suppressed'
  }, 45000, 'withhold-c send suppressed by outsider')
  requireCondition(ingress.sentCount() === 7, 'Suppressed task C must not send to group')
  // Restore clean membership and sync to runtime.
  await setFeishuMembers(CLEAN_MULTIPAGE_MEMBERS)
  await ingress.syncAudience('sync-clean-1')

  // 10. Authenticated TLS 1.3 Participant Room end-to-end as non-tenant user dsh-im-outsider!
  const probeState = '/tmp/desktop-probe/room.json'
  const probeCaCert = '/tmp/desktop-probe/room-server.crt'
  const beginRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'begin', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(beginRes.code === 0, `Participant room TLS begin failed: ${beginRes.stderr} ${beginRes.stdout}`)
  const began = z.object({ ok: z.literal(true), connectionId: z.string(), code: z.string() }).parse(JSON.parse(beginRes.stdout.trim()))

  // Confirm pairing via non-owner reader's bound private DM!
  await ingress.deliver({
    id: 'reader-pair', eventId: 'evt-reader-pair', chatType: 'p2p', chatId: 'synthetic-reader-dm',
    senderId: 'synthetic-reader', text: `im-op:room ${began.code}`,
  })
  const pairReply = await ingress.expectSend(8, 'reader DM pairing confirmation reply')
  requireCondition(pairReply.chatId === 'synthetic-reader-dm', `Pairing confirmation sent to wrong chat: ${pairReply.chatId}`)

  const verifyRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'verify', probeState, roomEndpoint, probeCaCert, certSha256, '3',
  ])
  requireCondition(verifyRes.code === 0, `Participant room TLS verify failed: ${verifyRes.stderr} ${verifyRes.stdout}`)
  const verifiedRoom = z.object({
    ok: z.literal(true),
    taskCount: z.number().int().min(3),
    titles: z.array(z.string()),
    selectedTaskId: z.string(),
    teamBoardCount: z.number().int().min(1),
    teamInteractionCount: z.number().int().min(1),
    resultsByTask: z.record(z.string(), z.string().nullable()),
  }).parse(JSON.parse(verifyRes.stdout.trim()))
  requireCondition(verifiedRoom.titles.every(title => !title.includes('@_user_1')),
    `Participant Room exposed raw Feishu mention placeholder in title: ${JSON.stringify(verifiedRoom.titles)}`)
  // Verify room result matches delivered Feishu group reply AND suppressed task C result is hidden (null)!
  const taskC = (await inspect()).teamTasks.find(t => t.deliveryKey.includes('evt-withhold-c'))
  requireCondition(taskC !== undefined && verifiedRoom.resultsByTask[taskC.taskId] === null,
    'Suppressed task C resultText must stay null in Participant Room')
  requireCondition(verifiedRoom.resultsByTask[taskA.taskId]?.includes('tag=queueA') === true,
    'Participant Room resultText did not match delivered group reply')

  // Simulate Desktop close & reopen (fresh process reading persisted connection + selectedTaskId).
  const reopenRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'reopen', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(reopenRes.code === 0, `Participant room reopen failed: ${reopenRes.stderr} ${reopenRes.stdout}`)

  // 11. Systemd restart recovery: pairing & selected task persist across dsh-im-a-stage2.service restart!
  await insideFor(60000, 'systemctl', 'restart', unit)
  await waitFor(async () => (await inside('systemctl', 'is-active', unit)) === 'active', 30000, 'stage2 service active after restart')
  await ingress.syncAudience('sync-after-restart')
  const postRestartReopen = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'reopen', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(postRestartReopen.code === 0, `Post-restart participant room reopen failed: ${postRestartReopen.stderr} ${postRestartReopen.stdout}`)

  // 11b. Anchored group command after stripping verified @_user_1 placeholder (`@_user_1，状态`) routes to host status (no new team task).
  const taskCountBeforeStatus = (await inspect()).teamTasks.length
  const statusAck = await ingress.deliver({
    id: 'group-status-cmd', eventId: 'evt-group-status-cmd', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-user', text: '@_user_1，状态', mentions: botMention,
  })
  requireCondition(statusAck.msg === 'admitted', `Group status command was not admitted: ${JSON.stringify(statusAck)}`)
  const statusReply = await ingress.expectSend(9, 'group @_user_1 status reply')
  requireCondition(statusReply.chatId === 'synthetic-group' && !statusReply.text.includes('STAGE2_OK'),
    `Group @_user_1 状态 did not route to host status: ${JSON.stringify(statusReply)}`)
  requireCondition((await inspect()).teamTasks.length === taskCountBeforeStatus,
    'Group @_user_1 状态 unexpectedly created a new team task')

  // 12. Live revocation via outsider joining group -> Participant Room immediately denies subsequent reads!
  await setFeishuMembers(OUTSIDER_MEMBERS)
  await ingress.syncAudience('sync-outsider-revoke')
  const revokedRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'expect-revoked', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(revokedRes.code === 0, `Participant room revocation check failed: ${revokedRes.stderr} ${revokedRes.stdout}`)

  const finalSnap = await inspect()
  const llmCalls = finalSnap.llmEvents.filter(e => e.event === 'call')
  const spuriousLeadCalls = llmCalls.filter(e => e.phase === 'lead-spurious-settlement')
  requireCondition(spuriousLeadCalls.length === 0,
    `Observed spurious pre-admission Lead settlement calls: ${JSON.stringify(spuriousLeadCalls)}`)
  const leadOrPrivateCalls = llmCalls.filter(e => e.role === 'lead-or-private')
  requireCondition(leadOrPrivateCalls.length > 0 && leadOrPrivateCalls.every(e => e.hasAssistantRole === true),
    `Expected assistant-a role injection on Lead/private turns: ${JSON.stringify(leadOrPrivateCalls)}`)
  requireCondition(llmCalls.length > 0 && llmCalls.every(e => e.hasMemoryCanary === false),
    `Profile memory canary leaked into an LLM prompt: ${JSON.stringify(llmCalls.filter(e => e.hasMemoryCanary !== false))}`)
  console.log(JSON.stringify({
    result: 'passed',
    scope: 'Keyless installed Linux/systemd Stage 2 qualification (does not substitute for live Feishu credentials/group acceptance)',
    artifact,
    checks: {
      dumpConfig: 'passed',
      secretIsolation: 'passed',
      profileMemoryIsolationCanary: 'passed',
      verifiedMentionStrippingAndAnchoredStatus: 'passed',
      groupMentionNegatives: 'passed',
      feishuMembershipFailClosed: 'passed',
      coldStartZeroPreAdmissionLeadTurn: 'passed',
      coldStartBusyDeferralZeroIngressRestart: 'passed',
      postAdmissionChildSettlementPreserved: 'passed',
      standingTeamDocumentRoster: 'passed',
      providerConcurrencyLimit1: 'passed',
      real429RateLimitRetry: 'passed',
      leadAndSeatToolCeilings: 'passed',
      duplicateIngressIdempotent: 'passed',
      groupFollowUpReusesLeadAndSeats: 'passed',
      sensitiveNoDmWithhold: 'passed',
      privateRosterOffGroup: 'passed',
      durableQueueAndFreshSuccessor: 'passed',
      deliveryTimeOutsiderWithhold: 'passed',
      tls13PinnedParticipantRoom: verifiedRoom,
      desktopCloseReopenPersistence: 'passed',
      systemdRestartPersistence: 'passed',
      liveRevocationClearedRoom: 'passed',
    },
    counts: {
      sentReplies: ingress.sentCount(),
      teamTasks: finalSnap.teamTasks.length,
      deliveries: finalSnap.deliveries.length,
      receipts: finalSnap.receipts.length,
      llmEvents: finalSnap.llmEvents.length,
    },
  }, null, 2))
} catch (error) {
  originalFailure = error
  if (container) {
    try {
      const tenantJournal = await inside('journalctl', '-u', unit, '--no-pager', '-n', '60')
      const ingressJournal = await inside('journalctl', '-u', ingressUnit, '--no-pager', '-n', '40')
      const stateDump = await inside('node', '/opt/qualification/stage2-inspect.mjs')
      const parsedDump = JSON.parse(stateDump) as {
        deliveries: unknown[]
        receipts: unknown[]
        teamTasks: unknown[]
        llmEvents: unknown[]
        latestSession: unknown
      }
      console.error(
        '--- tenant journal tail ---\n' + tenantJournal
        + '\n--- ingress journal tail ---\n' + ingressJournal
        + '\n--- deliveries ---\n' + JSON.stringify(parsedDump.deliveries, null, 2)
        + '\n--- receipts ---\n' + JSON.stringify(parsedDump.receipts, null, 2)
        + '\n--- teamTasks ---\n' + JSON.stringify(parsedDump.teamTasks, null, 2)
        + '\n--- latestSession ---\n' + JSON.stringify(parsedDump.latestSession, null, 2)
        + '\n--- llmEvents tail ---\n' + JSON.stringify(parsedDump.llmEvents.slice(-10), null, 2),
      )
    } catch (_journalError) {
      // Best-effort diagnostics before teardown.
    }
  }
} finally {
  const failures: unknown[] = []
  if (originalFailure !== undefined) failures.push(originalFailure)
  for (const client of clients) {
    try { await client.close() } catch (error) { failures.push(error) }
  }
  if (container) {
    try { await docker(['rm', '-f', container]) } catch (error) { failures.push(error) }
  }
  try { await rm(temporary, { recursive: true, force: true }) } catch (error) { failures.push(error) }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Stage 2 qualification failed with cleanup errors')
}
