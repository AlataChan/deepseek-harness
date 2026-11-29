/** Installed private-route qualification for ordinary language, saved questions, and recall. */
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
const reportSchema = z.object({
  type: z.literal('s3'),
  ok: z.boolean(),
  failures: z.array(z.string()),
  greetingCreatedTask: z.literal(false),
  statusCreatedTask: z.literal(false),
  checklistCited: z.literal(true),
  ambiguousCreatedTask: z.literal(false),
  answerAfterRestart: z.literal(true),
  checklistSession: z.uuid(),
  recallSource: z.uuid(),
  answerRequestId: z.uuid(),
  answerRetry: z.object({
    sameRequest: z.literal(true),
    resumeMessages: z.literal(1),
    sends: z.literal(1),
    snapshot: z.literal('v1'),
  }).strict(),
  recallIsolated: z.literal(true),
  ordinaryRecall: z.literal(true),
  correlationRetained: z.literal(true),
  quotedContinued: z.literal(true),
  unboundConversation: z.literal(true),
  foreignDiscoverable: z.literal(true),
  revokedRecallSent: z.literal(false),
  waitingHeld: z.literal(true),
  hostQuiet: z.literal(true),
  staleQuoteRejected: z.literal(true),
  answerReplayIgnored: z.literal(true),
  connectionRetained: z.literal(true),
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
        id: 'tool-ask-user',
        name: lib('@deepseek-ai/dsh-tool-ask-user'),
        config: { mode: 'timed', timeout: 30 },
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
        id: 's3-hold-answer',
        name: '/opt/dsh-im-qualification/s3-hold-answer.mjs',
        config: { holdFile: '/var/dsh-s2/state/hold-answer', armedFile: '/var/dsh-s2/state/answer-armed' },
      },
    ] },
  ]
}

function dockerOptions(timeout: number): { env: Record<string, string>; timeout: number; maxBuffer: number; encoding: 'utf8' } {
  return { env: scrubbedParentEnv(), timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }
}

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

const configDir = await mkdtemp(join('/tmp', 'dsh-s3-patch-'))
const name = `dsh-s3-${randomUUID().slice(0, 8)}`
let failure: unknown
try {
  await writeFile(join(configDir, 'patch.json'), JSON.stringify(patch()), { mode: 0o600 })
  await docker([
    'run', '-d', '--name', name, '--network', 'none',
    '--label', 'dsh.s3.run=s3-slice', '--entrypoint', 'sh',
    '-e', 'DSH_HOME=/var/dsh-home', '-e', 'DSH_TELEMETRY_DISABLED=1', '-e', 'NO_PROXY=*',
    '-e', 'HOME=/var/dsh-os-home', '-e', 'DSH_TEST_ARTIFACT_ROOT=/opt/artifact',
    '-v', `${artifact}:/opt/artifact:ro`,
    '-v', `${fileURLToPath(new URL('.', import.meta.url))}:/opt/dsh-im-qualification:ro`,
    '-v', `${configDir}:/opt/dsh-s3-config:ro`,
    image, '-c',
    'mkdir -p -m 700 /var/dsh-s2/state /var/dsh-s2/source /var/dsh-s2/publish /var/dsh-home && exec node /opt/dsh-im-qualification/s3-route-driver.mjs',
  ])
  const waited = await dockerOutput(['wait', name], 300000)
  if (waited.code !== 0) throw new Error(waited.stderr.trim() || `docker wait exited ${waited.code}`)
  const code = Number(waited.stdout.trim())
  if (!Number.isInteger(code)) throw new Error(`docker wait returned ${JSON.stringify(waited.stdout)}`)
  const logs = await dockerOutput(['logs', name])
  if (logs.code !== 0) throw new Error(logs.stderr.trim() || `docker logs exited ${logs.code}`)
  const raw = logs.stdout.split('\n').find(line => line.startsWith('{"type":"s3"'))
  if (raw === undefined) throw new Error(`No slice report (${code}): ${logs.stderr.slice(-4000)}\n${logs.stdout.slice(-2000)}`)
  const parsed = reportSchema.safeParse(JSON.parse(raw))
  if (!parsed.success) throw new Error(`Slice report rejected (${code}): ${raw}\n${parsed.error.message}`)
  assert.equal(code, 0, `${raw}\n${logs.stderr.slice(-4000)}`)
  assert.equal(parsed.data.ok, true, parsed.data.failures.join('; '))
  console.log('PASS: ordinary language, saved question, and recall stayed inside the private route')
  console.log(`answerRetry sends=${parsed.data.answerRetry.sends} resumeMessages=${parsed.data.answerRetry.resumeMessages}`)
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
if (failure !== undefined) throw new AggregateError([failure, ...cleanup], 'S3 slice qualification failed and container cleanup failed')
if (cleanup.length === 1) throw cleanup[0]
if (cleanup.length > 1) throw new AggregateError(cleanup, 'S3 slice container cleanup failed')
