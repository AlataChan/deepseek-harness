/**
 * Isolated Docker Desktop Linux qualification for M3 (S5 — post independent-review hardening):
 * Boots the real installed `dsh --profile tenant-a-stage1-single-daemon` systemd unit
 * with opt-in `checklistFlow: { enabled: true, executor: 'workflow-engine' }` (real shipped
 * `@deepseek-ai/dsh-workflow-ptc` + `subagent-spawn-in-process`) and proves under authentic Linux `SIGKILL`:
 * 1. Real shipped `WorkflowEngine` child Session + SIGKILL after Step 1 durable artifact commit
 *    and before SQLite checkpoint -> systemd restarts -> reuses durable artifact (`reusedDurableResult=true`, 0 replay).
 * 2. Real SIGKILL at BOTH SQLite write boundaries + receipt-before-run-pin + pre-rename `.tmp`:
 *    - 2a: SIGKILL after `runs.put` and before `steps.put` -> reconciles missing steps -> finishes ONCE.
 *    - 2b: SIGKILL after `steps.put(Step 1 completed)` before `runs.put(cursor)` -> reconciles cursor (0 replay).
 *    - 2c: SIGKILL after receipt admitted and before Flow run row pinned -> pins & runs through M3 Flow ONCE (never plain agent).
 *    - 2d: SIGKILL before Step 1 atomic rename -> cleans orphan `.tmp`, increments `attempt=2`, safely reruns -> finishes ONCE.
 * 3. Real SIGKILL after Step 0 durable artifact -> Step 0 reuse logged verbatim in the REAL
 *    `WorkflowEngine` child Session JSONL `user/message` (0 custom `flow/*` events).
 * 4. Real file-tool negative controls inside the `WorkflowEngine` child Session (mismatched relative cwd
 *    into `task.draftPath`, reserved `01-snapshot-inventory.json`, read-only snapshot all DENIED; allowed
 *    scratch inside `runOutDir` succeeds) + deterministic Step 2 citation rejection.
 * 5. Live installed-dispatch recovery of:
 *    - 5a: Ambiguous `external_side_effect` in `in_flight` -> held in `state=uncertain` with 0 replay.
 *    - 5b: Grant revocation before resume -> fails closed with `state=revoked` in SQLite, 0 LLM calls, 0 reply.
 *    - 5c: Recomputed-hash tamper check on built installed `@deepseek-ai/dsh-experimental-agent-flow` -> rejected
 *          against independent SQLite checkpoint digest (`FlowVersionMismatchError`).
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
const name = `dsh-m3-qual-${randomUUID().slice(0, 8)}`
const temporary = await mkdtemp(join(tmpdir(), 'dsh-m3-qual-'))
const singleUnit = 'dsh-im-a-single-daemon.service'
const singleStdin = '/run/dsh-m3-single.in'
const singleStdout = '/run/dsh-m3-single.out'
const armFile = '/var/lib/dsh-im-single/m3-crash-arm.json'
const crashLog = '/var/lib/dsh-im-single/m3-crash-events.jsonl'
const llmLog = '/var/lib/dsh-im-single/m3-llm-calls.jsonl'
const toolLog = '/var/lib/dsh-im-single/m3-tool-fence.jsonl'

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
  readonly messageId?: string
  readonly text?: string
  readonly result?: { readonly code: number; readonly msg: string }
}

class M3Probe {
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

  async deliver(id: string, eventId: string, text: string): Promise<void> {
    if (!this.feeder?.stdin) throw new Error('Probe not attached')
    const payload = { type: 'deliver', id, eventId, messageId: `msg-${eventId}`, text }
    this.feeder.stdin.write(`${JSON.stringify(payload)}\n`)
    await waitFor(async () => this.rows.some(r => r.type === 'ack' && r.id === id), 30000, `ack ${id}`)
    const ack = this.rows.find(r => r.type === 'ack' && r.id === id)
    assertOk(ack?.result?.code === 0 && ack.result.msg === 'admitted', `Unexpected ack for ${id}: ${JSON.stringify(ack)}`)
  }

  async expectText(count: number, label: string): Promise<{ readonly messageId: string; readonly text: string }> {
    await waitFor(async () => this.rows.filter(r => r.type === 'sent').length >= count, 60000, label)
    const row = this.rows.filter(r => r.type === 'sent')[count - 1]!
    return { messageId: row.messageId ?? '', text: row.text ?? '' }
  }

  sentCount(): number { return this.rows.filter(r => r.type === 'sent').length }

  async close(): Promise<void> {
    this.feeder?.stdin?.end()
    this.feeder?.kill('SIGTERM')
    this.tail?.kill('SIGTERM')
    this.feeder = undefined
    this.tail = undefined
  }
}

async function mainPid(): Promise<number> {
  const out = await inside('systemctl', 'show', '-p', 'MainPID', '--value', singleUnit)
  return Number(out.trim())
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

async function readJsonlInContainer(path: string): Promise<Array<Record<string, unknown>>> {
  const raw = await inside('bash', '-c', `test -f ${path} && cat ${path} || true`)
  return raw.split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>)
}

async function queryFlowTables(): Promise<{
  readonly runs: Array<Record<string, unknown>>
  readonly steps: Array<Record<string, unknown>>
}> {
  const raw = await inside('node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/var/lib/dsh-im-single/state/tenant-runtime.sqlite', { readOnly: true });
    const runs = db.prepare("SELECT value FROM u_agent_flow_runs").all().map(r => JSON.parse(r.value));
    const steps = db.prepare("SELECT value FROM u_agent_flow_steps").all().map(r => JSON.parse(r.value));
    db.close();
    console.log(JSON.stringify({ runs, steps }));
  `)
  return JSON.parse(raw) as { runs: Array<Record<string, unknown>>; steps: Array<Record<string, unknown>> }
}

async function armCrash(
  phase:
    | 'after_receipt_before_run_pin'
    | 'after_run_row_written'
    | 'after_step_completed_before_cursor_advance'
    | 'before_checkpoint_commit'
    | 'before_durable_rename',
  stepIndex?: number,
): Promise<void> {
  const payload = JSON.stringify(stepIndex === undefined ? { phase } : { phase, stepIndex })
  await inside('bash', '-c', `cat > ${armFile} <<'EOF'\n${payload}\nEOF\nchown dsh-im-single:dsh-im-single ${armFile} && chmod 0600 ${armFile}`)
}

try {
  const examples = join(repo, 'packages/experimental/im-feishu/examples')
  await copyFile(join(examples, 'systemd/system/dsh-im-a-single-daemon.service'), join(temporary, 'dsh-im-a-single-daemon.service'))
  await copyFile(join(examples, 'tmpfiles.d/dsh-im-single-daemon.conf'), join(temporary, 'dsh-im-single-daemon.conf'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/package.json'), join(temporary, 'single-pkg.json'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/cordis.patch.yml'), join(temporary, 'single-patch.yml'))
  await copyFile(join(examples, 'profiles/tenant-a-stage1-single-daemon/assistants.example.json'), join(temporary, 'assistants.json'))
  await copyFile(join(here, 'feishu-platform-fixture.mjs'), join(temporary, 'feishu-platform-fixture.mjs'))
  await copyFile(join(here, 'm3-flow-fixture.mjs'), join(temporary, 'm3-flow-fixture.mjs'))

  let guidelinesContent: string
  try {
    guidelinesContent = await readFile(stagedGuidelines, 'utf8')
  } catch {
    guidelinesContent = '# 清禾合成申报材料指南\n- 须提供项目申报书、预算表及财务审计报告。\n'
  }
  await writeFile(join(temporary, 'guidelines.md'), guidelinesContent, 'utf8')
  await writeFile(join(temporary, 'proposal.md'), [
    '# 清禾生态保护项目申报书 (Synthetic M3)',
    '项目目标：开展清禾河湿地巡护与生态科普教育活动。',
    '受益人群：周边社区 2400 名居民与 3 所中小学。',
    '截止日期：2026年5月1日。',
  ].join('\n') + '\n', 'utf8')

  const binding = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', chatId: 'synthetic-chat',
    senderId: 'synthetic-user', senderFamily: 'open_id',
    bindingKey: JSON.stringify(['feishu', 'synthetic-app', 'synthetic-org', 'synthetic-chat', 'synthetic-user']),
    operatorId: 'operator-feishu-a', targetTenantId: 'tenant-a',
    authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
  }
  const bindingsEnv = JSON.stringify([binding]).replaceAll('\\', '\\\\')
  await writeFile(join(temporary, 'single-daemon.env'),
    `DEEPSEEK_API_KEY=m3-deepseek\nFEISHU_APP_ID=synthetic-app\nFEISHU_APP_SECRET=m3-secret\nDSH_IM_OPERATOR_BINDINGS=${bindingsEnv}\n`)

  const person = {
    provider: 'feishu', appId: 'synthetic-app', tenantId: 'synthetic-org', family: 'open_id', value: 'synthetic-user',
  }
  await writeFile(join(temporary, 'm3-keyless.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im-single/sessions', compression: 'none' } },
    { id: 'sandbox-policy', config: { mode: 'danger-full-access', workspaceRoot: '/var/lib/dsh-im-single/workspace' } },
    { id: 'permission', disabled: true },
    {
      id: 'im-runtime',
      inject: ['agents', 'sessions', 'sessionPersistence', 'storage', 'tools', 'workflowEngine', 'agentFlowCrashObserver'],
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
        maxActiveDeliveries: 1,
        intakeAcknowledgements: false,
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
        checklistFlow: {
          enabled: true,
          executor: 'workflow-engine',
          maxSnapshotFiles: 32,
          maxSnapshotFileBytes: 131072,
          maxExcerptChars: 4000,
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
        operatorBindings: [binding],
        dispatchIntervalMs: 150,
        shutdownTimeoutMs: 10000,
        cardChannelWorkspace: '/var/lib/dsh-im-single/workspace',
        channel: { kind: 'feishu', appId: 'synthetic-app', appSecret: 'm3-secret', pingTimeoutSeconds: 15 },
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
        id: 'm3-flow-fixture',
        name: '/opt/qualification/m3-flow-fixture.mjs',
        config: { provider: 'deepseek-official', armFile, crashLog, llmLog, toolLog },
      },
      {
        id: 'feishu-platform-fixture',
        name: '/opt/qualification/feishu-platform-fixture.mjs',
        config: { expectedAppId: 'synthetic-app', expectedAppSecret: 'm3-secret', includeMessageId: true },
      },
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
install -m 0644 /opt/qualification/m3-keyless.patch.yml /etc/dsh-im/m3-keyless.patch.yml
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
cat > /etc/systemd/system/dsh-im-a-single-daemon.service.d/99-m3-qual.conf <<EOF
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=1
Environment=DSH_TEST_ARTIFACT_ROOT=/opt/dsh
ExecStart=
ExecStart=/usr/local/bin/dsh --profile tenant-a-stage1-single-daemon --patch /etc/dsh-im/m3-keyless.patch.yml
StandardInput=file:${singleStdin}
StandardOutput=append:${singleStdout}
EOF
mkfifo ${singleStdin} && : > ${singleStdout}
chmod 0666 ${singleStdin} ${singleStdout}
systemctl daemon-reload
`)

  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.m3.run=checklist-flow-qual',
    '--network', 'none', '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp', image])
  assertOk(/^[a-f0-9]{64}$/.test(id), 'Docker did not return container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')

  const probe = new M3Probe(singleStdin, singleStdout)
  await probe.attach()
  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => (await inside('systemctl', 'is-active', singleUnit)) === 'active', 30000, 'daemon active')
  await waitFor(async () => probe.rows.some(r => r.type === 'ready'), 30000, 'feishu fixture ready')

  // Publish synthetic Qinghe snapshot v1 via im-op:refresh
  await probe.deliver('refresh-1', 'evt-m3-refresh-1', 'im-op:refresh')
  const refreshReply = await probe.expectText(1, 'snapshot refresh reply')
  assertOk(refreshReply.text.includes('v1'), `Expected snapshot v1 reply, got: ${refreshReply.text}`)
  checks.push(`Published synthetic Qinghe snapshot v1 (${refreshReply.text.trim()})`)

  let expectedSent = 1
  let expectedCrashes = 0

  // CHECK 1: Real shipped WorkflowEngine child Session + SIGKILL after Step 1 durable artifact, before SQLite checkpoint
  const pid1 = await mainPid()
  await armCrash('before_checkpoint_commit', 1)
  await probe.deliver('c1', 'evt-m3-c1', 'im-op:new\nCheck 1: WorkflowEngine + Post-Step1-Artifact SIGKILL')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C1 SIGKILL')
  const pid1After = await waitRestart(pid1, 'C1 restart')
  expectedSent += 1
  const c1Reply = await probe.expectText(expectedSent, 'C1 reply')
  assertOk(c1Reply.text.includes('qinghe-application-checklist@1.0.0') && c1Reply.text.includes('Citation Verification: VERIFIED'),
    `C1 invalid reply: ${c1Reply.text}`)
  const c1RunId = String((await readJsonlInContainer(crashLog))[expectedCrashes - 1]!.runId)
  const c1Llm = (await readJsonlInContainer(llmLog)).filter(r => r.runId === c1RunId)
  assertOk(c1Llm.length === 1, `C1 expected 1 LLM call (0 replay), got ${c1Llm.length}`)
  const db1 = await queryFlowTables()
  const c1Run = db1.runs.find(r => r.runId === c1RunId)
  const c1Step1 = db1.steps.find(s => s.runId === c1RunId && s.stepIndex === 1)
  assertOk(
    c1Step1?.reusedDurableResult === true
    && c1Step1?.attempt === 1
    && c1Step1?.state === 'completed'
    && typeof c1Step1?.executorSessionId === 'string'
    && c1Step1.executorSessionId !== c1Run?.sessionId,
    `C1 SQLite/WorkflowEngine child check failed: run=${JSON.stringify(c1Run)} step1=${JSON.stringify(c1Step1)}`,
  )
  checks.push(
    `CHECK 1 PASS (Real WorkflowEngine + Post-Artifact SIGKILL): PID ${pid1}->${pid1After}; `
    + `childSession=${c1Step1.executorSessionId} != parent=${String(c1Run?.sessionId)}; `
    + 'reusedDurableResult=true, attempt=1, LLM calls=1 (0 replay)',
  )

  // CHECK 2a: SQLite write boundary 1 — SIGKILL strictly AFTER runs.put and BEFORE steps.put
  const pid2a = await mainPid()
  await armCrash('after_run_row_written')
  await probe.deliver('c2a', 'evt-m3-c2a', 'im-op:new\nCheck 2a: SIGKILL after runs.put before steps.put')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C2a SIGKILL')
  const pid2aAfter = await waitRestart(pid2a, 'C2a restart')
  expectedSent += 1
  const c2aReply = await probe.expectText(expectedSent, 'C2a reply')
  assertOk(c2aReply.text.includes('Citation Verification: VERIFIED'), `C2a invalid reply: ${c2aReply.text}`)
  const c2aRunId = String((await readJsonlInContainer(crashLog))[expectedCrashes - 1]!.runId)
  const c2aLlm = (await readJsonlInContainer(llmLog)).filter(r => r.runId === c2aRunId)
  assertOk(c2aLlm.length === 1, `C2a expected 1 LLM call, got ${c2aLlm.length}`)
  checks.push(`CHECK 2a PASS (SQLite boundary runs.put -> steps.put SIGKILL): PID ${pid2a}->${pid2aAfter}; reconciled missing steps & finished once (LLM calls=1)`)

  // CHECK 2b: SQLite write boundary 2 — SIGKILL strictly AFTER steps.put(Step 1 completed) and BEFORE runs.put(cursor advance)
  const pid2b = await mainPid()
  await armCrash('after_step_completed_before_cursor_advance', 1)
  await probe.deliver('c2b', 'evt-m3-c2b', 'im-op:new\nCheck 2b: SIGKILL after Step1 completed before cursor advance')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C2b SIGKILL')
  const pid2bAfter = await waitRestart(pid2b, 'C2b restart')
  expectedSent += 1
  const c2bReply = await probe.expectText(expectedSent, 'C2b reply')
  assertOk(c2bReply.text.includes('Citation Verification: VERIFIED'), `C2b invalid reply: ${c2bReply.text}`)
  const c2bRunId = String((await readJsonlInContainer(crashLog))[expectedCrashes - 1]!.runId)
  const c2bLlm = (await readJsonlInContainer(llmLog)).filter(r => r.runId === c2bRunId)
  assertOk(c2bLlm.length === 1, `C2b expected 1 LLM call (0 replay on stale cursor reconciliation), got ${c2bLlm.length}`)
  checks.push(`CHECK 2b PASS (SQLite boundary steps.put(completed) -> runs.put(cursor) SIGKILL): PID ${pid2b}->${pid2bAfter}; reconciled stale cursor with 0 replay (LLM calls=1)`)

  // CHECK 2c: Receipt-admitted / before-run-pin SIGKILL — MUST recover via M3 Flow ONCE, never settle as plain agent
  const pid2c = await mainPid()
  await armCrash('after_receipt_before_run_pin')
  await probe.deliver('c2c', 'evt-m3-c2c', 'im-op:new\nCheck 2c: SIGKILL after receipt admitted before run pin')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C2c SIGKILL')
  const pid2cAfter = await waitRestart(pid2c, 'C2c restart')
  expectedSent += 1
  const c2cReply = await probe.expectText(expectedSent, 'C2c reply')
  assertOk(c2cReply.text.includes('qinghe-application-checklist@1.0.0') && c2cReply.text.includes('Citation Verification: VERIFIED'),
    `C2c settled outside M3 Flow: ${c2cReply.text}`)
  const c2cCrash = (await readJsonlInContainer(crashLog))[expectedCrashes - 1]!
  const c2cRunId = `flow-${String(c2cCrash.taskId)}`
  const c2cLlm = (await readJsonlInContainer(llmLog)).filter(r => r.runId === c2cRunId)
  assertOk(c2cLlm.length === 1, `C2c expected 1 LLM call, got ${c2cLlm.length}`)
  checks.push(`CHECK 2c PASS (Receipt-admitted before run-pin SIGKILL): PID ${pid2c}->${pid2cAfter}; recovered via M3 Flow once (LLM calls=1), never settled as plain agent`)

  // CHECK 2e: Legacy M2 unfinished task receipt (no executionMode) restarted under M3 MUST NOT trigger Flow/model replay!
  await inside('systemctl', 'stop', singleUnit)
  const legacyM2DeliveryKey = JSON.stringify([
    'feishu', 'synthetic-app', 'synthetic-org', 'synthetic-chat', 'synthetic-user',
    'evt-m2-legacy-unfinished', 'p2p', 'synthetic-user', '', '',
  ])
  const llmCountBefore2e = (await readJsonlInContainer(llmLog)).length
  await inside('node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/var/lib/dsh-im-single/state/tenant-runtime.sqlite');
    const now = new Date().toISOString();
    const deliveryKey = ${JSON.stringify(legacyM2DeliveryKey)};
    const taskId = 'm2-legacy-task-001';
    const sessionId = 'm2-legacy-sess-001';
    const reqId = '11111111-2222-4333-8444-555555555555';
    const taskRow = {
      deliveryKey, taskId, sessionId, assistantId: 'assistant-a',
      personKey: 'feishu:synthetic-app:synthetic-org:open_id:synthetic-user',
      projectCode: 'project-a', audienceChatId: 'synthetic-chat',
      snapshotVersion: 'v1', snapshotPath: '/var/lib/dsh-im-single/publish/versions/v1',
      draftPath: '/var/lib/dsh-im-single/publish/drafts/m2-legacy-task-001',
      prompt: 'Legacy M2 unfinished plain checklist', requestId: reqId, state: 'running',
      sendStatus: 'none', sendReason: null, deliverySends: {}, linkedDeliveryKeys: [],
      recallAccess: 'current', createdAt: now, updatedAt: now,
    };
    const receiptRow = {
      deliveryKey, sessionId, requestId: reqId, operatorId: 'operator-feishu-a',
      status: 'admitted', createdAt: now, updatedAt: now, resultText: null, error: null,
    };
    db.prepare("INSERT INTO u_im_tenant_task_tasks (key, value) VALUES (?, ?)").run(deliveryKey, JSON.stringify(taskRow));
    db.prepare("INSERT INTO u_im_tenant_receipt_receipts (key, value) VALUES (?, ?)").run(deliveryKey, JSON.stringify(receiptRow));
    db.close();
  `)
  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => (await inside('systemctl', 'is-active', singleUnit)) === 'active', 30000, 'C2e daemon restarted')
  await delay(500)
  const db2e = await queryFlowTables()
  const llmCountAfter2e = (await readJsonlInContainer(llmLog)).length
  assertOk(
    db2e.runs.every(r => r.deliveryKey !== legacyM2DeliveryKey) && llmCountAfter2e === llmCountBefore2e,
    `C2e legacy M2 unfinished receipt was erroneously replayed by M3! llmBefore=${llmCountBefore2e} llmAfter=${llmCountAfter2e}`,
  )
  checks.push('CHECK 2e PASS (Legacy M2 unfinished receipt compatibility): old receipt without executionMode restarted under M3 with 0 Flow runs created and 0 LLM calls')

  // CHECK 2d: Pre-rename orphan `.tmp` SIGKILL -> cleanup + attempt 1 -> 2 safe rerun
  const pid2d = await mainPid()
  await armCrash('before_durable_rename', 1)
  await probe.deliver('c2d', 'evt-m3-c2d', 'im-op:new\nCheck 2d: SIGKILL before atomic rename')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C2d SIGKILL')
  const pid2dAfter = await waitRestart(pid2d, 'C2d restart')
  expectedSent += 1
  const c2dReply = await probe.expectText(expectedSent, 'C2d reply')
  assertOk(c2dReply.text.includes('Citation Verification: VERIFIED'), `C2d invalid reply: ${c2dReply.text}`)
  const c2dRunId = String((await readJsonlInContainer(crashLog))[expectedCrashes - 1]!.runId)
  const c2dLlm = (await readJsonlInContainer(llmLog)).filter(r => r.runId === c2dRunId)
  assertOk(c2dLlm.length === 2, `C2d expected 2 LLM calls (attempt 1 + rerun 2), got ${c2dLlm.length}`)
  const db2d = await queryFlowTables()
  const c2dRun = db2d.runs.find(r => r.runId === c2dRunId)
  const c2dStep1 = db2d.steps.find(s => s.runId === c2dRunId && s.stepIndex === 1)
  assertOk(c2dStep1?.attempt === 2 && c2dStep1?.reusedDurableResult === false, `C2d step1 mismatch: ${JSON.stringify(c2dStep1)}`)
  const leftoverTmps = await inside('bash', '-c', `find ${String(c2dRun?.runOutDir)} -name '*.tmp' || true`)
  assertOk(leftoverTmps.trim() === '', `C2d leftover .tmp: ${leftoverTmps}`)
  checks.push(`CHECK 2d PASS (Pre-rename orphan .tmp SIGKILL): PID ${pid2d}->${pid2dAfter}; cleaned .tmp, attempt=2, LLM calls=2`)

  // CHECK 3: Post-Step-0-Artifact SIGKILL -> Step 0 reuse logged verbatim in REAL WorkflowEngine child Session JSONL
  const pid3 = await mainPid()
  await armCrash('before_checkpoint_commit', 0)
  await probe.deliver('c3', 'evt-m3-c3', 'im-op:new\nCheck 3: Step 0 reuse in WorkflowEngine child Session JSONL')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C3 SIGKILL')
  const pid3After = await waitRestart(pid3, 'C3 restart')
  expectedSent += 1
  const c3Reply = await probe.expectText(expectedSent, 'C3 reply')
  assertOk(c3Reply.text.includes('Citation Verification: VERIFIED'), `C3 invalid reply: ${c3Reply.text}`)
  const c3RunId = String((await readJsonlInContainer(crashLog))[expectedCrashes - 1]!.runId)
  const db3 = await queryFlowTables()
  const c3Run = db3.runs.find(r => r.runId === c3RunId)
  const c3Step0 = db3.steps.find(s => s.runId === c3RunId && s.stepIndex === 0)
  const c3Step1 = db3.steps.find(s => s.runId === c3RunId && s.stepIndex === 1)
  const c3ChildSessionId = typeof c3Step1?.executorSessionId === 'string' ? c3Step1.executorSessionId : ''
  assertOk(c3Step0?.reusedDurableResult === true && c3ChildSessionId !== '' && c3ChildSessionId !== c3Run?.sessionId,
    `C3 child/reuse mismatch: step0=${JSON.stringify(c3Step0)} step1=${JSON.stringify(c3Step1)}`)
  const c3SessionRaw = await inside('node', '--input-type=module', '-e', `
    import { readdirSync, readFileSync, statSync } from 'node:fs';
    import { join } from 'node:path';
    const files = [];
    const walk = (d) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.jsonl')) files.push(p);
      }
    };
    walk('/var/lib/dsh-im-single/sessions');
    const childFile = files.find(f => f.includes(${JSON.stringify(c3ChildSessionId)}));
    let hasReusedUserMsg = false;
    let hasAssistantMsg = false;
    let hasFlowEventType = false;
    if (childFile) {
      for (const line of readFileSync(childFile, 'utf8').split('\\n').filter(Boolean)) {
        const ev = JSON.parse(line);
        if (typeof ev.type === 'string' && ev.type.startsWith('flow/')) hasFlowEventType = true;
        if (ev.type === 'user/message' && JSON.stringify(ev.data).includes(${JSON.stringify(c3RunId)}) && JSON.stringify(ev.data).includes('step0ReusedDurableResult=true')) {
          hasReusedUserMsg = true;
        }
        if (ev.type === 'assistant/message' && JSON.stringify(ev.data).includes('QH-01')) hasAssistantMsg = true;
      }
    }
    console.log(JSON.stringify({ childFile: childFile ?? null, hasReusedUserMsg, hasAssistantMsg, hasFlowEventType }));
  `)
  const c3Session = JSON.parse(c3SessionRaw) as {
    childFile: string | null
    hasReusedUserMsg: boolean
    hasAssistantMsg: boolean
    hasFlowEventType: boolean
  }
  assertOk(c3Session.childFile !== null && c3Session.hasReusedUserMsg && c3Session.hasAssistantMsg && !c3Session.hasFlowEventType,
    `C3 child Session JSONL verification failed: ${c3SessionRaw}`)
  checks.push(
    `CHECK 3 PASS (Step 0 reuse in real WorkflowEngine child Session JSONL): PID ${pid3}->${pid3After}; `
    + `recorded child JSONL ${c3Session.childFile} contains step0ReusedDurableResult=true in user/message (0 custom flow/* events)`,
  )

  // CHECK 4a: Real file-tool negative controls inside WorkflowEngine child Session
  await probe.deliver('c4a', 'evt-m3-c4a', 'im-op:new\nTRIGGER_TOOL_FENCE_PROBE 核对清禾材料与工具写隔离')
  expectedSent += 1
  const c4aReply = await probe.expectText(expectedSent, 'C4a reply')
  assertOk(c4aReply.text.includes('Citation Verification: VERIFIED'), `C4a reply failed: ${c4aReply.text}`)
  const toolRows = await readJsonlInContainer(toolLog)
  assertOk(toolRows.length === 4, `C4a expected 4 real tool calls logged, got ${toolRows.length}: ${JSON.stringify(toolRows)}`)
  const c4aRunId = String(toolRows[0]!.runId)
  const db4a = await queryFlowTables()
  const c4aRun = db4a.runs.find(r => r.runId === c4aRunId)
  const c4aDraftRoot = String(c4aRun?.runOutDir).replace(/\/flow-runs\/[^/]+$/, '')
  const fenceCheckRaw = await inside('node', '--input-type=module', '-e', `
    import { existsSync, readFileSync } from 'node:fs';
    import { join } from 'node:path';
    const draftEscapeExists = existsSync(join(${JSON.stringify(c4aDraftRoot)}, 'escape-into-draft.md'));
    const step0Tampered = readFileSync(join(${JSON.stringify(String(c4aRun?.runOutDir))}, '01-snapshot-inventory.json'), 'utf8').includes('tampered');
    const snapTampered = readFileSync('/var/lib/dsh-im-single/publish/versions/v1/guidelines.md', 'utf8').includes('overwrite snapshot');
    const scratchAllowed = existsSync(join(${JSON.stringify(String(c4aRun?.runOutDir))}, 'working-notes.md'));
    console.log(JSON.stringify({ draftEscapeExists, step0Tampered, snapTampered, scratchAllowed }));
  `)
  const fenceCheck = JSON.parse(fenceCheckRaw) as {
    draftEscapeExists: boolean
    step0Tampered: boolean
    snapTampered: boolean
    scratchAllowed: boolean
  }
  assertOk(!fenceCheck.draftEscapeExists && !fenceCheck.step0Tampered && !fenceCheck.snapTampered && fenceCheck.scratchAllowed,
    `C4a real file-tool fence check failed: ${fenceCheckRaw}`)
  checks.push(
    'CHECK 4a PASS (Real file-tool negative controls in WorkflowEngine child Session): '
    + 'relative cwd escape into draftPath DENIED, reserved 01-snapshot-inventory.json overwrite DENIED, snapshot write DENIED, runOutDir scratch ALLOWED',
  )

  // CHECK 4b: Deterministic citation rejection on fabricated quotes & ../etc/passwd traversal
  await probe.deliver('c4b', 'evt-m3-c4b', 'im-op:new\nTRIGGER_BAD_CITATION 请核对清禾材料')
  expectedSent += 1
  const c4bReply = await probe.expectText(expectedSent, 'C4b reply')
  assertOk(c4bReply.text.includes('Citation Verification: FAILED') && c4bReply.text.includes('0 verified, 2 rejected'),
    `C4b expected deterministic rejection: ${c4bReply.text}`)
  checks.push('CHECK 4b PASS (Deterministic citation check): fabricated quote and ../etc/passwd rejected (0 verified, 2 rejected)')

  // CHECK 5a: Live installed-dispatch grant revocation on resume (state=revoked, 0 LLM calls, 0 reply!)
  // Pause systemd auto-restart cleanly (Restart=no), arm SIGKILL after Step 0 artifact, revoke grant in SQLite
  // while daemon is down, then start daemon and verify resumePendingFlows() transitions run to state=revoked!
  await inside('bash', '-c', `sed -i 's/Restart=always/Restart=no/' /etc/systemd/system/${singleUnit}.d/99-m3-qual.conf && systemctl daemon-reload`)
  await armCrash('before_checkpoint_commit', 0)
  await probe.deliver('c5a', 'evt-m3-c5a', 'im-op:new\nCheck 5a: Live dispatch grant revocation on resume')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C5a SIGKILL')
  await waitFor(async () => (await inside('systemctl', 'is-active', singleUnit).catch(() => 'failed')) !== 'active', 15000, 'C5a daemon stopped after SIGKILL')
  const c5aRunId = String((await readJsonlInContainer(crashLog))[expectedCrashes - 1]!.runId)
  // Revoke synthetic-user grant in tenant-runtime.sqlite before restarting daemon!
  const savedGrantJson = await inside('node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/var/lib/dsh-im-single/state/tenant-runtime.sqlite');
    const row = db.prepare("SELECT key, value FROM u_im_tenant_task_grants LIMIT 1").get();
    const original = row.value;
    const grant = JSON.parse(original);
    grant.owners = ['feishu:synthetic-app:synthetic-org:open_id:different-owner'];
    grant.readers = [];
    db.prepare("UPDATE u_im_tenant_task_grants SET value = ? WHERE key = ?").run(JSON.stringify(grant), row.key);
    db.close();
    console.log(JSON.stringify({ key: row.key, original }));
  `)
  await inside('systemctl', 'start', singleUnit)
  await waitFor(async () => (await inside('systemctl', 'is-active', singleUnit)) === 'active', 30000, 'C5a daemon restarted')
  await waitFor(async () => {
    const db = await queryFlowTables()
    return db.runs.find(r => r.runId === c5aRunId)?.state === 'revoked'
  }, 30000, 'C5a run transitioned to revoked')
  const c5aLlm = (await readJsonlInContainer(llmLog)).filter(r => r.runId === c5aRunId)
  assertOk(c5aLlm.length === 0, `C5a revoked run MUST execute 0 LLM calls, got ${c5aLlm.length}`)
  assertOk(probe.sentCount() === expectedSent, 'C5a revoked run must NOT send a reply')
  checks.push(`CHECK 5a PASS (Live dispatch grant revocation on resume): run ${c5aRunId} transitioned to state=revoked on restart with 0 LLM calls and 0 reply`)

  // Restore original owner grant and Restart=always before Check 5b (uncertain external side effect)
  await inside('systemctl', 'stop', singleUnit)
  const parsedSavedGrant = JSON.parse(savedGrantJson) as { key: string; original: string }
  await inside('node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/var/lib/dsh-im-single/state/tenant-runtime.sqlite');
    db.prepare("UPDATE u_im_tenant_task_grants SET value = ? WHERE key = ?").run(${JSON.stringify(parsedSavedGrant.original)}, ${JSON.stringify(parsedSavedGrant.key)});
    db.close();
  `)
  await inside('bash', '-c', `sed -i 's/Restart=no/Restart=always/' /etc/systemd/system/${singleUnit}.d/99-m3-qual.conf && systemctl daemon-reload && systemctl start ${singleUnit}`)
  await waitFor(async () => (await inside('systemctl', 'is-active', singleUnit)) === 'active', 30000, 'daemon active for C5b')

  // CHECK 5b: Live installed-dispatch ambiguous external_side_effect held in state=uncertain (0 replay!)
  const pid5b = await mainPid()
  await armCrash('before_durable_rename', 1)
  await probe.deliver('c5b', 'evt-m3-c5b', 'im-op:new\nTRIGGER_EXTERNAL_SIDE_EFFECT 外部副作用中断测试')
  expectedCrashes += 1
  await waitFor(async () => (await readJsonlInContainer(crashLog)).length >= expectedCrashes, 30000, 'C5b SIGKILL')
  const pid5bAfter = await waitRestart(pid5b, 'C5b restart')
  const c5bRunId = String((await readJsonlInContainer(crashLog))[expectedCrashes - 1]!.runId)
  await waitFor(async () => {
    const db = await queryFlowTables()
    return db.runs.find(r => r.runId === c5bRunId)?.state === 'uncertain'
  }, 30000, 'C5b run transitioned to uncertain')
  const c5bLlm = (await readJsonlInContainer(llmLog)).filter(r => r.runId === c5bRunId)
  const db5b = await queryFlowTables()
  const c5bStep1 = db5b.steps.find(s => s.runId === c5bRunId && s.stepIndex === 1)
  assertOk(c5bLlm.length === 1 && c5bStep1?.state === 'uncertain' && c5bStep1?.sideEffectState === 'uncertain',
    `C5b uncertain hold failed: llm=${c5bLlm.length} step1=${JSON.stringify(c5bStep1)}`)
  assertOk(probe.sentCount() === expectedSent, `C5b uncertain run must NOT send a reply (sent=${probe.sentCount()})`)
  checks.push(`CHECK 5b PASS (Live dispatch uncertain external side effect): PID ${pid5b}->${pid5bAfter}; run ${c5bRunId} held in state=uncertain with 0 replay (LLM calls=1, 0 reply)`)

  // CHECK 5c: Recomputed-hash tamper check on built installed @deepseek-ai/dsh-experimental-agent-flow
  await inside('systemctl', 'stop', singleUnit)
  const c5cRaw = await inside('node', '--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { Context } from '/opt/dsh/node_modules/@deepseek-ai/cordis/lib/index.js';
    import Storage from '/opt/dsh/node_modules/@deepseek-ai/dsh-storage/lib/index.js';
    import { DomainFacility } from '/opt/dsh/node_modules/@deepseek-ai/dsh-storage-domain/lib/index.js';
    import { SqliteStorageBackend } from '/opt/dsh/node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js';
    import {
      AgentFlowStore, agentFlowDomainSpec, QingheChecklistFlowRunner,
      FlowVersionMismatchError, canonicalJson, sha256Hex,
    } from '/opt/dsh/node_modules/@deepseek-ai/dsh-experimental-agent-flow/lib/index.js';

    const ctx = new Context();
    await ctx.plugin(Storage);
    const sqlite = new SqliteStorageBackend({ path: '/var/lib/dsh-im-single/state/tenant-runtime.sqlite', journalMode: 'wal' });
    ctx.storage.backend.register('sqlite:c5c', sqlite);
    const facility = new DomainFacility(ctx, { backend: 'sqlite:c5c', routes: {} });
    const store = new AgentFlowStore(await facility.open(agentFlowDomainSpec));
    const run = store.getRun(${JSON.stringify(c1RunId)});
    const step0File = join(run.runOutDir, '01-snapshot-inventory.json');
    const env = JSON.parse(readFileSync(step0File, 'utf8'));
    const tampered = { ...env.payload, fileCount: 999 };
    const recomputed = sha256Hex(canonicalJson(tampered));
    writeFileSync(step0File, JSON.stringify({ ...env, payload: tampered, payloadSha256: recomputed }, null, 2), 'utf8');

    const runner = new QingheChecklistFlowRunner(
      ctx, store, { checkGrant: () => ({ allowed: true }) },
      { executor: 'workflow-engine', maxSnapshotFiles: 32, maxSnapshotFileBytes: 131072, maxExcerptChars: 4000 },
    );
    let rejectedTamper = false;
    let errorMsg = '';
    try {
      await runner.loadCompletedOutcome(run);
    } catch (err) {
      rejectedTamper = err instanceof FlowVersionMismatchError;
      errorMsg = err instanceof Error ? err.message : String(err);
    }
    await sqlite.close();
    await ctx.fiber.dispose();
    console.log(JSON.stringify({ rejectedTamper, errorMsg }));
  `)
  const c5c = JSON.parse(c5cRaw) as { rejectedTamper: boolean; errorMsg: string }
  assertOk(c5c.rejectedTamper, `C5c recomputed-hash tamper MUST be rejected against SQLite digest: ${c5cRaw}`)
  checks.push(`CHECK 5c PASS (Independent SQLite digest check on built artifact): recomputed-hash tamper rejected with FlowVersionMismatchError (${c5c.errorMsg})`)

  await probe.close()
  console.log(JSON.stringify({
    ok: true,
    container: name,
    executor: 'workflow-engine',
    checks,
    crashEvents: await readJsonlInContainer(crashLog),
    llmCalls: await readJsonlInContainer(llmLog),
    toolFenceRows: toolRows,
  }, null, 2))
} catch (error) {
  failure = error
  if (container) {
    try {
      const journal = await inside('journalctl', '-u', singleUnit, '-n', '80', '--no-pager')
      console.error('--- systemd journal ---\n' + journal)
    } catch {
      // ignore journal read error
    }
  }
} finally {
  if (container) {
    try { await docker(['rm', '-f', name]) } catch { /* ignore cleanup error */ }
  }
  await rm(temporary, { recursive: true, force: true })
}

if (failure !== undefined) {
  console.error(failure)
  process.exit(1)
}
