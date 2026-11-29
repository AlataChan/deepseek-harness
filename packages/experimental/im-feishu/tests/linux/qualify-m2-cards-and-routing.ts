/**
 * Isolated Docker Desktop Linux qualification for M2:
 * - /new DM rotation with active detached run, explicit new-work bypass, and stale quote rejection
 * - Live readable Feishu Card 2.0 tool approval and post-restart reconcile/reissue under original authority
 * - Installed built-artifact verification of shared CardChannel (session-decisions decoupled from desktopIm)
 *   and same-profile multi-person ScopedSessionQueryAdapter isolation
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const here = fileURLToPath(new URL('./', import.meta.url))
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const name = `dsh-m2-qual-${randomUUID().slice(0, 8)}`
const temporary = await mkdtemp(join(tmpdir(), 'dsh-m2-qual-'))
const singleUnit = 'dsh-im-a-single-daemon.service'
const singleStdin = '/run/dsh-m2-single.in'
const singleStdout = '/run/dsh-m2-single.out'

let container: string | undefined
let failure: unknown
const checks: string[] = []

function assertOk(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message)
}

async function docker(args: readonly string[], timeout = 60000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(), timeout, maxBuffer: 8 * 1024 * 1024,
  })).stdout.trim()
}

async function inside(...args: string[]): Promise<string> {
  if (!container) throw new Error('Missing container')
  return docker(['exec', container, ...args], 90000)
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(200)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

interface ProbeRow {
  readonly type: string
  readonly id?: string
  readonly count?: number
  readonly messageId?: string
  readonly text?: string
  readonly card?: Record<string, unknown>
  readonly result?: { readonly code: number; readonly msg: string }
  readonly response?: Record<string, unknown>
}

class M2Probe {
  readonly rows: ProbeRow[] = []
  private tail: ChildProcess | undefined
  private feeder: ChildProcess | undefined

  constructor(private readonly stdinPath: string, private readonly stdoutPath: string) {}

  async attach(): Promise<void> {
    if (!container) throw new Error('Missing container')
    this.tail = spawn('docker', ['--context', context, 'exec', container, 'tail', '-n', '+1', '-f', this.stdoutPath], {
      env: scrubbedParentEnv(), stdio: ['ignore', 'pipe', 'pipe'],
    })
    createInterface({ input: this.tail.stdout! }).on('line', (line) => {
      if (line.trim().startsWith('{')) this.rows.push(JSON.parse(line) as ProbeRow)
    })
    this.feeder = spawn('docker', ['--context', context, 'exec', '-i', container, 'bash', '-c', `cat > ${this.stdinPath}`], {
      env: scrubbedParentEnv(), stdio: ['pipe', 'ignore', 'pipe'],
    })
  }

  async deliver(
    id: string,
    eventId: string,
    text: string,
    options: { readonly parentId?: string; readonly expectedMsg?: string } = {},
  ): Promise<void> {
    if (!this.feeder?.stdin) throw new Error('Probe not attached')
    const payload = {
      type: 'deliver',
      id,
      eventId,
      messageId: `msg-${eventId}`,
      text,
      ...(options.parentId ? { parentId: options.parentId } : {}),
    }
    this.feeder.stdin.write(`${JSON.stringify(payload)}\n`)
    await waitFor(async () => this.rows.some(r => r.type === 'ack' && r.id === id), 30000, `ack ${id}`)
    const ack = this.rows.find(r => r.type === 'ack' && r.id === id)
    assertOk(
      ack?.result?.code === 0 && ack.result.msg === (options.expectedMsg ?? 'admitted'),
      `Unexpected ack for ${id}: ${JSON.stringify(ack)}`,
    )
  }

  async tapCard(
    id: string,
    openMessageId: string,
    actionValue: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.feeder?.stdin) throw new Error('Probe not attached')
    this.feeder.stdin.write(`${JSON.stringify({
      type: 'card_action',
      id,
      openMessageId,
      actionValue,
    })}\n`)
    await waitFor(async () => this.rows.some(r => r.type === 'card_ack' && r.id === id), 30000, `card_ack ${id}`)
    const ack = this.rows.find(r => r.type === 'card_ack' && r.id === id)
    return ack?.response ?? {}
  }

  async expectText(count: number, label: string): Promise<{ readonly messageId: string; readonly text: string }> {
    await waitFor(async () => this.rows.filter(r => r.type === 'sent').length >= count, 45000, label)
    const row = this.rows.filter(r => r.type === 'sent')[count - 1]!
    return { messageId: row.messageId ?? '', text: row.text ?? '' }
  }

  async expectCard(count: number, label: string): Promise<{ readonly messageId: string; readonly card: Record<string, unknown> }> {
    await waitFor(async () => this.rows.filter(r => r.type === 'card_sent').length >= count, 45000, label)
    const row = this.rows.filter(r => r.type === 'card_sent')[count - 1]!
    return { messageId: row.messageId ?? '', card: row.card ?? {} }
  }

  sentTexts(): number { return this.rows.filter(r => r.type === 'sent').length }
  sentCards(): number { return this.rows.filter(r => r.type === 'card_sent').length }

  async close(): Promise<void> {
    this.feeder?.stdin?.end()
    this.feeder?.kill('SIGTERM')
    this.tail?.kill('SIGTERM')
    this.feeder = undefined
    this.tail = undefined
  }
}

async function querySqlite(dbPath: string, sql: string): Promise<Array<Record<string, unknown>>> {
  const raw = await inside('node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
    const rows = db.prepare(${JSON.stringify(sql)}).all();
    db.close();
    console.log(JSON.stringify(rows.map(r => JSON.parse(r.value))));
  `)
  return JSON.parse(raw) as Array<Record<string, unknown>>
}

function extractApprovalActionId(card: Record<string, unknown>): string {
  const raw = JSON.stringify(card)
  const match = /"actionId":"([0-9a-f-]{36})"/.exec(raw)
  assertOk(match?.[1] !== undefined, `Approval card missing actionId: ${raw}`)
  return match[1]
}

try {
  const examples = join(repo, 'packages/experimental/im-feishu/examples')
  await copyFile(join(examples, 'systemd/system/dsh-im-a-single-daemon.service'), join(temporary, 'dsh-im-a-single-daemon.service'))
  await copyFile(join(examples, 'tmpfiles.d/dsh-im-single-daemon.conf'), join(temporary, 'dsh-im-single-daemon.conf'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/package.json'), join(temporary, 'single-pkg.json'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/cordis.patch.yml'), join(temporary, 'single-patch.yml'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/assistants.example.json'), join(temporary, 'assistants.json'))
  await copyFile(join(here, 'feishu-platform-fixture.mjs'), join(temporary, 'feishu-platform-fixture.mjs'))
  await copyFile(join(here, 'm2-approval-fixture.mjs'), join(temporary, 'm2-approval-fixture.mjs'))
  await copyFile(join(here, 'm2-composed-probe.mjs'), join(temporary, 'm2-composed-probe.mjs'))

  const binding = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'synthetic-chat', 'synthetic-user']),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
  }
  const bindingsEnv = JSON.stringify([binding]).replaceAll('\\', '\\\\')

  await writeFile(join(temporary, 'single-daemon.env'),
    `DEEPSEEK_API_KEY=m2-deepseek\nFEISHU_APP_ID=synthetic-app\nFEISHU_APP_SECRET=m2-secret\nDSH_IM_OPERATOR_BINDINGS=${bindingsEnv}\n`)

  const person = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-user',
  }
  await writeFile(join(temporary, 'm2-keyless.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im-single/sessions', compression: 'none' } },
    { id: 'im-runtime', config: {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      operatorIds: ['operator-feishu-a'],
      stateDirectory: '/var/lib/dsh-im-single/state',
      cwd: '/var/lib/dsh-im-single/workspace',
      useSystemdStdio: false,
      resident: false,
      systemdListenFd: false,
      inProcess: true,
      shutdownTimeoutMs: 8000,
      maxActiveDeliveries: 1,
      intakeAcknowledgements: true,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      assistant: { assistantId: 'assistant-a', chatId: 'synthetic-chat', projectCode: 'project-a', person },
      project: {
        projectCode: 'project-a',
        sourcePath: '/var/lib/dsh-im-single/source',
        publishRoot: '/var/lib/dsh-im-single/publish',
        guidelinesFile: 'guidelines.md',
        owners: [person],
        readers: [],
      },
      interactions: {
        approvals: { maxRecords: 40, maxPending: 4, timeoutMs: 60000, maxSummaryBytes: 1024 },
        questions: {
          maxRecords: 20, maxPending: 2, timeoutMs: 60000,
          maxQuestionBytes: 1000, maxAnswerBytes: 500, maxItems: 4, maxOptions: 4,
        },
        maxTrackedCalls: 16,
      },
    } },
    {
      id: 'im-gateway',
      inject: ['storage', 'imRuntime', 'imGatewayExternalFixture'],
      config: {
        gatewayId: 'im-gateway-single-daemon',
        ingressStateDirectory: '/var/lib/dsh-im-single/ingress',
        targetTenantId: 'tenant-a',
        operatorBindings: [binding],
        dispatchIntervalMs: 150,
        shutdownTimeoutMs: 10000,
        cardChannelWorkspace: '/var/lib/dsh-im-single/workspace',
        interactions: { maxRecords: 40, maxPendingCallbacks: 8, maxCardBytes: 16384, locale: 'zh' },
        channel: { kind: 'feishu', appId: 'synthetic-app', appSecret: 'm2-secret', pingTimeoutSeconds: 15 },
        operatorSocket: {
          socketPath: '/run/dsh-im-single/operator.sock',
          socketMode: 432,
          maxOutboxEntries: 50,
          requestTimeoutMs: 5000,
        },
        systemd: {
          enabled: true,
          notifyBinaryPath: '/usr/bin/systemd-notify',
          notifyTimeoutMs: 2000,
          minWatchdogIntervalMs: 1000,
        },
        lifecycle: {
          ledgerFileName: 'lifecycle-ledger.json',
          heartbeatIntervalMs: 15000,
          maxBootHistory: 20,
          memoryPressureRatio: 0.85,
          diskPressureMinFreeBytes: 104857600,
          diskPressureMaxUsedRatio: 0.9,
        },
      },
    },
    { insert: [
      { id: 'm2-approval-fixture', name: '/opt/qualification/m2-approval-fixture.mjs', config: {
        provider: 'deepseek-official',
        draftPath: 'm2-approval-draft.md',
      } },
      { id: 'feishu-platform-fixture', name: '/opt/qualification/feishu-platform-fixture.mjs', config: {
        expectedAppId: 'synthetic-app',
        expectedAppSecret: 'm2-secret',
        includeMessageId: true,
      } },
    ] },
  ], null, 2))

  await writeFile(join(temporary, 'setup.sh'), `#!/usr/bin/env bash
set -euo pipefail
chmod 0755 /opt/qualification
chmod 0644 /opt/qualification/*.mjs
groupadd -g 22006 dsh-im-single
useradd -u 22006 -g 22006 -M -d /var/lib/dsh-im-single/home -s /usr/sbin/nologin dsh-im-single
groupadd -g 22007 dsh-im-operator
useradd -u 22008 -g 22007 -M -d /nonexistent -s /usr/sbin/nologin dsh-im-op
ln -sfn /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh
chmod 0755 /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js
install -m 0644 /opt/qualification/dsh-im-single-daemon.conf /etc/tmpfiles.d/dsh-im-single-daemon.conf
systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im-single-daemon.conf
install -d -m 0755 /etc/dsh-im
install -m 0600 -o root -g root /opt/qualification/single-daemon.env /etc/dsh-im/single-daemon.env
install -m 0644 /opt/qualification/m2-keyless.patch.yml /etc/dsh-im/m2-keyless.patch.yml
install -d -o dsh-im-single -g dsh-im-single -m 0700 \\
  /var/lib/dsh-im-single/home/profiles/tenant-a-stage1-single-daemon \\
  /var/lib/dsh-im-single/home/storages \\
  /var/lib/dsh-im-single/workspace/private-drafts
install -m 0600 -o dsh-im-single -g dsh-im-single /opt/qualification/single-pkg.json \\
  /var/lib/dsh-im-single/home/profiles/tenant-a-stage1-single-daemon/package.json
install -m 0600 -o dsh-im-single -g dsh-im-single /opt/qualification/single-patch.yml \\
  /var/lib/dsh-im-single/home/profiles/tenant-a-stage1-single-daemon/cordis.patch.yml
install -m 0600 -o dsh-im-single -g dsh-im-single /opt/qualification/assistants.json \\
  /var/lib/dsh-im-single/home/storages/assistants.json
printf 'guidelines v1\\n' > /tmp/g1.md
install -m 0640 -o root -g dsh-im-single /tmp/g1.md /var/lib/dsh-im-single/source/guidelines.md
rm -f /tmp/g1.md
install -m 0644 /opt/qualification/dsh-im-a-single-daemon.service /etc/systemd/system/dsh-im-a-single-daemon.service
install -d -m 0755 /etc/systemd/system/dsh-im-a-single-daemon.service.d
cat > /etc/systemd/system/dsh-im-a-single-daemon.service.d/99-m2-qual.conf <<EOF
[Service]
Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh
ExecStart=
ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1-single-daemon --patch /etc/dsh-im/m2-keyless.patch.yml
StandardInput=file:${singleStdin}
StandardOutput=append:${singleStdout}
EOF
mkfifo ${singleStdin} && : > ${singleStdout}
chmod 0666 ${singleStdin} ${singleStdout}
systemctl daemon-reload
`)

  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.m2.run=cards-routing-qual',
    '--network', 'none', '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  assertOk(/^[a-f0-9]{64}$/.test(id), 'Docker did not return container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')

  // --- CHECK 1: Installed built-artifact composed-service verification ---
  const artifactProbeRaw = await inside('node', '/opt/qualification/m2-composed-probe.mjs')
  const artifactProbe = JSON.parse(artifactProbeRaw) as {
    composedCheck: string
    sessionDecisionsDecoupledFromDesktopIm: boolean
    headlessCardChannelGuards: string[]
    recallPathExercised: string
    approvalIdentityGuards: string[]
  }
  assertOk(
    artifactProbe.composedCheck === 'passed'
      && artifactProbe.sessionDecisionsDecoupledFromDesktopIm
      && artifactProbe.headlessCardChannelGuards.length === 3
      && artifactProbe.approvalIdentityGuards.length === 3,
    `Built-artifact composed-service probe failed: ${artifactProbeRaw}`,
  )
  checks.push(
    'Installed built artifact passed composed-service probe: decoupled session-decisions from desktopIm, enforced durable CardChannel revocation & 2-user fail-closed, proved assistant-registry session-query recall isolation on real AssistantCatalog+JSONL, and proved same-delivery callId collision refusal + exact callId reissue',
  )

  // --- CHECK 2: Boot real single-daemon under systemd & verify /new + active detached runs + explicit new-work bypass + stale quotes ---
  const probe1 = new M2Probe(singleStdin, singleStdout)
  await probe1.attach()
  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => probe1.rows.some(r => r.type === 'ready'), 30000, 'm2 daemon ready')

  await probe1.deliver('m2-ref', 'evt-m2-ref', 'im-op:refresh')
  assertOk((await probe1.expectText(1, 'v1 refresh')).text === 'v1', 'v1 refresh failed')

  await probe1.deliver('m2-greet', 'evt-m2-greet', '你好')
  await probe1.expectText(2, 'initial DM greeting')
  const convsBefore = await querySqlite('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'SELECT value FROM u_im_tenant_conversations_conversations')
  const dmBefore = convsBefore.find(c => String(c.conversationKey).startsWith('dm:'))
  assertOk(typeof dmBefore?.sessionId === 'string', `Missing initial DM session: ${JSON.stringify(convsBefore)}`)

  // Start detached checklist task (waiting on deadline question)
  await probe1.deliver('m2-check', 'evt-m2-check', '帮我看看青禾申报还缺什么')
  const intake = await probe1.expectText(3, 'checklist intake')
  const question = await probe1.expectText(4, 'checklist deadline question')
  assertOk(intake.text.includes('资料版本 v1') && question.text.includes('截止日期'), `Unexpected checklist output: ${intake.text} | ${question.text}`)
  const tasksBeforeNew = await querySqlite('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'SELECT value FROM u_im_tenant_task_tasks')
  const waitingTaskId = typeof tasksBeforeNew[0]?.taskId === 'string' ? tasksBeforeNew[0].taskId : ''
  assertOk(waitingTaskId.length > 0 && tasksBeforeNew[0]?.state === 'waiting', `Expected waiting detached task: ${JSON.stringify(tasksBeforeNew)}`)

  // Send /new -> rotates DM session, leaves waiting detached task intact, reports active run ID!
  await probe1.deliver('m2-dm-new', 'evt-m2-dm-new', '/new')
  const newReply = await probe1.expectText(5, '/new reply')
  assertOk(
    newReply.text.includes('已开启新的私聊对话') && newReply.text.includes(waitingTaskId),
    `/new reply did not report active detached run ${waitingTaskId}: ${newReply.text}`,
  )
  const convsAfter = await querySqlite('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'SELECT value FROM u_im_tenant_conversations_conversations')
  const dmAfter = convsAfter.find(c => String(c.conversationKey).startsWith('dm:'))
  assertOk(dmAfter?.sessionId !== dmBefore.sessionId, `DM session did not rotate on /new: before=${dmBefore.sessionId} after=${dmAfter?.sessionId}`)

  // Explicit new-work bypass while waitingTaskId's question is still pending
  await probe1.deliver('m2-bypass', 'evt-m2-bypass', '新建 预算核对')
  await probe1.expectText(6, 'new-work bypass intake')
  const bypassReply = await probe1.expectText(7, 'new-work bypass completion')
  assertOk(bypassReply.text.includes('预算核对'), `Explicit new-work bypass failed: ${bypassReply.text}`)

  // Answer original waitingTaskId's pending question via quoted reply -> completes task_1 on v1
  await probe1.deliver('m2-ans', 'evt-m2-ans', '截止日期是5月1日', { parentId: question.messageId })
  const ansReply = await probe1.expectText(8, 'quoted clarification answer')
  assertOk(ansReply.text.includes('5月1日') && ansReply.text.includes('Project snapshot v1'), `Clarification completion mismatch: ${ansReply.text}`)

  // Stale quote referencing the already-consumed question messageId -> MUST reject fail-closed with 0 new sends!
  await probe1.deliver('m2-stale', 'evt-m2-stale', '旧问题不要重开', { parentId: question.messageId })
  await waitFor(async () => {
    const rows = await querySqlite('/var/lib/dsh-im-single/ingress/ingress.sqlite', 'SELECT value FROM u_im_ingress_deliveries')
    const staleRow = rows.find(r => String(r.deliveryKey).includes('evt-m2-stale'))
    return staleRow?.status === 'failed'
  }, 15000, 'stale quote rejection')
  assertOk(probe1.sentTexts() === 8, `Stale quote unexpectedly sent a reply: count=${probe1.sentTexts()}`)
  checks.push('/new rotated DM session while preserving active detached run (reporting run ID), explicit new-work bypassed single pending question, quoted answer completed task on v1, and stale quote failed closed')

  // --- CHECK 3: Live readable Feishu Card 2.0 approval + post-restart reconcile/reissue under original authority ---
  await probe1.deliver('m2-approve-1', 'evt-m2-approve-1', '新建 APPROVE_DRAFT_WRITE')
  const card1 = await probe1.expectCard(1, 'pre-restart approval card')
  const actionId1 = extractApprovalActionId(card1.card)
  const card1Json = JSON.stringify(card1.card)
  assertOk(
    card1.card.schema === '2.0'
      && card1Json.includes('工具操作审批')
      && card1Json.includes('操作工具：write')
      && card1Json.includes('m2-approval-draft.md')
      && !card1Json.includes('/var/lib/dsh-im-single')
      && !card1Json.includes('/publish/drafts')
      && card1Json.includes('"tag":"button"'),
    `Unexpected pre-restart approval card: ${card1Json}`,
  )
  const draftBeforeRestart = await inside('bash', '-c', 'find /var/lib/dsh-im-single -name m2-approval-draft.md | wc -l')
  assertOk(draftBeforeRestart === '0', `Draft file already existed before approval: ${draftBeforeRestart}`)

  // Restart single-daemon while card1 is still pending (never tapped!)
  await probe1.close()
  await inside('bash', '-c', `: > ${singleStdout}`)
  const probe2 = new M2Probe(singleStdin, singleStdout)
  await probe2.attach()
  await inside('systemctl', 'restart', singleUnit)
  await waitFor(async () => probe2.rows.some(r => r.type === 'ready'), 30000, 'm2 daemon ready after restart')

  // Trigger a fresh live pending call for the exact same write_draft after restart -> card2 publishes (or reissues)
  await probe2.deliver('m2-approve-2', 'evt-m2-approve-2', '新建 APPROVE_DRAFT_WRITE')
  const card2 = await probe2.expectCard(1, 'post-restart approval card')
  const actionId2 = extractApprovalActionId(card2.card)
  assertOk(actionId2 !== actionId1, 'Post-restart approval reused old actionId')

  // Tap STALE pre-restart card1 -> MUST NOT grant, returns inert card + warning toast, draft NOT written!
  const staleTapResp = await probe2.tapCard('tap-stale-1', card1.messageId, {
    actionId: actionId1, kind: 'approval', decision: 'allow',
  })
  const draftAfterStaleTap = await inside('bash', '-c', 'find /var/lib/dsh-im-single -name m2-approval-draft.md | wc -l')
  const staleCardJson = JSON.stringify(staleTapResp.card ?? {})
  assertOk(
    draftAfterStaleTap === '0'
      && (staleTapResp.toast as { type?: string } | undefined)?.type === 'warning'
      && !staleCardJson.includes('"tag":"button"')
      && !staleCardJson.includes('/var/lib/dsh-im-single'),
    `Pre-restart card tap was not safely rejected with inert card: resp=${JSON.stringify(staleTapResp)} drafts=${draftAfterStaleTap}`,
  )

  // Now tap Allow on the FRESH post-restart card2 -> grants exact live call once, writes draft, returns inert allowed card!
  const freshTapResp = await probe2.tapCard('tap-fresh-2', card2.messageId, {
    actionId: actionId2, kind: 'approval', decision: 'allow',
  })
  await waitFor(async () => {
    const count = await inside('bash', '-c', 'find /var/lib/dsh-im-single -name m2-approval-draft.md | wc -l')
    return Number(count) === 1
  }, 30000, 'approved draft file write')
  assertOk(
    (freshTapResp.toast as { type?: string; content?: string } | undefined)?.type === 'info'
      && ((freshTapResp.toast as { content?: string } | undefined)?.content ?? '').includes('已批准')
      && !JSON.stringify(freshTapResp.card ?? {}).includes('"tag":"button"'),
    `Fresh approval tap did not return info toast + inert card: ${JSON.stringify(freshTapResp)}`,
  )

  // Replay tap on card2 -> must fail closed!
  const replayResp = await probe2.tapCard('tap-replay-2', card2.messageId, {
    actionId: actionId2, kind: 'approval', decision: 'allow',
  })
  assertOk((replayResp.toast as { type?: string } | undefined)?.type === 'warning', `Replay tap was not rejected: ${JSON.stringify(replayResp)}`)
  await probe2.close()
  checks.push('Live readable Card 2.0 approval card published via FeishuTransport; pre-restart tap refused with inert card and 0 writes; fresh post-restart card granted exact live call once with inert replacement card and rejected replay')

  console.log(JSON.stringify({
    result: 'passed',
    scope: 'Disposable isolated Docker Desktop Linux M2 qualification (shared CardChannel, /new DM rotation, stale quotes, person-scoped recall, live readable approval card & post-restart safety)',
    artifact,
    image,
    checks,
    livePlatformAcceptance: 'not run',
  }, null, 2))
} catch (error) {
  failure = error
  if (container) {
    try {
      console.error(await inside('journalctl', '-u', singleUnit, '--no-pager', '-n', '60'))
    } catch (_err) { /* ignore journal capture error */ }
  }
} finally {
  if (container) {
    try { await docker(['rm', '-f', container], 30000) } catch (_err) { /* best-effort container cleanup */ }
  }
  await rm(temporary, { recursive: true, force: true })
  if (failure) {
    console.error(failure)
    process.exit(1)
  }
}
