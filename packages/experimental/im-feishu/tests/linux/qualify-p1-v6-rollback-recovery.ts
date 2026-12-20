/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Core P1 v6 schema migration,
 * genuine prior v5 binary compatibility, fail-closed binary downgrade on BOTH fresh v6 and
 * upgraded populated v5 -> v6 stores, fail-closed interrupted post-migration v5 -> v6 cutover
 * requiring explicit operator-confirmed pre-upgrade backup recovery (never unilaterally rolling
 * back v6 or restarting v5 on v6), operator `octopus-store-recovery recover-rollback --target-schema-version 5`,
 * live genuine v5 boot, and `v5 -> v6` re-upgrade without reviving revoked access or removed-project memberships.
 *
 * Uses only ephemeral-QA-signed Linux release bundles, genuine `git archive` prior v5 source
 * compiled into the release layout, and disposable containers; never touches production hosts,
 * production signing keys, or live external services.
 *
 * Outer Docker execution timeouts are configurable via `DSH_QUALIFY_DOCKER_TIMEOUT_MS`
 * (bounded to `[30_000, 1_800_000]`, default `300_000` for regular commands and `600_000` for
 * long installation/upgrade commands) and strictly distinguished from genuine product exits.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import {
  DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS,
  cleanupQualificationContainer,
  formatQualificationStageError,
  isEmulatedX64Tarball,
  resolveAdminClientTimeoutMs,
  resolveBoundedTimeoutMs,
  resolveContainerCleanupTimeoutMs,
  resolveQualificationStageExecTimeoutMs,
  runQualificationStage,
  sanitizeQualificationFailureDetail,
} from './p1-qualification-timeouts.ts'

export {
  cleanupQualificationContainer,
  formatQualificationStageError,
  isEmulatedX64Tarball,
  resolveAdminClientTimeoutMs,
  resolveBoundedTimeoutMs,
  resolveContainerCleanupTimeoutMs,
  resolveQualificationStageExecTimeoutMs,
  runQualificationStage,
  sanitizeQualificationFailureDetail,
}

const SUITE_NAME = 'qualify-p1-v6-rollback-recovery'
const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const tarballPath = resolve(
  process.argv[4] ?? `${repo}/dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz`,
)
const containerName = `dsh-p1-v6-rb-${randomUUID().slice(0, 8)}`

let container: string | undefined
let containerLaunchAttempted = false
let containerCleanupTimeoutMs = DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS
let cachedLegacyV5Ref: string | undefined
const checks: string[] = []
const report: Record<string, unknown> = {}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function recordCheck(name: string, detail?: Record<string, unknown>): void {
  checks.push(name)
  if (detail) report[name] = detail
}

/** Poll interval for observing systemd journal refusal output on slow or emulated hosts. */
export const JOURNAL_POLL_INTERVAL_MS = 500

/**
 * Observe journal output for the mandatory fail-closed `STORE_VERSION_NEWER`
 * refusal on `im_cloud_deployment` up to the caller's bounded external
 * qualification timeout without re-issuing service start requests.
 * @param options - Journal reader, bounded deadline, and optional clock/sleep hooks.
 * @returns Match status, latest journal text, elapsed milliseconds, and poll count.
 */
export async function observeFailClosedJournal(options: {
  readonly readJournal: () => Promise<string>
  readonly timeoutMs: number
  readonly pollIntervalMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}): Promise<{
  readonly matched: boolean
  readonly journal: string
  readonly elapsedMs: number
  readonly attempts: number
}> {
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolveWait => setTimeout(resolveWait, ms)))
  const pollIntervalMs = options.pollIntervalMs ?? JOURNAL_POLL_INTERVAL_MS
  const startedAt = now()
  const deadline = startedAt + options.timeoutMs
  let journal = ''
  let attempts = 0
  while (true) {
    attempts += 1
    journal = await options.readJournal()
    if (journal.includes('STORE_VERSION_NEWER') && journal.includes('im_cloud_deployment')) {
      return { matched: true, journal, elapsedMs: Math.max(0, now() - startedAt), attempts }
    }
    const remaining = deadline - now()
    if (remaining <= 0) {
      return { matched: false, journal, elapsedMs: Math.max(0, now() - startedAt), attempts }
    }
    await sleep(Math.min(pollIntervalMs, remaining))
  }
}

const DOCKER_CMD_TIMEOUT_MS = resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000)
const DOCKER_INSTALL_TIMEOUT_MS = resolveBoundedTimeoutMs(
  'DSH_QUALIFY_INSTALL_TIMEOUT_MS',
  Math.max(DOCKER_CMD_TIMEOUT_MS, 600_000),
)

async function docker(args: readonly string[], timeout = DOCKER_CMD_TIMEOUT_MS): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(),
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
}

async function insideWithTimeout(timeoutMs: number, ...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], timeoutMs)
}

async function inside(...command: string[]): Promise<string> {
  const isInstallCmd = command.some(arg => arg.includes('octopus-linux-install.mjs') || arg.includes('octopus-store-recovery'))
  return insideWithTimeout(isInstallCmd ? DOCKER_INSTALL_TIMEOUT_MS : DOCKER_CMD_TIMEOUT_MS, ...command)
}

async function insideExit(
  command: readonly string[],
  timeoutOverrideMs?: number,
): Promise<{ code: number; timedOut: boolean; signal: string | null; stdout: string; stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  const isInstallCmd = command.some(arg => arg.includes('octopus-linux-install.mjs') || arg.includes('octopus-store-recovery'))
  const timeout = timeoutOverrideMs ?? (isInstallCmd ? DOCKER_INSTALL_TIMEOUT_MS : DOCKER_CMD_TIMEOUT_MS)
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, ...command],
      { env: scrubbedParentEnv(), timeout, maxBuffer: 16 * 1024 * 1024 },
    )
    return { code: 0, timedOut: false, signal: null, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    const err = error as { code?: number | string; killed?: boolean; signal?: string | null; stdout?: string; stderr?: string }
    const timedOut = err.killed === true && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL')
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      timedOut,
      signal: typeof err.signal === 'string' ? err.signal : null,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? '').trim(),
    }
  }
}

