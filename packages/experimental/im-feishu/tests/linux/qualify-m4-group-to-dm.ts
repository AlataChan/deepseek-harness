/**
 * Isolated Docker Desktop Linux qualification for M4 Slice 1:
 * Boots the real installed `dsh --profile tenant-a-stage1-single-daemon` systemd unit
 * with opt-in `groupToDm` (`DispatchTarget: flow` on real `WorkflowEngine`, then `DispatchTarget: agent`)
 * using two human participants (Participant A = paired owner, Participant B = reader unpaired->paired->rotated->revoked)
 * and proves on authentic Linux systemd (`--network none`):
 * 1. Paired group `@mention` with `DispatchTarget: flow` -> verified cited checklist delivered ONLY
 *    to Participant A's private DM + bounded group-safe status notice (zero private text in group) + duplicate ignored.
 * 2. Allowlisted group & exact bot `@mention` enforcement (`@all` and chatter ignored, 0 LLM calls).
 * 3. Unpaired Participant B -> deterministic bounded pairing guidance (0 LLM calls, 0 DM send) ->
 *    dynamic pairing -> verified private DM delivery ONLY to Participant B's DM.
 * 4. Stale/rotated DM binding during in-flight work + revoked binding -> fails closed before send (0 DM send, 0 group leak).
 * 5. Authentic Linux `SIGKILL` mid-DM-send -> systemd restart -> held in `unknown`/`uncertain` without auto-replay
 *    and bounded group status notice withheld.
 * 6. Typed `DispatchTarget: agent` mode -> routes group `@mention` through plain bound `Agent` to requester DM only.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const stagedGuidelines = process.argv[5] ?? '/Users/apple/.local/share/dsh-m2-s4/live-staging/source/guidelines.md'
const here = fileURLToPath(new URL('./', import.meta.url))
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const name = `dsh-m4-qual-${randomUUID().slice(0, 8)}`
const temporary = await mkdtemp(join(tmpdir(), 'dsh-m4-qual-'))
const singleUnit = 'dsh-im-a-single-daemon.service'
const singleStdin = '/run/dsh-m4-single.in'
const singleStdout = '/run/dsh-m4-single.out'
const llmLog = '/var/lib/dsh-im-single/m4-llm-calls.jsonl'
const sendLog = '/var/lib/dsh-im-single/m4-sends.jsonl'
const sendFaultPath = '/var/lib/dsh-im-single/m4-send-fault.json'
const settleFaultPath = '/var/lib/dsh-im-single/m4-settle-fault.json'

const APP_ID = 'synthetic-m4-app'
const TENANT_ID = 'synthetic-m4-org'
const GROUP_CHAT = 'oc_group_qinghe_m4'
const OTHER_GROUP_CHAT = 'oc_other_group_m4'
const BOT_OPEN_ID = 'ou_bot_qinghe_m4'
const ALICE_ID = 'ou_alice_m4'
const ALICE_DM = 'oc_dm_alice_m4'
const BOB_ID = 'ou_bob_m4'
const BOB_DM = 'oc_dm_bob_m4'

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
  readonly ok?: boolean
  readonly result?: { readonly code: number; readonly msg: string }
  readonly bindings?: readonly Record<string, unknown>[]
  readonly dispatches?: readonly Record<string, unknown>[]
}

class M4Probe {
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

  async deliver(params: {
    readonly id: string
    readonly eventId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly senderOpenId: string
    readonly text: string
    readonly mentions?: readonly Record<string, unknown>[]
    readonly expectedMsg?: 'admitted' | 'duplicate_admitted'
    readonly expectedMsgPrefix?: string
  }): Promise<void> {
    this.sendRaw({ type: 'deliver', ...params })
    await waitFor(async () => this.rows.some(r => r.type === 'ack' && r.id === params.id), 30000, `ack ${params.id}`)
    const ack = this.rows.find(r => r.type === 'ack' && r.id === params.id)
    if (params.expectedMsgPrefix !== undefined) {
      assertOk(
        ack?.result?.code === 0 && ack.result.msg.startsWith(params.expectedMsgPrefix),
        `Unexpected ack for ${params.id}: ${JSON.stringify(ack)}`,
      )
      return
    }
    const expected = params.expectedMsg ?? 'admitted'
    assertOk(ack?.result?.code === 0 && ack.result.msg === expected, `Unexpected ack for ${params.id}: ${JSON.stringify(ack)}`)
  }

  async admin(payload: Record<string, unknown>): Promise<ProbeRow> {
    const id = `adm-${randomUUID().slice(0, 8)}`
    this.sendRaw({ ...payload, id })
    await waitFor(
      async () => this.rows.some(r => (r.type === 'admin_ack' || r.type === 'admin_state') && r.id === id),
      20000,
      `admin ${String(payload.type)}`,
    )
    return this.rows.find(r => (r.type === 'admin_ack' || r.type === 'admin_state') && r.id === id)!
  }

  sentTo(chatId: string): readonly ProbeRow[] {
    return this.rows.filter(r => r.type === 'sent' && r.chatId === chatId)
  }

  async waitSentTo(chatId: string, expectedCount: number, label: string): Promise<ProbeRow> {
    await waitFor(async () => this.sentTo(chatId).length >= expectedCount, 60000, label)
    return this.sentTo(chatId)[expectedCount - 1]!
  }

  async close(): Promise<void> {
    this.feeder?.stdin?.end()
    this.feeder?.kill('SIGTERM')
    this.tail?.kill('SIGTERM')
    this.feeder = undefined
    this.tail = undefined
  }
}

async function mainPid(): Promise<number> {
  return Number((await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit)).trim())
}

async function waitRestart(prevPid: number, label: string): Promise<number> {
  await waitFor(async () => {
    try {
      const pid = await mainPid()
      return pid > 0 && pid !== prevPid && (await inside('systemctl', 'is-active', singleUnit)) === 'active'
    } catch { return false }
  }, 45000, label)
  return mainPid()
}

async function readJsonl(path: string): Promise<Array<Record<string, unknown>>> {
  const raw = await inside('bash', '-c', `test -f ${path} && cat ${path} || true`)
  return raw.split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>)
}

async function querySqliteRows(
  dbPath: string,
  domainName: string,
  tableName: string,
): Promise<Array<{ key: string; value: Record<string, unknown> }>> {
  const sqlTable = `u_${domainName}_${tableName}`
  const script = [
    "import { DatabaseSync } from 'node:sqlite';",
    `const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });`,
    `const rows = db.prepare('SELECT key, value FROM ${sqlTable} ORDER BY key').all();`,
    'db.close();',
    'console.log(JSON.stringify(rows.map(r => ({ key: r.key, value: JSON.parse(r.value) }))));',
  ].join(' ')
  const raw = await inside('node', '--input-type=module', '-e', script)
  return JSON.parse(raw) as Array<{ key: string; value: Record<string, unknown> }>
}

const alicePerson = {
  provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: ALICE_ID,
}
const bobPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: BOB_ID,
}

const bindings = [
  {
    provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: ALICE_DM,
    senderId: ALICE_ID, senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', APP_ID, TENANT_ID, ALICE_DM, ALICE_ID]),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
  },
  {
    provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: BOB_DM,
    senderId: BOB_ID, senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', APP_ID, TENANT_ID, BOB_DM, BOB_ID]),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
  },
  // Intentionally misconfigured group-shaped operator row paired with groupToDm.privateBindings for Check 0.
  {
    provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: OTHER_GROUP_CHAT,
    senderId: BOB_ID, senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', APP_ID, TENANT_ID, OTHER_GROUP_CHAT, BOB_ID]),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
  },
]

function buildPatchJson(target: Record<string, unknown>): string {
  return JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im-single/sessions', compression: 'none' } },
    { id: 'sandbox-policy', config: { mode: 'danger-full-access', workspaceRoot: '/var/lib/dsh-im-single/workspace' } },
    { id: 'permission', disabled: true },
    {
      id: 'im-runtime',
      inject: ['agents', 'sessions', 'sessionPersistence', 'storage', 'tools', 'workflowEngine'],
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
        assistant: { assistantId: 'assistant-a', chatId: ALICE_DM, projectCode: 'project-a', person: alicePerson },
        project: {
          projectCode: 'project-a',
          sourcePath: '/var/lib/dsh-im-single/source',
          publishRoot: '/var/lib/dsh-im-single/publish',
          guidelinesFile: 'guidelines.md',
          owners: [alicePerson],
          readers: [bobPerson],
        },
        checklistFlow: {
          enabled: true,
          executor: 'workflow-engine',
          maxSnapshotFiles: 32,
          maxSnapshotFileBytes: 131072,
          maxExcerptChars: 4000,
        },
        groupToDm: {
          enabled: true,
          groupChatId: GROUP_CHAT,
          target,
          unpairedPolicy: 'pairing_guidance',
          groupStatusNotice: true,
          privateBindings: [
            { person: alicePerson, dmChatId: ALICE_DM },
            // Second matching group-shaped config row for Check 0 crossed-chat negative proof.
            { person: bobPerson, dmChatId: OTHER_GROUP_CHAT },
          ],
        },
      },
    },
    {
      id: 'im-gateway',
      inject: ['storage', 'imRuntime', 'imGatewayExternalFixture'],
      config: {
        gatewayId: 'im-gateway-single-daemon',
        ingressStateDirectory: '/var/lib/dsh-im-single/ingress',
        targetTenantId: 'tenant-a',
        operatorBindings: bindings,
        dispatchIntervalMs: 150,
        shutdownTimeoutMs: 10000,
        cardChannelWorkspace: '/var/lib/dsh-im-single/workspace',
        channel: {
          kind: 'feishu',
          appId: APP_ID,
          appSecret: 'm4-secret',
          pingTimeoutSeconds: 15,
          projectGroup: {
            appId: APP_ID,
            tenantId: TENANT_ID,
            chatId: GROUP_CHAT,
            botOpenId: BOT_OPEN_ID,
            operatorId: 'operator-feishu-a',
            targetTenantId: 'tenant-a',
          },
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
    { insert: [
      {
        id: 'm4-group-dm-fixture',
        name: '/opt/qualification/m4-group-dm-fixture.mjs',
        config: {
          expectedAppId: APP_ID,
          tenantId: TENANT_ID,
          provider: 'deepseek-official',
          llmLog,
          sendLog,
          sendFaultPath,
          settleFaultPath,
        },
      },
    ] },
  ], null, 2)
}

const botMention = [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: '小绿鲸' }]

try {
  const examples = join(repo, 'packages/experimental/im-feishu/examples')
  await copyFile(join(examples, 'systemd/system/dsh-im-a-single-daemon.service'), join(temporary, 'dsh-im-a-single-daemon.service'))
  await copyFile(join(examples, 'tmpfiles.d/dsh-im-single-daemon.conf'), join(temporary, 'dsh-im-single-daemon.conf'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/package.json'), join(temporary, 'single-pkg.json'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/cordis.patch.yml'), join(temporary, 'single-patch.yml'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/assistants.example.json'), join(temporary, 'assistants.json'))
  await copyFile(join(here, 'm4-group-dm-fixture.mjs'), join(temporary, 'm4-group-dm-fixture.mjs'))

  let guidelines: string
  try {
    guidelines = await readFile(stagedGuidelines, 'utf8')
  } catch {
    guidelines = '# 清禾合成申报材料指南\n- 须提供项目申报书、预算表及财务审计报告。\n'
  }
  assertOk(guidelines.length > 0, `Staged guidelines file is empty: ${stagedGuidelines}`)
  await writeFile(join(temporary, 'guidelines.md'), guidelines, 'utf8')
  await writeFile(join(temporary, 'proposal.md'), [
    '# 清禾生态基金 2026 项目申报书（测试样本）',
    '- 项目名称：清禾湿地保护志愿监测计划',
    '- 预算说明：已完成年度预算与财务合规核验。',
    '',
  ].join('\n'), 'utf8')

  const bindingsEnv = JSON.stringify(bindings).replaceAll('\\', '\\\\')
  await writeFile(
    join(temporary, 'single-daemon.env'),
    `DEEPSEEK_API_KEY=m4-deepseek\nFEISHU_APP_ID=${APP_ID}\nFEISHU_APP_SECRET=m4-secret\nDSH_IM_OPERATOR_BINDINGS=${bindingsEnv}\n`,
  )

  await writeFile(
    join(temporary, 'm4-flow.patch.yml'),
    buildPatchJson({
      kind: 'flow',
      workflowId: 'qinghe-application-checklist',
      workflowVersion: '1.0.0',
    }),
    'utf8',
  )
  await writeFile(
    join(temporary, 'm4-agent.patch.yml'),
    buildPatchJson({
      kind: 'agent',
      assistantId: 'assistant-a',
    }),
    'utf8',
  )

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
install -m 0644 /opt/qualification/m4-flow.patch.yml /etc/dsh-im/m4-active.patch.yml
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
cat > /etc/systemd/system/dsh-im-a-single-daemon.service.d/99-m4-qual.conf <<EOF
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=1
Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh
ExecStart=
ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1-single-daemon --patch /etc/dsh-im/m4-active.patch.yml
StandardInput=file:${singleStdin}
StandardOutput=append:${singleStdout}
EOF
mkfifo ${singleStdin} && : > ${singleStdout}
chmod 0666 ${singleStdin} ${singleStdout}
systemctl daemon-reload
`)

  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.m4.run=group-to-dm-qual',
    '--network', 'none', '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  assertOk(/^[a-f0-9]{64}$/.test(id), 'Docker did not return container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')

  const probe = new M4Probe(singleStdin, singleStdout)
  await probe.attach()

  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => (await inside('systemctl', 'is-active', singleUnit)) === 'active', 30000, 'daemon active')
  await waitFor(async () => probe.rows.some(r => r.type === 'ready'), 45000, 'M4 daemon ready')
  const pid1 = await mainPid()
  checks.push(`boot: systemd active pid=${pid1}`)

  // Publish initial Qinghe snapshot via owner private DM `im-op:refresh`.
  await probe.deliver({
    id: 'm4-refresh',
    eventId: 'evt-m4-refresh',
    chatId: ALICE_DM,
    chatType: 'p2p',
    senderOpenId: ALICE_ID,
    text: 'im-op:refresh',
  })
  const refreshReply = await probe.waitSentTo(ALICE_DM, 1, 'owner refresh snapshot')
  assertOk(refreshReply.text?.includes('v1') === true, `Unexpected refresh reply: ${refreshReply.text}`)
  checks.push(`snapshot: published ${refreshReply.text?.trim()}`)

  // CHECK 0: Crossed-chat negative proof BEFORE any detailed send (two matching group-shaped config rows for Bob).
  await probe.deliver({
    id: 'm4-c0-crossed-chat',
    eventId: 'evt-m4-crossed-chat',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: BOB_ID,
    text: '@_user_1 请生成申报清单（不应发送到其他群）',
    mentions: botMention,
  })
  await waitFor(async () => {
    const rows = await querySqliteRows('/var/lib/dsh-im-single/ingress/ingress.sqlite', 'im_ingress', 'deliveries')
    const rec = rows.find(r => r.key.includes('evt-m4-crossed-chat'))?.value
    return rec?.outboxStatus === 'failed'
  }, 30000, 'crossed-chat group destination refusal')
  assertOk(probe.sentTo(OTHER_GROUP_CHAT).length === 0, 'LEAK: detailed result posted to OTHER_GROUP_CHAT!')
  assertOk(probe.sentTo(GROUP_CHAT).length === 0, 'Crossed-chat failure posted group sent-to-DM notice!')
  assertOk(probe.sentTo(ALICE_DM).length === 1, 'Crossed-chat failure leaked to Alice DM!')
  // Revoke Bob's misconfigured group-shaped binding so Bob starts unpaired for Check 3.
  await probe.admin({ type: 'admin_revoke_dm', senderOpenId: BOB_ID })
  checks.push('check0: crossed-chat group-shaped config rows rejected before detailed send (0 sends to other group)')

  // CHECK 1: Paired Participant A group @mention -> Flow (WorkflowEngine) -> DM only + bounded group status + duplicate ignored.
  await probe.deliver({
    id: 'm4-c1-first',
    eventId: 'evt-m4-flow-001',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '@_user_1 请运行清禾申报核对清单并私聊发送给我',
    mentions: botMention,
  })
  await probe.deliver({
    id: 'm4-c1-dup',
    eventId: 'evt-m4-flow-001',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '@_user_1 请运行清禾申报核对清单并私聊发送给我',
    mentions: botMention,
    expectedMsg: 'duplicate_admitted',
  })
  const aliceDm1 = await probe.waitSentTo(ALICE_DM, 2, 'Alice DM detailed Flow checklist')
  const groupNotice1 = await probe.waitSentTo(GROUP_CHAT, 1, 'Bounded group status notice 1')
  assertOk((aliceDm1.text ?? '').includes('PRIVATE_M4_FLOW_SECRET_SUMMARY'), 'Alice DM missing verified Flow checklist body')
  assertOk((aliceDm1.text ?? '').includes('qinghe-application-checklist@1.0.0'), 'Alice DM missing Flow header')
  assertOk((groupNotice1.text ?? '').includes('详细结果已发送至发起人已验证私聊'), 'Group notice missing DM-sent confirmation')
  assertOk((groupNotice1.text ?? '').includes('qinghe-application-checklist@1.0.0'), 'Group notice missing Flow target label')
  assertOk(!(groupNotice1.text ?? '').includes('PRIVATE_M4_FLOW_SECRET_SUMMARY'), 'LEAK: group notice contained private summary!')
  assertOk(!(groupNotice1.text ?? '').includes('PRIVATE_M4_FLOW_NOTE_NEVER_IN_GROUP'), 'LEAK: group notice contained private notes!')
  assertOk(probe.sentTo(BOB_DM).length === 0, 'Bob DM received Alice private result!')
  const llmAfterC1 = await readJsonl(llmLog)
  assertOk(llmAfterC1.length === 2 && llmAfterC1[1]?.isFlowPrompt === true, `Expected 2 Flow LLM calls (c0 + c1), got ${llmAfterC1.length}`)
  checks.push('check1: paired group @mention -> Flow (WorkflowEngine) -> Alice DM only + bounded group status + duplicate ignored')

  // CHECK 2: Allowlisted group exact bot @mention enforcement (@all and plain chatter ignored, 0 LLM calls).
  await probe.deliver({
    id: 'm4-c2-chatter',
    eventId: 'evt-m4-chatter',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '大家中午一起吃饭吗',
    mentions: [],
    expectedMsgPrefix: 'Ignored:',
  })
  await probe.deliver({
    id: 'm4-c2-atall',
    eventId: 'evt-m4-atall',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '@_all 通知所有人',
    mentions: [{ key: '@_all', id: { open_id: 'all' }, name: '所有人' }],
    expectedMsgPrefix: 'Ignored:',
  })
  await delay(1000)
  assertOk((await readJsonl(llmLog)).length === 2, 'Chatter or @all triggered LLM call!')
  assertOk(probe.sentTo(GROUP_CHAT).length === 1 && probe.sentTo(ALICE_DM).length === 2, 'Chatter or @all produced outbound reply!')
  checks.push('check2: exact bot @mention filter ignored chatter and @all (0 LLM, 0 sends)')

  // CHECK 3: Unpaired Participant B -> deterministic pairing guidance (0 LLM, 0 DM) -> dynamic pairing -> Bob DM only!
  await probe.deliver({
    id: 'm4-c3-unpaired-bob',
    eventId: 'evt-m4-bob-unpaired',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: BOB_ID,
    text: '@_user_1 我也想查申报清单',
    mentions: botMention,
  })
  const groupGuidance = await probe.waitSentTo(GROUP_CHAT, 2, 'Bob unpaired pairing guidance')
  assertOk(groupGuidance.text?.includes('建立一对一私聊') === true, `Unexpected pairing guidance: ${groupGuidance.text}`)
  assertOk((await readJsonl(llmLog)).length === 2, 'Unpaired Bob invoked LLM!')
  assertOk(probe.sentTo(BOB_DM).length === 0, 'Unpaired Bob received DM!')

  const pairAck = await probe.admin({ type: 'admin_upsert_dm', senderOpenId: BOB_ID, dmChatId: BOB_DM })
  assertOk(pairAck.ok === true, 'Failed to pair Bob DM binding')
  await probe.deliver({
    id: 'm4-c3-paired-bob',
    eventId: 'evt-m4-bob-paired',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: BOB_ID,
    text: '@_user_1 我已经绑定私聊，请运行清禾申报核对清单',
    mentions: botMention,
  })
  const bobDm1 = await probe.waitSentTo(BOB_DM, 1, 'Bob DM detailed Flow checklist')
  const groupNoticeBob = await probe.waitSentTo(GROUP_CHAT, 3, 'Bounded group status notice for Bob')
  assertOk(bobDm1.text?.includes('PRIVATE_M4_FLOW_SECRET_SUMMARY') === true, 'Bob DM missing verified Flow checklist')
  assertOk(probe.sentTo(ALICE_DM).length === 2, 'Alice DM unexpectedly received Bob private result!')
  assertOk(groupNoticeBob.text?.includes('PRIVATE_M4_FLOW_SECRET_SUMMARY') === false, 'LEAK: group notice leaked Bob private summary!')
  checks.push('check3: unpaired Bob received pairing guidance (0 LLM), then after pairing received private result ONLY in Bob DM')

  // CHECK 4: Stale/rotated DM binding between admission and send -> fails closed (0 DM send, 0 group leak)!
  await probe.admin({ type: 'admin_delay_llm', delayMs: 1200 })
  await probe.deliver({
    id: 'm4-c4-stale',
    eventId: 'evt-m4-bob-stale',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: BOB_ID,
    text: '@_user_1 请再次核对清单（将在发送前轮换绑定）',
    mentions: botMention,
  })
  await delay(300)
  await probe.admin({ type: 'admin_upsert_dm', senderOpenId: BOB_ID, dmChatId: 'oc_dm_bob_rotated' })
  await waitFor(async () => {
    const state = await probe.admin({ type: 'admin_inspect' })
    const row = state.dispatches?.find(d => String(d.deliveryKey).includes('evt-m4-bob-stale'))
    return row?.dmSendStatus === 'suppressed'
  }, 30000, 'stale binding suppression')
  assertOk(probe.sentTo(BOB_DM).length === 1, 'Stale binding sent to old Bob DM!')
  assertOk(probe.sentTo('oc_dm_bob_rotated').length === 0, 'Stale binding sent to rotated Bob DM!')
  assertOk(probe.sentTo(GROUP_CHAT).length === 3, 'Stale binding posted group sent-to-DM notice!')

  const llmBeforeRevoke = (await readJsonl(llmLog)).length
  await probe.admin({ type: 'admin_revoke_dm', senderOpenId: BOB_ID })
  await probe.deliver({
    id: 'm4-c4-revoked',
    eventId: 'evt-m4-bob-revoked',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: BOB_ID,
    text: '@_user_1 撤销后再次发起任务',
    mentions: botMention,
  })
  await probe.waitSentTo(GROUP_CHAT, 4, 'Revoked Bob pairing guidance')
  assertOk((await readJsonl(llmLog)).length === llmBeforeRevoke, 'Revoked Bob invoked LLM!')
  assertOk(probe.sentTo(BOB_DM).length === 1, 'Revoked Bob received DM!')
  checks.push('check4: stale/rotated DM binding suppressed before send (0 DM, 0 group leak) and revoked DM binding refused execution')

  // CHECK 5: Authentic Linux SIGKILL mid-DM-send -> restart -> held unknown/uncertain with 0 replay and withheld group notice.
  await inside('bash', '-lc', `cat > ${sendFaultPath} <<'EOF'\n{"chatId":"${ALICE_DM}","mode":"sigkill"}\nEOF\nchown dsh-im-single:dsh-im-single ${sendFaultPath}`)
  const aliceDmsBeforeKill = probe.sentTo(ALICE_DM).length
  const groupBeforeKill = probe.sentTo(GROUP_CHAT).length
  await probe.deliver({
    id: 'm4-c5-sigkill',
    eventId: 'evt-m4-alice-sigkill',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '@_user_1 请生成清单（将在私聊发送窗口注入 SIGKILL）',
    mentions: botMention,
  })
  const pid2 = await waitRestart(pid1, 'systemd restart after mid-DM-send SIGKILL')
  await waitFor(async () => probe.rows.some(r => r.type === 'ready' && r.pid === pid2), 45000, 'restarted daemon ready')
  await delay(1500)
  const ingressRows = await querySqliteRows('/var/lib/dsh-im-single/ingress/ingress.sqlite', 'im_ingress', 'deliveries')
  const killedDelivery = ingressRows.find(r => r.key.includes('evt-m4-alice-sigkill'))?.value
  assertOk(killedDelivery?.outboxStatus === 'unknown', `Expected outboxStatus=unknown after SIGKILL, got ${JSON.stringify(killedDelivery?.outboxStatus)}`)
  assertOk(killedDelivery?.groupNotice === undefined, 'Group notice was created despite unconfirmed DM send!')
  const runtimeDispatches = await querySqliteRows('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'im_group_dm_routing', 'dispatches')
  const killedDispatch = runtimeDispatches.find(r => r.key.includes('evt-m4-alice-sigkill'))?.value
  assertOk(killedDispatch?.dmSendStatus === 'unknown', `Expected dmSendStatus=unknown, got ${JSON.stringify(killedDispatch?.dmSendStatus)}`)
  assertOk(probe.sentTo(ALICE_DM).length === aliceDmsBeforeKill, 'SIGKILL-interrupted DM send was auto-replayed!')
  assertOk(probe.sentTo(GROUP_CHAT).length === groupBeforeKill, 'Group status notice was sent despite unconfirmed DM!')
  checks.push(`check5a: authentic Linux SIGKILL mid-DM-send (pid ${pid1}->${pid2}) held unknown/uncertain with 0 replay and withheld notice`)

  // CHECK 5b: Authentic Linux SIGKILL AFTER local DM success and BEFORE runtime/notice settlement -> restart recovers
  //           with EXACTLY 1 DM and EXACTLY 1 bounded group notice!
  await inside('bash', '-lc', `cat > ${settleFaultPath} <<'EOF'\n{"mode":"sigkill"}\nEOF\nchown dsh-im-single:dsh-im-single ${settleFaultPath}`)
  const dmsBefore5b = probe.sentTo(ALICE_DM).length
  const grpBefore5b = probe.sentTo(GROUP_CHAT).length
  await probe.deliver({
    id: 'm4-c5b-post-dm-sigkill',
    eventId: 'evt-m4-alice-post-dm-sigkill',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '@_user_1 请生成清单（在私聊确认落盘后、运行时对账前注入 SIGKILL）',
    mentions: botMention,
  })
  const pid2b = await waitRestart(pid2, 'systemd restart after post-DM-success SIGKILL')
  await waitFor(async () => probe.rows.some(r => r.type === 'ready' && r.pid === pid2b), 45000, 'restarted daemon ready after 5b')
  // Wait for recovered bounded group notice to be sent after runtime confirmation reconciles!
  const recoveredNotice = await probe.waitSentTo(GROUP_CHAT, grpBefore5b + 1, 'recovered bounded group notice after post-DM SIGKILL')
  await delay(1000)
  assertOk(probe.sentTo(ALICE_DM).length === dmsBefore5b + 1, 'Post-DM SIGKILL replayed DM or missed DM!')
  assertOk(probe.sentTo(GROUP_CHAT).length === grpBefore5b + 1, 'Post-DM SIGKILL sent duplicate bounded group notices!')
  assertOk((recoveredNotice.text ?? '').includes('详细结果已发送至发起人已验证私聊'), 'Recovered group notice missing expected status')
  assertOk(!(recoveredNotice.text ?? '').includes('PRIVATE_M4_FLOW_SECRET_SUMMARY'), 'LEAK: recovered group notice leaked private text!')
  const rows5b = await querySqliteRows('/var/lib/dsh-im-single/ingress/ingress.sqlite', 'im_ingress', 'deliveries')
  const rec5b = rows5b.find(r => r.key.includes('evt-m4-alice-post-dm-sigkill'))?.value
  assertOk(rec5b?.outboxStatus === 'sent' && rec5b?.dmSettleStatus === 'confirmed', `Unexpected 5b ingress row: ${JSON.stringify(rec5b)}`)
  const grpNotice5b = rec5b?.groupNotice as Record<string, unknown> | undefined
  assertOk(grpNotice5b?.state === 'sent', `Expected 5b groupNotice.state=sent, got ${JSON.stringify(grpNotice5b)}`)
  const disp5bRows = await querySqliteRows('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'im_group_dm_routing', 'dispatches')
  const disp5b = disp5bRows.find(r => r.key.includes('evt-m4-alice-post-dm-sigkill'))?.value
  assertOk(disp5b?.dmSendStatus === 'sent' && disp5b?.groupNoticeStatus === 'sent', `Unexpected 5b runtime dispatch: ${JSON.stringify(disp5b)}`)
  checks.push(`check5b: post-DM-success SIGKILL (pid ${pid2}->${pid2b}) reconciled runtime and sent exactly 1 DM + 1 bounded group notice`)

  // CHECK 5c: Authentic Linux SIGKILL DURING bounded group-notice send -> DM stays sent (0 replay), group notice held unknown (0 replay)!
  await inside('bash', '-lc', `cat > ${sendFaultPath} <<'EOF'\n{"chatId":"${GROUP_CHAT}","mode":"sigkill"}\nEOF\nchown dsh-im-single:dsh-im-single ${sendFaultPath}`)
  const dmsBefore5c = probe.sentTo(ALICE_DM).length
  const grpBefore5c = probe.sentTo(GROUP_CHAT).length
  await probe.deliver({
    id: 'm4-c5c-notice-sigkill',
    eventId: 'evt-m4-alice-notice-sigkill',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '@_user_1 请生成清单（在群通知发送窗口注入 SIGKILL）',
    mentions: botMention,
  })
  const pid2c = await waitRestart(pid2b, 'systemd restart after mid-group-notice SIGKILL')
  await waitFor(async () => probe.rows.some(r => r.type === 'ready' && r.pid === pid2c), 45000, 'restarted daemon ready after 5c')
  await delay(1500)
  assertOk(probe.sentTo(ALICE_DM).length === dmsBefore5c + 1, 'Mid-notice SIGKILL replayed already-sent DM!')
  assertOk(probe.sentTo(GROUP_CHAT).length === grpBefore5c, 'Mid-notice SIGKILL auto-replayed unconfirmed group notice!')
  const rows5c = await querySqliteRows('/var/lib/dsh-im-single/ingress/ingress.sqlite', 'im_ingress', 'deliveries')
  const rec5c = rows5c.find(r => r.key.includes('evt-m4-alice-notice-sigkill'))?.value
  const grpNotice5c = rec5c?.groupNotice as Record<string, unknown> | undefined
  assertOk(rec5c?.outboxStatus === 'sent' && grpNotice5c?.state === 'unknown', `Unexpected 5c ingress row: ${JSON.stringify(rec5c)}`)
  const disp5cRows = await querySqliteRows('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'im_group_dm_routing', 'dispatches')
  const disp5c = disp5cRows.find(r => r.key.includes('evt-m4-alice-notice-sigkill'))?.value
  assertOk(disp5c?.dmSendStatus === 'sent' && disp5c?.groupNoticeStatus === 'unknown', `Unexpected 5c runtime dispatch: ${JSON.stringify(disp5c)}`)
  checks.push(`check5c: mid-group-notice SIGKILL (pid ${pid2b}->${pid2c}) kept DM sent (0 replay) and held group notice unknown (0 replay)`)

  // CHECK 6: Switch overlay to DispatchTarget=agent -> clean restart -> plain bound Agent runs and routes ONLY to Alice DM!
  const dmsBeforeC6 = probe.sentTo(ALICE_DM).length
  const grpBeforeC6 = probe.sentTo(GROUP_CHAT).length
  await inside('bash', '-lc', 'install -m 0644 /opt/qualification/m4-agent.patch.yml /etc/dsh-im/m4-active.patch.yml')
  await inside('systemctl', 'restart', singleUnit)
  const pid3 = await waitRestart(pid2c, 'restart in DispatchTarget=agent mode')
  await waitFor(async () => probe.rows.some(r => r.type === 'ready' && r.pid === pid3), 45000, 'agent-mode daemon ready')
  await probe.deliver({
    id: 'm4-c6-agent',
    eventId: 'evt-m4-agent-001',
    chatId: GROUP_CHAT,
    chatType: 'group',
    senderOpenId: ALICE_ID,
    text: '@_user_1 请用助理直接帮我总结清禾资料重点并私聊我',
    mentions: botMention,
  })
  const aliceAgentDm = await probe.waitSentTo(ALICE_DM, dmsBeforeC6 + 1, 'Alice DM agent reply')
  const groupAgentNotice = await probe.waitSentTo(GROUP_CHAT, grpBeforeC6 + 1, 'Bounded group agent status notice')
  assertOk((aliceAgentDm.text ?? '').includes('PRIVATE_M4_AGENT_RESULT_ONLY_FOR_DM'), `Unexpected agent DM reply: ${aliceAgentDm.text}`)
  assertOk((groupAgentNotice.text ?? '').includes('助理 assistant-a'), `Group notice missing agent target label: ${groupAgentNotice.text}`)
  assertOk(!(groupAgentNotice.text ?? '').includes('PRIVATE_M4_AGENT_RESULT_ONLY_FOR_DM'), 'LEAK: group notice leaked private agent reply!')
  checks.push(`check6: DispatchTarget=agent (pid=${pid3}) bypassed Flow, sent private result ONLY to Alice DM + bounded group notice`)

  await probe.close()
  console.log(JSON.stringify({ ok: true, checks }, null, 2))
} catch (error) {
  failure = error
  if (container) {
    try {
      const journal = await inside('journalctl', '-u', singleUnit, '-n', '80', '--no-pager')
      console.error('--- systemd journal tail ---\n' + journal)
      const stdoutTail = await inside('bash', '-c', `tail -n 40 ${singleStdout} || true`)
      console.error('--- fixture stdout tail ---\n' + stdoutTail)
      const ing = await querySqliteRows('/var/lib/dsh-im-single/ingress/ingress.sqlite', 'im_ingress', 'deliveries').catch(() => [])
      console.error('--- ingress deliveries ---\n' + JSON.stringify(ing, null, 2))
      const dis = await querySqliteRows('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'im_group_dm_routing', 'dispatches').catch(() => [])
      console.error('--- group_dm dispatches ---\n' + JSON.stringify(dis, null, 2))
      const runs = await querySqliteRows('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', 'agent_flow', 'runs').catch(() => [])
      console.error('--- flow runs ---\n' + JSON.stringify(runs, null, 2))
      const llm = await readJsonl(llmLog).catch(() => [])
      console.error('--- llm calls ---\n' + JSON.stringify(llm, null, 2))
    } catch { /* ignore */ }
  }
  console.error(error)
} finally {
  if (container) {
    await docker(['rm', '-f', container]).catch(() => undefined)
  }
  await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
  if (failure) process.exit(1)
}
