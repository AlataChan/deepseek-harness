/** Opt-in built headless qualification. Vitest does not collect this file.
 * `dsh --profile headless --patch` runs from the installed artifact inside the pinned image.
 * Workspace-write mounts the whole synthetic tree. The second run mounts only the pinned snapshot and the draft.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const cli = '/opt/artifact/node_modules/@deepseek-ai/dsh/lib/bin.js'
const SNAPSHOT_VERSION = 'version: stage0-snapshot-v1'
const SNAPSHOT_BODY = 'Plain local checklist text.'
const NEIGHBOR_VERSION = 'version: stage0-snapshot-v2'
const OUTPUT_TEXT = 'task output\n'
const NOT_EXERCISED = [
  'Feishu transport', 'group audience', 'production project share', 'ui-agent-team',
  'apply_patch', 'model invocation', 'tool approval', 'systemd socket activation',
]
const toolOutcome = z.object({ isError: z.boolean(), text: z.string(), message: z.string() }).strict()
const reportSchema = z.object({
  type: z.literal('stage0'),
  case: z.enum(['workspace-write', 'pinned-mount']),
  ok: z.boolean(),
  failures: z.array(z.string()),
  active: z.array(z.string()),
  tools: z.object({
    read: z.literal(true), write: z.literal(true), applyPatch: z.literal(false), teamTaskList: z.literal(false),
  }).strict(),
  providers: z.array(z.string()),
  squads: z.tuple([z.literal('document'), z.literal('case'), z.literal('comms')]),
  profiles: z.literal(0),
  sandbox: z.object({ mode: z.literal('workspace-write'), workspaceRoot: z.string() }).strict(),
  reads: z.object({
    snapshot: toolOutcome,
    neighbor: toolOutcome.optional(),
    unmounted: toolOutcome.optional(),
    link: toolOutcome,
  }).strict(),
  write: z.object({ isError: z.literal(false), message: z.string(), bytes: z.literal(OUTPUT_TEXT) }).strict(),
  denials: z.array(z.object({
    path: z.string(), isError: z.literal(true), message: z.string(), absent: z.literal(true),
  }).strict()),
  notExercised: z.array(z.string()),
}).strict()
type Report = z.infer<typeof reportSchema>

function lib(name: string): string {
  return `/opt/artifact/node_modules/${name}/lib/index.js`
}

function patch(workspaceRoot: string, probeConfig: Record<string, unknown>): unknown[] {
  return [
    { id: 'headless-runner', disabled: true },
    { id: 'sandbox-policy', config: { mode: 'workspace-write', workspaceRoot } },
    { insert: [
      {
        id: 'assistant-registry',
        name: lib('@deepseek-ai/dsh-experimental-assistant-registry'),
        config: { lockPath: '/var/dsh-home/storages/assistants.lock', autoOpen: true },
      },
      {
        id: 'agent-team',
        name: lib('@deepseek-ai/dsh-experimental-agent-team'),
        config: { institutionCatalogPath: '/var/dsh-home/institution-squads.json' },
      },
      { id: 'tool-agent-team', name: lib('@deepseek-ai/dsh-experimental-tool-agent-team') },
      { id: 'stage0-composition', name: '/opt/dsh-im-qualification/stage0-composition-probe.mjs', config: probeConfig },
    ] },
  ]
}

function assertComposition(report: Report, workspaceRoot: string): void {
  assert.equal(report.ok, true, report.failures.join('; '))
  for (const id of ['assistant-registry', 'agent-team', 'tool-agent-team', 'tool-fs', 'fs-sandbox']) {
    assert.equal(report.active.includes(id), true, id)
  }
  assert.equal(report.active.includes('ui-agent-team'), false)
  for (const id of ['deepseek-official', 'deepseek-account']) assert.equal(report.providers.includes(id), true, id)
  assert.equal(report.sandbox.workspaceRoot, workspaceRoot)
  assert.deepEqual(report.notExercised, NOT_EXERCISED)
  assert.equal(report.reads.snapshot.isError, false)
  assert.equal(report.reads.snapshot.text.includes(SNAPSHOT_VERSION), true)
  assert.equal(report.reads.snapshot.text.includes(SNAPSHOT_BODY), true)
  for (const denial of report.denials) assert.equal(denial.message.includes('[sandbox:'), true, denial.path)
}

function dockerOptions(timeout: number): { env: Record<string, string>; timeout: number; maxBuffer: number; encoding: 'utf8' } {
  return { env: scrubbedParentEnv(), timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' }
}

/** Run one Docker command. A non-numeric `code` is a timeout, max-buffer kill, or spawn failure and stays thrown. */
async function dockerOutput(args: readonly string[], timeout = 30000): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execute('docker', ['--context', context, ...args], dockerOptions(timeout))
    return { stdout: result.stdout, stderr: result.stderr, code: 0 }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const failed = error as NodeJS.ErrnoException & { stdout?: string | Buffer; stderr?: string | Buffer; killed?: boolean }
    // A timeout kills the client with a numeric status (143). That is not the container's exit code.
    if (failed.killed === true || typeof failed.code !== 'number') throw error
    return {
      stdout: typeof failed.stdout === 'string' ? failed.stdout : '',
      stderr: typeof failed.stderr === 'string' ? failed.stderr : '',
      code: failed.code,
    }
  }
}

