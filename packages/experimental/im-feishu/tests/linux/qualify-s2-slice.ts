/** Installed private-route qualification. Vitest does not collect this file.
 * A separate driver normalizes synthetic Feishu events into the real ingress.
 * The resident runtime, session and tool gate run in the other process.
 * Workspace-write can read a sibling file. The tool gate is what denies it.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const toolOutcome = z.object({ isError: z.boolean(), text: z.string(), message: z.string() }).strict()
const reportSchema = z.object({
  type: z.literal('s2'),
  ok: z.boolean(),
  failures: z.array(z.string()),
  active: z.array(z.string()),
  confinement: z.literal('tool-gate'),
  subprocessReaders: z.literal('not-enabled'),
  shell: z.enum(['denied', 'absent']),
  pinnedVersion: z.literal('v1'),
  resumedVersion: z.literal('v1'),
  laterVersion: z.literal('v2'),
  currentAfterFailedRefresh: z.literal('v1'),
  creates: z.literal(2),
  processCouldReadSibling: z.literal(true),
  reads: z.object({
    pinned: toolOutcome,
    outside: toolOutcome,
    linked: toolOutcome,
    sibling: toolOutcome,
  }).strict(),
  sessions: z.object({
    first: z.string().min(1), continue: z.string().min(1), second: z.string().min(1), restart: z.string().min(1),
  }).strict(),
  delivery: z.object({
    duplicate: z.literal(true),
    groupSession: z.null(), familySession: z.null(), audienceSession: z.null(), deniedNewSession: z.null(),
    lostOutbox: z.literal('unknown'), lostSends: z.literal(1),
    revokedOutbox: z.literal('failed'), revokedSends: z.literal(0),
  }).strict(),
  recovery: z.object({
    sameIds: z.literal(true),
    userMessages: z.literal(1),
    sends: z.literal(1),
  }).strict(),
  refreshReplay: z.literal(true),
  refreshRecovery: z.object({
    version: z.literal('v1'),
    responses: z.literal(1),
    sessionId: z.null(),
  }).strict(),
  revokedContinueSession: z.null(),
  mismatchedFamilySession: z.null(),
  heldContinuation: z.object({
    sameSession: z.literal(true),
    sent: z.literal(false),
    priorSent: z.literal(true),
  }).strict(),
  multiIdAdmitted: z.literal(true),
  settleCalls: z.literal(0),
  coldAssistant: z.literal(true),
  assistantBound: z.object({
    profileId: z.literal('assistant-a'),
    boundBeforeCreate: z.literal(true),
    cwdPreserved: z.literal(true),
  }).strict(),
}).strict()

function patch(): unknown[] {
  const person = { provider: 'feishu', appId: 'app', tenantId: 'tenant-a', family: 'user_id', value: 'usr_owner' }
  const lib = (name: string) => `/opt/artifact/node_modules/${name}/lib/index.js`
  return [
    { id: 'headless-runner', disabled: true },
    { id: 'sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: '/var/dsh-s2' } },
    { id: 'session-persistence-jsonl', config: { root: '/var/dsh-home/sessions', compression: 'none' } },
    { insert: [
      {
        id: 'assistant-registry',
        name: lib('@deepseek-ai/dsh-experimental-assistant-registry'),
        config: { lockPath: '/var/dsh-home/storages/assistants.lock', autoOpen: true },
      },
      {
        id: 's2-hold-create',
        name: '/opt/dsh-im-qualification/s2-hold-create.mjs',
        config: {
          holdFile: '/var/dsh-s2/state/hold-create', armedFile: '/var/dsh-s2/state/create-armed',
          boundFile: '/var/dsh-s2/state/assistant-bound.jsonl',
        },
      },
      {
        id: 's2-turn',
        name: '/opt/dsh-im-qualification/s2-turn.mjs',
        config: {
          provider: 's2-fixture', model: 's2-fixture', profileId: 'assistant-a',
          readyFile: '/var/dsh-s2/state/assistant-ready',
          holdingFile: '/var/dsh-s2/state/holding', releaseFile: '/var/dsh-s2/state/release',
          secretFile: '/var/dsh-s2/secret.txt', promptFile: '/var/dsh-s2/state/last-prompt.txt',
        },
      },
      {
        id: 'im-runtime',
        name: '/opt/artifact/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/runtime-plugin.js',
        config: {
          tenantId: 'tenant-a', operatorIds: ['operator-feishu-a'],
          stateDirectory: '/var/dsh-s2/state', cwd: '/var/dsh-s2/publish', workspaceId: 'workspace-a',
          socketPath: '/var/dsh-s2/state/runtime.sock', resident: true, maxActiveDeliveries: 4,
          shutdownTimeoutMs: 10000,
          modelSelection: { provider: 's2-fixture', model: 's2-fixture' },
          assistant: { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person },
          project: {
            projectCode: 'project-a', sourcePath: '/var/dsh-s2/source', publishRoot: '/var/dsh-s2/publish',
            owners: [person], readers: [], guidelinesFile: 'guidelines.md',
          },
        },
      },
      {
        id: 's2-hold-refresh',
        name: '/opt/dsh-im-qualification/s2-hold-refresh.mjs',
        config: { holdFile: '/var/dsh-s2/state/hold-refresh', armedFile: '/var/dsh-s2/state/refresh-armed' },
      },
    ] },
  ]
}

function dockerOptions(timeout: number): { env: Record<string, string>; timeout: number; maxBuffer: number; encoding: 'utf8' } {
  return { env: scrubbedParentEnv(), timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }
}

/** Run one Docker command. A non-numeric `code` is a timeout, max-buffer kill, or spawn failure and stays thrown. */
async function dockerOutput(args: readonly string[], timeout = 90000): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execute('docker', ['--context', context, ...args], dockerOptions(timeout))
    return { stdout: result.stdout, stderr: result.stderr, code: 0 }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const failed = error as NodeJS.ErrnoException & { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean }
    if (failed.killed === true || typeof failed.code !== 'number') throw error
    return {
      stdout: typeof failed.stdout === 'string' ? failed.stdout : '',
      stderr: typeof failed.stderr === 'string' ? failed.stderr : '',
      code: failed.code,
    }
  }
}

