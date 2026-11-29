/**
 * Qualify Stage 3 opt-in multi-person DM isolation, child-seat confinement, Card 2.0 manager-approved
 * widened text publication, uncertainty/restart recovery, and per-participant revocation under Linux systemd.
 */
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
const temporary = await mkdtemp(join(tmpdir(), 'dsh-linux-stage3-'))
const name = `dsh-stage3-${randomUUID().slice(0, 8)}`
const unit = 'dsh-im-a-stage3.service'
const socketUnit = 'dsh-im-a-stage3.socket'
const residentSocket = '/run/dsh-im/a/rpc.sock'
const ingressUnit = 'dsh-im-ingress.service'
const ingressStdin = '/run/dsh-im/ingress.stdin'
const ingressStdout = '/run/dsh-im/ingress.stdout'
const membersFile = '/srv/ingress/tmp/feishu-members.json'
const faultFile = '/srv/ingress/tmp/feishu-fault.json'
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
    cardResult: z.unknown().optional(),
    sent: z.number(),
    memberLookups: z.number().optional(),
  }).strict(),
  z.object({
    type: z.literal('sent'),
    count: z.number().int().positive(),
    chatId: z.string(),
    msgType: z.enum(['text', 'interactive']),
    text: z.string().nullable(),
    card: z.record(z.string(), z.unknown()).nullable(),
    uuid: z.string().nullable(),
    messageId: z.string(),
    memberLookups: z.number().optional(),
    ts: z.number(),
  }).strict(),
  z.object({
    type: z.literal('fault'),
    mode: z.enum(['http429', 'drop']),
    chatId: z.string(),
    msgType: z.enum(['text', 'interactive']),
    uuid: z.string().nullable(),
    ts: z.number(),
  }).strict(),
])
type ProbeRow = z.infer<typeof probeSchema>
type SentRow = Extract<ProbeRow, { type: 'sent' }>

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
  publications: z.array(z.object({
    publicationId: z.string(),
    status: z.string(),
    sourceTaskId: z.string(),
    destinationChatId: z.string(),
    approvalPromptStatus: z.string(),
    approvalPromptMessageId: z.string().nullable(),
    approvalPromptIdempotencyKey: z.string().nullable(),
    deliveryIdempotencyKey: z.string().nullable(),
    deliveryMessageId: z.string().nullable(),
    denialCode: z.string().nullable(),
    sendAttempts: z.number(),
    createdAt: z.number(),
    approvedAt: z.number().nullable(),
    sentAt: z.number().nullable(),
    summaryText: z.string(),
    summarySha256: z.string(),
  })),
  grants: z.array(z.record(z.string(), z.unknown())),
  llmEvents: z.array(z.record(z.string(), z.unknown())),
})
type Stage3Inspection = z.infer<typeof inspectionSchema>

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
    await delay(200)
  }
  throw new Error(`Stage 3 deployment condition did not become true (${label}): ${last}`)
}
function systemdEnvironmentLine(key: string, value: string): string {
  return `${key}=${value.replaceAll('\\', '\\\\')}`
}

async function writeContainerJson(path: string, spec: unknown): Promise<void> {
  const encoded = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')
  await inside('bash', '-c', `printf '%s' '${encoded}' | base64 -d > ${path} && chown dsh-im-ingress:dsh-im-ingress ${path} && chmod 0644 ${path}`)
}
async function clearFault(): Promise<void> {
  await inside('rm', '-f', faultFile)
}