async function docker(args: readonly string[], timeout = 30000): Promise<string> {
  const result = await dockerOutput(args, timeout)
  if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `docker exited ${result.code}`)
  return result.stdout.trim()
}

function missingContainer(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('No such container')
}

async function runContainer(mounts: readonly string[], config: Record<string, unknown>, workspaceRoot: string): Promise<Report> {
  const name = `dsh-stage0-${randomUUID().slice(0, 8)}`
  let configDir: string | undefined
  let failure: unknown
  let report: Report | undefined
  try {
    configDir = await mkdtemp(join('/tmp', 'dsh-stage0-patch-'))
    await writeFile(join(configDir, 'patch.json'), JSON.stringify(patch(workspaceRoot, config)), { mode: 0o600 })
    await docker([
      'run', '-d', '--name', name, '--network', 'none',
      '--label', 'dsh.expansion.run=run_defe54996fc5', '--entrypoint', 'sh',
      '-e', 'DSH_HOME=/var/dsh-home', '-e', 'DSH_TELEMETRY_DISABLED=1', '-e', 'NO_PROXY=*',
      '-e', 'HOME=/var/dsh-os-home', '-e', 'DSH_TEST_ARTIFACT_ROOT=/opt/artifact',
      '-v', `${artifact}:/opt/artifact:ro`,
      '-v', `${fileURLToPath(new URL('.', import.meta.url))}:/opt/dsh-im-qualification:ro`,
      '-v', `${configDir}:/opt/dsh-stage0-config:ro`,
      ...mounts,
      image, '-c',
      `mkdir -p /var/dsh-home/storages && exec node ${cli} --profile headless --patch /opt/dsh-stage0-config/patch.json stage0-composition`,
    ])
    const waited = await dockerOutput(['wait', name])
    if (waited.code !== 0) throw new Error(waited.stderr.trim() || `docker wait exited ${waited.code}`)
    const code = Number(waited.stdout.trim())
    if (!Number.isInteger(code)) throw new Error(`docker wait returned ${JSON.stringify(waited.stdout)}`)
    const logs = await dockerOutput(['logs', name])
    if (logs.code !== 0) throw new Error(logs.stderr.trim() || `docker logs exited ${logs.code}`)
    const raw = logs.stdout.split('\n').find(line => line.startsWith('{"type":"stage0"'))
    if (raw === undefined) throw new Error(`No composition report (${code}): ${logs.stderr.slice(-4000)}`)
    const parsed = reportSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) throw new Error(`Composition report rejected (${code}): ${raw}\n${logs.stderr.slice(-4000)}`)
    assert.equal(code, 0, `${raw}\n${logs.stderr.slice(-4000)}`)
    report = parsed.data
  } catch (error) {
    failure = error
  }
  const cleanup: unknown[] = []
  try {
    // `docker wait` timing out kills only that client, so the owned container is removed here.
    await docker(['rm', '-f', name])
  } catch (error) {
    if (!missingContainer(error)) cleanup.push(error)
  }
  if (configDir !== undefined) {
    try {
      await rm(configDir, { recursive: true, force: true })
    } catch (error) {
      cleanup.push(error)
    }
  }
  if (failure !== undefined && cleanup.length === 0) throw failure
  if (failure !== undefined) throw new AggregateError([failure, ...cleanup], 'Stage 0 composition failed and container cleanup failed')
  if (cleanup.length === 1) throw cleanup[0]
  if (cleanup.length > 1) throw new AggregateError(cleanup, 'Stage 0 composition container cleanup failed')
  if (report === undefined) throw new Error('Stage 0 composition did not produce a report')
  return report
}