async function resolveLegacyV5Ref(): Promise<string> {
  if (cachedLegacyV5Ref !== undefined) return cachedLegacyV5Ref
  const explicit = process.env.DSH_LEGACY_V5_REF?.trim()
  let candidate = explicit && explicit.length > 0 ? explicit : ''
  if (candidate.length === 0) {
    const logOut = (await execute('git', [
      '-C', repo, 'log', '--reverse', '-S', 'CLOUD_RELEASE_MANIFEST_V6',
      '--format=%P', '--', 'packages/experimental/im-feishu/src/cloud-release.ts',
    ])).stdout
    candidate = logOut.trim().split(/\s+/)[0] ?? ''
  }
  requireCondition(candidate.length > 0, 'Unable to resolve pre-P1 genuine legacy v5 git ref')
  const releaseSource = (await execute('git', [
    '-C', repo, 'show', `${candidate}:packages/experimental/im-feishu/src/cloud-release.ts`,
  ])).stdout
  requireCondition(
    releaseSource.includes('CLOUD_RELEASE_MANIFEST_V5') && !releaseSource.includes('CLOUD_RELEASE_MANIFEST_V6'),
    `Legacy v5 ref '${candidate}' must implement v5 without v6`,
  )
  cachedLegacyV5Ref = candidate
  return candidate
}

async function stageRealLegacyV5Release(targetReleaseDir: string): Promise<string> {
  const v5Ref = await resolveLegacyV5Ref()
  const hostStage = await mkdtemp(join(tmpdir(), 'p1-legacy-v5-'))
  try {
    await execute('sh', [
      '-c',
      `git -C ${JSON.stringify(repo)} archive ${JSON.stringify(v5Ref)} packages/experimental/im-feishu scripts/linux-release/octopus-linux-install.mjs scripts/linux-release/octopus-store-recovery.mjs | tar -x -C ${JSON.stringify(hostStage)}`,
    ])
    await symlink(join(repo, 'node_modules'), join(hostStage, 'node_modules'))
    await symlink(
      join(repo, 'packages/experimental/im-feishu/node_modules'),
      join(hostStage, 'packages/experimental/im-feishu/node_modules'),
    )
    const v5PkgDir = join(hostStage, 'packages/experimental/im-feishu')
    await writeFile(
      join(v5PkgDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2024', module: 'ESNext', moduleResolution: 'Bundler', strict: true } }),
    )
    const v5TsdownCfg = join(v5PkgDir, 'tsdown.legacy-v5.mjs')
    await writeFile(
      v5TsdownCfg,
      `export default [
  'index', 'admin-register', 'store-recovery', 'runtime-plugin', 'ingress-plugin',
  'gateway-plugin', 'rollback-plugin', 'desktop', 'card-channel', 'cloud-cli-plugin', 'attachment-parser-worker',
].map(entry => ({
  entry: { [entry]: \`src/\${entry}.ts\` },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  outputOptions: { codeSplitting: false },
  dts: false,
  clean: false,
}));\n`,
    )
    await execute(join(repo, 'node_modules/.bin/tsdown'), ['--config', v5TsdownCfg], {
      cwd: v5PkgDir,
      timeout: 120_000,
    })

    await inside(
      'bash',
      '-lc',
      `rm -rf /var/tmp/unpack-legacy-v5 ${targetReleaseDir} && mkdir -p /var/tmp/unpack-legacy-v5 && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-legacy-v5 && mv /var/tmp/unpack-legacy-v5/release ${targetReleaseDir}`,
    )
    await inside(
      'rm',
      '-rf',
      `${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib`,
      `${targetReleaseDir}/kb-runtime`,
    )
    await docker([
      'cp',
      join(v5PkgDir, 'lib'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib`,
    ])
    await docker([
      'cp',
      join(v5PkgDir, 'package.json'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/package.json`,
    ])
    await docker([
      'cp',
      join(hostStage, 'scripts/linux-release/octopus-linux-install.mjs'),
      `${container}:${targetReleaseDir}/scripts/octopus-linux-install.mjs`,
    ])
    await docker([
      'cp',
      join(hostStage, 'scripts/linux-release/octopus-store-recovery.mjs'),
      `${container}:${targetReleaseDir}/scripts/octopus-store-recovery.mjs`,
    ])
    await inside(`${targetReleaseDir}/bin/node`, '--input-type=module', '-e', `
      import { readFileSync, writeFileSync } from 'node:fs';
      const p = ${JSON.stringify(`${targetReleaseDir}/release-meta.json`)};
      const meta = JSON.parse(readFileSync(p, 'utf8'));
      meta.buildId = String(meta.buildId) + '-legacy-v5';
      writeFileSync(p, JSON.stringify(meta, null, 2) + '\\n');
    `)
    await inside('chmod', '-R', 'a+rX', targetReleaseDir)
    return v5Ref
  } finally {
    await rm(hostStage, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function unpackV6Variant(dir: string, suffix: string): Promise<void> {
  await inside('bash', '-lc', `rm -rf ${dir} && mkdir -p ${dir} && tar -xzf /var/tmp/bundle/release.tar.gz -C ${dir}`)
  await inside(`${dir}/release/bin/node`, '--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    const p = ${JSON.stringify(`${dir}/release/release-meta.json`)};
    const meta = JSON.parse(readFileSync(p, 'utf8'));
    meta.buildId = String(meta.buildId) + ${JSON.stringify(suffix)};
    writeFileSync(p, JSON.stringify(meta, null, 2) + '\\n');
  `)
}

const MOCK_LLM_PLUGIN = `
import { LlmAdapter } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';

export const name = 'p1-rb-mock-llm';
export const inject = ['llm'];

class RbMockLlm extends LlmAdapter {
  async listModels() {
    return [
      { provider: 'deepseek-official', id: 'deepseek-flash', name: 'RB Mock DeepSeek Flash' },
    ];
  }

  async *stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'RB_V6_OK' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'RB_V6_OK' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new RbMockLlm());
}
`

async function waitForResidentVersion(expectedDeploymentVersion: 5 | 6): Promise<{
  readonly manifestVersions: readonly number[]
  readonly units: Record<string, number>
}> {
  const deadline = Date.now() + DOCKER_CMD_TIMEOUT_MS
  while (Date.now() < deadline) {
    const probe = await insideExit([
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import https from 'node:https';
       import { readFileSync } from 'node:fs';
       import { DatabaseSync } from 'node:sqlite';
       const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
       const caps = await new Promise((resolveProbe, rejectProbe) => {
         const req = https.request('https://127.0.0.1:8444/v1/admin/capabilities', {
           method: 'POST', ca, minVersion: 'TLSv1.3', headers: { 'content-type': 'application/json', 'content-length': 2 }
         }, r => {
           const chunks = [];
           r.on('data', c => chunks.push(c));
           r.on('end', () => resolveProbe({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
         });
         req.on('error', rejectProbe);
         req.end('{}');
       });
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const rows = db.prepare('SELECT name, version FROM units').all();
       db.close();
       console.log(JSON.stringify({
         status: caps.status,
         manifestVersions: caps.body?.capabilities?.manifestVersions ?? [],
         units: Object.fromEntries(rows.map(r => [r.name, r.version])),
       }));`,
    ])
    if (probe.code === 0 && probe.stdout.length > 0) {
      const parsed = JSON.parse(probe.stdout) as {
        readonly status: number
        readonly manifestVersions: readonly number[]
        readonly units: Record<string, number>
      }
      const hasV6 = parsed.manifestVersions.includes(6)
      if (
        parsed.status === 200
        && parsed.units.im_cloud_deployment === expectedDeploymentVersion
        && (expectedDeploymentVersion === 6 ? hasV6 : !hasV6)
      ) {
        return { manifestVersions: parsed.manifestVersions, units: parsed.units }
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, JOURNAL_POLL_INTERVAL_MS))
  }
  const resLog = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '80', '--no-pager'])
  throw new Error(`Resident did not reach v${expectedDeploymentVersion} within ${DOCKER_CMD_TIMEOUT_MS}ms.\nRESIDENT:\n${resLog.stdout}`)
}

