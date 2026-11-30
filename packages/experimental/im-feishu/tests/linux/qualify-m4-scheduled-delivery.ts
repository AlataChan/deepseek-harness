/**
 * Isolated Docker Desktop Linux qualification for M4 Slice 2:
 * Boots the real installed `dsh --profile tenant-a-stage1-single-daemon` systemd unit
 * with `@deepseek-ai/dsh-schedule`, `@deepseek-ai/dsh-api-session-controller`,
 * real `WorkflowEngine`, and opt-in `scheduledDispatches` (`DispatchTarget: flow` + `agent`)
 * inside a disposable `--network none` container, proving:
 * 1. Real `ScheduleService` reconciles recurring `every` rules onto durable tasks without duplicating across restarts.
 * 2. Scheduled Flow delivery executes `WorkflowEngine` + `QingheChecklistFlowRunner`, pins `snapshotVersion`,
 *    verifies live 1:1 `p2p` DM ownership, delivers ONLY to Alice's verified DM, and records durable `ScheduleService.history()`.
 * 3. Scheduled Agent delivery executes bound Agent for Bob and delivers ONLY to Bob's verified 1:1 `p2p` DM.
 * 4. Systemd restart + duplicate occurrence firing is strictly idempotent (0 extra LLM calls, 0 duplicate DMs, same ScheduleIds).
 * 5. Authentic Linux `SIGKILL` mid-send holds the occurrence in `status: 'uncertain'` across systemd restart with 0 auto-replay.
 * 6. Recipient authority enforcement: revoked DM binding suppresses before execution (0 LLM calls, 0 sends),
 *    and group-shaped `chat_mode: 'group'` destination fails closed pre-send (0 sends).
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import {
  loadQualificationGuidelinesFixture,
  stageSingleDaemonQualificationFiles,
} from './qualification-fixture.ts'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const guidelinesFixture = await loadQualificationGuidelinesFixture(process.argv[5])
const here = fileURLToPath(new URL('./', import.meta.url))
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const name = `dsh-m4-sched-qual-${randomUUID().slice(0, 8)}`
const temporary = await mkdtemp(join(tmpdir(), 'dsh-m4-sched-qual-'))
const singleUnit = 'dsh-im-a-single-daemon.service'
const singleStdin = '/run/dsh-m4-sched.in'
const singleStdout = '/run/dsh-m4-sched.out'
const llmLog = '/var/lib/dsh-im-single/m4-sched-llm.jsonl'
const sendLog = '/var/lib/dsh-im-single/m4-sched-sends.jsonl'
const sendFaultPath = '/var/lib/dsh-im-single/m4-sched-send-fault.json'
const dmModeOverridePath = '/var/lib/dsh-im-single/m4-sched-dm-modes.json'

const APP_ID = 'synthetic-m4-sched-app'
const TENANT_ID = 'synthetic-m4-sched-org'
const ALICE_ID = 'ou_alice_sched'
const ALICE_DM = 'oc_dm_alice_sched'
const BOB_ID = 'ou_bob_sched'
const BOB_DM = 'oc_dm_bob_sched'
const CHARLIE_ID = 'ou_charlie_sched'
const CHARLIE_DM = 'oc_dm_charlie_sched'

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
  readonly pid?: number
  readonly chatId?: string
  readonly messageId?: string
  readonly text?: string
  readonly message?: string
  readonly catalog?: readonly Record<string, unknown>[]
  readonly histories?: Record<string, readonly Record<string, unknown>[]>
  readonly bindings?: readonly Record<string, unknown>[]
  readonly dmBindings?: readonly Record<string, unknown>[]
  readonly sharedAuthority?: boolean
  readonly occurrences?: readonly Record<string, unknown>[]
  readonly occurrence?: Record<string, unknown>
}

class SchedProbe {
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

  sendRaw(payload: Record<string, unknown>): void {
    if (!this.feeder?.stdin) throw new Error('Probe not attached')
    this.feeder.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  async command(payload: Record<string, unknown>, responseType: string, timeoutMs = 45000): Promise<ProbeRow> {
    if (!this.feeder?.stdin) throw new Error('Probe not attached')
    const id = `cmd-${randomUUID().slice(0, 8)}`
    this.feeder.stdin.write(`${JSON.stringify({ ...payload, id })}\n`)
    let matched: ProbeRow | undefined
    await waitFor(async () => {
      const err = this.rows.find(row => row.type === 'command_error')
      if (err) throw new Error(`Fixture command_error: ${err.message}`)
      matched = this.rows.find(row => row.type === responseType && row.id === id)
      return matched !== undefined
    }, timeoutMs, `${responseType}(${id})`)
    return matched!
  }

  close(): void {
    this.feeder?.stdin?.end()
    this.feeder?.kill()
    this.tail?.kill()
  }
}

async function readJsonl(filePath: string): Promise<Record<string, unknown>[]> {
  const raw = await inside('bash', '-c', `test -f ${filePath} && cat ${filePath} || true`)
  return raw.split('\n').map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

const bindings = [
  {
    provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: ALICE_DM,
    senderId: ALICE_ID, senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', APP_ID, TENANT_ID, ALICE_DM, ALICE_ID]),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-30T00:00:00.000Z', revokedAt: null,
  },
  {
    provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: BOB_DM,
    senderId: BOB_ID, senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', APP_ID, TENANT_ID, BOB_DM, BOB_ID]),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-30T00:00:00.000Z', revokedAt: null,
  },
]

function buildScheduledPatchJson(): string {
  return JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im-single/sessions', compression: 'none' } },
    {
      insert: [
        { id: 'schedule', name: '@deepseek-ai/dsh-schedule' },
        {
          id: 'm4-scheduled-delivery-fixture',
          name: '/opt/qualification/m4-scheduled-delivery-fixture.mjs',
          config: {
            expectedAppId: APP_ID,
            tenantId: TENANT_ID,
            provider: 'deepseek-official',
            llmLog,
            sendLog,
            sendFaultPath,
            dmModeOverridePath,
          },
        },
      ],
    },
    {
      id: 'im-runtime',
      inject: ['agents', 'sessions', 'sessionPersistence', 'storage', 'tools', 'schedule'],
      config: {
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
        maxActiveDeliveries: 2,
        intakeAcknowledgements: false,
        modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
        assistant: {
          assistantId: 'assistant-a',
          chatId: ALICE_DM,
          projectCode: 'project-a',
          person: {
            provider: 'feishu',
            appId: APP_ID,
            tenantId: TENANT_ID,
            family: 'open_id',
            value: ALICE_ID,
          },
        },
        project: {
          projectCode: 'project-a',
          sourcePath: '/var/lib/dsh-im-single/source',
          publishRoot: '/var/lib/dsh-im-single/publish',
          guidelinesFile: 'guidelines.md',
          owners: [{
            provider: 'feishu',
            appId: APP_ID,
            tenantId: TENANT_ID,
            family: 'open_id',
            value: ALICE_ID,
          }],
          readers: [{
            provider: 'feishu',
            appId: APP_ID,
            tenantId: TENANT_ID,
            family: 'open_id',
            value: BOB_ID,
          }, {
            provider: 'feishu',
            appId: APP_ID,
            tenantId: TENANT_ID,
            family: 'open_id',
            value: CHARLIE_ID,
          }],
        },
        checklistFlow: {
          enabled: true,
          executor: 'workflow-engine',
        },
        scheduledDispatches: {
          enabled: true,
          dispatcherId: 'im-feishu-scheduled',
          privateBindings: [
            {
              person: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: ALICE_ID },
              dmChatId: ALICE_DM,
            },
            {
              person: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: BOB_ID },
              dmChatId: BOB_DM,
            },
            {
              person: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: CHARLIE_ID },
              dmChatId: CHARLIE_DM,
            },
          ],
          rules: [
            {
              dispatchId: 'qinghe-scheduled-flow',
              title: '清禾定时核对清单',
              prompt: '请执行清禾生态定时材料核对',
              timing: { kind: 'every', every_seconds: 60 },
              target: { kind: 'flow', workflowId: 'qinghe-application-checklist', workflowVersion: '1.0.0' },
              recipient: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: ALICE_ID },
              dmChatId: ALICE_DM,
            },
            {
              dispatchId: 'qinghe-scheduled-agent',
              title: '清禾定时助理巡检',
              prompt: '请输出今日清禾定时巡检摘要',
              timing: { kind: 'every', every_seconds: 60 },
              target: { kind: 'agent', assistantId: 'assistant-a' },
              recipient: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: BOB_ID },
              dmChatId: BOB_DM,
            },
          ],
        },
      },
    },
    {
      id: 'im-gateway',
      config: {
        gatewayId: 'im-gateway-single-daemon',
        ingressStateDirectory: '/var/lib/dsh-im-single/ingress',
        targetTenantId: 'tenant-a',
        operatorBindings: bindings,
        shutdownTimeoutMs: 10000,
        dispatchIntervalMs: 100,
        channel: {
          kind: 'feishu',
          appId: APP_ID,
          appSecret: 'synthetic-m4-sched-secret',
          pingTimeoutSeconds: 15,
        },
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
  ], null, 2)
}

let probe: SchedProbe | undefined

try {
  await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh/package.json'))
  const stagedFixture = await stageSingleDaemonQualificationFiles({
    repoRoot: repo,
    linuxTestDir: here,
    temporaryDir: temporary,
    suiteFixtures: ['m4-scheduled-delivery-fixture.mjs'],
    guidelines: guidelinesFixture,
    proposalContent: '# 公益基金 2026 项目申报书\n- 项目名称：流域湿地监测计划\n',
  })

  const bindingsEnv = JSON.stringify(bindings).replaceAll('\\', '\\\\')
  await writeFile(
    join(temporary, 'single-daemon.env'),
    `DEEPSEEK_API_KEY=m4-deepseek\nFEISHU_APP_ID=${APP_ID}\nFEISHU_APP_SECRET=synthetic-m4-sched-secret\nDSH_IM_OPERATOR_BINDINGS=${bindingsEnv}\n`,
  )
  await writeFile(join(temporary, 'm4-sched.patch.yml'), buildScheduledPatchJson(), 'utf8')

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
install -m 0644 /opt/qualification/m4-sched.patch.yml /etc/dsh-im/m4-sched.patch.yml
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
install -m 0640 -o root -g dsh-im-single /opt/qualification/guidelines.md /var/lib/dsh-im-single/source/guidelines.md
install -m 0640 -o root -g dsh-im-single /opt/qualification/proposal.md /var/lib/dsh-im-single/source/proposal.md
chown dsh-im-single:dsh-im-single /var/lib/dsh-im-single
install -m 0644 /opt/qualification/dsh-im-a-single-daemon.service /etc/systemd/system/dsh-im-a-single-daemon.service
install -d -m 0755 /etc/systemd/system/dsh-im-a-single-daemon.service.d
cat > /etc/systemd/system/dsh-im-a-single-daemon.service.d/99-m4-sched.conf <<EOF
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=1
Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh
ExecStart=
ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1-single-daemon --patch /etc/dsh-im/m4-sched.patch.yml
StandardInput=file:${singleStdin}
StandardOutput=append:${singleStdout}
EOF
mkfifo ${singleStdin} && : > ${singleStdout}
chmod 0666 ${singleStdin} ${singleStdout}
systemctl daemon-reload
`)

  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.m4.slice2.qualification=true',
    '--network', 'none', '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  assertOk(/^[a-f0-9]{64}$/.test(id), 'Docker did not return container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')

  probe = new SchedProbe(singleStdin, singleStdout)
  await probe.attach()
  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => probe!.rows.some(row => row.type === 'ready'), 30000, 'daemon ready')
  const pid1 = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
  assertOk(pid1 > 0, `Expected active MainPID, got ${pid1}`)
  checks.push(`boot: systemd daemon ready (pid=${pid1})`)

  // 1. Inspect reconciled ScheduleService catalog & bindings.
  const initialInspect = await probe.command({ type: 'inspect' }, 'inspect_result')
  assertOk((initialInspect.catalog?.length ?? 0) === 2, `Expected 2 reconciled ScheduleService tasks, got ${initialInspect.catalog?.length}`)
  assertOk((initialInspect.bindings?.length ?? 0) === 2, `Expected 2 durable schedule bindings, got ${initialInspect.bindings?.length}`)
  const flowBinding = initialInspect.bindings!.find(b => b.dispatchId === 'qinghe-scheduled-flow')
  const agentBinding = initialInspect.bindings!.find(b => b.dispatchId === 'qinghe-scheduled-agent')
  assertOk(Boolean(flowBinding?.scheduleId && agentBinding?.scheduleId), 'Expected both flow and agent scheduleIds')
  checks.push(`reconcile: 2 recurring ScheduleService tasks bound (flow=${String(flowBinding?.scheduleId)}, agent=${String(agentBinding?.scheduleId)})`)

  // Publish initial committed Qinghe project snapshot v1 via owner route command.
  const publishRes = await probe.command({
    type: 'publish_snapshot',
    chatId: ALICE_DM,
    personId: ALICE_ID,
  }, 'publish_result')
  assertOk(publishRes !== undefined, 'Expected publish_result ack')
  checks.push('snapshot: published initial Qinghe project snapshot via owner route command')

  // 2. Fire scheduled Flow occurrence -> real WorkflowEngine + pinned snapshot + verified 1:1 DM to Alice.
  const flowOccAt = '2026-11-30T10:01:00.000Z'
  const flowFire = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-flow',
    occurrenceAt: flowOccAt,
  }, 'fire_result', 60000)
  assertOk(flowFire.occurrence?.status === 'sent', `Expected flow occurrence status=sent, got ${JSON.stringify(flowFire.occurrence)}`)
  assertOk(typeof flowFire.occurrence?.snapshotVersion === 'string' && flowFire.occurrence.snapshotVersion.length > 0, 'Expected pinned snapshotVersion')

  const sendsAfterFlow = await readJsonl(sendLog)
  assertOk(sendsAfterFlow.length === 1, `Expected 1 DM send after flow occurrence, got ${sendsAfterFlow.length}`)
  assertOk(sendsAfterFlow[0]?.chatId === ALICE_DM, `Expected flow DM sent to ${ALICE_DM}, got ${String(sendsAfterFlow[0]?.chatId)}`)
  assertOk(String(sendsAfterFlow[0]?.text ?? '').includes('SCHEDULED_FLOW_DIGEST_OK'), 'Expected Flow summary text in Alice DM')
  assertOk(String(sendsAfterFlow[0]?.text ?? '').includes(`快照版本：${String(flowFire.occurrence?.snapshotVersion)}`), 'Expected pinned snapshot version in Alice DM')
  checks.push(`flow-delivery: WorkflowEngine Flow delivered to Alice verified 1:1 DM (snapshot=${String(flowFire.occurrence?.snapshotVersion)})`)

  // 3. Trigger scheduled Agent occurrence through ScheduleService.run() -> delivered to Bob's verified 1:1 DM.
  const agentRun = await probe.command({
    type: 'trigger_now',
    dispatchId: 'qinghe-scheduled-agent',
  }, 'trigger_result', 60000)
  assertOk(agentRun.occurrence?.status === 'sent', `Expected agent occurrence status=sent, got ${JSON.stringify(agentRun.occurrence)}`)
  const sendsAfterAgent = await readJsonl(sendLog)
  assertOk(sendsAfterAgent.length === 2, `Expected 2 total DM sends after agent trigger, got ${sendsAfterAgent.length}`)
  assertOk(sendsAfterAgent[1]?.chatId === BOB_DM, `Expected agent DM sent to ${BOB_DM}, got ${String(sendsAfterAgent[1]?.chatId)}`)
  assertOk(String(sendsAfterAgent[1]?.text ?? '').includes('SCHEDULED_AGENT_DIGEST_OK'), 'Expected Agent summary text in Bob DM')

  const inspectAfterAgent = await probe.command({ type: 'inspect' }, 'inspect_result')
  const agentHistory = inspectAfterAgent.histories?.[String(agentBinding?.scheduleId)] ?? []
  assertOk(agentHistory.length >= 1, `Expected ScheduleService deliveryHistory receipt for agent schedule, got ${agentHistory.length}`)
  checks.push('agent-delivery: ScheduleService.run() delivered bound Agent digest to Bob DM and recorded ScheduleService history')

  // 4. Restart daemon via systemd & prove zero duplicate ScheduleIds + duplicate occurrence idempotency.
  const llmCountBeforeRestart = (await readJsonl(llmLog)).length
  const sendsBeforeRestart = (await readJsonl(sendLog)).length
  await inside('systemctl', 'restart', singleUnit)
  await waitFor(async () => {
    const pid = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
    return pid > 0 && pid !== pid1 && probe!.rows.some(row => row.type === 'ready' && row.pid === pid)
  }, 30000, 'daemon restart ready')
  const pid2 = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))

  const afterRestartInspect = await probe.command({ type: 'inspect' }, 'inspect_result')
  assertOk((afterRestartInspect.catalog?.length ?? 0) === 2, `Expected still 2 ScheduleService tasks after restart, got ${afterRestartInspect.catalog?.length}`)
  const flowBindingAfter = afterRestartInspect.bindings!.find(b => b.dispatchId === 'qinghe-scheduled-flow')
  assertOk(flowBindingAfter?.scheduleId === flowBinding?.scheduleId, 'Expected exact same ScheduleId reused across restart')

  const dupFire = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-flow',
    occurrenceAt: flowOccAt,
  }, 'fire_result')
  assertOk(dupFire.occurrence?.status === 'sent', 'Expected duplicate occurrence to return existing sent status')
  assertOk((await readJsonl(llmLog)).length === llmCountBeforeRestart, 'Expected 0 extra LLM calls on duplicate occurrence fire')
  assertOk((await readJsonl(sendLog)).length === sendsBeforeRestart, 'Expected 0 duplicate DM sends on duplicate occurrence fire')
  checks.push(`restart-idempotency: systemd restart (pid ${pid1}->${pid2}) reused exact ScheduleIds with 0 duplicate runs/sends`)

  // 5. Authentic Linux SIGKILL mid-send -> systemd auto-restarts -> occurrence held in `uncertain` with 0 auto-replay!
  await writeFile(join(temporary, 'fault.json'), JSON.stringify({ kind: 'sigkill_mid_send', chatId: ALICE_DM }) + '\n')
  await docker(['cp', join(temporary, 'fault.json'), `${id}:${sendFaultPath}`])
  await inside('chown', 'dsh-im-single:dsh-im-single', sendFaultPath)

  const uncertainOccAt = '2026-11-30T10:02:00.000Z'
  probe.sendRaw({ type: 'fire_occurrence', dispatchId: 'qinghe-scheduled-flow', occurrenceAt: uncertainOccAt, id: 'kill-cmd' })

  await waitFor(async () => {
    const pid = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
    return pid > 0 && pid !== pid2 && probe!.rows.some(row => row.type === 'ready' && row.pid === pid)
  }, 45000, 'systemd restart after mid-send SIGKILL')
  const pid3 = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))

  const afterKillInspect = await probe.command({ type: 'inspect' }, 'inspect_result')
  const uncertainOcc = afterKillInspect.occurrences?.find(o => o.occurrenceKey === `scheduled:qinghe-scheduled-flow:${uncertainOccAt}`)
  assertOk(uncertainOcc?.status === 'uncertain', `Expected interrupted send held in uncertain, got ${JSON.stringify(uncertainOcc)}`)
  assertOk(uncertainOcc?.reason === 'send_in_flight', `Expected reason=send_in_flight, got ${String(uncertainOcc?.reason)}`)

  const sendsBeforeReplayProbe = (await readJsonl(sendLog)).length
  const replayAttempt = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-flow',
    occurrenceAt: uncertainOccAt,
  }, 'fire_result')
  assertOk(replayAttempt.occurrence?.status === 'uncertain', 'Expected uncertain send to remain held without auto-replay')
  assertOk((await readJsonl(sendLog)).length === sendsBeforeReplayProbe, 'Expected 0 auto-replayed sends for uncertain occurrence')
  checks.push(`sigkill-uncertain-hold: mid-send SIGKILL (pid ${pid2}->${pid3}) held occurrence in uncertain with 0 auto-replay`)

  // 6. Recipient authority: revoke Bob's DM binding -> suppressed before execution (0 LLM, 0 sends).
  await probe.command({ type: 'revoke_binding', personId: BOB_ID }, 'revoke_result')
  const llmBeforeRevoked = (await readJsonl(llmLog)).length
  const sendsBeforeRevoked = (await readJsonl(sendLog)).length
  const revokedOccAt = '2026-11-30T10:03:00.000Z'
  const revokedFire = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-agent',
    occurrenceAt: revokedOccAt,
  }, 'fire_result')
  assertOk(revokedFire.occurrence?.status === 'suppressed', `Expected revoked binding suppressed, got ${JSON.stringify(revokedFire.occurrence)}`)
  assertOk((await readJsonl(llmLog)).length === llmBeforeRevoked, 'Expected 0 LLM calls when recipient DM binding is revoked')
  assertOk((await readJsonl(sendLog)).length === sendsBeforeRevoked, 'Expected 0 sends when recipient DM binding is revoked')
  checks.push('authority-revoked: revoked recipient DM binding suppressed before execution (0 LLM, 0 sends)')

  // 7. Crossed-chat / group-shaped destination check: verifyPrivateDmChat returns chat_mode='group' -> suppressed pre-send (0 sends).
  await writeFile(join(temporary, 'dm-modes.json'), JSON.stringify({
    [ALICE_DM]: { chatMode: 'group', memberId: ALICE_ID },
  }) + '\n')
  await docker(['cp', join(temporary, 'dm-modes.json'), `${id}:${dmModeOverridePath}`])
  await inside('chown', 'dsh-im-single:dsh-im-single', dmModeOverridePath)

  const sendsBeforeGroupMode = (await readJsonl(sendLog)).length
  const groupModeOccAt = '2026-11-30T10:04:00.000Z'
  const groupModeFire = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-flow',
    occurrenceAt: groupModeOccAt,
  }, 'fire_result', 60000)
  assertOk(groupModeFire.occurrence?.status === 'suppressed', `Expected group-shaped destination suppressed, got ${JSON.stringify(groupModeFire.occurrence)}`)
  assertOk(String(groupModeFire.occurrence?.reason ?? '').includes('group'), `Expected group reason, got ${String(groupModeFire.occurrence?.reason)}`)
  assertOk((await readJsonl(sendLog)).length === sendsBeforeGroupMode, 'Expected 0 sends when destination chat_mode is group')
  checks.push('authority-p2p-check: group-shaped destination rejected by verifyPrivateDmChat before send (0 sends)')

  // 8. Cross-recipient restart regression + real ScheduleService.history() check:
  // Restore p2p mode, execute occurrence for Alice, SIGKILL right before send (status='executed', revision=1),
  // replace rule recipient in-place with valid Charlie (same revision=1), restart systemd ->
  // old Alice occurrence MUST suppress with 0 old-text sends to Charlie, while Charlie's future occurrence delivers legitimately!
  await inside('rm', '-f', dmModeOverridePath)
  await writeFile(join(temporary, 'fault-before-send.json'), JSON.stringify({ kind: 'sigkill_before_send', chatId: ALICE_DM }) + '\n')
  await docker(['cp', join(temporary, 'fault-before-send.json'), `${id}:${sendFaultPath}`])
  await inside('chown', 'dsh-im-single:dsh-im-single', sendFaultPath)

  const crossOccAt = '2026-11-30T10:05:00.000Z'
  const sendsBeforeCross = (await readJsonl(sendLog)).length
  probe.sendRaw({ type: 'fire_occurrence', dispatchId: 'qinghe-scheduled-flow', occurrenceAt: crossOccAt, id: 'cross-kill' })
  await waitFor(async () => {
    const pid = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
    return pid > 0 && pid !== pid3 && probe!.rows.some(row => row.type === 'ready' && row.pid === pid)
  }, 45000, 'systemd restart after pre-send SIGKILL')
  const pid4 = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))

  // Verify the occurrence persisted as `executed` for Alice (revision=1) before replacing rule recipient with Charlie.
  const preSwapInspect = await probe.command({ type: 'inspect' }, 'inspect_result')
  const preSwapOcc = preSwapInspect.occurrences?.find(o => o.occurrenceKey === `scheduled:qinghe-scheduled-flow:${crossOccAt}`)
  assertOk(preSwapOcc?.status === 'executed', `Expected pre-swap status=executed, got ${JSON.stringify(preSwapOcc)}`)
  assertOk(preSwapOcc?.pinnedBindingRevision === 1, `Expected pinnedBindingRevision=1, got ${JSON.stringify(preSwapOcc)}`)

  // Replace rule recipient in-place from Alice -> valid Charlie (also binding revision=1!) and restart systemd.
  const swappedPatch = await readFile(join(temporary, 'm4-sched.patch.yml'), 'utf8')
  const swappedParsed = JSON.parse(swappedPatch) as Array<Record<string, unknown>>
  const rtEntry = swappedParsed.find(entry => entry.id === 'im-runtime') as {
    config: { scheduledDispatches: { rules: Array<Record<string, unknown>> } }
  }
  const flowRule = rtEntry.config.scheduledDispatches.rules.find(r => r.dispatchId === 'qinghe-scheduled-flow')!
  flowRule.recipient = { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: CHARLIE_ID }
  flowRule.dmChatId = CHARLIE_DM
  await writeFile(join(temporary, 'm4-sched-swapped.patch.yml'), JSON.stringify(swappedParsed, null, 2), 'utf8')
  await docker(['cp', join(temporary, 'm4-sched-swapped.patch.yml'), `${id}:/etc/dsh-im/m4-sched.patch.yml`])
  await inside('systemctl', 'restart', singleUnit)
  await waitFor(async () => {
    const pid = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
    return pid > 0 && pid !== pid4 && probe!.rows.some(row => row.type === 'ready' && row.pid === pid)
  }, 45000, 'systemd restart after cross-recipient rule swap')

  // Resuming Alice's interrupted executed occurrence against Charlie's rule MUST suppress with 0 sends!
  const crossResume = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-flow',
    occurrenceAt: crossOccAt,
  }, 'fire_result')
  assertOk(crossResume.occurrence?.status === 'suppressed', `Expected cross-recipient resume suppressed, got ${JSON.stringify(crossResume.occurrence)}`)
  assertOk((await readJsonl(sendLog)).length === sendsBeforeCross, 'Expected 0 old-text sends after cross-recipient rule swap')

  // Future occurrence for Charlie executes and delivers legitimately ONLY to CHARLIE_DM!
  const charlieFutureOccAt = '2026-11-30T10:06:00.000Z'
  const charlieFutureFire = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-flow',
    occurrenceAt: charlieFutureOccAt,
  }, 'fire_result', 60000)
  assertOk(charlieFutureFire.occurrence?.status === 'sent', `Expected Charlie future occurrence sent, got ${JSON.stringify(charlieFutureFire.occurrence)}`)
  const allSendsAfterCross = await readJsonl(sendLog)
  assertOk(
    allSendsAfterCross.filter(s => s.chatId === CHARLIE_DM).length === 1,
    'Expected exactly 1 legitimate send to Charlie DM for future occurrence',
  )

  // Verify real ScheduleService.history() contains ZERO suppressed/uncertain phantom entries (only genuine confirmed runs)!
  const finalInspect = await probe.command({ type: 'inspect' }, 'inspect_result')
  const flowScheduleId = finalInspect.bindings?.find(b => b.dispatchId === 'qinghe-scheduled-flow')?.scheduleId as string
  const finalFlowHistory = (finalInspect.histories?.[flowScheduleId] ?? []) as Array<{ targetSessionId?: string }>
  assertOk(
    finalFlowHistory.every(h => !(h.targetSessionId ?? '').startsWith('scheduled-suppressed:')
      && !(h.targetSessionId ?? '').startsWith('scheduled-pending:')),
    `Found phantom sessionId in ScheduleService history: ${JSON.stringify(finalFlowHistory)}`,
  )
  checks.push(
    'cross-recipient-fence-and-honest-history: interrupted Alice occurrence suppressed after swap to valid Charlie '
    + '(same revision=1, 0 old-text sends), future Charlie occurrence delivered legitimately, '
    + 'and ScheduleService.history() has 0 phantom records',
  )

  // 9. Route toggle continuity across real systemd restarts: schedule-only -> both (groupToDm + scheduledDispatches) -> schedule-only.
  // Bob was durably revoked (revision 2) in Check 6; Charlie is active (revision 1) from Check 8.
  const pid5 = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
  const bothRoutesParsed = JSON.parse(await readFile(join(temporary, 'm4-sched-swapped.patch.yml'), 'utf8')) as Array<Record<string, unknown>>
  const bothRtEntry = bothRoutesParsed.find(entry => entry.id === 'im-runtime') as {
    config: Record<string, unknown>
  }
  bothRtEntry.config.groupToDm = {
    enabled: true,
    groupChatId: 'oc_group_sched_toggle',
    target: { kind: 'flow', workflowId: 'qinghe-application-checklist', workflowVersion: '1.0.0' },
    privateBindings: [
      { person: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: ALICE_ID }, dmChatId: ALICE_DM },
      { person: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: BOB_ID }, dmChatId: BOB_DM },
      { person: { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: CHARLIE_ID }, dmChatId: CHARLIE_DM },
    ],
  }
  await writeFile(join(temporary, 'm4-sched-both.patch.yml'), JSON.stringify(bothRoutesParsed, null, 2), 'utf8')
  await docker(['cp', join(temporary, 'm4-sched-both.patch.yml'), `${id}:/etc/dsh-im/m4-sched.patch.yml`])
  await inside('systemctl', 'restart', singleUnit)
  await waitFor(async () => {
    const pid = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
    return pid > 0 && pid !== pid5 && probe!.rows.some(row => row.type === 'ready' && row.pid === pid)
  }, 45000, 'systemd restart with both routes enabled')
  const pid6 = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))

  const bothInspect = await probe.command({ type: 'inspect' }, 'inspect_result')
  assertOk(bothInspect.sharedAuthority === true, 'Expected GroupDmRouter and ScheduledDispatchController to share one authority')
  const bobBothBinding = bothInspect.dmBindings?.find(b => b.dmChatId === BOB_DM)
  const charlieBothBinding = bothInspect.dmBindings?.find(b => b.dmChatId === CHARLIE_DM)
  assertOk(
    bobBothBinding?.status === 'revoked' && bobBothBinding?.revision === 2,
    `Expected Bob revoked at revision 2 under both routes, got ${JSON.stringify(bobBothBinding)}`,
  )
  assertOk(
    charlieBothBinding?.status === 'active' && charlieBothBinding?.revision === 1,
    `Expected Charlie active at revision 1 under both routes, got ${JSON.stringify(charlieBothBinding)}`,
  )

  // Toggle back to schedule-only (exact same config as pre-toggle) and restart systemd.
  await docker(['cp', join(temporary, 'm4-sched-swapped.patch.yml'), `${id}:/etc/dsh-im/m4-sched.patch.yml`])
  await inside('systemctl', 'restart', singleUnit)
  await waitFor(async () => {
    const pid = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))
    return pid > 0 && pid !== pid6 && probe!.rows.some(row => row.type === 'ready' && row.pid === pid)
  }, 45000, 'systemd restart back to schedule-only')
  const pid7 = Number(await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit))

  const backInspect = await probe.command({ type: 'inspect' }, 'inspect_result')
  const bobBackBinding = backInspect.dmBindings?.find(b => b.dmChatId === BOB_DM)
  const charlieBackBinding = backInspect.dmBindings?.find(b => b.dmChatId === CHARLIE_DM)
  assertOk(
    bobBackBinding?.status === 'revoked' && bobBackBinding?.revision === 2,
    `Expected Bob revoked at revision 2 after returning to schedule-only, got ${JSON.stringify(bobBackBinding)}`,
  )
  assertOk(
    charlieBackBinding?.status === 'active' && charlieBackBinding?.revision === 1,
    `Expected Charlie active at revision 1 after returning to schedule-only, got ${JSON.stringify(charlieBackBinding)}`,
  )

  // Already-revoked Bob MUST suppress with 0 LLM calls and 0 sends after toggling back to schedule-only.
  const llmBeforeToggleBob = (await readJsonl(llmLog)).length
  const sendsBeforeToggleBob = (await readJsonl(sendLog)).length
  const bobAfterToggle = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-agent',
    occurrenceAt: '2026-11-30T10:07:00.000Z',
  }, 'fire_result')
  assertOk(
    bobAfterToggle.occurrence?.status === 'suppressed',
    `Expected revoked Bob suppressed after route toggle, got ${JSON.stringify(bobAfterToggle.occurrence)}`,
  )
  assertOk((await readJsonl(llmLog)).length === llmBeforeToggleBob, 'Expected 0 LLM calls for revoked Bob after route toggle')
  assertOk((await readJsonl(sendLog)).length === sendsBeforeToggleBob, 'Expected 0 sends for revoked Bob after route toggle')

  // Active Charlie retains positive binding continuity and delivers cleanly after toggling back to schedule-only.
  const charlieAfterToggle = await probe.command({
    type: 'fire_occurrence',
    dispatchId: 'qinghe-scheduled-flow',
    occurrenceAt: '2026-11-30T10:08:00.000Z',
  }, 'fire_result', 60000)
  assertOk(
    charlieAfterToggle.occurrence?.status === 'sent',
    `Expected active Charlie sent after route toggle, got ${JSON.stringify(charlieAfterToggle.occurrence)}`,
  )
  const charlieSendsAfterToggle = (await readJsonl(sendLog)).filter(s => s.chatId === CHARLIE_DM)
  assertOk(
    charlieSendsAfterToggle.length === 2,
    `Expected 2 total legitimate sends to Charlie DM after route toggle, got ${charlieSendsAfterToggle.length}`,
  )
  checks.push(
    `route-toggle-authority-continuity: schedule-only -> both -> schedule-only (pid ${pid5}->${pid6}->${pid7}) `
    + 'preserved Bob revoked rev 2 (0 LLM, 0 sends) and Charlie active rev 1 delivery continuity',
  )

  console.log(JSON.stringify({
    result: 'passed',
    suite: 'm4-slice2-scheduled-delivery',
    container: name,
    image,
    artifact,
    fixture: stagedFixture,
    checks,
  }, null, 2))
} catch (error) {
  failure = error
  if (container) {
    try {
      const journal = await inside('journalctl', '-u', singleUnit, '-n', '60', '--no-pager')
      console.error('--- systemd journal ---\n', journal)
    } catch {
      // Ignore journal fetch failures during error cleanup.
    }
  }
} finally {
  probe?.close()
  const errors: unknown[] = []
  if (failure) errors.push(failure)
  if (container) {
    try { await docker(['rm', '-f', container]) } catch (error) { errors.push(error) }
  }
  await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'M4 Slice 2 scheduled delivery Linux qualification failed')
}