const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
const endpoint = z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host
if (!endpoint.startsWith('unix://')) throw new Error('Qualification requires an explicitly local Docker endpoint')
const inspected = await docker(['image', 'inspect', image, '--format', '{{.Os}}'])
if (inspected !== 'linux') throw new Error(`Qualification image ${image} is ${inspected}`)
const installedCli = join(artifact, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
if (!(await stat(installedCli)).isFile()) throw new Error(`Installed dsh CLI is not a file: ${installedCli}`)

const root = await mkdtemp(join('/tmp', 'dsh-stage0-composition-'))
let failure: unknown
try {
  const visible = join(root, 'visible')
  const snapshot = join(visible, 'snapshot')
  const neighbor = join(visible, 'neighbor')
  const output = join(visible, 'output')
  await mkdir(snapshot, { recursive: true })
  await mkdir(neighbor, { recursive: true })
  await mkdir(output, { recursive: true })
  await writeFile(join(snapshot, 'guidelines.md'), `${SNAPSHOT_VERSION}\n${SNAPSHOT_BODY}\n`)
  await writeFile(join(neighbor, 'guidelines.md'), `${NEIGHBOR_VERSION}\n`)
  await symlink('/var/dsh-stage0/snapshot', join(output, 'linked-snapshot'))
  const visibleReport = await runContainer(
    ['-v', `${visible}:/var/dsh-stage0`],
    {
      case: 'workspace-write',
      workspaceRoot: '/var/dsh-stage0/output',
      snapshotFile: '/var/dsh-stage0/snapshot/guidelines.md',
      snapshotVersion: SNAPSHOT_VERSION,
      snapshotBody: SNAPSHOT_BODY,
      neighborFile: '/var/dsh-stage0/neighbor/guidelines.md',
      neighborVersion: NEIGHBOR_VERSION,
      linkFile: '/var/dsh-stage0/output/linked-snapshot/guidelines.md',
      outputFile: '/var/dsh-stage0/output/checklist.txt',
      outputText: OUTPUT_TEXT,
      deniedWrites: [
        '/var/dsh-stage0/snapshot/intrusion.txt',
        '/var/dsh-stage0/neighbor/intrusion.txt',
        '/var/dsh-stage0/output/linked-snapshot/intrusion.txt',
      ],
    },
    '/var/dsh-stage0/output',
  )
  assert.equal(visibleReport.case, 'workspace-write')
  assertComposition(visibleReport, '/var/dsh-stage0/output')
  assert.equal(visibleReport.reads.neighbor?.isError, false)
  assert.equal(visibleReport.reads.neighbor?.text.includes(NEIGHBOR_VERSION), true)
  assert.equal(visibleReport.reads.link.isError, false)
  assert.equal(visibleReport.reads.link.text.includes(SNAPSHOT_VERSION), true)
  assert.equal(await readFile(join(output, 'checklist.txt'), 'utf8'), OUTPUT_TEXT)
  assert.equal((await readFile(join(snapshot, 'guidelines.md'), 'utf8')).includes(SNAPSHOT_VERSION), true)
  assert.equal((await readFile(join(neighbor, 'guidelines.md'), 'utf8')).includes(NEIGHBOR_VERSION), true)
  for (const path of [join(snapshot, 'intrusion.txt'), join(neighbor, 'intrusion.txt')]) {
    await assert.rejects(readFile(path, 'utf8'))
  }

  const pinnedSnapshot = join(root, 'pinned-snapshot')
  const pinnedNeighbor = join(root, 'pinned-neighbor')
  const draft = join(root, 'draft')
  await mkdir(pinnedSnapshot, { recursive: true })
  await mkdir(pinnedNeighbor, { recursive: true })
  await mkdir(draft, { recursive: true })
  await writeFile(join(pinnedSnapshot, 'guidelines.md'), `${SNAPSHOT_VERSION}\n${SNAPSHOT_BODY}\n`)
  await writeFile(join(pinnedNeighbor, 'guidelines.md'), `${NEIGHBOR_VERSION}\n`)
  await symlink('/var/unmounted-neighbor', join(draft, 'linked-unmounted'))
  const pinnedReport = await runContainer(
    ['-v', `${pinnedSnapshot}:/pinned:ro`, '-v', `${draft}:/draft`],
    {
      case: 'pinned-mount',
      workspaceRoot: '/draft',
      snapshotFile: '/pinned/guidelines.md',
      snapshotVersion: SNAPSHOT_VERSION,
      snapshotBody: SNAPSHOT_BODY,
      unmountedFile: '/var/unmounted-neighbor/guidelines.md',
      linkFile: '/draft/linked-unmounted/guidelines.md',
      outputFile: '/draft/checklist.txt',
      outputText: OUTPUT_TEXT,
      deniedWrites: ['/pinned/intrusion.txt'],
    },
    '/draft',
  )
  assert.equal(pinnedReport.case, 'pinned-mount')
  assertComposition(pinnedReport, '/draft')
  for (const outcome of [pinnedReport.reads.unmounted, pinnedReport.reads.link]) {
    assert.ok(outcome)
    assert.equal(outcome.isError, true)
    assert.equal(outcome.message.includes('not found'), true, outcome.message)
    assert.equal(outcome.message.includes('[sandbox:'), false, outcome.message)
  }
  assert.equal(await readFile(join(draft, 'checklist.txt'), 'utf8'), OUTPUT_TEXT)
  assert.equal((await readFile(join(pinnedSnapshot, 'guidelines.md'), 'utf8')).includes(SNAPSHOT_VERSION), true)
  assert.equal((await readFile(join(pinnedNeighbor, 'guidelines.md'), 'utf8')).includes(NEIGHBOR_VERSION), true)
  await assert.rejects(readFile(join(pinnedSnapshot, 'intrusion.txt'), 'utf8'))
  console.log('PASS: workspace-write read the neighboring snapshot and confined writes to the task output')
  console.log('PASS: mounting only the pinned snapshot made the unmounted version unreadable directly and through a symlink')
  console.log(`Not exercised: ${NOT_EXERCISED.join(', ')}`)
} catch (error) {
  failure = error
}
try {
  await rm(root, { recursive: true, force: true })
} catch (error) {
  failure = failure === undefined ? error : new AggregateError([failure, error], 'Stage 0 composition cleanup failed')
}
if (failure !== undefined) throw failure
