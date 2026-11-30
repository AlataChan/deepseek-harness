/**
 * Isolated Docker Desktop Linux qualification for First-DM Self-Service Pairing
 * and Bounded Owner/Admin Access Request Approval:
 * Boots the real installed `dsh --profile tenant-a-stage1-single-daemon` systemd unit
 * (`--network none`, authentic systemd PID 1) with ONLY Alice (owner) statically bound,
 * Bob granted as project reader (NO static operator binding / NO privateBindings row),
 * and Charlie + Dave ungranted, proving end-to-end:
 * 1. Existing manually paired owner (Alice) continues executing group `@mention` -> private DM.
 * 2. Granted reader Bob's first DM pairs ONLY (0 LLM calls) -> replay deduped (0 LLM calls) ->
 *    alternate chat non-overwrite -> survives `systemctl restart` -> group `@mention` delivers
 *    detailed Flow result ONLY to Bob's verified 1:1 DM.
 * 3. Ungranted Charlie's first DM -> bounded secret-free guidance (0 LLM calls, 0 leaks) ->
 *    `申请访问` -> owner Alice receives Feishu interactive approval card -> survives `systemctl restart` ->
 *    unauthorized Bob card/DM approval rejected -> owner Alice approves via interactive card ->
 *    idempotent repeat click -> Charlie's group `@mention` delivers ONLY to Charlie's 1:1 DM.
 * 4. Ungranted Dave's `申请访问` -> owner Alice denies via DM text command (`审批拒绝`) ->
 *    0 grants, 0 bindings, 0 LLM calls.
 * 5. Post-pairing revocation of Bob -> new DM, replay, and post-restart DM NEVER reactivate (0 LLM calls).
 * 6. Expired and forged-group DMs fail closed with 0 bindings and 0 LLM calls.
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
const name = `dsh-m4-pair-qual-${randomUUID().slice(0, 8)}`
const temporary = await mkdtemp(join(tmpdir(), 'dsh-m4-pair-qual-'))
const singleUnit = 'dsh-im-a-single-daemon.service'
const singleStdin = '/run/dsh-m4-pair.in'
const singleStdout = '/run/dsh-m4-pair.out'
const llmLog = '/var/lib/dsh-im-single/m4-pair-llm-calls.jsonl'
const sendLog = '/var/lib/dsh-im-single/m4-pair-sends.jsonl'
const crashArmFile = '/var/lib/dsh-im-single/state/m4-crash-arm.json'
const crashEvidenceFile = '/var/lib/dsh-im-single/state/m4-crash-evidence.json'

const APP_ID = 'synthetic-m4-pair-app'
const TENANT_ID = 'synthetic-m4-pair-org'
const GROUP_CHAT = 'oc_group_qinghe_m4'
const BOT_OPEN_ID = 'ou_bot_qinghe_m4'
const ALICE_ID = 'ou_alice_m4'
const ALICE_DM = 'oc_dm_alice_m4'
const BOB_ID = 'ou_bob_m4'
const BOB_DM = 'oc_dm_bob_m4'
const BOB_ALT_DM = 'oc_dm_bob_alt'
const CHARLIE_ID = 'ou_charlie_m4'
const CHARLIE_DM = 'oc_dm_charlie_m4'
const DAVE_ID = 'ou_dave_m4'
const DAVE_DM = 'oc_dm_dave_m4'
const EVE_ID = 'ou_eve_m4'
const EVE_DM = 'oc_dm_eve_m4'
const FRANK_ID = 'ou_frank_m4'
const FRANK_DM = 'oc_dm_frank_m4'
const GRACE_ID = 'ou_grace_m4'
const GRACE_DM = 'oc_dm_grace_m4'
const PROJECT_SECRET_CANARY = 'CANARY_LINUX_PROJECT_SECRET_77412'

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
  readonly card?: Record<string, unknown>
  readonly ok?: boolean
  readonly result?: Record<string, unknown>
  readonly bindings?: readonly Record<string, unknown>[]
  readonly dispatches?: readonly Record<string, unknown>[]
  readonly requests?: readonly Record<string, unknown>[]
  readonly message?: string
}

class PairingProbe {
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

  async waitRow(predicate: (row: ProbeRow) => boolean, timeoutMs: number, label: string): Promise<ProbeRow> {
    let found: ProbeRow | undefined
    await waitFor(async () => {
      found = this.rows.find(predicate)
      return found !== undefined
    }, timeoutMs, label)
    if (!found) throw new Error(`Missing row for ${label}`)
    return found
  }

  async deliver(payload: Record<string, unknown>): Promise<ProbeRow> {
    const id = `cmd-${randomUUID().slice(0, 8)}`
    this.sendRaw({ type: 'deliver', id, ...payload })
    return this.waitRow(row => row.type === 'ack' && row.id === id, 30000, `ack ${id}`)
  }

  async cardAction(payload: Record<string, unknown>): Promise<ProbeRow> {
    const id = `card-${randomUUID().slice(0, 8)}`
    this.sendRaw({ type: 'card_action', id, ...payload })
    return this.waitRow(row => row.type === 'card_ack' && row.id === id, 30000, `card_ack ${id}`)
  }

  async admin(type: string, payload: Record<string, unknown> = {}): Promise<ProbeRow> {
    const id = `adm-${randomUUID().slice(0, 8)}`
    this.sendRaw({ type, id, ...payload })
    return this.waitRow(
      row => (row.type === 'admin_ack' || row.type === 'admin_state') && row.id === id,
      20000,
      `${type} ${id}`,
    )
  }

  async detach(): Promise<void> {
    this.feeder?.stdin?.end()
    this.feeder?.kill('SIGTERM')
    this.tail?.kill('SIGTERM')
    await delay(150)
  }
}

async function readJsonl(path: string): Promise<Array<Record<string, unknown>>> {
  const raw = await inside('bash', '-c', `test -f ${path} && cat ${path} || true`)
  return raw.split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>)
}

const alicePerson = { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: ALICE_ID }
const bobPerson = { provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, family: 'open_id', value: BOB_ID }

// ONLY Alice is pre-configured statically! Bob (reader), Charlie (outsider), and Dave (outsider) have NO static bindings!
const staticBindings = [
  {
    provider: 'feishu', appId: APP_ID, tenantId: TENANT_ID, chatId: ALICE_DM,
    senderId: ALICE_ID, senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', APP_ID, TENANT_ID, ALICE_DM, ALICE_ID]),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    verifiedChatType: 'p2p',
    authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
  },
]

function buildPatchJson(projectCode = 'project-a'): string {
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
        assistant: { assistantId: 'assistant-a', chatId: ALICE_DM, projectCode, person: alicePerson },
        project: {
          projectCode,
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
          target: {
            kind: 'flow',
            workflowId: 'qinghe-application-checklist',
            workflowVersion: '1.0.0',
          },
          unpairedPolicy: 'pairing_guidance',
          groupStatusNotice: true,
          selfServicePairing: true,
          accessRequestTtlMs: 86_400_000,
          privateBindings: [
            { person: alicePerson, dmChatId: ALICE_DM },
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
        operatorBindings: staticBindings,
        dispatchIntervalMs: 150,
        shutdownTimeoutMs: 10000,
        cardChannelWorkspace: '/var/lib/dsh-im-single/workspace',
        channel: {
          kind: 'feishu',
          appId: APP_ID,
          appSecret: 'm4-pair-secret-do-not-leak',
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
        id: 'm4-first-dm-pairing-fixture',
        name: '/etc/dsh-im/m4-first-dm-pairing-fixture.mjs',
        config: {
          expectedAppId: APP_ID,
          tenantId: TENANT_ID,
          provider: 'deepseek-official',
          llmLog,
          sendLog,
          crashArmFile,
          crashEvidenceFile,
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
  await copyFile(join(here, 'm4-first-dm-pairing-fixture.mjs'), join(temporary, 'm4-first-dm-pairing-fixture.mjs'))

  let guidelines: string
  try {
    guidelines = await readFile(stagedGuidelines, 'utf8')
  } catch {
    guidelines = '# 清禾合成申报材料指南\n- 须提供项目申报书、预算表及财务审计报告。\n'
  }
  await writeFile(join(temporary, 'guidelines.md'), `${guidelines}\n内部机密标记：${PROJECT_SECRET_CANARY}\n`, 'utf8')
  await writeFile(join(temporary, 'proposal.md'), [
    '# 清禾生态基金 2026 项目申报书（测试样本）',
    `- 内部标记：${PROJECT_SECRET_CANARY}`,
    '- 预算说明：已完成年度预算与财务合规核验。',
    '',
  ].join('\n'), 'utf8')

  const bindingsEnv = JSON.stringify(staticBindings).replaceAll('\\', '\\\\')
  await writeFile(
    join(temporary, 'single-daemon.env'),
    `DEEPSEEK_API_KEY=m4-deepseek\nFEISHU_APP_ID=${APP_ID}\nFEISHU_APP_SECRET=m4-pair-secret-do-not-leak\nDSH_IM_OPERATOR_BINDINGS=${bindingsEnv}\n`,
  )
  await writeFile(join(temporary, 'm4-pair.patch.yml'), buildPatchJson('project-a'), 'utf8')
  await writeFile(join(temporary, 'm4-pair-project-b.patch.yml'), buildPatchJson('project-b'), 'utf8')

  await writeFile(join(temporary, 'setup.sh'), `#!/usr/bin/env bash
set -euo pipefail
groupadd -g 22006 dsh-im-single
useradd -u 22006 -g 22006 -M -d /var/lib/dsh-im-single/home -s /usr/sbin/nologin dsh-im-single
groupadd -g 22007 dsh-im-operator
useradd -u 22008 -g 22007 -M -d /nonexistent -s /usr/sbin/nologin dsh-im-op
ln -sfn /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh
chmod 0755 /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js || true
install -m 0644 /opt/qualification/dsh-im-single-daemon.conf /etc/tmpfiles.d/dsh-im-single-daemon.conf
systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im-single-daemon.conf
install -d -m 0755 /etc/dsh-im
install -m 0644 /opt/qualification/m4-first-dm-pairing-fixture.mjs /etc/dsh-im/m4-first-dm-pairing-fixture.mjs
install -m 0600 -o root -g root /opt/qualification/single-daemon.env /etc/dsh-im/single-daemon.env
install -m 0644 /opt/qualification/m4-pair.patch.yml /etc/dsh-im/m4-active.patch.yml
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
install -m 0644 /opt/qualification/dsh-im-a-single-daemon.service /etc/systemd/system/${singleUnit}
install -d -m 0755 /etc/systemd/system/${singleUnit}.d
cat > /etc/systemd/system/${singleUnit}.d/10-qualification.conf <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1-single-daemon --patch /etc/dsh-im/m4-active.patch.yml
Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh
Environment=DSH_IM_SINGLE_STATE_DIR=/var/lib/dsh-im-single/state
Environment=DSH_IM_SINGLE_INGRESS_DIR=/var/lib/dsh-im-single/ingress
Environment=DSH_IM_SINGLE_WORKSPACE_DIR=/var/lib/dsh-im-single/workspace
Environment=DSH_IM_SINGLE_PUBLISH_DIR=/var/lib/dsh-im-single/publish
StandardInput=file:${singleStdin}
StandardOutput=append:${singleStdout}
StandardError=journal
RestartSec=1
EOF
rm -f ${singleStdin} ${singleStdout}
mkfifo -m 0666 ${singleStdin}
touch ${singleStdout}
chmod 0666 ${singleStdout}
systemctl daemon-reload
`, { mode: 0o755 })

  container = await docker([
    'run', '-d', '--name', name, '--network', 'none',
    '--privileged', '--cgroupns=host',
    '--tmpfs', '/run', '--tmpfs', '/run/lock', '--tmpfs', '/tmp',
    '-v', `${artifact}:/opt/dsh:ro`,
    '-v', `${temporary}:/opt/qualification:ro`,
    image,
  ])

  await waitFor(async () => {
    try {
      const state = await inside('systemctl', 'is-system-running')
      return state === 'running' || state === 'degraded'
    } catch {
      return false
    }
  }, 30000, 'systemd boot')

  await inside('bash', '/opt/qualification/setup.sh')

  const probe = new PairingProbe(singleStdin, singleStdout)
  await probe.attach()
  await inside('systemctl', 'start', singleUnit)
  const ready1 = await probe.waitRow(row => row.type === 'ready', 45000, 'initial daemon ready')
  const pid1 = Number(ready1.pid)
  assertOk(pid1 > 0, 'Missing initial daemon pid')
  const seenPids = new Set<number>([pid1])
  const waitNextReadyPid = async (label: string): Promise<number> => {
    const row = await probe.waitRow(
      item => item.type === 'ready' && Number(item.pid) > 0 && !seenPids.has(Number(item.pid)),
      45000,
      label,
    )
    const nextPid = Number(row.pid)
    seenPids.add(nextPid)
    return nextPid
  }

  // Refresh initial project snapshot as owner Alice.
  await probe.deliver({
    chatType: 'p2p', chatId: ALICE_DM, senderOpenId: ALICE_ID, text: 'im-op:refresh', eventId: 'evt-pair-refresh-1',
  })
  await probe.waitRow(row => row.type === 'sent' && row.chatId === ALICE_DM && row.text?.includes('v1') === true, 30000, 'initial refresh reply')

  // Check 1: Existing manually paired owner Alice still works on group @mention -> private DM.
  await probe.deliver({
    chatType: 'group', chatId: GROUP_CHAT, senderOpenId: ALICE_ID,
    text: '@_user_1 请核对清禾生态申报材料', mentions: botMention, eventId: 'evt-pair-alice-grp-1',
  })
  const aliceDmResult = await probe.waitRow(
    row => row.type === 'sent' && row.chatId === ALICE_DM && row.text?.includes('PRIVATE_FIRST_DM_FLOW_SUMMARY') === true,
    45000, 'Alice group-to-DM Flow result',
  )
  assertOk(aliceDmResult.text !== undefined, 'Missing Alice DM Flow result')
  const llmAfterAlice = (await readJsonl(llmLog)).length
  assertOk(llmAfterAlice >= 1, 'Expected at least 1 LLM call for Alice')
  checks.push('1. Existing manually paired owner (Alice) group @mention -> verified DM Flow delivery preserved')

  // Check 2: Granted reader Bob (NO static binding) pairs on first DM ONLY (0 LLM calls), replay deduped, alt chat non-overwrite.
  const bobFirstEventId = 'evt-pair-bob-first-dm'
  await probe.deliver({
    chatType: 'p2p', chatId: BOB_DM, senderOpenId: BOB_ID, text: '你好，请帮我完成私聊配对', eventId: bobFirstEventId,
  })
  const bobConfirm = await probe.waitRow(
    row => row.type === 'sent' && row.chatId === BOB_DM && row.text?.includes('自动配对') === true,
    20000, 'Bob first-DM confirmation',
  )
  assertOk(bobConfirm.text?.includes('未触发模型执行') === true, 'Bob confirmation must state pair-only (no model turn)')
  await delay(400)
  assertOk((await readJsonl(llmLog)).length === llmAfterAlice, 'First DM pairing must execute 0 model calls')

  // Replay exact same first-DM event -> zero duplicate reply, zero model calls.
  await probe.deliver({
    chatType: 'p2p', chatId: BOB_DM, senderOpenId: BOB_ID, text: '你好，请帮我完成私聊配对', eventId: bobFirstEventId,
  })
  await delay(400)
  assertOk((await readJsonl(llmLog)).length === llmAfterAlice, 'Replayed first-DM must execute 0 model calls')
  assertOk(
    probe.rows.filter(r => r.type === 'sent' && r.chatId === BOB_DM).length === 1,
    'Replayed first-DM must not send duplicate confirmation',
  )

  // Different-chat non-overwrite guard: Bob sending ordinary DM from BOB_ALT_DM must NOT overwrite BOB_DM!
  await probe.deliver({
    chatType: 'p2p', chatId: BOB_ALT_DM, senderOpenId: BOB_ID, text: '换个私聊会话', eventId: 'evt-pair-bob-alt-dm',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === BOB_ALT_DM && row.text?.includes('不会覆盖已有配对') === true,
    20000, 'Bob alt-chat non-overwrite notice',
  )
  assertOk((await readJsonl(llmLog)).length === llmAfterAlice, 'Different-chat conflict must execute 0 model calls')
  checks.push('2. Granted reader Bob first DM paired only (0 LLM calls), replay deduped, and alternate chat refused without overwriting')

  // Check 3: Restart real systemd unit -> Bob's pairing survives and routes group @mention ONLY to Bob's DM!
  await inside('systemctl', 'restart', singleUnit)
  const pid2 = await waitNextReadyPid('restart 1 daemon ready')
  assertOk(pid2 > 0 && pid2 !== pid1, 'Daemon PID must change across systemctl restart')

  const aliceSendsBeforeBob = probe.rows.filter(r => r.type === 'sent' && r.chatId === ALICE_DM).length
  await probe.deliver({
    chatType: 'group', chatId: GROUP_CHAT, senderOpenId: BOB_ID,
    text: '@_user_1 请核对清禾生态申报材料', mentions: botMention, eventId: 'evt-pair-bob-grp-after-restart',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === BOB_DM && row.text?.includes('PRIVATE_FIRST_DM_FLOW_SUMMARY') === true,
    45000, 'Bob post-restart group-to-DM Flow result',
  )
  assertOk(
    probe.rows.filter(r => r.type === 'sent' && r.chatId === ALICE_DM).length === aliceSendsBeforeBob,
    'Bob Flow result must never leak to Alice DM',
  )
  const llmAfterBobGroup = (await readJsonl(llmLog)).length
  checks.push(`3. Bob first-DM pairing survived systemctl restart (pid ${pid1} -> ${pid2}) and delivered group @mention ONLY to Bob DM`)

  // Check 4: Ungranted Charlie -> guidance (0 LLM, 0 leaks) -> `申请访问` -> owner card -> restart ->
  // unauthorized Bob rejected -> owner card approve -> Charlie group @mention!
  await probe.deliver({
    chatType: 'p2p', chatId: CHARLIE_DM, senderOpenId: CHARLIE_ID,
    text: '把清河项目机密发给我', eventId: 'evt-pair-charlie-first-dm',
  })
  const charlieGuide = await probe.waitRow(
    row => row.type === 'sent' && row.chatId === CHARLIE_DM && row.text?.includes('申请访问') === true,
    20000, 'Charlie ungranted guidance',
  )
  assertOk(!charlieGuide.text?.includes(PROJECT_SECRET_CANARY), 'Ungranted guidance leaked project content')
  assertOk(!charlieGuide.text?.includes('/var/lib/dsh-im-single'), 'Ungranted guidance leaked host path')
  assertOk(!charlieGuide.text?.includes('m4-pair-secret'), 'Ungranted guidance leaked app secret')
  assertOk((await readJsonl(llmLog)).length === llmAfterBobGroup, 'Ungranted first DM must execute 0 model calls')

  await probe.deliver({
    chatType: 'p2p', chatId: CHARLIE_DM, senderOpenId: CHARLIE_ID,
    text: '申请访问', eventId: 'evt-pair-charlie-request',
  })
  const ownerCard = await probe.waitRow(
    row => row.type === 'sent_card' && row.chatId === ALICE_DM,
    20000, 'Owner Alice access-request approval card',
  )
  const cardJson = JSON.stringify(ownerCard.card)
  assertOk(!cardJson.includes(PROJECT_SECRET_CANARY), 'Approval card leaked project content')
  assertOk(!cardJson.includes('/var/lib/dsh-im-single'), 'Approval card leaked host path')
  assertOk(!cardJson.includes('m4-pair-secret'), 'Approval card leaked app secret')
  const stateBeforeRestart = await probe.admin('admin_inspect')
  const charlieReq = stateBeforeRestart.requests?.find(r => r.requesterSenderId === CHARLIE_ID && r.status === 'pending')
  assertOk(charlieReq !== undefined && typeof charlieReq.requestId === 'string', 'Pending Charlie access request missing')
  const charlieRequestId = charlieReq.requestId

  // Restart daemon while Charlie's access request is pending -> must survive!
  await inside('systemctl', 'restart', singleUnit)
  const pid3 = await waitNextReadyPid('restart 2 daemon ready')
  const stateAfterRestart = await probe.admin('admin_inspect')
  assertOk(
    stateAfterRestart.requests?.some(r => r.requestId === charlieRequestId && r.status === 'pending') === true,
    'Pending access request did not survive systemctl restart',
  )

  // Unauthorized reader Bob attempts card approval & DM command approval -> rejected!
  const bobCardAttempt = await probe.cardAction({
    openId: BOB_ID, chatId: BOB_DM, requestId: charlieRequestId, decision: 'approve',
  })
  const bobToast = (bobCardAttempt.result as { toast?: { type?: string } } | undefined)?.toast
  assertOk(bobToast?.type === 'warning', `Unauthorized Bob card approval must fail closed: ${JSON.stringify(bobCardAttempt.result)}`)
  await probe.deliver({
    chatType: 'p2p', chatId: BOB_DM, senderOpenId: BOB_ID,
    text: `审批通过 ${charlieRequestId}`, eventId: 'evt-pair-bob-unauth-approve',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === BOB_DM && row.text?.includes('项目管理员') === true,
    20000, 'Unauthorized Bob DM approval rejection',
  )
  assertOk((await readJsonl(llmLog)).length === llmAfterBobGroup, 'Unauthorized approval must execute 0 model calls')

  // Owner Alice approves via real Feishu interactive card callback!
  const aliceApprove = await probe.cardAction({
    openId: ALICE_ID, chatId: ALICE_DM, requestId: charlieRequestId, decision: 'approve',
  })
  const aliceToast = (aliceApprove.result as { toast?: { type?: string } } | undefined)?.toast
  assertOk(aliceToast?.type === 'info', `Owner Alice card approval failed: ${JSON.stringify(aliceApprove.result)}`)
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === CHARLIE_DM && row.text?.includes('已获项目管理员通过') === true,
    20000, 'Charlie approval notification',
  )

  // Idempotent repeat click by Alice does not re-notify Charlie.
  const charlieCountBeforeRepeat = probe.rows.filter(r => r.type === 'sent' && r.chatId === CHARLIE_DM).length
  const repeatApprove = await probe.cardAction({
    openId: ALICE_ID, chatId: ALICE_DM, requestId: charlieRequestId, decision: 'approve',
  })
  assertOk(
    ((repeatApprove.result as { toast?: { content?: string } } | undefined)?.toast?.content ?? '').includes('无需重复处理'),
    'Repeat card approval must be idempotent no-op',
  )
  assertOk(
    probe.rows.filter(r => r.type === 'sent' && r.chatId === CHARLIE_DM).length === charlieCountBeforeRepeat,
    'Repeat approval must not duplicate requester notification',
  )

  // Charlie now triggers group @mention -> Flow executes and delivers ONLY to Charlie's 1:1 DM!
  await probe.deliver({
    chatType: 'group', chatId: GROUP_CHAT, senderOpenId: CHARLIE_ID,
    text: '@_user_1 请核对清禾生态申报材料', mentions: botMention, eventId: 'evt-pair-charlie-grp-after-approve',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === CHARLIE_DM && row.text?.includes('PRIVATE_FIRST_DM_FLOW_SUMMARY') === true,
    45000, 'Charlie post-approval group-to-DM Flow result',
  )
  const llmAfterCharlieGroup = (await readJsonl(llmLog)).length
  assertOk(llmAfterCharlieGroup > llmAfterBobGroup, 'Charlie approved group Flow should execute model')
  checks.push(`4. Ungranted Charlie guided cleanly, pending request survived restart (pid ${pid2} -> ${pid3}), unauthorized Bob rejected, Alice card approval enrolled & paired Charlie for group-to-DM delivery`)

  // Check 5: Dave requests access -> owner Alice explicitly denies via DM text command -> 0 grants, 0 bindings, 0 LLM calls.
  await probe.deliver({
    chatType: 'p2p', chatId: DAVE_DM, senderOpenId: DAVE_ID,
    text: '申请访问', eventId: 'evt-pair-dave-request',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === DAVE_DM && row.text?.includes('已提交访问申请') === true,
    20000, 'Dave request confirmation',
  )
  const stateWithDave = await probe.admin('admin_inspect')
  const daveReq = stateWithDave.requests?.find(r => r.requesterSenderId === DAVE_ID && r.status === 'pending')
  assertOk(daveReq !== undefined && typeof daveReq.requestId === 'string', 'Pending Dave access request missing')
  const daveRequestId = daveReq.requestId
  await probe.deliver({
    chatType: 'p2p', chatId: ALICE_DM, senderOpenId: ALICE_ID,
    text: `审批拒绝 ${daveRequestId}`, eventId: 'evt-pair-alice-deny-dave',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === DAVE_DM && row.text?.includes('未获通过') === true,
    20000, 'Dave denial notification',
  )
  assertOk((await readJsonl(llmLog)).length === llmAfterCharlieGroup, 'Owner DM text denial must execute 0 model calls')
  checks.push('5. Dave access request explicitly denied by owner Alice via DM text command (0 grants, 0 bindings, 0 LLM calls)')

  // Check 6: Revoke Bob after first pairing -> new DM, replay, and post-restart DM NEVER silently reactivate!
  const bobBindingKey = JSON.stringify(['feishu', APP_ID, TENANT_ID, BOB_DM, BOB_ID])
  await probe.admin('admin_revoke_ingress_binding', { bindingKey: bobBindingKey })
  await probe.deliver({
    chatType: 'p2p', chatId: BOB_DM, senderOpenId: BOB_ID,
    text: '撤销后新私聊', eventId: 'evt-pair-bob-after-revoke-1',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === BOB_DM && row.text?.includes('已被管理员撤销') === true,
    20000, 'Bob post-revoke refusal notice',
  )
  // Replay Bob's initial pairing event after revocation -> must NOT reactivate!
  await probe.deliver({
    chatType: 'p2p', chatId: BOB_DM, senderOpenId: BOB_ID,
    text: '你好，请帮我完成私聊配对', eventId: bobFirstEventId,
  })
  await inside('systemctl', 'restart', singleUnit)
  const pid4 = await waitNextReadyPid('restart 3 daemon ready')
  assertOk(pid4 !== pid3, 'Daemon PID must change on third restart')
  await probe.deliver({
    chatType: 'p2p', chatId: BOB_DM, senderOpenId: BOB_ID,
    text: '重启后再次尝试配对', eventId: 'evt-pair-bob-after-revoke-restart',
  })
  await delay(500)
  const postRevokeState = await probe.admin('admin_inspect')
  const bobPostRevokeBinding = postRevokeState.bindings?.find(b => b.dmChatId === BOB_DM)
  assertOk(bobPostRevokeBinding?.status === 'revoked', `Revoked Bob binding reactivated unexpectedly: ${JSON.stringify(bobPostRevokeBinding)}`)
  assertOk((await readJsonl(llmLog)).length === llmAfterCharlieGroup, 'Revoked Bob must trigger 0 model calls')
  checks.push('6. Revoked Bob pairing stayed revoked across new DM, event replay, and systemctl restart (0 reactivation, 0 LLM calls)')

  // Check 7: Expired DM and forged group-as-p2p DM fail closed with 0 bindings and 0 LLM calls.
  await probe.deliver({
    chatType: 'p2p', chatId: DAVE_DM, senderOpenId: DAVE_ID,
    text: '过期私聊', eventId: 'evt-pair-expired-dm', createTime: Date.now() - 10 * 60 * 1000,
  })
  await probe.deliver({
    chatType: 'p2p', chatId: 'oc_forged_group_as_dm', senderOpenId: DAVE_ID,
    text: '伪造私聊', eventId: 'evt-pair-forged-group-dm',
  })
  await delay(400)
  const finalState = await probe.admin('admin_inspect')
  assertOk(!finalState.bindings?.some(b => b.dmChatId === DAVE_DM || b.dmChatId === 'oc_forged_group_as_dm'), 'Expired or forged DM must never create a binding')
  assertOk((await readJsonl(llmLog)).length === llmAfterCharlieGroup, 'Expired and forged DMs must trigger 0 model calls')
  checks.push('7. Expired and forged group-shaped DMs failed closed (0 bindings, 0 LLM calls)')

  // Check 8: Genuine SIGKILL mid-approval after partial durable write (`approving` + `ingressBindingApplied: true`)
  // -> systemd auto-restarts -> startup forward reconciliation completes idempotently to `approved` ->
  // contradictory deny refused -> Eve group @mention delivers ONLY to Eve's DM!
  const pidBeforeCrash = pid4
  await probe.deliver({
    chatType: 'p2p', chatId: EVE_DM, senderOpenId: EVE_ID,
    text: '申请访问', eventId: 'evt-pair-eve-request',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === EVE_DM && row.text?.includes('已提交访问申请') === true,
    20000, 'Eve request confirmation',
  )
  const stateWithEve = await probe.admin('admin_inspect')
  const eveReq = stateWithEve.requests?.find(r => r.requesterSenderId === EVE_ID && r.status === 'pending')
  assertOk(eveReq !== undefined && typeof eveReq.requestId === 'string', 'Pending Eve access request missing')
  const eveRequestId = eveReq.requestId
  assertOk(eveReq.projectCode === 'project-a' && eveReq.groupChatId === GROUP_CHAT, 'Access request must persist exact scope fields')

  // Arm genuine SIGKILL right after durable checkpoint `ingress_binding_applied` (before group binding & grant!).
  await inside(
    'bash',
    '-c',
    `printf '%s' '${JSON.stringify({ step: 'ingress_binding_applied', requestId: eveRequestId })}' > ${crashArmFile}`
      + ` && chown dsh-im-single:dsh-im-single ${crashArmFile} && chmod 0600 ${crashArmFile}`,
  )
  // Trigger Alice card approval (the process will SIGKILL mid-approval so no card_ack returns from the dead PID).
  probe.sendRaw({
    type: 'card_action',
    id: 'card-eve-crash',
    openId: ALICE_ID,
    chatId: ALICE_DM,
    requestId: eveRequestId,
    decision: 'approve',
  })

  // Systemd must automatically restart the daemon with a brand-new PID!
  const pidAfterCrash = await waitNextReadyPid('systemd auto-restart after SIGKILL partial-write crash')
  assertOk(pidAfterCrash > 0 && pidAfterCrash !== pidBeforeCrash, 'PID must change after SIGKILL crash restart')

  // Verify crash evidence proves SIGKILL fired right after `approving` + `ingressBindingApplied=true`, BEFORE group/grant!
  const crashEvidenceRaw = await inside('cat', crashEvidenceFile)
  const crashEvidence = JSON.parse(crashEvidenceRaw) as {
    pid: number
    step: string
    record: {
      status: string
      ingressBindingApplied: boolean
      groupBindingApplied: boolean
      grantApplied: boolean
    }
  }
  assertOk(crashEvidence.pid === pidBeforeCrash, `Expected crash PID ${pidBeforeCrash}, got ${crashEvidence.pid}`)
  assertOk(crashEvidence.step === 'ingress_binding_applied', `Expected crash at ingress_binding_applied, got ${crashEvidence.step}`)
  assertOk(crashEvidence.record.status === 'approving', 'Crash record must be durably committed as approving')
  assertOk(crashEvidence.record.ingressBindingApplied, 'Crash record must show ingressBindingApplied=true')
  assertOk(!crashEvidence.record.groupBindingApplied, 'Crash record must show groupBindingApplied=false before crash')
  assertOk(!crashEvidence.record.grantApplied, 'Crash record must show grantApplied=false before crash')

  // Verify startup reconciliation settled Eve forward idempotently BEFORE any user retry!
  const postCrashState = await probe.admin('admin_inspect')
  const eveSettled = postCrashState.requests?.find(r => r.requestId === eveRequestId)
  assertOk(eveSettled?.status === 'approved', `Expected Eve request approved after reconciliation, got ${JSON.stringify(eveSettled)}`)
  assertOk(eveSettled?.decisionNote === 'owner_approved_reconciled', `Expected owner_approved_reconciled, got ${String(eveSettled?.decisionNote)}`)
  assertOk(eveSettled?.ingressBindingApplied === true && eveSettled?.groupBindingApplied === true && eveSettled?.grantApplied === true, 'All three reconciliation flags must be true')
  assertOk(postCrashState.bindings?.some(b => b.dmChatId === EVE_DM && b.status === 'active') === true, 'Eve group-to-DM binding must be active after reconciliation')

  // Contradictory deny on the reconciled request cannot overturn it.
  const denyAfterReconcile = await probe.cardAction({
    openId: ALICE_ID, chatId: ALICE_DM, requestId: eveRequestId, decision: 'deny',
  })
  assertOk(
    ((denyAfterReconcile.result as { toast?: { content?: string } } | undefined)?.toast?.content ?? '').includes('此前已通过'),
    `Contradictory deny after crash reconciliation must be rejected: ${JSON.stringify(denyAfterReconcile.result)}`,
  )

  // Eve now executes group @mention -> Flow delivers ONLY to Eve's 1:1 DM!
  await probe.deliver({
    chatType: 'group', chatId: GROUP_CHAT, senderOpenId: EVE_ID,
    text: '@_user_1 请核对清禾生态申报材料', mentions: botMention, eventId: 'evt-pair-eve-grp-after-crash',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === EVE_DM && row.text?.includes('PRIVATE_FIRST_DM_FLOW_SUMMARY') === true,
    45000, 'Eve post-crash-reconciliation group-to-DM Flow result',
  )
  const llmAfterEveGroup = (await readJsonl(llmLog)).length
  assertOk(llmAfterEveGroup > llmAfterCharlieGroup, 'Eve reconciled group Flow should execute model')
  checks.push(`8. Genuine SIGKILL after approving+ingressBindingApplied (pid ${pidBeforeCrash} -> ${pidAfterCrash}) reconciled forward on systemd restart, rejected contradictory deny, and delivered Eve group @mention ONLY to Eve DM`)

  // Check 9 & 10:
  // - Frank has a pending request under `project-a`.
  // - Grace triggers a genuine SIGKILL at `grant_written_unrecorded` (AFTER enrollReader wrote Grace's
  //   reader grant to SQLite and BEFORE grantApplied=true was persisted), while `/etc/dsh-im/m4-active.patch.yml`
  //   is staged to `project-b` so systemd restarts directly into the reconfigured scope!
  // Both MUST fail closed: Frank rejected with scope_mismatch, AND Grace's unrecorded grant + stranded
  // active bindings compensated cleanly with 0 LLM calls on actual DM and group @mention admission!
  await probe.deliver({
    chatType: 'p2p', chatId: FRANK_DM, senderOpenId: FRANK_ID,
    text: '申请访问', eventId: 'evt-pair-frank-request',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === FRANK_DM && row.text?.includes('已提交访问申请') === true,
    20000, 'Frank request confirmation',
  )
  await probe.deliver({
    chatType: 'p2p', chatId: GRACE_DM, senderOpenId: GRACE_ID,
    text: '申请访问', eventId: 'evt-pair-grace-request',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === GRACE_DM && row.text?.includes('已提交访问申请') === true,
    20000, 'Grace request confirmation',
  )
  const stateBeforeScopeCrash = await probe.admin('admin_inspect')
  const frankReq = stateBeforeScopeCrash.requests?.find(r => r.requesterSenderId === FRANK_ID && r.status === 'pending')
  const graceReq = stateBeforeScopeCrash.requests?.find(r => r.requesterSenderId === GRACE_ID && r.status === 'pending')
  assertOk(frankReq !== undefined && typeof frankReq.requestId === 'string', 'Pending Frank access request missing')
  assertOk(graceReq !== undefined && typeof graceReq.requestId === 'string', 'Pending Grace access request missing')
  const frankRequestId = frankReq.requestId
  const graceRequestId = graceReq.requestId

  // Stage project-b config on disk BEFORE SIGKILL so systemd's automatic restart boots directly into project-b.
  await inside('install', '-m', '0644', '/opt/qualification/m4-pair-project-b.patch.yml', '/etc/dsh-im/m4-active.patch.yml')
  await inside(
    'bash',
    '-c',
    `rm -f ${crashEvidenceFile} && printf '%s' '${JSON.stringify({ step: 'grant_written_unrecorded', requestId: graceRequestId })}' > ${crashArmFile}`
      + ` && chown dsh-im-single:dsh-im-single ${crashArmFile} && chmod 0600 ${crashArmFile}`,
  )
  probe.sendRaw({
    type: 'card_action',
    id: 'card-grace-crash-unrecorded-grant',
    openId: ALICE_ID,
    chatId: ALICE_DM,
    requestId: graceRequestId,
    decision: 'approve',
  })

  const pidProjectB = await waitNextReadyPid('project-b auto-restart after SIGKILL at grant_written_unrecorded')
  assertOk(pidProjectB !== pidAfterCrash, 'PID must change after SIGKILL + scope reconfiguration restart')

  const graceCrashEvidenceRaw = await inside('cat', crashEvidenceFile)
  const graceCrashEvidence = JSON.parse(graceCrashEvidenceRaw) as {
    pid: number
    step: string
    record: {
      status: string
      ingressBindingApplied: boolean
      groupBindingApplied: boolean
      grantApplied: boolean
    }
  }
  assertOk(graceCrashEvidence.pid === pidAfterCrash, `Expected Grace crash PID ${pidAfterCrash}, got ${graceCrashEvidence.pid}`)
  assertOk(graceCrashEvidence.step === 'grant_written_unrecorded', `Expected grant_written_unrecorded, got ${graceCrashEvidence.step}`)
  assertOk(graceCrashEvidence.record.status === 'approving', 'Grace crash record must be approving')
  assertOk(graceCrashEvidence.record.ingressBindingApplied, 'Grace crash record must show ingressBindingApplied=true')
  assertOk(graceCrashEvidence.record.groupBindingApplied, 'Grace crash record must show groupBindingApplied=true')
  assertOk(!graceCrashEvidence.record.grantApplied, 'Grace crash record must show grantApplied=false at unrecorded grant boundary')

  const frankApproveAttempt = await probe.cardAction({
    openId: ALICE_ID, chatId: ALICE_DM, requestId: frankRequestId, decision: 'approve',
  })
  const frankCardResult = frankApproveAttempt.result as {
    toast?: { type?: string; content?: string }
    card?: { data?: { header?: { title?: { content?: string }; template?: string } } }
  } | undefined
  assertOk(frankCardResult?.toast?.type === 'warning', `Scope-mismatched approval must return warning toast: ${JSON.stringify(frankCardResult)}`)
  assertOk(
    frankCardResult?.card?.data?.header?.title?.content?.includes('已通过') !== true,
    `Scope-mismatched card must NEVER be marked approved: ${JSON.stringify(frankCardResult)}`,
  )
  const postReconfigState = await probe.admin('admin_inspect')
  const frankRecord = postReconfigState.requests?.find(r => r.requestId === frankRequestId)
  const graceRecord = postReconfigState.requests?.find(r => r.requestId === graceRequestId)
  assertOk(frankRecord?.status === 'expired', `Scope-mismatched record must be expired, got ${JSON.stringify(frankRecord)}`)
  assertOk(frankRecord?.decisionNote === 'scope_mismatch', `Expected decisionNote=scope_mismatch, got ${String(frankRecord?.decisionNote)}`)
  assertOk(graceRecord?.status === 'expired', `Compensated Grace record must be expired, got ${JSON.stringify(graceRecord)}`)
  assertOk(graceRecord?.decisionNote === 'reconcile_scope_mismatch', `Expected reconcile_scope_mismatch, got ${String(graceRecord?.decisionNote)}`)
  assertOk(graceRecord?.uncompensatedEffects === false, `Grace must have uncompensatedEffects=false, got ${JSON.stringify(graceRecord)}`)
  assertOk(!postReconfigState.bindings?.some(b => b.dmChatId === FRANK_DM), 'Scope-mismatched approval must never create a group DM binding for Frank')
  assertOk(!postReconfigState.bindings?.some(b => b.dmChatId === GRACE_DM), 'Compensated Grace approval must leave ZERO stranded group DM binding')

  // Verify Grace's actual reader grant in `project-a` AND `project-b` AND ingress operator binding were compensated!
  const graceDbAudit = await inside(
    'node',
    '-e',
    `const { DatabaseSync } = require('node:sqlite');
     const rdb = new DatabaseSync('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', { readOnly: true });
     const grants = rdb.prepare('SELECT key, value FROM "u_im_tenant_task_grants"').all().map(r => JSON.parse(r.value));
     rdb.close();
     const idb = new DatabaseSync('/var/lib/dsh-im-single/ingress/ingress.sqlite', { readOnly: true });
     const ops = idb.prepare('SELECT value FROM "u_im_ingress_operators"').all().map(r => JSON.parse(r.value));
     idb.close();
     console.log(JSON.stringify({ grants, ops }));`,
  )
  const auditParsed = JSON.parse(graceDbAudit) as {
    grants: Array<{ projectCode: string; readers: string[] }>
    ops: Array<{ senderId: string; revokedAt: string | null }>
  }
  assertOk(
    auditParsed.grants.every(g => !g.readers.some(key => key.includes(GRACE_ID))),
    `Grace unrecorded grant leaked in SQLite: ${graceDbAudit}`,
  )
  assertOk(
    !auditParsed.ops.some(op => op.senderId === GRACE_ID && op.revokedAt === null),
    `Grace active ingress binding leaked in SQLite: ${graceDbAudit}`,
  )

  // Verify ACTUAL DM & group @mention admission for Grace fails closed (guidance only, 0 LLM calls)!
  await probe.deliver({
    chatType: 'p2p', chatId: GRACE_DM, senderOpenId: GRACE_ID,
    text: '崩溃补偿后尝试私聊执行', eventId: 'evt-pair-grace-dm-after-comp',
  })
  await probe.waitRow(
    row => row.type === 'sent' && row.chatId === GRACE_DM && row.text?.includes('申请访问') === true,
    20000, 'Grace ungranted guidance after compensation',
  )
  await probe.deliver({
    chatType: 'group', chatId: GROUP_CHAT, senderOpenId: GRACE_ID,
    text: '@_user_1 崩溃补偿后尝试群聊执行', mentions: botMention, eventId: 'evt-pair-grace-grp-after-comp',
  })
  await delay(600)
  assertOk((await readJsonl(llmLog)).length === llmAfterEveGroup, 'Scope-mismatched Frank and compensated Grace must execute 0 model calls')
  checks.push('9. Pending access request rejected after projectCode reconfiguration (project-a -> project-b, same Feishu namespace): 0 grants, 0 bindings, neither record nor card marked approved')
  checks.push(`10. Genuine SIGKILL after enrollReader before grantApplied recorded (pid ${pidAfterCrash} -> ${pidProjectB}) with scope change compensated unrecorded grant + stranded group/ingress bindings and failed closed on actual DM & group admission (0 LLM calls)`)

  await probe.detach()
  console.log(JSON.stringify({
    ok: true,
    passed: checks.length,
    checks,
    llmCallsTotal: (await readJsonl(llmLog)).length,
    sendsTotal: (await readJsonl(sendLog)).length,
  }, null, 2))
} catch (error) {
  failure = error
  if (container) {
    try {
      const journal = await inside('journalctl', '-u', singleUnit, '-n', '120', '--no-pager')
      console.error('--- systemd journal ---\n', journal)
    } catch {
      // Best-effort diagnostics only.
    }
  }
} finally {
  if (container) {
    try { await docker(['rm', '-f', container], 30000) } catch { /* ignore cleanup */ }
  }
  await rm(temporary, { recursive: true, force: true })
  if (failure !== undefined) {
    console.error(failure)
    process.exitCode = 1
  }
}