async function docker(args: readonly string[], timeout = 90000): Promise<string> {
  const result = await dockerOutput(args, timeout)
  if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `docker exited ${result.code}`)
  return result.stdout.trim()
}

const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
const endpoint = z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host
if (!endpoint.startsWith('unix://')) throw new Error('Qualification requires an explicitly local Docker endpoint')
const inspected = await docker(['image', 'inspect', image, '--format', '{{.Os}}'])
if (inspected !== 'linux') throw new Error(`Qualification image ${image} is ${inspected}`)
const installedCli = join(artifact, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
if (!(await stat(installedCli)).isFile()) throw new Error(`Installed dsh CLI is not a file: ${installedCli}`)

const configDir = await mkdtemp(join('/tmp', 'dsh-s2-patch-'))
const name = `dsh-s2-${randomUUID().slice(0, 8)}`
let failure: unknown
try {
  await writeFile(join(configDir, 'patch.json'), JSON.stringify(patch()), { mode: 0o600 })
  await docker([
    'run', '-d', '--name', name, '--network', 'none',
    '--label', 'dsh.s2.run=s2-slice', '--entrypoint', 'sh',
    '-e', 'DSH_HOME=/var/dsh-home', '-e', 'DSH_TELEMETRY_DISABLED=1', '-e', 'NO_PROXY=*',
    '-e', 'HOME=/var/dsh-os-home', '-e', 'DSH_TEST_ARTIFACT_ROOT=/opt/artifact',
    '-v', `${artifact}:/opt/artifact:ro`,
    '-v', `${fileURLToPath(new URL('.', import.meta.url))}:/opt/dsh-im-qualification:ro`,
    '-v', `${configDir}:/opt/dsh-s2-config:ro`,
    image, '-c',
    'mkdir -p -m 700 /var/dsh-s2/state /var/dsh-s2/source /var/dsh-s2/publish /var/dsh-home && exec node /opt/dsh-im-qualification/s2-route-driver.mjs',
  ])
  const waited = await dockerOutput(['wait', name], 300000)
  if (waited.code !== 0) throw new Error(waited.stderr.trim() || `docker wait exited ${waited.code}`)
  const code = Number(waited.stdout.trim())
  if (!Number.isInteger(code)) throw new Error(`docker wait returned ${JSON.stringify(waited.stdout)}`)
  const logs = await dockerOutput(['logs', name])
  if (logs.code !== 0) throw new Error(logs.stderr.trim() || `docker logs exited ${logs.code}`)
  const raw = logs.stdout.split('\n').find(line => line.startsWith('{"type":"s2"'))
  if (raw === undefined) throw new Error(`No slice report (${code}): ${logs.stderr.slice(-4000)}\n${logs.stdout.slice(-2000)}`)
  const parsed = reportSchema.safeParse(JSON.parse(raw))
  if (!parsed.success) throw new Error(`Slice report rejected (${code}): ${raw}\n${parsed.error.message}`)
  assert.equal(code, 0, `${raw}\n${logs.stderr.slice(-4000)}`)
  assert.equal(parsed.data.ok, true, parsed.data.failures.join('; '))
  assert.equal(parsed.data.reads.pinned.isError, false)
  assert.equal(parsed.data.reads.pinned.text.includes('guidelines v1'), true)
  for (const outcome of [parsed.data.reads.outside, parsed.data.reads.linked, parsed.data.reads.sibling]) {
    assert.equal(outcome.isError, true)
    assert.equal(outcome.message.includes('outside this task'), true, outcome.message)
    assert.equal(outcome.message.includes('[sandbox:'), false, outcome.message)
  }
  assert.equal(parsed.data.sessions.continue, parsed.data.sessions.first)
  assert.equal(parsed.data.sessions.restart, parsed.data.sessions.first)
  assert.notEqual(parsed.data.sessions.second, parsed.data.sessions.first)
  console.log('PASS: installed ingress recovered the reserved task after SIGKILL and reused it after a later restart')
  console.log(`recovery userMessages=${parsed.data.recovery.userMessages} sends=${parsed.data.recovery.sends} settleCalls=${parsed.data.settleCalls}`)
  console.log('PASS: tool gate denied the sibling file, outside file and symlink while the process could still read them')
  console.log(`confinement=tool-gate subprocessReaders=not-enabled shell=${parsed.data.shell}`)
} catch (error) {
  failure = error
}
const cleanup: unknown[] = []
try {
  await docker(['rm', '-f', name])
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (!message.includes('No such container')) cleanup.push(error)
}
try {
  await rm(configDir, { recursive: true, force: true })
} catch (error) {
  cleanup.push(error)
}
if (failure !== undefined && cleanup.length === 0) throw failure
if (failure !== undefined) throw new AggregateError([failure, ...cleanup], 'S2 slice qualification failed and container cleanup failed')
if (cleanup.length === 1) throw cleanup[0]
if (cleanup.length > 1) throw new AggregateError(cleanup, 'S2 slice container cleanup failed')