async function assertResidentFailsClosedOnV6Store(): Promise<string> {
  const sinceIso = (await inside('date', '-u', '+%Y-%m-%d %H:%M:%S')).trim()
  await inside('systemctl', 'reset-failed', 'dsh-im-a-resident.service').catch(() => undefined)
  await insideExit(['systemctl', 'start', 'dsh-im-a-resident.service'])
  const observation = await observeFailClosedJournal({
    readJournal: async () => (await insideExit([
      'journalctl', '-u', 'dsh-im-a-resident.service', '--since', sinceIso, '--no-pager',
    ])).stdout,
    timeoutMs: DOCKER_CMD_TIMEOUT_MS,
    pollIntervalMs: JOURNAL_POLL_INTERVAL_MS,
  })
  // Confirm HTTPS admin endpoint is completely refused (never binds when failing closed).
  const probe = await insideExit([
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const req = https.request('https://127.0.0.1:8444/v1/admin/capabilities', {
       method: 'POST', ca, minVersion: 'TLSv1.3', timeout: 1500, headers: { 'content-type': 'application/json', 'content-length': 2 }
     }, r => { console.log('OPEN:' + r.statusCode); process.exit(0); });
     req.on('error', e => { console.log('REFUSED:' + ('code' in e ? e.code : e.message)); process.exit(2); });
     req.end('{}');`,
  ])
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service').catch(() => undefined)
  requireCondition(
    observation.matched && probe.code !== 0,
    `Expected legacy v5 binary to fail closed with STORE_VERSION_NEWER and refuse HTTPS within ${DOCKER_CMD_TIMEOUT_MS}ms, got matched=${String(observation.matched)} elapsedMs=${observation.elapsedMs} attempts=${observation.attempts} probe=${JSON.stringify(probe)}\n${observation.journal}`,
  )
  return `STORE_VERSION_NEWER (${probe.stdout.trim()})`
}

async function main(): Promise<void> {
  const adminClientTimeoutMs = resolveAdminClientTimeoutMs(tarballPath, DOCKER_CMD_TIMEOUT_MS)
  const stageExecTimeoutMs = resolveQualificationStageExecTimeoutMs(
    tarballPath,
    DOCKER_CMD_TIMEOUT_MS,
    DOCKER_INSTALL_TIMEOUT_MS,
  )
  containerCleanupTimeoutMs = resolveContainerCleanupTimeoutMs(tarballPath, adminClientTimeoutMs)

  const v5StageDir = '/opt/qualification/legacy-v5-release'
  const v5Ref = await runQualificationStage(SUITE_NAME, 'boot_container_and_stage_legacy_v5', async () => {
    containerLaunchAttempted = true
    container = await docker([
      'run', '-d', '--name', containerName,
      '--privileged', '--cgroupns=private',
      '--tmpfs', '/run:mode=755',
      '--tmpfs', '/run/lock',
      '--tmpfs', '/tmp',
      image,
    ])

    const bootDeadline = Date.now() + DOCKER_CMD_TIMEOUT_MS
    while (Date.now() < bootDeadline) {
      const st = await insideExit(['systemctl', 'is-system-running'])
      if (st.stdout === 'running' || st.stdout === 'degraded') break
      await new Promise(resolveWait => setTimeout(resolveWait, 300))
    }

    // Zero-Node clean Linux host check.
    await inside('bash', '-lc', 'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node')
    await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
    await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])
    await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/p1-rb-mock-llm.mjs\n${MOCK_LLM_PLUGIN}\nEOF`)
    await inside('chmod', '0644', '/opt/qualification/p1-rb-mock-llm.mjs')

    const residentPatch = JSON.stringify([
      { id: 'llm-deepseek', disabled: true },
      { id: 'llm-deepseek-account', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { id: 'session-title-llm', disabled: true },
      { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
      { insert: [{ id: 'p1-rb-mock-llm', name: '/opt/qualification/p1-rb-mock-llm.mjs' }] },
    ], null, 2)
    await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
    await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml')

    // Stage genuine prior v5 release from git history outside /var/tmp (systemd PrivateTmp hides /var/tmp).
    return stageRealLegacyV5Release(v5StageDir)
  })

  // 1. FRESH v6 STORE -> strict genuine v5 binary MUST fail closed!
  await runQualificationStage(SUITE_NAME, 'fresh_v6_fail_closed', async () => {
    await unpackV6Variant('/var/tmp/unpack-v6-fresh', '-v6-fresh')
    const freshV6 = JSON.parse(await inside(
      '/var/tmp/unpack-v6-fresh/release/bin/node',
      '/var/tmp/unpack-v6-fresh/release/scripts/octopus-linux-install.mjs',
      '--release-dir', '/var/tmp/unpack-v6-fresh/release',
      '--org-name', 'P1 v6 Fresh FailClosed QA',
      '--first-admin-member', 'alice',
      '--first-admin-principal', 'alice@host',
      '--authorized-projects', 'proj-alpha,proj-beta',
      '--credential-refs', 'cred-deepseek-prod',
    )) as { readonly ok: boolean }
    requireCondition(freshV6.ok, 'Fresh v6 install must succeed')
    const freshReady = await waitForResidentVersion(6)
    requireCondition(freshReady.units.im_cloud_deployment === 6, 'Expected fresh v6 schema')

    await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
    await inside('ln', '-sfn', v5StageDir, '/opt/octopus/current')
    const freshFailState = await assertResidentFailsClosedOnV6Store()
    recordCheck('fresh_v6_store_blocks_genuine_v5_binary_fail_closed', { v5Ref, systemdState: freshFailState })

    // Reset tenant state cleanly for genuine populated v5 -> v6 -> v5 -> v6 lifecycle!
    await inside('systemctl', 'stop', 'dsh-im-a-resident.service').catch(() => undefined)
    await inside('rm', '-rf', '/var/lib/dsh-im/a', '/var/lib/dsh-im/backups', '/etc/dsh-im/tenants', '/opt/octopus/releases', '/opt/octopus/current')
  })

  // 2. Genuine populated v5 install + seed members/v5 revision.
  const installedV5Dir = await runQualificationStage(SUITE_NAME, 'seed_genuine_v5_baseline', async () => {
    const v5Install = JSON.parse(await inside(
      `${v5StageDir}/bin/node`,
      `${v5StageDir}/scripts/octopus-linux-install.mjs`,
      '--release-dir', v5StageDir,
      '--org-name', 'P1 v6 Upgrade Rollback QA',
      '--first-admin-member', 'alice',
      '--first-admin-principal', 'alice@host',
      '--authorized-projects', 'proj-alpha,proj-beta',
      '--credential-refs', 'cred-deepseek-prod',
    )) as { readonly ok: boolean }
    requireCondition(v5Install.ok, 'Genuine v5 install must succeed')
    const dir = await inside('realpath', '/opt/octopus/current')
    const v5Ready = await waitForResidentVersion(5)
    requireCondition(v5Ready.units.im_cloud_deployment === 5 && !v5Ready.manifestVersions.includes(6), 'Expected genuine v5')

    const seedV5Out = JSON.parse(await insideWithTimeout(
      stageExecTimeoutMs,
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import { createHash, X509Certificate } from 'node:crypto';
       import { mkdir, readFile, writeFile } from 'node:fs/promises';
       import { join } from 'node:path';
       import {
         AdminControlIpcClient,
         PRIVATE_PILOT_TOOLS,
         RemoteResidentAdminClient,
         createLinuxCapabilityInventory,
         deriveCloudReleaseFromLocalAuthoring,
         generateDeviceKeyPair,
         signDeviceProof,
       } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
       const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
       const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
       const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256, timeoutMs: ${adminClientTimeoutMs} });
       const ipc = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', ${adminClientTimeoutMs});
       const aliceKeys = generateDeviceKeyPair();
       const begin = await client.beginFirstAdminEnrollment({ memberId: 'alice', deviceLabel: 'Alice Admin', publicKeyPem: aliceKeys.publicKeyPem });
       await ipc.verifySshChallenge({
         tenantId: 'tenant-a', challengeId: begin.challengeId, nonce: begin.nonce, memberId: 'alice',
         deviceId: begin.deviceId, publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
         verifiedSshPrincipal: 'alice@host', sshKeyKind: 'admin_personal',
       });
       const aliceSess = await client.completeFirstAdminEnrollment({
         enrollmentId: begin.enrollmentId, challengeId: begin.challengeId,
         signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
       });
       const adminToken = aliceSess.adminSession.sessionToken;
       async function enroll(memberId, displayName, authorizedProjects) {
         const keys = generateDeviceKeyPair();
         const inv = await client.createInvitation(adminToken, { intendedMemberId: memberId, intendedDisplayName: displayName, authorizedProjects });
         const claim = await client.claimInvitation({ inviteCode: inv.inviteCode, deviceLabel: displayName, publicKeyPem: keys.publicKeyPem });
         await client.confirmMemberEnrollment(adminToken, { enrollmentId: claim.enrollmentId, verificationCode: claim.verificationCode });
         const app = await client.completeMemberEnrollment({ enrollmentId: claim.enrollmentId, signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge) });
         return { memberId, deviceId: app.device.deviceId, deviceToken: app.deviceToken };
       }
       const bob = await enroll('bob', 'Bob V5', ['proj-alpha']);
       const carol = await enroll('carol', 'Carol V5', ['proj-alpha', 'proj-beta']);
       const ws = '/tmp/ws-v5-seed';
       await mkdir(ws, { recursive: true });
       await writeFile(join(ws, 'guidelines.md'), '# Legacy V5 Employee\\n', 'utf8');
       const caps = (await client.probeCapabilities()).capabilities;
       const ROUTE = caps.availableModelRoutes[0];
       if (!ROUTE) throw new Error('Missing availableModelRoutes on v5 host: ' + JSON.stringify(caps));
       const inv = createLinuxCapabilityInventory({
         tenantId: 'tenant-a', installedTools: [...PRIVATE_PILOT_TOOLS], supportedStandingTeams: [],
         availableModelRoutes: [...caps.availableModelRoutes], provisionedModelCredentialRefs: ['cred-deepseek-prod'],
         authorizedProjects: ['proj-alpha', 'proj-beta'],
       });
       const derived = await deriveCloudReleaseFromLocalAuthoring({
         source: { kind: 'employee', profile: { id: 'emp-v5-legacy', name: 'Legacy V5', responsibility: 'Assist', defaultModel: ROUTE, capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] }, revision: 1 } },
         workspaceDir: ws, selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
         tenantId: 'tenant-a', projectCode: 'proj-alpha', defaultModelRoute: ROUTE, defaultModelCredentialRef: 'cred-deepseek-prod', inventory: inv,
       });
       const sub = await client.submitPublicationRequest(bob.deviceToken, {
         submissionRequestId: 'sub-v5-seed', manifest: derived.manifest, files: derived.files, audienceScope: 'project_members',
       });
       const app = await client.decidePublicationRequest(adminToken, {
         requestId: sub.request.requestId, decision: 'approve',
         expectedCandidateRevisionId: sub.request.candidateRevisionId,
         expectedManifestDigest: sub.request.manifestDigest,
         expectedAudienceDigest: sub.request.requestedAudienceDigest,
         expectedAudienceScope: 'project_members', autoActivate: true,
       });
       await writeFile('/var/tmp/v6-rb-auth.json', JSON.stringify({
         aliceDeviceToken: aliceSess.deviceToken,
         alicePrivateKeyPem: aliceKeys.privateKeyPem,
         alicePublicKeyFingerprint: aliceKeys.publicKeyFingerprint,
         bob, carol, v5RevId: app.revision.revisionId,
       }), 'utf8');
       console.log(JSON.stringify({ ok: true, v5RevId: app.revision.revisionId }));`,
    )) as { readonly ok: boolean; readonly v5RevId: string }
    requireCondition(seedV5Out.ok, 'Seeding genuine v5 state failed')
    recordCheck('populated_genuine_v5_installed_baseline', { v5Ref, installedV5Dir: dir, v5RevId: seedV5Out.v5RevId })
    return dir
  })

  // 3. Interrupted post-migration v5 -> v6 `--upgrade-existing` cutover MUST fail closed WITHOUT
  //    unilaterally rolling back v6 or restarting the old v5 binary!
  await runQualificationStage(SUITE_NAME, 'interrupted_v5_to_v6_cutover_and_operator_recovery', async () => {
    await unpackV6Variant('/var/tmp/unpack-v6-broken', '-v6-broken')
    await inside('bash', '-lc', 'echo "INVALID SYNTAX {{{{" > /var/tmp/unpack-v6-broken/release/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/runtime-plugin.js')
    const brokenRes = await insideExit([
      '/var/tmp/unpack-v6-broken/release/bin/node',
      '/var/tmp/unpack-v6-broken/release/scripts/octopus-linux-install.mjs',
      '--release-dir', '/var/tmp/unpack-v6-broken/release',
      '--upgrade-existing',
    ], DOCKER_INSTALL_TIMEOUT_MS)
    requireCondition(
      !brokenRes.timedOut && brokenRes.code !== 0 && brokenRes.stderr.includes('UPGRADE_FAILED_OPERATOR_RECOVERY_REQUIRED'),
      `Corrupted v6 --upgrade-existing candidate MUST fail cleanly with UPGRADE_FAILED_OPERATOR_RECOVERY_REQUIRED (not outer timeout): ${JSON.stringify(brokenRes)}`,
    )
    const svcStateAfterBroken = await insideExit(['systemctl', 'is-active', 'dsh-im-a-resident.service'])
    requireCondition(
      svcStateAfterBroken.stdout !== 'active',
      `Failed post-migration v5->v6 upgrade MUST leave service stopped (fail closed), got '${svcStateAfterBroken.stdout}'`,
    )
    const dbAfterBroken = JSON.parse(await inside(
      '/var/tmp/unpack-v6-broken/release/bin/node', '--input-type=module', '-e',
      `import { DatabaseSync } from 'node:sqlite';
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const rows = db.prepare('SELECT name, version FROM units').all();
       db.close();
       console.log(JSON.stringify(Object.fromEntries(rows.map(r => [r.name, r.version]))));`,
    )) as Record<string, number>
    requireCondition(
      dbAfterBroken.im_cloud_deployment === 6,
      `Failed post-migration v5->v6 upgrade MUST preserve v6-stamped SQLite until explicit operator recovery, got ${JSON.stringify(dbAfterBroken)}`,
    )
    const brokenBackupDir = (await inside('bash', '-lc', 'ls -1dt /var/lib/dsh-im/backups/a/pre-upgrade-* | head -n 1')).trim()
    const recoveryMetaRaw = await inside('cat', `${brokenBackupDir}/failed-upgrade-recovery.json`)
    const recoveryMeta = JSON.parse(recoveryMetaRaw) as {
      readonly code: string
      readonly backupDir: string
      readonly recoveryTool: string
      readonly schemaMigratedTo: number
    }
    requireCondition(
      recoveryMeta.code === 'UPGRADE_FAILED_OPERATOR_RECOVERY_REQUIRED'
        && recoveryMeta.schemaMigratedTo === 6
        && recoveryMeta.backupDir === brokenBackupDir,
      `Expected structured failed-upgrade-recovery.json metadata, got ${recoveryMetaRaw}`,
    )

    // Negative control: attempting to start the old v5 binary directly on the v6-stamped store MUST fail closed without mutating v6!
    const currentAfterBroken = await inside('realpath', '/opt/octopus/current')
    requireCondition(
      currentAfterBroken === installedV5Dir,
      `Expected current symlink pointed back at previous v5 binary (stopped) during fail-closed hold: ${currentAfterBroken} vs ${installedV5Dir}`,
    )
    const refusedOldStartState = await assertResidentFailsClosedOnV6Store()
    const dbAfterRefusedOldStart = JSON.parse(await inside(
      '/var/tmp/unpack-v6-broken/release/bin/node', '--input-type=module', '-e',
      `import { DatabaseSync } from 'node:sqlite';
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const rows = db.prepare('SELECT name, version FROM units').all();
       db.close();
       console.log(JSON.stringify(Object.fromEntries(rows.map(r => [r.name, r.version]))));`,
    )) as Record<string, number>
    requireCondition(
      dbAfterRefusedOldStart.im_cloud_deployment === 6,
      `Older v5 binary attempt MUST NOT mutate v6 store, got ${JSON.stringify(dbAfterRefusedOldStart)}`,
    )

    // Explicit operator-confirmed recovery restores v5 from the verified pre-upgrade backup using the surviving recovery tool!
    const opRecoverBroken = JSON.parse(await inside(
      '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
      '--backup-dir', brokenBackupDir,
      '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
      '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
      '--target-schema-version', '5',
      '--target-release-dir', installedV5Dir,
      '--owner', 'dsh-im-a:dsh-im-a',
      '--require-stopped-unit', 'dsh-im-a-resident.service',
    )) as { readonly ok: boolean; readonly restoredSchemaVersion: number }
    requireCondition(
      opRecoverBroken.ok && opRecoverBroken.restoredSchemaVersion === 5,
      `Explicit operator recovery after interrupted v6 upgrade failed: ${JSON.stringify(opRecoverBroken)}`,
    )
    await inside('systemctl', 'start', 'dsh-im-a-resident.service')
    const v5Restored = await waitForResidentVersion(5)
    requireCondition(
      v5Restored.units.im_cloud_deployment === 5,
      `Explicit operator recovery did not restore live v5 cleanly: ${JSON.stringify(v5Restored.units)}`,
    )
    recordCheck('failed_v5_to_v6_cutover_fails_closed_until_operator_confirmed_recovery', {
      failedExitCode: brokenRes.code,
      timedOut: brokenRes.timedOut,
      serviceStateAfterFailedUpgrade: svcStateAfterBroken.stdout,
      v6PreservedBeforeRecovery: dbAfterBroken.im_cloud_deployment === 6,
      olderV5RefusedState: refusedOldStartState,
      operatorRecoveryBackupDir: brokenBackupDir,
      restoredUnits: v5Restored.units,
    })
  })

  // 4. Healthy in-place populated v5 -> v6 `--upgrade-existing` (creates root-owned pre-upgrade v5 backup).
  const preUpgradeV5BackupDir = await runQualificationStage(SUITE_NAME, 'populated_v5_to_v6_inplace_upgrade', async () => {
    await unpackV6Variant('/var/tmp/unpack-v6-good', '-v6-good')
    const goodUpg = JSON.parse(await inside(
      '/var/tmp/unpack-v6-good/release/bin/node',
      '/var/tmp/unpack-v6-good/release/scripts/octopus-linux-install.mjs',
      '--release-dir', '/var/tmp/unpack-v6-good/release',
      '--upgrade-existing',
    )) as { readonly ok: boolean; readonly upgraded: boolean; readonly sqliteUpgrade?: { readonly backupDir?: string } }
    requireCondition(goodUpg.ok && goodUpg.upgraded, 'Healthy v5->v6 --upgrade-existing failed')
    const backupDir = goodUpg.sqliteUpgrade?.backupDir
      ?? (await inside('bash', '-lc', 'ls -1dt /var/lib/dsh-im/backups/a/pre-upgrade-* | head -n 1')).trim()
    requireCondition(Boolean(backupDir), 'Expected verified pre-upgrade v5 backup directory')
    const v6Ready = await waitForResidentVersion(6)
    requireCondition(
      v6Ready.units.im_cloud_deployment === 6 && v6Ready.units.im_cloud_project_workspace === 1,
      `Expected upgraded v6 schema, got ${JSON.stringify(v6Ready.units)}`,
    )
    recordCheck('populated_v5_to_v6_inplace_upgrade_verified', { preUpgradeV5BackupDir: backupDir, units: v6Ready.units })
    return backupDir
  })

  // 5. Populate v6 records: publish v6 revision, verify strict legacy client cannot see/approve/activate it,
  //    disable project capability, remove Bob from proj-alpha and re-enroll Bob in proj-beta ONLY!
  await runQualificationStage(SUITE_NAME, 'populate_v6_mixed_records', async () => {
    const popV6Out = JSON.parse(await insideWithTimeout(
      stageExecTimeoutMs,
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import { createHash, X509Certificate } from 'node:crypto';
       import { mkdir, readFile, writeFile } from 'node:fs/promises';
       import { join } from 'node:path';
       import {
         AdminControlIpcClient,
         PRIVATE_PILOT_TOOLS,
         PROJECT_ASSET_PULL_TOOL,
         PROJECT_ASSET_PUSH_TOOL,
         PROJECT_KB_READ_TOOL,
         PROJECT_KB_RETRIEVE_TOOL,
         PROJECT_MATERIAL_TOOLS,
         PROJECT_PLAN_MUTATE_TOOL,
         PROJECT_PLAN_QUERY_TOOL,
         RemoteResidentAdminClient,
         V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
         createLinuxCapabilityInventory,
         deriveCloudReleaseFromLocalAuthoring,
         generateDeviceKeyPair,
         signDeviceProof,
       } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
       const st = JSON.parse(await readFile('/var/tmp/v6-rb-auth.json', 'utf8'));
       const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
       const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
       const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256, timeoutMs: ${adminClientTimeoutMs} });
       const ipc = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', ${adminClientTimeoutMs});
       // Fresh admin session after upgrade restart.
       const ch = await client.beginAdminSessionChallenge(st.aliceDeviceToken);
       await ipc.verifySshChallenge({
         tenantId: 'tenant-a', challengeId: ch.challengeId, nonce: ch.nonce, memberId: ch.memberId,
         deviceId: ch.deviceId, publicKeyFingerprint: ch.publicKeyFingerprint,
         verifiedSshPrincipal: 'alice@host', sshKeyKind: 'admin_personal',
       });
       const aliceSess = await client.exchangeAdminSession(st.aliceDeviceToken, {
         challengeId: ch.challengeId,
         signatureBase64: signDeviceProof(st.alicePrivateKeyPem, ch.proofChallenge),
       });
       const adminToken = aliceSess.sessionToken;

       const ws = '/tmp/ws-v6-pop';
       await mkdir(ws, { recursive: true });
       await writeFile(join(ws, 'guidelines.md'), '# V6 Project Employee\\n', 'utf8');
       const caps = (await client.probeCapabilities()).capabilities;
       const ROUTE = caps.availableModelRoutes[0];
       if (!ROUTE) throw new Error('Missing availableModelRoutes on v6 host: ' + JSON.stringify(caps));
       const inv = createLinuxCapabilityInventory({
         tenantId: 'tenant-a',
         installedTools: [
           ...PRIVATE_PILOT_TOOLS, ...PROJECT_MATERIAL_TOOLS,
           PROJECT_PLAN_QUERY_TOOL, PROJECT_PLAN_MUTATE_TOOL, PROJECT_KB_RETRIEVE_TOOL,
           PROJECT_KB_READ_TOOL, PROJECT_ASSET_PULL_TOOL, PROJECT_ASSET_PUSH_TOOL,
         ],
         supportedStandingTeams: [],
         availableModelRoutes: [...caps.availableModelRoutes],
         provisionedModelCredentialRefs: ['cred-deepseek-prod'],
         authorizedProjects: ['proj-alpha', 'proj-beta'],
         manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
         projectsQualified: true,
       });
       const derivedV6 = await deriveCloudReleaseFromLocalAuthoring({
         source: { kind: 'employee', profile: { id: 'emp-v6-proj', name: 'V6 Project', responsibility: 'Manage plan', defaultModel: ROUTE, capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] }, revision: 1 } },
         workspaceDir: ws, selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
         tenantId: 'tenant-a', projectCode: 'proj-alpha', defaultModelRoute: ROUTE, defaultModelCredentialRef: 'cred-deepseek-prod',
         inventory: inv,
         projectGrants: {
           private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: false, assetPull: false, assetPush: false },
           group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
         },
       });
       const subV6 = await client.submitPublicationRequest(st.carol.deviceToken, {
         submissionRequestId: 'sub-v6-pop', manifest: derivedV6.manifest, files: derivedV6.files, audienceScope: 'project_members', includeProjectDetails: true,
       });
       // Strict legacy client (omitting includeProjectDetails) MUST NOT see or approve subV6 even with guessed requestId!
       const legacyReqs = await client.listPublicationRequests(st.aliceDeviceToken);
       if (legacyReqs.requests.some(r => r.requestId === subV6.request.requestId)) {
         throw new Error('Legacy client saw v6 publication request!');
       }
       const v6Reqs = await client.listPublicationRequests(st.aliceDeviceToken, { includeProjectDetails: true });
       if (!v6Reqs.requests.some(r => r.requestId === subV6.request.requestId)) {
         throw new Error('v6 client did not see v6 publication request!');
       }
       let legacyApproveDenied = false;
       try {
         await client.decidePublicationRequest(adminToken, {
           requestId: subV6.request.requestId, decision: 'approve',
           expectedCandidateRevisionId: subV6.request.candidateRevisionId,
           expectedManifestDigest: subV6.request.manifestDigest,
           expectedAudienceDigest: subV6.request.requestedAudienceDigest,
           expectedAudienceScope: 'project_members',
         });
       } catch (e) { legacyApproveDenied = e.statusCode === 422; }
       if (!legacyApproveDenied) throw new Error('Legacy client was not blocked from approving v6 request');

       // Approve & activate v6 revision with v6-aware client, then disable project_plan_mutate!
       const appV6 = await client.decidePublicationRequest(adminToken, {
         requestId: subV6.request.requestId, decision: 'approve',
         expectedCandidateRevisionId: subV6.request.candidateRevisionId,
         expectedManifestDigest: subV6.request.manifestDigest,
         expectedAudienceDigest: subV6.request.requestedAudienceDigest,
         expectedAudienceScope: 'project_members', autoActivate: true, includeProjectDetails: true,
       });
       const capV6 = await client.getCapabilityStatus(st.carol.deviceToken, { includeProjectDetails: true });
       await client.disableProjectCapability(adminToken, {
         employeeId: 'emp-v6-proj', projectCode: 'proj-alpha', capability: PROJECT_PLAN_MUTATE_TOOL, audience: 'private',
         expectedAuthorizationSeq: capV6.authorizationSeq, operationId: 'op-rb-disable-mutate', reason: 'Carry across rollback',
       });

       // Remove Bob (was on proj-alpha) and re-enroll Bob ONLY on proj-beta!
       await client.removeMemberAsAdmin(adminToken, 'bob', 'Rotated off proj-alpha');
       const bobBetaKeys = generateDeviceKeyPair();
       const invBobBeta = await client.createInvitation(adminToken, { intendedMemberId: 'bob', intendedDisplayName: 'Bob Beta', authorizedProjects: ['proj-beta'] });
       const clBobBeta = await client.claimInvitation({ inviteCode: invBobBeta.inviteCode, deviceLabel: 'Bob Beta Device', publicKeyPem: bobBetaKeys.publicKeyPem });
       await client.confirmMemberEnrollment(adminToken, { enrollmentId: clBobBeta.enrollmentId, verificationCode: clBobBeta.verificationCode });
       const appBobBeta = await client.completeMemberEnrollment({ enrollmentId: clBobBeta.enrollmentId, signatureBase64: signDeviceProof(bobBetaKeys.privateKeyPem, clBobBeta.proofChallenge) });

       await writeFile('/var/tmp/v6-rb-auth.json', JSON.stringify({
         ...st,
         adminToken,
         v6RevId: appV6.revision.revisionId,
         bobBetaToken: appBobBeta.deviceToken,
         bobOldToken: st.bob.deviceToken,
       }), 'utf8');
       console.log(JSON.stringify({ ok: true, v6RevId: appV6.revision.revisionId, legacyBlocked: true }));`,
    )) as { readonly ok: boolean; readonly v6RevId: string }
    requireCondition(popV6Out.ok, 'Populating v6 records failed')
    recordCheck('populated_v6_mixed_store_and_legacy_client_block', popV6Out)
  })

  // 6. Unrecovered genuine v5 binary MUST fail closed on upgraded populated v6 store!
  await runQualificationStage(SUITE_NAME, 'upgraded_v6_fail_closed', async () => {
    const installedV6Dir = await inside('realpath', '/opt/octopus/current')
    await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
    await inside('ln', '-sfn', installedV5Dir, '/opt/octopus/current')
    const upgradedFailState = await assertResidentFailsClosedOnV6Store()
    await inside('ln', '-sfn', installedV6Dir, '/opt/octopus/current')
    recordCheck('upgraded_populated_v6_store_blocks_genuine_v5_binary_fail_closed', { systemdState: upgradedFailState })
  })

  // 7. Operator explicit recovery `v6 -> v5` via `/opt/octopus/bin/octopus-store-recovery recover-rollback --target-schema-version 5`
  //    followed by live genuine v5 systemd boot!
  await runQualificationStage(SUITE_NAME, 'operator_v6_to_v5_recovery_and_live_v5_check', async () => {
    const recOut = JSON.parse(await inside(
      '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
      '--backup-dir', preUpgradeV5BackupDir,
      '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
      '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
      '--target-schema-version', '5',
      '--target-release-dir', installedV5Dir,
      '--owner', 'dsh-im-a:dsh-im-a',
      '--require-stopped-unit', 'dsh-im-a-resident.service',
    )) as {
      readonly ok: boolean
      readonly restoredSchemaVersion: number
      readonly hostRollback?: { readonly switchedCurrentSymlink: boolean }
    }
    requireCondition(
      recOut.ok && recOut.restoredSchemaVersion === 5 && recOut.hostRollback?.switchedCurrentSymlink === true,
      `Operator v6->v5 recovery failed: ${JSON.stringify(recOut)}`,
    )

    // Verify no synthetic placeholder project was written to Bob on the restored v5 SQLite store!
    const v5DbAudit = JSON.parse(await inside(
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import { DatabaseSync } from 'node:sqlite';
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const bobRow = db.prepare('SELECT value FROM "u_im_cloud_deployment_org_members" WHERE key = ?').get('bob');
       db.close();
       const bob = bobRow ? JSON.parse(bobRow.value) : null;
       console.log(JSON.stringify({
         status: bob?.status ?? null,
         authorizedProjects: bob?.authorizedProjects ?? [],
         hasSyntheticPlaceholder: JSON.stringify(bob ?? {}).includes('__removed_before_rollback__'),
       }));`,
    )) as { readonly status: string | null; readonly authorizedProjects: readonly string[]; readonly hasSyntheticPlaceholder: boolean }
    requireCondition(
      !v5DbAudit.hasSyntheticPlaceholder && !v5DbAudit.authorizedProjects.includes('proj-alpha'),
      `Unexpected Bob member state in restored v5 DB: ${JSON.stringify(v5DbAudit)}`,
    )

    // Start REAL genuine v5 binary under systemd!
    await inside('systemctl', 'start', 'dsh-im-a-resident.service')
    const liveV5 = await waitForResidentVersion(5)
    const v5Check = JSON.parse(await inside(
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import { createHash, X509Certificate } from 'node:crypto';
       import { readFile } from 'node:fs/promises';
       import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
       const st = JSON.parse(await readFile('/var/tmp/v6-rb-auth.json', 'utf8'));
       const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
       const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
       const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256, timeoutMs: ${adminClientTimeoutMs} });
       const carolStatus = await client.getOrgStatus(st.carol.deviceToken);
       let oldBobDenied = false;
       try { await client.getOrgStatus(st.bobOldToken); } catch (e) { oldBobDenied = e.statusCode === 401; }
       console.log(JSON.stringify({ ok: Boolean(carolStatus?.tenantId) && oldBobDenied, oldBobDenied }));`,
    )) as { readonly ok: boolean; readonly oldBobDenied: boolean }
    requireCondition(v5Check.ok && liveV5.units.im_cloud_deployment === 5, `Live genuine v5 control failed: ${JSON.stringify(v5Check)}`)
    recordCheck('operator_v6_to_v5_recovery_and_live_genuine_v5_boot', { v5DbAudit, v5Check, units: liveV5.units })
  })

  // 8. Re-upgrade `v5 -> v6` via `--upgrade-existing` and verify NO revoked access revived!
  await runQualificationStage(SUITE_NAME, 'reupgrade_v5_to_v6_and_carryforward_audit', async () => {
    await unpackV6Variant('/var/tmp/unpack-v6-reup', '-v6-reup')
    const reupOut = JSON.parse(await inside(
      '/var/tmp/unpack-v6-reup/release/bin/node',
      '/var/tmp/unpack-v6-reup/release/scripts/octopus-linux-install.mjs',
      '--release-dir', '/var/tmp/unpack-v6-reup/release',
      '--upgrade-existing',
    )) as { readonly ok: boolean; readonly upgraded: boolean }
    requireCondition(reupOut.ok && reupOut.upgraded, 'v5->v6 re-upgrade failed')
    await waitForResidentVersion(6)

    const postReupAudit = JSON.parse(await inside(
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import { createHash, X509Certificate } from 'node:crypto';
       import { readFile } from 'node:fs/promises';
       import { DatabaseSync } from 'node:sqlite';
       import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
       const st = JSON.parse(await readFile('/var/tmp/v6-rb-auth.json', 'utf8'));
       const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
       const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
       const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256, timeoutMs: ${adminClientTimeoutMs} });
       let oldBobStatus = 0;
       let oldBobCode = '';
       try { await client.queryProjectPlan(st.bobOldToken, { projectCode: 'proj-alpha' }); } catch (e) { oldBobStatus = e.statusCode ?? -1; oldBobCode = e.code ?? ''; }
       const oldBobDenied = oldBobStatus === 401 || oldBobStatus === 403;
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const disables = db.prepare('SELECT key FROM "u_im_cloud_deployment_project_capability_disables"').all().map(r => r.key);
       const bobRow = db.prepare('SELECT value FROM "u_im_cloud_deployment_org_members" WHERE key = ?').get('bob');
       db.close();
       const bob = bobRow ? JSON.parse(bobRow.value) : null;
       const ledger = JSON.parse(await readFile('/var/lib/dsh-im/a/state/revocations-carryforward.json', 'utf8'));
       console.log(JSON.stringify({
         ok: oldBobDenied && disables.length >= 1 && !(bob?.authorizedProjects ?? []).includes('proj-alpha') && ledger.lifecycleState === 'consumed_by_upgrade',
         oldBobDenied,
         oldBobStatus,
         oldBobCode,
         disables,
         bobProjects: bob?.authorizedProjects ?? [],
         ledgerLifecycleState: ledger.lifecycleState,
       }));`,
    )) as Record<string, unknown>
    requireCondition(postReupAudit.ok === true, `Post-reupgrade carry-forward audit failed: ${JSON.stringify(postReupAudit)}`)
    recordCheck('reupgrade_v5_to_v6_preserves_revocations_and_fenced_projects', postReupAudit)
  })

  process.stdout.write(`${JSON.stringify({ ok: true, checksCount: checks.length, checks, report }, null, 2)}\n`)
}

async function run(): Promise<void> {
  try {
    await main()
  } catch (error: unknown) {
    const safeMessage = sanitizeQualificationFailureDetail(
      error instanceof Error ? error.message : String(error),
    )
    process.stderr.write(`${safeMessage}\n`)
    process.exitCode = 1
  } finally {
    const cleanupRef = container ?? (containerLaunchAttempted ? containerName : undefined)
    await cleanupQualificationContainer({
      containerRef: cleanupRef,
      timeoutMs: containerCleanupTimeoutMs,
      removeContainer: async (ref, timeoutMs) => {
        await docker(['rm', '-f', ref], timeoutMs)
      },
      onWarning: (warning) => {
        process.stderr.write(`[${SUITE_NAME}] Cleanup warning: ${warning}\n`)
      },
    })
  }
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  void run()
}