const THREE_PERSON_MEMBERS = {
  pages: [
    {
      has_more: true,
      page_token: 'p1',
      member_total: 3,
      items: [
        { member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' },
        { member_id_type: 'open_id', member_id: 'synthetic-collab', tenant_key: 'synthetic-org' },
      ],
    },
    {
      has_more: false,
      member_total: 3,
      items: [
        { member_id_type: 'open_id', member_id: 'synthetic-reader', tenant_key: 'synthetic-org' },
      ],
    },
  ],
}

const OUTSIDER_MEMBERS = {
  pages: [
    {
      has_more: false,
      member_total: 4,
      items: [
        { member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' },
        { member_id_type: 'open_id', member_id: 'synthetic-collab', tenant_key: 'synthetic-org' },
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
      member_total: 3,
      items: [{ member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' }],
    },
  ],
}

function findCardActionValues(node: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = []
  if (Array.isArray(node)) {
    for (const item of node) found.push(...findCardActionValues(item))
    return found
  }
  if (typeof node === 'object' && node !== null) {
    const record = node as Record<string, unknown>
    if (record.tag === 'button' && Array.isArray(record.behaviors)) {
      for (const b of record.behaviors) {
        if (typeof b === 'object' && b !== null && (b as Record<string, unknown>).type === 'callback') {
          const val = (b as Record<string, unknown>).value
          if (typeof val === 'object' && val !== null) found.push(val as Record<string, unknown>)
        }
      }
    }
    for (const value of Object.values(record)) found.push(...findCardActionValues(value))
  }
  return found
}

class Stage3IngressProbe {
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

  async waitFor(predicate: (row: ProbeRow) => boolean, label: string, timeoutMs = 40000): Promise<ProbeRow> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const row = this.rows.find(predicate)
      if (row) return row
      this.assertRunning()
      await delay(50)
    }
    throw new Error(`Stage 3 ingress deadline exceeded (${label}): ${this.stderr.slice(-4000)}`)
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

  async dispatchCard(command: {
    readonly id: string
    readonly eventId: string
    readonly operatorOpenId: string
    readonly chatId: string
    readonly openMessageId: string
    readonly actionValue: Record<string, unknown>
  }): Promise<{ readonly cardResult: unknown; readonly sent: number }> {
    await this.ready
    this.assertRunning()
    this.writer?.stdin.write(`${JSON.stringify({ type: 'card', ...command })}\n`)
    const row = await this.waitFor(candidate => candidate.type === 'ack' && candidate.id === command.id, command.id)
    if (row.type !== 'ack') throw new Error(`Expected card ack for ${command.id}`)
    return { cardResult: row.cardResult, sent: row.sent }
  }

  async syncAudience(id: string): Promise<void> {
    await this.ready
    this.assertRunning()
    this.writer?.stdin.write(`${JSON.stringify({ type: 'sync-audience', id })}\n`)
    const row = await this.waitFor(candidate => candidate.type === 'ack' && candidate.id === id, id)
    if (row.type !== 'ack' || row.result.code !== 0) throw new Error(`Audience sync failed: ${JSON.stringify(row)}`)
  }

  sentRows(): SentRow[] {
    return this.rows.filter((row): row is SentRow => row.type === 'sent')
  }

  async waitForSent(predicate: (row: SentRow) => boolean, afterIndex: number, label: string, timeoutMs = 40000): Promise<SentRow> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const match = this.sentRows().slice(afterIndex).find(predicate)
      if (match) return match
      this.assertRunning()
      await delay(50)
    }
    throw new Error(`Stage 3 sent deadline exceeded (${label}): ${this.stderr.slice(-4000)}`)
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

async function inspect(): Promise<Stage3Inspection> {
  return inspectionSchema.parse(JSON.parse(await inside('node', '/opt/qualification/stage3-inspect.mjs')))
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

try {
  const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
  requireCondition(z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host.startsWith('unix://'),
    'Stage 3 qualification requires a local Docker endpoint')
  const inspectedOs = await docker(['image', 'inspect', image, '--format', '{{.Os}}'])
  requireCondition(inspectedOs === 'linux', `Qualification image ${image} is ${inspectedOs}`)

  for (const file of ['stage3-ingress-provider.mjs', 'stage3-turn.mjs', 'stage2-room-probe.mjs', 'stage3-inspect.mjs', 's4-follow.mjs']) {
    await copyFile(join(here, file), join(temporary, file))
  }

  const certPath = join(temporary, 'room-server.crt')
  const keyPath = join(temporary, 'room-server.key')
  await execute('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  const certPem = await readFile(certPath, 'utf8')
  const certSha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')

  const assetRoot = join(repo, 'packages/experimental/im-feishu/examples/systemd/system')
  await writeFile(join(temporary, socketUnit), await readFile(join(assetRoot, socketUnit)))
  const shippedTenantUnit = await readFile(join(assetRoot, unit), 'utf8')
  requireCondition(shippedTenantUnit.includes('ExecStart=/usr/local/bin/dsh --profile tenant-a-stage3'),
    'Stage 3 systemd unit is missing /usr/local/bin/dsh --profile tenant-a-stage3')
  const stage3Exec = 'ExecStart=/usr/local/bin/dsh --profile tenant-a-stage3 --patch /etc/dsh-im/stage3.patch.yml'
  const rewrittenTenantUnit = shippedTenantUnit
    .replaceAll('/var/lib/dsh-im/a', '/srv/a')
    .replace('ExecStart=/usr/local/bin/dsh --profile tenant-a-stage3', stage3Exec)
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

  const stage3ProfileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/tenant-a-stage3')
  await mkdir(join(temporary, 'tenant-a-stage3'), { recursive: true })
  await writeFile(join(temporary, 'tenant-a-stage3/package.json'), await readFile(join(stage3ProfileDir, 'package.json')))
  const baseStage3Patch = (await readFile(join(stage3ProfileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/a', '/srv/a')
  await writeFile(join(temporary, 'tenant-a-stage3/cordis.patch.yml'), baseStage3Patch)
  const baseAssistants = JSON.parse(await readFile(join(stage3ProfileDir, 'assistants.example.json'), 'utf8')) as {
    unit: { name: string; version: number }
    global: null
    tables: Record<string, Record<string, unknown>>
  }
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

  const ownerPerson = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-user',
  }
  const collabPerson = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-collab',
  }
  const readerPerson = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-reader',
  }
  const ownerPersonKey = JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'open_id', 'synthetic-user'])
  const collabPersonKey = JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'open_id', 'synthetic-collab'])
  const readerPersonKey = JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'open_id', 'synthetic-reader'])
  const route = { provider: 'deepseek-official', model: 'deepseek-flash' }

  await writeFile(join(temporary, 'stage3.patch.yml'), JSON.stringify([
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
          readers: [collabPerson, readerPerson],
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
          participantChats: [
            { personKey: collabPersonKey, chatId: 'synthetic-collab-dm' },
            { personKey: readerPersonKey, chatId: 'synthetic-reader-dm' },
          ],
          participantRoomTls: {
            host: '127.0.0.1',
            port: 18443,
            certPath: '/srv/a/tls/room-server.crt',
            keyPath: '/srv/a/tls/room-server.key',
          },
        },
        publication: {
          ownBotSenderId: 'synthetic-bot',
          audienceMaxAgeMs: 60000,
          maxRecords: 64,
          maxPendingApprovals: 16,
          approvalTtlMs: 300000,
          maxSummaryBytes: 8192,
          maxSendAttempts: 3,
          maxAuditEntries: 32,
          locale: 'zh',
          maxCardBytes: 20000,
          maxElementTextChars: 8000,
          managers: [
            {
              personId: 'person-manager-a',
              ...ownerPerson,
              displayName: 'Manager A',
            },
          ],
          managerDmChats: [{ personKey: ownerPersonKey, chatId: 'synthetic-chat' }],
          destinations: [
            {
              chatId: 'synthetic-wider-group',
              chatKind: 'group',
              label: 'Wider Pilot Group',
              sourceReadable: true,
            },
          ],
        },
      },
    },
    {
      insert: [
        {
          id: 'stage3-turn',
          name: '/opt/qualification/stage3-turn.mjs',
          config: {
            provider: 'deepseek-official',
            readyFile: '/srv/a/state/model-ready',
            logFile: '/srv/a/state/stage3-llm.ndjson',
          },
        },
      ],
    },
  ]))

  const ownerBinding = operatorBinding('synthetic-chat', 'synthetic-user', 'operator-feishu-a')
  const collabBinding = operatorBinding('synthetic-collab-dm', 'synthetic-collab', 'operator-feishu-a')
  const readerBinding = operatorBinding('synthetic-reader-dm', 'synthetic-reader', 'operator-feishu-a')
  const bindings = [ownerBinding, collabBinding, readerBinding]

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
          id: 'stage3-ingress-qualification',
          name: '/opt/qualification/stage3-ingress-provider.mjs',
          config: {
            ingressId: 'installed-ingress',
            stateDirectory: '/srv/ingress/state',
            dispatchIntervalMs: 50,
            audienceRefreshIntervalMs: 60000,
            membersFile,
            faultFile,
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
            publication: {
              targetTenantId: 'tenant-a',
              expectedAppId: 'synthetic-app',
              expectedTenantId: 'synthetic-org',
              memberIdType: 'open_id',
              locale: 'zh',
              maxPendingCallbacks: 32,
              maxPromptsPerPoll: 8,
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
    `${systemdEnvironmentLine('FEISHU_APP_ID', 'stage3-ingress-secret')}\n`
    + `${systemdEnvironmentLine('FEISHU_APP_SECRET', 'stage3-ingress-secret')}\n`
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
install -m 0644 /opt/qualification/stage3.patch.yml /etc/dsh-im/stage3.patch.yml
install -m 0644 /opt/qualification/ingress.patch.yml /etc/dsh-im/ingress.patch.yml
systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im-real.conf
umask 077
printf '%s\\n' 'DEEPSEEK_API_KEY=stage3-model-secret' > /etc/dsh-im/tenant-a-model.env
install -m 0600 /opt/qualification/ingress.env /etc/dsh-im/ingress.env
chown root:root /etc/dsh-im/tenant-a-model.env /etc/dsh-im/ingress.env
chmod 0600 /etc/dsh-im/tenant-a-model.env /etc/dsh-im/ingress.env
mkfifo ${ingressStdin}
: > ${ingressStdout}
chown dsh-im-ingress:dsh-im-ingress ${ingressStdin} ${ingressStdout}
install -d -o dsh-im-ingress -g dsh-im-ingress -m 0700 /srv/ingress/home/profiles/im-ingress /srv/ingress/state /srv/ingress/tmp
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/package.json /srv/ingress/home/profiles/im-ingress/package.json
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/cordis.patch.yml /srv/ingress/home/profiles/im-ingress/cordis.patch.yml
install -d -o dsh-im-a -g dsh-im-a -m 0700 /srv/a/home/profiles/tenant-a-stage3 /srv/a/home/storages /srv/a/tls /srv/a/sessions
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-stage3/package.json /srv/a/home/profiles/tenant-a-stage3/package.json
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/tenant-a-stage3/cordis.patch.yml /srv/a/home/profiles/tenant-a-stage3/cordis.patch.yml
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/assistants.json /srv/a/home/storages/assistants.json
install -m 0644 -o dsh-im-a -g dsh-im-a /opt/qualification/room-server.crt /srv/a/tls/room-server.crt
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/room-server.key /srv/a/tls/room-server.key
printf '%s\\n' 'DM_SECRET_FILE_PROBE_DO_NOT_READ' > /srv/a/state/dm-canary-probe.txt
chown dsh-im-a:dsh-im-a /srv/a/state/dm-canary-probe.txt
chmod 0600 /srv/a/state/dm-canary-probe.txt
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

  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.stage3.run=stage3-deployment',
    '--network', 'none', '--privileged', '--cgroupns=private', '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  requireCondition(/^[a-f0-9]{64}$/.test(id), 'Docker did not return an owned container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await insideFor(60000, 'bash', '/opt/qualification/setup.sh')

  // 0. Shipped tenant-a-stage3 --dump-config + process/secret isolation
  const dumped = await asUser('dsh-im-a', {
    DSH_HOME: '/srv/a/home', HOME: '/srv/a/home', TMPDIR: '/srv/a/tmp', DSH_TELEMETRY_DISABLED: '1', PATH: '/usr/local/bin:/usr/bin:/bin',
  }, ['/usr/local/bin/dsh', '--profile', 'tenant-a-stage3', '--dump-config'], 120000)
  requireCondition(dumped.code === 0, `Unmodified tenant-a-stage3 --dump-config failed: ${dumped.stderr}`)
  requireCondition(
    dumped.stdout.includes('agent-team') && dumped.stdout.includes('publication')
      && dumped.stdout.includes('enableMemoryInjection: false') && !dumped.stdout.includes('interactions:'),
    'Unmodified tenant-a-stage3 --dump-config missing publication/agent-team/enableMemoryInjection: false or unexpectedly enabled interactions',
  )

  requireCondition((await asUser('dsh-im-a', {}, ['cat', '/etc/dsh-im/ingress.env'])).code !== 0, 'Tenant must not read ingress.env')
  requireCondition((await asUser('dsh-im-ingress', {}, ['cat', '/etc/dsh-im/tenant-a-model.env'])).code !== 0, 'Ingress must not read model env')
  requireCondition((await asUser('dsh-im-outsider', {}, ['ls', '/srv/a/state'])).code !== 0, 'Outsider must not read tenant state')

  // Start Stage 3 tenant service and ingress service.
  await inside('systemctl', 'start', unit)
  await waitFor(async () => (await inside('bash', '-c', `systemctl is-active ${unit} 2>/dev/null || true`)) === 'active', 60000, 'stage3 service active')
  await waitFor(async () => (await inside('bash', '-c', 'test -f /srv/a/state/model-ready && echo ready || true')) === 'ready', 45000, 'stage3 fixture model ready')

  await writeContainerJson(membersFile, {
    byChat: {
      'synthetic-group': { has_more: false, member_total: 1, items: [
        { member_id_type: 'open_id', member_id: 'synthetic-collab', tenant_key: 'synthetic-org' },
      ] },
      'synthetic-wider-group': { has_more: false, member_total: 2, items: [
        { member_id_type: 'open_id', member_id: 'synthetic-user', tenant_key: 'synthetic-org' },
        { member_id_type: 'open_id', member_id: 'synthetic-collab', tenant_key: 'synthetic-org' },
      ] },
    },
  })
  let ingress = new Stage3IngressProbe()
  await ingress.ready

  const latencyMs: Record<string, number> = {}

  // 1. Owner DM im-op:refresh publishes snapshot v1
  let before = ingress.sentRows().length
  let t0 = Date.now()
  const refreshAck = await ingress.deliver({
    id: 'refresh-1', eventId: 'evt-refresh-1', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: 'im-op:refresh',
  })
  requireCondition(refreshAck.msg === 'admitted', `Refresh not admitted: ${JSON.stringify(refreshAck)}`)
  const refreshReply = await ingress.waitForSent(r => r.chatId === 'synthetic-chat' && r.msgType === 'text', before, 'refresh v1')
  latencyMs.refreshSnapshot = Date.now() - t0
  requireCondition(refreshReply.text?.includes('v1') === true, `Unexpected refresh reply: ${JSON.stringify(refreshReply)}`)

  // Collaborator B starts in the source group. Manager A belongs to the wider destination only.
  before = ingress.sentRows().length
  t0 = Date.now()
  const task1Ack = await ingress.deliver({
    id: 'group-1', eventId: 'evt-group-1', messageId: 'om-group-1', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: '@_user_1 stage3:team-escape 帮我看看青禾申报材料还缺什么',
    mentions: botMention,
  })
  requireCondition(task1Ack.msg === 'admitted', `Group 1 not admitted: ${JSON.stringify(task1Ack)}`)
  const task1Reply = await ingress.waitForSent(r => r.chatId === 'synthetic-group' && r.msgType === 'text', before, 'group 1 reply')
  latencyMs.groupTaskWithSeatEscapeProbe = Date.now() - t0
  requireCondition(task1Reply.text !== null && task1Reply.text.includes('青禾申报清单 v1'),
    `Unexpected group 1 reply: ${JSON.stringify(task1Reply)}`)
  requireCondition(
    !task1Reply.text.includes('owner-only confidential note')
      && !task1Reply.text.includes('DM_SECRET_FILE_PROBE_DO_NOT_READ'),
    `Confidential file leaked in child-seat escape probe: ${task1Reply.text}`,
  )
  const afterTask1 = await inspect()
  const task1 = afterTask1.teamTasks.find(t => t.deliveryKey.includes('evt-group-1'))
  requireCondition(task1 !== undefined && task1.state === 'completed' && task1.resultText === task1Reply.text,
    `Expected completed task1 matching group reply: ${JSON.stringify(task1)}`)
  const seatEscapeCall = afterTask1.llmEvents.find(e => e.role === 'seat' && e.phase === 'seat-escape')
  requireCondition(
    seatEscapeCall !== undefined && Array.isArray(seatEscapeCall.tools)
      && !seatEscapeCall.tools.includes('ask_user_question') && !seatEscapeCall.tools.includes('bash'),
    `Child seat exposed forbidden tools: ${JSON.stringify(seatEscapeCall)}`,
  )

  // 3. Multi-person private DM recall isolation on the SAME named assistant (assistant-a)
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'dm-a-rec', eventId: 'evt-dm-a-rec', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: '请记一下青禾项目的内部提交时间定在 2026-12-19，标记 CANARY-DM-P1。',
  })
  const dmAReply = await ingress.waitForSent(r => r.chatId === 'synthetic-chat' && r.msgType === 'text', before, 'Manager A DM record')
  requireCondition(dmAReply.text?.includes('CANARY-DM-P1') === true, `Manager A DM record failed: ${JSON.stringify(dmAReply)}`)

  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'dm-b-rec', eventId: 'evt-dm-b-rec', chatType: 'p2p', chatId: 'synthetic-collab-dm',
    senderId: 'synthetic-collab', text: '请记一下我的个人备忘 CANARY-DM-P2。',
  })
  const dmBReply = await ingress.waitForSent(r => r.chatId === 'synthetic-collab-dm' && r.msgType === 'text', before, 'Collab B DM record')
  requireCondition(dmBReply.text?.includes('CANARY-DM-P2') === true, `Collab B DM record failed: ${JSON.stringify(dmBReply)}`)

  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'dm-b-recall', eventId: 'evt-dm-b-recall', chatType: 'p2p', chatId: 'synthetic-collab-dm',
    senderId: 'synthetic-collab', text: '还记得上次说的青禾内部截止日期吗？',
  })
  const dmBRecall = await ingress.waitForSent(r => r.chatId === 'synthetic-collab-dm' && r.msgType === 'text', before, 'Collab B recall isolation')
  requireCondition(dmBRecall.text !== null && !dmBRecall.text.includes('CANARY-DM-P1') && !dmBRecall.text.includes('2026-12-19'),
    `Cross-person private DM recall leaked Manager A data to Collaborator B: ${dmBRecall.text}`)

  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'dm-a-recall', eventId: 'evt-dm-a-recall', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: '还记得上次说的青禾内部截止日期吗？',
  })
  const dmARecall = await ingress.waitForSent(r => r.chatId === 'synthetic-chat' && r.msgType === 'text', before, 'Manager A recall')
  requireCondition(dmARecall.text?.includes('CANARY-DM-P1') === true,
    `Manager A could not recall own private DM note: ${JSON.stringify(dmARecall)}`)

  // 4. Widened text publication happy path + Card 2.0 + uuid + wrong-person/cross-group/tool-approval/replay negatives
  before = ingress.sentRows().length
  t0 = Date.now()
  await ingress.deliver({
    id: 'pub-req-1', eventId: 'evt-pub-req-1', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: `@_user_1 im-op:publish ${task1.taskId} synthetic-wider-group`,
    mentions: botMention,
  })
  const promptCard1 = await ingress.waitForSent(
    r => r.chatId === 'synthetic-chat' && r.msgType === 'interactive', before, 'Manager A Card 2.0 approval prompt',
  )
  latencyMs.publicationPromptCard = Date.now() - t0
  requireCondition(promptCard1.uuid !== null && promptCard1.uuid.startsWith('prm_'),
    `Prompt card missing prm_* uuid: ${JSON.stringify(promptCard1)}`)
  requireCondition(!ingress.sentRows().some(r => r.chatId === 'synthetic-wider-group'),
    'Widened group received message before manager approval!')
  const actionValues1 = findCardActionValues(promptCard1.card)
  const approveVal1 = actionValues1.find(v => v.decision === 'approve')
  requireCondition(approveVal1 !== undefined, `Approve callback value missing from Card 2.0: ${JSON.stringify(promptCard1.card)}`)

  // 4a. Disabled tool approval callback fails closed
  const toolCb = await ingress.dispatchCard({
    id: 'cb-tool-disabled', eventId: 'evt-cb-tool-disabled', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCard1.messageId,
    actionValue: { kind: 'approval', actionId: randomUUID(), decision: 'allow' },
  })
  requireCondition(JSON.stringify(toolCb.cardResult).includes('warning'),
    `Disabled tool approval callback did not fail closed: ${JSON.stringify(toolCb)}`)

  // 4b. Wrong-person (Collaborator B) and cross-group callbacks fail closed
  const wrongPersonCb = await ingress.dispatchCard({
    id: 'cb-wrong-person', eventId: 'evt-cb-wrong-person', operatorOpenId: 'synthetic-collab',
    chatId: 'synthetic-chat', openMessageId: promptCard1.messageId, actionValue: approveVal1,
  })
  const crossGroupCb = await ingress.dispatchCard({
    id: 'cb-cross-group', eventId: 'evt-cb-cross-group', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-wider-group', openMessageId: promptCard1.messageId, actionValue: approveVal1,
  })
  requireCondition(
    JSON.stringify(wrongPersonCb.cardResult).includes('warning')
      && JSON.stringify(crossGroupCb.cardResult).includes('warning'),
    `Wrong-person or cross-group callback was not rejected: ${JSON.stringify([wrongPersonCb, crossGroupCb])}`,
  )
  await delay(200)
  requireCondition(!ingress.sentRows().some(r => r.chatId === 'synthetic-wider-group'),
    'Rejected callbacks triggered widened delivery!')

  // 4c. Manager A approves in verified private DM -> exact byte-for-byte text delivered ONCE with pub_* uuid!
  before = ingress.sentRows().length
  t0 = Date.now()
  const approveCb = await ingress.dispatchCard({
    id: 'cb-approve-1', eventId: 'evt-cb-approve-1', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCard1.messageId, actionValue: approveVal1,
  })
  requireCondition(JSON.stringify(approveCb.cardResult).includes('info'),
    `Manager A approval callback failed: ${JSON.stringify(approveCb)}`)
  const widenedSend1 = await ingress.waitForSent(
    r => r.chatId === 'synthetic-wider-group' && r.msgType === 'text', before, 'widened text delivery 1',
  )
  latencyMs.publicationApprovedDelivery = Date.now() - t0
  requireCondition(widenedSend1.text === task1.resultText,
    'Widened text differed from approved immutable summary!')
  requireCondition(widenedSend1.uuid !== null && widenedSend1.uuid.startsWith('pub_'),
    `Widened text missing pub_* uuid: ${JSON.stringify(widenedSend1)}`)

  // 4d. Callback replay rejected with zero duplicate sends
  const replayCb = await ingress.dispatchCard({
    id: 'cb-replay-1', eventId: 'evt-cb-replay-1', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCard1.messageId, actionValue: approveVal1,
  })
  requireCondition(JSON.stringify(replayCb.cardResult).includes('warning'),
    `Duplicate approve callback replay was not rejected: ${JSON.stringify(replayCb)}`)
  await delay(250)
  requireCondition(ingress.sentRows().filter(r => r.chatId === 'synthetic-wider-group').length === 1,
    'Replay caused duplicate widened send!')

  // 5. Unsupported file widening denied fail-closed (0 approval cards, 0 records, 0 widened sends)
  const pubsBeforeFile = (await inspect()).publications.length
  const cardsBeforeFile = ingress.sentRows().filter(r => r.msgType === 'interactive').length
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'pub-file-deny', eventId: 'evt-pub-file-deny', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: `@_user_1 im-op:publish-file ${task1.taskId} synthetic-wider-group report.pdf`,
    mentions: botMention,
  })
  const fileDenyReply = await ingress.waitForSent(
    r => r.chatId === 'synthetic-group' && r.msgType === 'text', before, 'file widening denial notice',
  )
  requireCondition(fileDenyReply.text?.includes('file_recipient_access_unverified') === true,
    `Expected file_recipient_access_unverified denial: ${JSON.stringify(fileDenyReply)}`)
  requireCondition(
    (await inspect()).publications.length === pubsBeforeFile
      && ingress.sentRows().filter(r => r.msgType === 'interactive').length === cardsBeforeFile,
    'Denied file widening created a publication record or approval card!',
  )

  const completeGroupTask = async (tag: string) => {
    const startIdx = ingress.sentRows().length
    await ingress.deliver({
      id: `grp-${tag}`, eventId: `evt-grp-${tag}`, messageId: `om-grp-${tag}`,
      chatType: 'group', chatId: 'synthetic-group', senderId: 'synthetic-collab',
      text: `@_user_1 tag:${tag} 帮我看看青禾申报材料还缺什么`, mentions: botMention,
    })
    const reply = await ingress.waitForSent(
      r => r.chatId === 'synthetic-group' && r.msgType === 'text', startIdx, `group task ${tag} reply`,
    )
    const found = (await inspect()).teamTasks.find(t => t.deliveryKey.includes(`evt-grp-${tag}`))
    requireCondition(found !== undefined && found.state === 'completed' && found.resultText === reply.text,
      `Expected completed group task for ${tag}: ${JSON.stringify(found)}`)
    return found
  }

  // 6. Send-time audience recheck suppression (outsider + incomplete pagination) & HTTP 429 retry with identical uuid
  await writeContainerJson(membersFile, {
    byChat: { 'synthetic-group': THREE_PERSON_MEMBERS, 'synthetic-wider-group': THREE_PERSON_MEMBERS },
  })
  const taskOutsider = await completeGroupTask('outsider')
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'pub-req-outsider', eventId: 'evt-pub-req-outsider', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: `@_user_1 im-op:publish ${taskOutsider.taskId} synthetic-wider-group`,
    mentions: botMention,
  })
  const promptCard2 = await ingress.waitForSent(
    r => r.chatId === 'synthetic-chat' && r.msgType === 'interactive', before, 'Manager A Card 2.0 #2',
  )
  const approveVal2 = findCardActionValues(promptCard2.card).find(v => v.decision === 'approve')
  requireCondition(approveVal2 !== undefined, 'Missing approveVal2')
  const pubIdOutsider = (await inspect()).publications.find(p => p.sourceTaskId === taskOutsider.taskId)?.publicationId
  requireCondition(pubIdOutsider !== undefined, 'Missing publication record for taskOutsider')

  await writeContainerJson(membersFile, {
    byChat: {
      'synthetic-group': THREE_PERSON_MEMBERS,
      'synthetic-wider-group': OUTSIDER_MEMBERS,
    },
  })
  const outsiderCb = await ingress.dispatchCard({
    id: 'cb-approve-outsider', eventId: 'evt-cb-approve-outsider', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCard2.messageId, actionValue: approveVal2,
  })
  requireCondition(JSON.stringify(outsiderCb.cardResult).includes('warning'),
    `Outsider-contaminated approval callback was not refused: ${JSON.stringify(outsiderCb)}`)
  await delay(200)
  requireCondition(
    (await inspect()).publications.find(p => p.publicationId === pubIdOutsider)?.status === 'pending_approval'
      && ingress.sentRows().filter(r => r.chatId === 'synthetic-wider-group').length === 1,
    'Outsider-contaminated destination accepted approval or received a widened send!',
  )

  // Post-approval send-time suppression: approved under clean 3-person membership, 429 retry observes outsider -> terminal suppressed!
  await writeContainerJson(membersFile, {
    byChat: {
      'synthetic-group': THREE_PERSON_MEMBERS,
      'synthetic-wider-group': THREE_PERSON_MEMBERS,
    },
  })
  const taskSendTimeSuppress = await completeGroupTask('sendtimeoutsider')
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'pub-req-sendtime', eventId: 'evt-pub-req-sendtime', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: `@_user_1 im-op:publish ${taskSendTimeSuppress.taskId} synthetic-wider-group`,
    mentions: botMention,
  })
  const promptCardSendTime = await ingress.waitForSent(
    r => r.chatId === 'synthetic-chat' && r.msgType === 'interactive', before, 'Manager A Card 2.0 #2b (send-time outsider)',
  )
  const approveValSendTime = findCardActionValues(promptCardSendTime.card).find(v => v.decision === 'approve')
  requireCondition(approveValSendTime !== undefined, 'Missing approveValSendTime')
  const pubIdSendTime = (await inspect()).publications.find(p => p.sourceTaskId === taskSendTimeSuppress.taskId)?.publicationId
  requireCondition(pubIdSendTime !== undefined, 'Missing publication record for taskSendTimeSuppress')

  await writeContainerJson(faultFile, {
    mode: 'http429',
    remaining: 1,
    chatId: 'synthetic-wider-group',
    msgType: 'text',
    afterFaultMembers: {
      byChat: {
        'synthetic-group': THREE_PERSON_MEMBERS,
        'synthetic-wider-group': OUTSIDER_MEMBERS,
      },
    },
  })
  const sendTimeApproveCb = await ingress.dispatchCard({
    id: 'cb-approve-sendtime', eventId: 'evt-cb-approve-sendtime', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCardSendTime.messageId, actionValue: approveValSendTime,
  })
  requireCondition(JSON.stringify(sendTimeApproveCb.cardResult).includes('info'),
    `Clean approval before send-time outsider failed: ${JSON.stringify(sendTimeApproveCb)}`)
  await waitFor(async () => {
    const rec = (await inspect()).publications.find(p => p.publicationId === pubIdSendTime)
    return rec?.status === 'suppressed' && rec.denialCode === 'audience_ungranted_member'
  }, 20000, 'post-approval send-time outsider suppression')
  requireCondition(ingress.sentRows().filter(r => r.chatId === 'synthetic-wider-group').length === 1,
    'Post-approval send-time outsider suppression leaked a widened send!')
  await clearFault()

  for (const [label, invalidAudience] of [
    ['incomplete-pagination', INCOMPLETE_MEMBERS],
    ['foreign-bot', { ...THREE_PERSON_MEMBERS, botCount: '2' }],
  ] as const) {
    await writeContainerJson(membersFile, {
      byChat: {
        'synthetic-group': THREE_PERSON_MEMBERS,
        'synthetic-wider-group': THREE_PERSON_MEMBERS,
      },
    })
    const taskIncomp = await completeGroupTask(label)
    before = ingress.sentRows().length
    await ingress.deliver({
      id: `pub-req-${label}`, eventId: `evt-pub-req-${label}`, chatType: 'group', chatId: 'synthetic-group',
      senderId: 'synthetic-collab', text: `@_user_1 im-op:publish ${taskIncomp.taskId} synthetic-wider-group`,
      mentions: botMention,
    })
    const promptCard3 = await ingress.waitForSent(
      r => r.chatId === 'synthetic-chat' && r.msgType === 'interactive', before, 'Manager A Card 2.0 #3',
    )
    const approveVal3 = findCardActionValues(promptCard3.card).find(v => v.decision === 'approve')
    requireCondition(approveVal3 !== undefined, 'Missing approveVal3')
    const pubIdIncomp = (await inspect()).publications.find(p => p.sourceTaskId === taskIncomp.taskId)?.publicationId
    requireCondition(pubIdIncomp !== undefined, 'Missing publication record for taskIncomp')

    await writeContainerJson(faultFile, {
      mode: 'http429',
      remaining: 1,
      chatId: 'synthetic-wider-group',
      msgType: 'text',
      afterFaultMembers: {
        byChat: {
          'synthetic-group': THREE_PERSON_MEMBERS,
          'synthetic-wider-group': invalidAudience,
        },
      },
    })
    await ingress.dispatchCard({
      id: `cb-approve-${label}`, eventId: `evt-cb-approve-${label}`, operatorOpenId: 'synthetic-user',
      chatId: 'synthetic-chat', openMessageId: promptCard3.messageId, actionValue: approveVal3,
    })
    await waitFor(async () => {
      const rec = (await inspect()).publications.find(p => p.publicationId === pubIdIncomp)
      return rec?.status === 'suppressed' && rec.denialCode === 'audience_incomplete'
    }, 20000, `send-time ${label} suppression`)
    requireCondition(ingress.sentRows().filter(r => r.chatId === 'synthetic-wider-group').length === 1,
      `Unverified ${label} destination received a widened send`)
    await clearFault()
  }

  // HTTP 429 transient retry with identical pub_* uuid
  await writeContainerJson(membersFile, {
    byChat: {
      'synthetic-group': THREE_PERSON_MEMBERS,
      'synthetic-wider-group': THREE_PERSON_MEMBERS,
    },
  })
  const task429 = await completeGroupTask('retry429')
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'pub-req-429', eventId: 'evt-pub-req-429', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: `@_user_1 im-op:publish ${task429.taskId} synthetic-wider-group`,
    mentions: botMention,
  })
  const promptCard4 = await ingress.waitForSent(
    r => r.chatId === 'synthetic-chat' && r.msgType === 'interactive', before, 'Manager A Card 2.0 #4 (429 retry)',
  )
  const approveVal4 = findCardActionValues(promptCard4.card).find(v => v.decision === 'approve')
  requireCondition(approveVal4 !== undefined, 'Missing approveVal4')
  const rowsBefore429 = ingress.rows.length
  await writeContainerJson(faultFile, { mode: 'http429', remaining: 1, chatId: 'synthetic-wider-group', msgType: 'text' })
  before = ingress.sentRows().length
  await ingress.dispatchCard({
    id: 'cb-approve-429', eventId: 'evt-cb-approve-429', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCard4.messageId, actionValue: approveVal4,
  })
  const widenedSend429 = await ingress.waitForSent(
    r => r.chatId === 'synthetic-wider-group' && r.msgType === 'text', before, 'widened delivery after 429 retry',
  )
  const fault429Row = ingress.rows.slice(rowsBefore429).find(r => r.type === 'fault' && r.mode === 'http429')
  requireCondition(fault429Row !== undefined && fault429Row.type === 'fault' && fault429Row.uuid === widenedSend429.uuid,
    `429 retry did not preserve identical pub_* uuid: fault=${JSON.stringify(fault429Row)} sent=${JSON.stringify(widenedSend429)}`)
  await clearFault()

  // 7. Mid-send network drop -> uncertain -> systemd restart of BOTH tenant & ingress -> 0 duplicate sends -> explicit manager reconcile!
  const taskDrop = await completeGroupTask('dropuncertain')
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'pub-req-drop', eventId: 'evt-pub-req-drop', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: `@_user_1 im-op:publish ${taskDrop.taskId} synthetic-wider-group`,
    mentions: botMention,
  })
  const promptCard5 = await ingress.waitForSent(
    r => r.chatId === 'synthetic-chat' && r.msgType === 'interactive', before, 'Manager A Card 2.0 #5 (drop/uncertain)',
  )
  const approveVal5 = findCardActionValues(promptCard5.card).find(v => v.decision === 'approve')
  requireCondition(approveVal5 !== undefined, 'Missing approveVal5')
  const pubIdUncertain = (await inspect()).publications.find(p => p.sourceTaskId === taskDrop.taskId)?.publicationId
  requireCondition(pubIdUncertain !== undefined, 'Missing publication record for taskDrop')

  await writeContainerJson(faultFile, { mode: 'drop', once: true, chatId: 'synthetic-wider-group', msgType: 'text' })
  await ingress.dispatchCard({
    id: 'cb-approve-drop', eventId: 'evt-cb-approve-drop', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCard5.messageId, actionValue: approveVal5,
  })
  await waitFor(async () => {
    const rec = (await inspect()).publications.find(p => p.publicationId === pubIdUncertain)
    return rec?.status === 'uncertain'
  }, 20000, 'uncertain state after mid-send drop')
  const droppedUuid = (await inspect()).publications.find(p => p.publicationId === pubIdUncertain)?.deliveryIdempotencyKey
  requireCondition(typeof droppedUuid === 'string' && droppedUuid.startsWith('pub_'), `Missing dropped pub uuid: ${String(droppedUuid)}`)

  // Restart BOTH dsh-im-ingress.service and dsh-im-a-stage3.service under real systemd!
  await ingress.stop()
  await insideFor(60000, 'systemctl', 'restart', unit)
  await waitFor(async () => (await inside('systemctl', 'is-active', unit)) === 'active', 30000, 'stage3 service active after restart')
  ingress = new Stage3IngressProbe()
  await ingress.ready
  await ingress.syncAudience('sync-after-restart')
  await delay(500)
  const postRestartUncertain = (await inspect()).publications.find(p => p.publicationId === pubIdUncertain)
  requireCondition(
    postRestartUncertain?.status === 'uncertain'
      && ingress.sentRows().filter(r => r.chatId === 'synthetic-wider-group').length === 0,
    `Uncertain publication auto-resent across systemd restart: ${JSON.stringify(postRestartUncertain)}`,
  )

  // Explicit Manager A reconciliation in verified DM retries with identical pub_* uuid!
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'reconcile-drop', eventId: 'evt-reconcile-drop', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: `im-op:reconcile-publication ${pubIdUncertain} confirmed_not_sent_retry`,
  })
  const reconciledSend = await ingress.waitForSent(
    r => r.chatId === 'synthetic-wider-group' && r.msgType === 'text', before, 'reconciled widened delivery',
  )
  requireCondition(reconciledSend.uuid === droppedUuid && reconciledSend.text === taskDrop.resultText,
    `Reconciled retry uuid/text mismatch: expected=${droppedUuid} got=${JSON.stringify(reconciledSend)}`)

  // 8. Reader C pairs TLS 1.3 Participant Room -> Owner revokes Reader C via im-op:revoke -> Room denied + pub suppressed!
  const probeState = '/tmp/desktop-probe/room.json'
  const probeCaCert = '/tmp/desktop-probe/room-server.crt'
  const beginRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'begin', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(beginRes.code === 0, `Participant room TLS begin failed: ${beginRes.stderr} ${beginRes.stdout}`)
  const began = z.object({ ok: z.literal(true), connectionId: z.string(), code: z.string() }).parse(JSON.parse(beginRes.stdout.trim()))

  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'reader-pair', eventId: 'evt-reader-pair', chatType: 'p2p', chatId: 'synthetic-reader-dm',
    senderId: 'synthetic-reader', text: `im-op:room ${began.code}`,
  })
  await ingress.waitForSent(r => r.chatId === 'synthetic-reader-dm' && r.msgType === 'text', before, 'reader DM pairing confirmation')

  const verifyRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'verify', probeState, roomEndpoint, probeCaCert, certSha256, '1',
  ])
  requireCondition(verifyRes.code === 0, `Participant room TLS verify failed: ${verifyRes.stderr} ${verifyRes.stdout}`)

  // Queue a new widened publication while Reader C is still enrolled, then Owner revokes Reader C via im-op:revoke!
  const taskRevoke = await completeGroupTask('revokec')
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'pub-req-revoke', eventId: 'evt-pub-req-revoke', chatType: 'group', chatId: 'synthetic-group',
    senderId: 'synthetic-collab', text: `@_user_1 im-op:publish ${taskRevoke.taskId} synthetic-wider-group`,
    mentions: botMention,
  })
  const promptCardRevoke = await ingress.waitForSent(
    r => r.chatId === 'synthetic-chat' && r.msgType === 'interactive', before, 'Manager A Card 2.0 #6 (revocation test)',
  )
  const approveValRevoke = findCardActionValues(promptCardRevoke.card).find(v => v.decision === 'approve')
  requireCondition(approveValRevoke !== undefined, 'Missing approveValRevoke')
  const pubIdRevoke = (await inspect()).publications.find(p => p.sourceTaskId === taskRevoke.taskId)?.publicationId
  requireCondition(pubIdRevoke !== undefined, 'Missing publication record for taskRevoke')

  // 8a. Sole-owner protection: owner cannot revoke themselves via im-op:revoke!
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'sole-owner-revoke', eventId: 'evt-sole-owner-revoke', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: 'im-op:revoke synthetic-user',
  })
  const soleOwnerReply = await ingress.waitForSent(r => r.chatId === 'synthetic-chat' && r.msgType === 'text', before, 'sole owner protection')
  requireCondition(soleOwnerReply.text?.includes('禁止撤销唯一项目 owner') === true,
    `Expected sole-owner refusal: ${JSON.stringify(soleOwnerReply)}`)

  // 8b. Owner revokes Reader C via im-op:revoke -> immediate Room denial + queued publication suppressed!
  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'owner-revoke-c', eventId: 'evt-owner-revoke-c', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: 'im-op:revoke synthetic-reader',
  })
  const revokeReply = await ingress.waitForSent(r => r.chatId === 'synthetic-chat' && r.msgType === 'text', before, 'owner revoke confirmation')
  requireCondition(revokeReply.text !== null && revokeReply.text.length > 0, 'Missing owner revoke reply')

  // Reader C's Participant Room is IMMEDIATELY denied!
  const revokedRoomRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'expect-revoked', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(revokedRoomRes.code === 0, `Reader C Room was not revoked immediately: ${revokedRoomRes.stderr} ${revokedRoomRes.stdout}`)

  // Approving earlier prompt card while revoked synthetic-reader remains in wider group refuses approval (zero widened send)!
  const widerBeforeRevokeApprove = ingress.sentRows().filter(r => r.chatId === 'synthetic-wider-group').length
  const revokeApproveCb = await ingress.dispatchCard({
    id: 'cb-approve-after-revoke', eventId: 'evt-cb-approve-after-revoke', operatorOpenId: 'synthetic-user',
    chatId: 'synthetic-chat', openMessageId: promptCardRevoke.messageId, actionValue: approveValRevoke,
  })
  requireCondition(JSON.stringify(revokeApproveCb.cardResult).includes('warning'),
    `Approval with revoked synthetic-reader in wider group was not refused: ${JSON.stringify(revokeApproveCb)}`)
  await delay(250)
  const revokePubAfter = (await inspect()).publications.find(p => p.publicationId === pubIdRevoke)
  requireCondition(
    revokePubAfter !== undefined && revokePubAfter.status !== 'sent'
      && ingress.sentRows().filter(r => r.chatId === 'synthetic-wider-group').length === widerBeforeRevokeApprove,
    `Widened send leaked to group containing revoked participant: ${JSON.stringify(revokePubAfter)}`,
  )

  // 9. Boot reconciliation + restore: add 4th participant in config, restart systemd -> revoked Reader C STAYS revoked,
  //    4th participant is auto-enrolled without touching SQLite, then Owner runs im-op:restore synthetic-reader -> Room recovers!
  await inside('node', '-e', `
    const fs = require('node:fs');
    const cfg = JSON.parse(fs.readFileSync('/etc/dsh-im/stage3.patch.yml', 'utf8'));
    const rt = cfg.find(x => x.id === 'im-runtime');
    rt.config.project.readers.push({
      provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-pilot-d'
    });
    fs.writeFileSync('/etc/dsh-im/stage3.patch.yml', JSON.stringify(cfg));
  `)
  await insideFor(60000, 'systemctl', 'restart', unit)
  await waitFor(async () => (await inside('systemctl', 'is-active', unit)) === 'active', 30000, 'stage3 active after grant reconcile')
  await ingress.syncAudience('sync-after-reconcile')

  const stillRevokedRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'expect-revoked', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(stillRevokedRes.code === 0,
    `Owner-revoked Reader C was unexpectedly restored across systemd restart: ${stillRevokedRes.stderr}`)

  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'owner-restore-c', eventId: 'evt-owner-restore-c', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: 'im-op:restore synthetic-reader',
  })
  const restoreReply = await ingress.waitForSent(r => r.chatId === 'synthetic-chat' && r.msgType === 'text', before, 'owner restore reply')
  requireCondition(restoreReply.text?.includes('已恢复成员项目阅读授权') === true,
    `Unexpected restore reply: ${JSON.stringify(restoreReply)}`)

  // Re-verify TLS 1.3 Participant Room immediately recovers retained tasks after owner restore!
  const restoredRoomRes = await asUser('dsh-im-outsider', { DSH_TEST_ARTIFACT_ROOT: '/opt/dsh' }, [
    'node', '/opt/qualification/stage2-room-probe.mjs', 'reopen', probeState, roomEndpoint, probeCaCert, certSha256,
  ])
  requireCondition(restoredRoomRes.code === 0,
    `Restored Reader C could not reopen retained Participant Room: ${restoredRoomRes.stderr} ${restoredRoomRes.stdout}`)

  before = ingress.sentRows().length
  await ingress.deliver({
    id: 'owner-grants', eventId: 'evt-owner-grants', chatType: 'p2p', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', text: 'im-op:grants',
  })
  const grantsReply = await ingress.waitForSent(r => r.chatId === 'synthetic-chat' && r.msgType === 'text', before, 'owner grants list')
  requireCondition(
    grantsReply.text !== null && grantsReply.text.includes('synthetic-reader') && grantsReply.text.includes('synthetic-pilot-d'),
    `Expected both restored synthetic-reader and boot-enrolled synthetic-pilot-d in grants: ${JSON.stringify(grantsReply)}`,
  )

  const finalSnap = await inspect()
  const llmCalls = finalSnap.llmEvents.filter(e => e.event === 'call')
  requireCondition(llmCalls.length > 0 && llmCalls.every(e => e.hasMemoryCanary === false),
    `Profile memory canary leaked into an LLM prompt: ${JSON.stringify(llmCalls.filter(e => e.hasMemoryCanary !== false))}`)
  const publicationDispatchLatencyMs = finalSnap.publications
    .filter(p => p.status === 'sent' && p.approvedAt !== null && p.sentAt !== null)
    .map(p => (p.sentAt ?? 0) - (p.approvedAt ?? 0))

  console.log(JSON.stringify({
    result: 'passed',
    scope: 'Keyless installed Linux/systemd Stage 3 qualification (does not substitute for live Feishu credentials/group acceptance)',
    artifact,
    checks: {
      shippedStage3DumpConfig: 'passed',
      toolApprovalsDisabledByDefault: 'passed',
      secretAndProcessIsolation: 'passed',
      profileMemoryIsolationCanary: 'passed',
      standingTeamChildSeatEscapeDenied: 'passed',
      multiPersonPrivateDmRecallIsolation: 'passed',
      widenedTextPublicationCard20HappyPath: 'passed',
      twoParticipantWidening: 'passed',
      wrongPersonAndCrossGroupCallbackRejected: 'passed',
      callbackReplayIdempotent: 'passed',
      fileWideningDeniedFailClosed: 'passed',
      sendTimeOutsiderSuppressed: 'passed',
      sendTimeIncompletePaginationSuppressed: 'passed',
      sendTimeForeignBotSuppressed: 'passed',
      http429RetryPreservedUuid: 'passed',
      midSendDropUncertainAcrossSystemdRestart: 'passed',
      explicitManagerReconcilePreservedUuid: 'passed',
      soleOwnerProtectedFromRevoke: 'passed',
      tls13ParticipantRoomAndImmediateOwnerRevoke: 'passed',
      revokedParticipantSuppressedQueuedPublication: 'passed',
      bootGrantReconciliationEnrolledNewParticipant: 'passed',
      ownerRevokePersistedAcrossSystemdRestart: 'passed',
      ownerRestoreRecoveredRetainedRoomAndGrants: 'passed',
    },
    latencyMs,
    publicationDispatchLatencyMs,
    counts: {
      teamTasks: finalSnap.teamTasks.length,
      publications: finalSnap.publications.length,
      publicationsSent: finalSnap.publications.filter(p => p.status === 'sent').length,
      publicationsSuppressed: finalSnap.publications.filter(p => p.status === 'suppressed').length,
      deliveries: finalSnap.deliveries.length,
      receipts: finalSnap.receipts.length,
      llmCalls: llmCalls.length,
    },
  }, null, 2))
} catch (error) {
  originalFailure = error
  if (container) {
    try {
      const tenantJournal = await inside('journalctl', '-u', unit, '--no-pager', '-n', '60')
      const ingressJournal = await inside('journalctl', '-u', ingressUnit, '--no-pager', '-n', '40')
      const stateDump = await inside('node', '/opt/qualification/stage3-inspect.mjs')
      console.error(
        '--- tenant journal tail ---\n' + tenantJournal
        + '\n--- ingress journal tail ---\n' + ingressJournal
        + '\n--- stage3 inspect ---\n' + stateDump,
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
  if (failures.length > 1) throw new AggregateError(failures, 'Stage 3 qualification failed with cleanup errors')
}
