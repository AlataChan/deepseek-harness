/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Phase A `--upgrade-existing`,
 * resident profile reconciliation and failed-cutover rollback, verified SQLite backup and
 * v4-to-v5 unit stamping, permission preservation, fail-closed binary rollback against the
 * pre-Phase-A legacy v4 runtime with populated ingress routes and v5-only systemd
 * drop-ins, runnable `/opt/octopus/bin/octopus-store-recovery` after `current -> v4`, and
 * carry-forward on re-upgrade.
 *
 * Uses only ephemeral-QA-signed Linux release bundles and disposable containers; never touches
 * production hosts, production signing keys, or live external messaging APIs.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
let cachedLegacyV4Ref: string | undefined

async function resolveLegacyV4BaselineRef(): Promise<string> {
  if (cachedLegacyV4Ref !== undefined) return cachedLegacyV4Ref
  const explicit = process.env.DSH_LEGACY_V4_REF?.trim()
  let candidate = explicit && explicit.length > 0 ? explicit : ''
  if (candidate.length === 0) {
    const logOut = (await execute('git', [
      '-C', repo, 'log', '--reverse', '-S', 'CLOUD_DEPLOYMENT_SCHEMA_VERSION = 5',
      '--format=%P', '--', 'packages/experimental/im-feishu/src/cloud-deployment-store.ts',
    ])).stdout
    candidate = logOut.trim().split(/\s+/)[0] ?? ''
  }
  requireCondition(candidate.length > 0, 'Unable to resolve pre-Phase-A legacy v4 baseline git ref')
  const storeSource = (await execute('git', [
    '-C', repo, 'show', `${candidate}:packages/experimental/im-feishu/src/cloud-deployment-store.ts`,
  ])).stdout
  requireCondition(
    storeSource.includes('CLOUD_DEPLOYMENT_SCHEMA_VERSION = 4'),
    `Resolved legacy baseline ref '${candidate}' does not declare CLOUD_DEPLOYMENT_SCHEMA_VERSION = 4`,
  )
  cachedLegacyV4Ref = candidate
  return candidate
}
const context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const tarballPath = resolve(
  process.argv[4] ?? join(repo, 'dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz'),
)
const explicitLegacyV4Tarball = process.argv[5] ? resolve(process.argv[5]) : undefined
const containerName = `dsh-phase-a-upg-${randomUUID().slice(0, 8)}`

let container: string | undefined
const checks: string[] = []
const report: Record<string, unknown> = {}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function recordCheck(name: string, detail?: Record<string, unknown>): void {
  checks.push(name)
  if (detail) report[name] = detail
}

async function docker(args: readonly string[], timeout = 120_000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(),
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
}

async function inside(...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], 120_000)
}

async function insideExit(
  command: readonly string[],
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, ...command],
      { env: scrubbedParentEnv(), timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    )
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    const err = error as { readonly code?: number; readonly stdout?: string; readonly stderr?: string }
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? '').trim(),
    }
  }
}

async function probeResidentCapabilitiesAndUnitVersion(): Promise<{
  readonly ok: boolean
  readonly status: number | null
  readonly manifestVersions: readonly number[] | null
  readonly unitVersion: number | null
}> {
  const probe = await insideExit([
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     import { DatabaseSync } from 'node:sqlite';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const caps = await new Promise((resolveProbe, rejectProbe) => {
       const req = https.request('https://127.0.0.1:8444/v1/admin/capabilities', {
         method: 'POST', ca, minVersion: 'TLSv1.3', headers: { 'content-type': 'application/json', 'content-length': 2 }
       }, res => {
         const chunks = [];
         res.on('data', c => chunks.push(c));
         res.on('end', () => resolveProbe({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', rejectProbe);
       req.end('{}');
     });
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const unitRow = db.prepare('SELECT version FROM units WHERE name = ?').get('im_cloud_deployment');
     db.close();
     console.log(JSON.stringify({
       status: caps.status,
       manifestVersions: caps.body?.capabilities?.manifestVersions ?? null,
       unitVersion: unitRow?.version ?? null,
     }));`,
  ])
  if (probe.code !== 0 || probe.stdout.length === 0) {
    return { ok: false, status: null, manifestVersions: null, unitVersion: null }
  }
  const parsed = JSON.parse(probe.stdout) as {
    readonly status: number
    readonly manifestVersions: readonly number[] | null
    readonly unitVersion: number | null
  }
  return {
    ok: parsed.status === 200,
    status: parsed.status,
    manifestVersions: parsed.manifestVersions,
    unitVersion: parsed.unitVersion,
  }
}

async function waitForResidentTlsReady(
  expectedUnitVersion?: number,
  maxAttempts = 80,
): Promise<{
  readonly status: number
  readonly manifestVersions: readonly number[]
  readonly unitVersion: number
}> {
  for (let i = 0; i < maxAttempts; i += 1) {
    const probed = await probeResidentCapabilitiesAndUnitVersion()
    if (
      probed.ok
      && probed.status === 200
      && probed.manifestVersions !== null
      && probed.unitVersion !== null
      && (expectedUnitVersion === undefined || probed.unitVersion === expectedUnitVersion)
    ) {
      return {
        status: probed.status,
        manifestVersions: probed.manifestVersions,
        unitVersion: probed.unitVersion,
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  const journal = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '40', '--no-pager'])
  throw new Error(`Resident did not reach TLS readiness (expected unitVersion=${String(expectedUnitVersion)}): ${journal.stdout || journal.stderr}`)
}

async function unpackReleaseVariant(dir: string, suffix: string): Promise<void> {
  await inside('bash', '-lc', `rm -rf ${dir} && mkdir -p ${dir} && tar -xzf /var/tmp/bundle/release.tar.gz -C ${dir}`)
  await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    const p = ${JSON.stringify(`${dir}/release/release-meta.json`)};
    const meta = JSON.parse(readFileSync(p, 'utf8'));
    meta.buildId = String(meta.buildId) + ${JSON.stringify(suffix)};
    writeFileSync(p, JSON.stringify(meta, null, 2) + '\\n');
  `)
}

async function stageActualLegacyV4Release(targetReleaseDir: string): Promise<void> {
  if (explicitLegacyV4Tarball !== undefined) {
    await docker(['cp', explicitLegacyV4Tarball, `${container}:/var/tmp/bundle/legacy-v4.tar.gz`])
    await inside(
      'bash',
      '-lc',
      `rm -rf /var/tmp/unpack-legacy-v4 ${targetReleaseDir} && mkdir -p /var/tmp/unpack-legacy-v4 && tar -xzf /var/tmp/bundle/legacy-v4.tar.gz -C /var/tmp/unpack-legacy-v4 && mv /var/tmp/unpack-legacy-v4/release ${targetReleaseDir}`,
    )
    return
  }

  // Compile exact pre-Phase-A legacy v4 im-feishu lib/*.js and overlay legacy v4 files into a release tree.
  const legacyV4Ref = await resolveLegacyV4BaselineRef()
  const hostStage = await mkdtemp(join(tmpdir(), 'pa-v4-overlay-'))
  try {
    await execute('sh', [
      '-c',
      `git -C ${JSON.stringify(repo)} archive ${JSON.stringify(legacyV4Ref)} packages/experimental/im-feishu packages/experimental/im-service-bundle scripts/linux-release/octopus-linux-install.mjs | tar -x -C ${JSON.stringify(hostStage)}`,
    ])
    await symlink(join(repo, 'node_modules'), join(hostStage, 'node_modules'))
    await symlink(
      join(repo, 'packages/experimental/im-feishu/node_modules'),
      join(hostStage, 'packages/experimental/im-feishu/node_modules'),
    )
    const v4PkgDir = join(hostStage, 'packages/experimental/im-feishu')
    await writeFile(
      join(v4PkgDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2024', module: 'ESNext', moduleResolution: 'Bundler', strict: true } }),
    )
    const v4TsdownCfg = join(v4PkgDir, 'tsdown.v4.mjs')
    await writeFile(
      v4TsdownCfg,
      `export default ['index', 'admin-register', 'runtime-plugin', 'ingress-plugin', 'gateway-plugin', 'rollback-plugin', 'desktop', 'card-channel'].map(entry => ({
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
    await execute(join(repo, 'node_modules/.bin/tsdown'), ['--config', v4TsdownCfg], {
      cwd: v4PkgDir,
      timeout: 120_000,
    })

    // Unpack base Linux runtime (embedded ARM64 Node + unchanged packages) then overlay legacy v4 runtime artifacts.
    await inside(
      'bash',
      '-lc',
      `rm -rf /var/tmp/unpack-legacy-v4 ${targetReleaseDir} && mkdir -p /var/tmp/unpack-legacy-v4 && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-legacy-v4 && mv /var/tmp/unpack-legacy-v4/release ${targetReleaseDir}`,
    )
    await inside(
      'bash',
      '-lc',
      `rm -rf ${targetReleaseDir}/scripts/octopus-store-recovery.mjs ${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib`,
    )
    await docker([
      'cp',
      join(v4PkgDir, 'lib'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib`,
    ])
    await docker([
      'cp',
      join(v4PkgDir, 'package.json'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/package.json`,
    ])
    await docker([
      'cp',
      join(v4PkgDir, 'examples/profiles/tenant-a-resident/cordis.patch.yml'),
      `${container}:${targetReleaseDir}/examples/profiles/tenant-a-resident/cordis.patch.yml`,
    ])
    await docker([
      'cp',
      join(v4PkgDir, 'examples/profiles/tenant-a-resident/package.json'),
      `${container}:${targetReleaseDir}/examples/profiles/tenant-a-resident/package.json`,
    ])
    await docker([
      'cp',
      join(hostStage, 'packages/experimental/im-service-bundle/cordis.patch.yml'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-service-bundle/cordis.patch.yml`,
    ])
    await docker([
      'cp',
      join(hostStage, 'packages/experimental/im-service-bundle/package.json'),
      `${container}:${targetReleaseDir}/node_modules/@deepseek-ai/dsh-experimental-im-service-bundle/package.json`,
    ])
    await docker([
      'cp',
      join(hostStage, 'scripts/linux-release/octopus-linux-install.mjs'),
      `${container}:${targetReleaseDir}/scripts/octopus-linux-install.mjs`,
    ])
    await inside('chmod', '-R', 'a+rX', targetReleaseDir)
  } finally {
    await rm(hostStage, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function runStandardProfileCheck(pyScriptPath: string): Promise<string> {
  const stage = await mkdtemp(join(tmpdir(), 'pa-prof-chk-'))
  try {
    const optCurrent = join(stage, 'opt/octopus/current/examples/profiles')
    const homeDir = join(stage, 'var/lib/dsh-im/a/home')
    const etcDir = join(stage, 'etc/dsh-im')
    await mkdir(optCurrent, { recursive: true })
    await mkdir(join(homeDir, 'profiles'), { recursive: true })
    await mkdir(etcDir, { recursive: true })
    await docker([
      'cp',
      `${container}:/opt/octopus/current/examples/profiles/tenant-a-resident`,
      join(optCurrent, 'tenant-a-resident'),
    ])
    await docker([
      'cp',
      `${container}:/var/lib/dsh-im/a/home/profiles/tenant-a-resident`,
      join(homeDir, 'profiles/tenant-a-resident'),
    ])
    const overrideExists = await insideExit(['test', '-e', '/etc/dsh-im/tenant-a-resident.patch.yml'])
    if (overrideExists.code === 0) {
      await docker([
        'cp',
        `${container}:/etc/dsh-im/tenant-a-resident.patch.yml`,
        join(etcDir, 'tenant-a-resident.patch.yml'),
      ])
    }
    const { stdout } = await execute('python3', [
      '-B',
      '-c',
      `import importlib.util, pathlib
spec = importlib.util.spec_from_file_location("mod", ${JSON.stringify(pyScriptPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
orig_path = mod.Path
def mapped(p):
    s = str(p)
    if s.startswith("/opt/octopus/current"):
        return orig_path(s.replace("/opt/octopus/current", ${JSON.stringify(join(stage, 'opt/octopus/current'))}, 1))
    if s.startswith("/etc/dsh-im"):
        return orig_path(s.replace("/etc/dsh-im", ${JSON.stringify(etcDir)}, 1))
    return orig_path(p)
mod.Path = mapped
orig_fsencode = mod.os.fsencode
def mapped_fsencode(p):
    s = str(p)
    if s == ${JSON.stringify(join(stage, 'var/lib/dsh-im/a'))}:
        return b"/var/lib/dsh-im/a"
    return orig_fsencode(p)
mod.os.fsencode = mapped_fsencode
try:
    mod.standard_profile(orig_path(${JSON.stringify(homeDir)}), "a")
    print("OK")
except mod.Refused as e:
    print("REFUSED:" + str(e))`,
    ])
    return stdout.trim()
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function main(): Promise<void> {
  container = await docker([
    'run', '-d', '--name', containerName,
    '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755',
    '--tmpfs', '/run/lock',
    '--tmpfs', '/tmp',
    image,
  ])

  for (let i = 0; i < 60; i += 1) {
    const st = await insideExit(['systemctl', 'is-system-running'])
    if (st.stdout === 'running' || st.stdout === 'degraded') break
    await new Promise(resolveWait => setTimeout(resolveWait, 300))
  }

  // Delete pre-installed system Node and compilers to enforce zero-Node clean Linux operation.
  await inside('bash', '-lc', 'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node')
  await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im')
  await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])
  const disableExternalLlmPatch = JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
  ], null, 2)
  await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${disableExternalLlmPatch}\nEOF`)

  // 1. POSITIVE FRESH INSTALL + LIVE TLS CAPABILITIES/READINESS.
  await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-fresh && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-fresh')
  const freshInstall = JSON.parse(await inside(
    '/var/tmp/unpack-fresh/release/bin/node',
    '/var/tmp/unpack-fresh/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-fresh/release',
    '--org-name', 'Phase A Systemd Upgrade QA',
    '--first-admin-member', 'admin-1',
  )) as { readonly ok: boolean; readonly tenantId: string; readonly serverCertSha256: string }
  requireCondition(freshInstall.ok, 'Fresh install must succeed')
  const hasRecoveryBin = await insideExit(['test', '-x', '/opt/octopus/bin/octopus-store-recovery'])
  requireCondition(hasRecoveryBin.code === 0, 'Fresh install must install /opt/octopus/bin/octopus-store-recovery')

  const freshProbe = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     import { DatabaseSync } from 'node:sqlite';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const post = (path) => new Promise((resolve, reject) => {
       const req = https.request('https://127.0.0.1:8444' + path, {
         method: 'POST', ca, minVersion: 'TLSv1.3', headers: { 'content-type': 'application/json', 'content-length': 2 }
       }, res => {
         const chunks = [];
         res.on('data', c => chunks.push(c));
         res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end('{}');
     });
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const unitRow = db.prepare('SELECT version FROM units WHERE name = ?').get('im_cloud_deployment');
     db.close();
     console.log(JSON.stringify({
       caps: await post('/v1/admin/capabilities'),
       readiness: await post('/v1/admin/capabilities/readiness'),
       unitVersion: unitRow?.version ?? null,
     }));`,
  )) as {
    readonly caps: {
      readonly status: number
      readonly body: { readonly capabilities: { readonly manifestVersions: readonly number[] } }
    }
    readonly readiness: {
      readonly status: number
      readonly body: { readonly webReadiness: { readonly fetch: { readonly ready: boolean } } }
    }
    readonly unitVersion: number
  }
  requireCondition(freshProbe.caps.status === 200, 'Capabilities endpoint must return 200')
  requireCondition(
    [1, 2, 3].every(v => freshProbe.caps.body.capabilities.manifestVersions.includes(v)),
    `Must advertise manifestVersions including [1,2,3], got ${JSON.stringify(freshProbe.caps.body.capabilities.manifestVersions)}`,
  )
  requireCondition(freshProbe.readiness.body.webReadiness.fetch.ready, 'Fetch readiness must be true')
  requireCondition(freshProbe.unitVersion === 5, `Fresh install must stamp units.version=5, got ${freshProbe.unitVersion}`)
  recordCheck('fresh_install_v5_and_readiness', {
    manifestVersions: freshProbe.caps.body.capabilities.manifestVersions,
    unitVersion: freshProbe.unitVersion,
  })

  // 2. POSITIVE FRESH UPGRADE (`--upgrade-existing` on fresh v5 installation).
  await unpackReleaseVariant('/var/tmp/unpack-fresh-upg', '-freshupg')
  const freshUpgradeRes = await insideExit([
    '/var/tmp/unpack-fresh-upg/release/bin/node',
    '/var/tmp/unpack-fresh-upg/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-fresh-upg/release',
    '--upgrade-existing',
  ])
  requireCondition(freshUpgradeRes.code === 0, `Fresh --upgrade-existing failed: ${freshUpgradeRes.stderr}`)
  const freshUpgradeOut = JSON.parse(freshUpgradeRes.stdout) as {
    readonly ok: boolean
    readonly upgraded: boolean
    readonly sqliteUpgrade?: { readonly previousSchemaVersion: number; readonly newSchemaVersion: number; readonly backupDir: string }
  }
  requireCondition(freshUpgradeOut.ok && freshUpgradeOut.upgraded, 'Fresh upgrade must report ok+upgraded')
  requireCondition(freshUpgradeOut.sqliteUpgrade?.previousSchemaVersion === 5, 'Fresh upgrade previousSchemaVersion must be 5')
  requireCondition(freshUpgradeOut.sqliteUpgrade?.newSchemaVersion === 5, 'Fresh upgrade newSchemaVersion must be 5')
  const freshSqliteOwner = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  requireCondition(freshSqliteOwner === 'dsh-im-a:dsh-im-a:600', `SQLite owner/mode regressed: ${freshSqliteOwner}`)
  const backupRootPerm = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/backups/a')
  requireCondition(backupRootPerm === 'root:root:700', `Backup root must be root:root:700, got ${backupRootPerm}`)
  recordCheck('positive_fresh_upgrade_existing', {
    previousSchemaVersion: freshUpgradeOut.sqliteUpgrade.previousSchemaVersion,
    newSchemaVersion: freshUpgradeOut.sqliteUpgrade.newSchemaVersion,
    sqliteOwnerMode: freshSqliteOwner,
    backupRootPerm,
  })

  // 3. POSITIVE POPULATED PRE-PHASE-A (v4 + stale legacy profile) -> PHASE-A (v5) UPGRADE + PYTHON BROKER PROFILE CHECKS.
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const legacyV4Ref = await resolveLegacyV4BaselineRef()
  const prePhaseAPatch = (await execute('git', [
    '-C', repo, 'show', `${legacyV4Ref}:packages/experimental/im-feishu/examples/profiles/tenant-a-resident/cordis.patch.yml`,
  ])).stdout
  requireCondition(
    !prePhaseAPatch.includes('DSH_WEB_SEARCH_PROBE_STATUS_PATH'),
    'Legacy v4 cordis.patch.yml must omit DSH_WEB_SEARCH_PROBE_STATUS_PATH',
  )
  await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', `
    import { writeFileSync, chmodSync, mkdirSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const patchPath = '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml';
    writeFileSync(patchPath, ${JSON.stringify(prePhaseAPatch)}, { mode: 0o600 });
    chmodSync(patchPath, 0o600);
    mkdirSync('/var/lib/dsh-im/a/state/deployments/snapshots/versions/v1', { recursive: true, mode: 0o700 });
    writeFileSync('/var/lib/dsh-im/a/state/deployments/snapshots/versions/v1/guidelines.md', '# Pre-existing v1\\n', { mode: 0o444 });
    writeFileSync('/var/lib/dsh-im/a/state/deployments/snapshots/current', 'v1\\n', { mode: 0o600 });
    const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
    db.prepare('UPDATE units SET version = 4 WHERE name = ?').run('im_cloud_deployment');
    const now = '2026-12-12T10:00:00.000Z';
    const zero = '0'.repeat(64);
    db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_revisions" (key, value) VALUES (?, ?)').run(
      'rev-preexisting',
      JSON.stringify({
        revisionId: 'rev-preexisting', tenantId: 'tenant-a', projectCode: 'proj-default', uploadRequestId: 'req-pre-1',
        manifestDigest: zero, manifest: null,
        snapshotVersion: 'v1', snapshotPath: '/var/lib/dsh-im/a/state/deployments/snapshots/versions/v1',
        status: 'active', generation: 1, ingressEnabled: true, createdAt: now,
        activatedAt: now, supersededAt: null, createdByTokenId: 'admin-1',
        lastActivationRequestId: 'act-pre-1', lastError: null,
      }),
    );
    db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_active_state" (key, value) VALUES (?, ?)').run(
      'current',
      JSON.stringify({
        id: 'current', tenantId: 'tenant-a', activeRevisionId: 'rev-preexisting', generation: 1,
        previousRevisionId: 'rev-0', previousGeneration: 0, pendingActivation: null,
        releasedFeishuApps: {}, updatedAt: now,
      }),
    );
    db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_generations" (key, value) VALUES (?, ?)').run(
      '1',
      JSON.stringify({
        generation: 1, tenantId: 'tenant-a', projectCode: 'proj-default', revisionId: 'rev-preexisting',
        snapshotVersion: null, snapshotPath: null, ingressEnabled: true, routeId: 'route-pre-1',
        boundGroupChatId: 'oc_grp_pre', recipientPolicy: 'group_reply', groupReadable: true,
        boundRoute: null, recordedAt: now,
      }),
    );
    db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_feishu_routes" (key, value) VALUES (?, ?)').run(
      'route-pre-1',
      JSON.stringify({
        routeId: 'route-pre-1', tenantId: 'tenant-a', appId: 'cli_pre', projectCode: 'proj-default',
        revisionId: 'rev-preexisting', generation: 1, chatId: 'oc_grp_pre', botOpenId: 'ou_bot_pre',
        recipientPolicy: 'group_reply', groupReadable: true, approvers: [], enabled: true,
        confirmedByTokenId: 'admin-1', confirmedAt: now, disabledAt: null,
      }),
    );
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  `)
  await inside('chown', '-R', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite', '/var/lib/dsh-im/a/state/deployments')

  await inside('mv', '/etc/dsh-im/tenant-a-resident.patch.yml', '/var/tmp/llm-override.patch.yml')
  const staleProfileBefore = await runStandardProfileCheck(join(repo, 'apps/desktop/src-tauri/src/admin_broker/cloud_web_search.py'))
  requireCondition(staleProfileBefore === 'REFUSED:unsupported_profile', `Expected stale profile refusal before upgrade, got ${staleProfileBefore}`)
  await inside('mv', '/var/tmp/llm-override.patch.yml', '/etc/dsh-im/tenant-a-resident.patch.yml')

  await unpackReleaseVariant('/var/tmp/unpack-pop-upg', '-popupg')
  const popUpgradeRes = await insideExit([
    '/var/tmp/unpack-pop-upg/release/bin/node',
    '/var/tmp/unpack-pop-upg/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-pop-upg/release',
    '--upgrade-existing',
  ])
  requireCondition(popUpgradeRes.code === 0, `Populated v4->v5 --upgrade-existing failed: ${popUpgradeRes.stderr}`)
  const popUpgradeOut = JSON.parse(popUpgradeRes.stdout) as {
    readonly ok: boolean
    readonly upgraded: boolean
    readonly sqliteUpgrade: { readonly previousSchemaVersion: number; readonly newSchemaVersion: number; readonly backupDir: string }
  }
  requireCondition(popUpgradeOut.sqliteUpgrade.previousSchemaVersion === 4, 'Populated upgrade must observe v4 before stamping')
  requireCondition(popUpgradeOut.sqliteUpgrade.newSchemaVersion === 5, 'Populated upgrade must stamp v5')
  const v4BackupDir = popUpgradeOut.sqliteUpgrade.backupDir

  await inside('mv', '/etc/dsh-im/tenant-a-resident.patch.yml', '/var/tmp/llm-override.patch.yml')
  const webSearchProfileAfter = await runStandardProfileCheck(join(repo, 'apps/desktop/src-tauri/src/admin_broker/cloud_web_search.py'))
  const cloudModelProfileAfter = await runStandardProfileCheck(join(repo, 'apps/desktop/src-tauri/src/admin_broker/cloud_model.py'))
  await inside('mv', '/var/tmp/llm-override.patch.yml', '/etc/dsh-im/tenant-a-resident.patch.yml')
  requireCondition(webSearchProfileAfter === 'OK', `cloud_web_search.py standard_profile failed after upgrade: ${webSearchProfileAfter}`)
  requireCondition(cloudModelProfileAfter === 'OK', `cloud_model.py standard_profile failed after upgrade: ${cloudModelProfileAfter}`)
  const profileOwnerMode = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml')
  requireCondition(profileOwnerMode === 'dsh-im-a:dsh-im-a:600', `Reconciled profile owner/mode mismatch: ${profileOwnerMode}`)
  const popReady = await probeResidentCapabilitiesAndUnitVersion()
  requireCondition(popReady.ok && popReady.unitVersion === 5, `Populated upgrade must leave resident TLS-ready at v5, got ${JSON.stringify(popReady)}`)
  recordCheck('positive_populated_v4_to_v5_upgrade', {
    staleProfileBefore,
    webSearchProfileAfter,
    cloudModelProfileAfter,
    profileOwnerMode,
    v4BackupDir,
    unitVersionAfter: popReady.unitVersion,
  })

  // 4. FAILED-UPGRADE CUTOVER & AUTOMATIC ROLLBACK CONTROL (no Type=simple race: installer awaits readiness!).
  const releaseBeforeFail = await inside('readlink', '-f', '/opt/octopus/current')
  const patchBeforeFail = await inside('cat', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml')
  await unpackReleaseVariant('/var/tmp/unpack-bad-upg', '-badcutover')
  await inside('bash', '-lc', 'printf "not: [valid: yaml\\n" > /var/tmp/unpack-bad-upg/release/examples/profiles/tenant-a-resident/cordis.patch.yml')
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
    db.prepare('UPDATE units SET version = 4 WHERE name = ?').run('im_cloud_deployment');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  `)
  await inside('chown', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  const failedUpgradeRes = await insideExit([
    '/var/tmp/unpack-bad-upg/release/bin/node',
    '/var/tmp/unpack-bad-upg/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-bad-upg/release',
    '--upgrade-existing',
  ])
  requireCondition(failedUpgradeRes.code !== 0, 'Corrupted candidate --upgrade-existing MUST fail')
  const releaseAfterFail = await inside('readlink', '-f', '/opt/octopus/current')
  const patchAfterFail = await inside('cat', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml')
  const restoredProfileOwner = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml')
  const carryForwardAfterFail = JSON.parse(await inside('cat', '/var/lib/dsh-im/a/state/revocations-carryforward.json')) as {
    readonly restoredSchemaVersion: number
  }
  // Because switchInstalledRelease awaits waitForResident before returning, the restored v5 release must ALREADY
  // be TLS-ready and have re-stamped units.version=5 on the very first probe without sleeping!
  const immediateRollbackProbe = await probeResidentCapabilitiesAndUnitVersion()
  requireCondition(releaseAfterFail === releaseBeforeFail, `Current symlink not rolled back: ${releaseAfterFail} vs ${releaseBeforeFail}`)
  requireCondition(patchAfterFail === patchBeforeFail, 'Resident cordis.patch.yml was not restored verbatim on failed cutover')
  requireCondition(restoredProfileOwner === 'dsh-im-a:dsh-im-a:600', `Restored profile owner/mode mismatch: ${restoredProfileOwner}`)
  requireCondition(carryForwardAfterFail.restoredSchemaVersion === 4, 'Failed v4->v5 cutover must roll back SQLite to v4 backup before restarting previous release')
  requireCondition(
    immediateRollbackProbe.ok && immediateRollbackProbe.unitVersion === 5,
    `Failed-cutover rollback returned before resident reached TLS readiness and v5 postcondition: ${JSON.stringify(immediateRollbackProbe)}`,
  )
  recordCheck('failed_upgrade_automatic_rollback', {
    failedExitCode: failedUpgradeRes.code,
    currentRestored: releaseAfterFail === releaseBeforeFail,
    profileRestoredByteForByte: patchAfterFail === patchBeforeFail,
    restoredProfileOwner,
    restoredSchemaVersionDuringRollback: carryForwardAfterFail.restoredSchemaVersion,
    immediateTlsReadyAfterRollback: immediateRollbackProbe.ok,
    unitVersionAfterRollback: immediateRollbackProbe.unitVersion,
  })

  // 5. PACKAGED BINARY ROLLBACK TO ACTUAL LEGACY v4 RELEASE + WEB-SEARCH DROP-IN + INGRESS ROUTES + RE-UPGRADE CARRY-FORWARD.
  //    Provision v5-only 85-octopus-web-search.conf drop-in & populated ingress-routes.sqlite, commit v5 revocations,
  //    switch /opt/octopus/current to actual legacy v4, run /opt/octopus/bin/octopus-store-recovery,
  //    verify cloud_model.py profile check, boot actual v4 under systemd, then re-upgrade back to v5.
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  await inside('bash', '-lc', `mkdir -p /etc/systemd/system/dsh-im-a-resident.service.d /var/lib/dsh-im/ingress/state
cat <<'EOF' > /etc/dsh-im/tenant-a-octopus-web-search-probe.json
{"ok":true,"checkedAt":"2026-12-13T18:00:00Z","providerId":"deepseek-search-api","code":"OK"}
EOF
chmod 644 /etc/dsh-im/tenant-a-octopus-web-search-probe.json
cat <<'EOF' > /etc/systemd/system/dsh-im-a-resident.service.d/85-octopus-web-search.conf
[Service]
EnvironmentFile=-/etc/dsh-im/tenant-a-octopus-web-search.env
Environment=DSH_WEB_SEARCH_PROBE_STATUS_PATH=/etc/dsh-im/tenant-a-octopus-web-search-probe.json
EOF
chmod 644 /etc/systemd/system/dsh-im-a-resident.service.d/85-octopus-web-search.conf
systemctl daemon-reload`)

  await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
    db.exec('CREATE TABLE IF NOT EXISTS "u_im_cloud_deployment_capability_auth_state" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS "u_im_cloud_deployment_capability_disables" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_capability_auth_state" (key, value) VALUES (?, ?)').run(
      'current',
      JSON.stringify({ id: 'current', tenantId: 'tenant-a', authorizationSeq: 5, updatedAt: '2026-12-13T18:00:00.000Z' }),
    );
    db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_capability_disables" (key, value) VALUES (?, ?)').run(
      'emp-qa:web_search:private',
      JSON.stringify({
        key: 'emp-qa:web_search:private', tenantId: 'tenant-a', employeeId: 'emp-qa',
        capability: 'web_search', audience: 'private', disabledAtSeq: 5, operationId: 'op-qa-stop',
        disabledByMemberId: 'admin-1', disabledByDeviceId: null, disabledBySessionId: null,
        disabledAt: '2026-12-13T18:00:00.000Z', reason: 'qa security stop',
      }),
    );
    const revRow = db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-preexisting');
    const rev = JSON.parse(revRow.value);
    rev.revokedAt = '2026-12-13T18:01:00.000Z';
    db.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?').run(JSON.stringify(rev), 'rev-preexisting');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();

    const ingressDb = new DatabaseSync('/var/lib/dsh-im/ingress/state/ingress-routes.sqlite');
    ingressDb.exec('CREATE TABLE IF NOT EXISTS units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT');
    ingressDb.exec('CREATE TABLE IF NOT EXISTS "u_im_ingress_deployment_routes_active_routes" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    ingressDb.exec('CREATE TABLE IF NOT EXISTS "u_im_ingress_deployment_routes_prepared_requests" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    ingressDb.prepare('INSERT OR REPLACE INTO units (name, version) VALUES (?, ?)').run('im_ingress_deployment_routes', 2);
    ingressDb.prepare('INSERT OR REPLACE INTO "u_im_ingress_deployment_routes_active_routes" (key, value) VALUES (?, ?)').run(
      'tenant-a',
      JSON.stringify({
        tenantId: 'tenant-a',
        activeRevisionId: 'rev-preexisting',
        activeGeneration: 1,
        activeIngressEnabled: true,
        activeGroupRoute: null,
        previousRevisionId: 'rev-0',
        previousGeneration: 0,
        previousGroupRoute: null,
        retainedGenerations: {
          '0': { generation: 0, revisionId: 'rev-0', ingressEnabled: false, groupRoute: null },
          '1': { generation: 1, revisionId: 'rev-preexisting', ingressEnabled: true, groupRoute: null },
        },
        inFlightDeliveryGenerations: { 'feishu:cli_pre:org_pre:dm_1:open_id:ou_1:evt_pre': 1 },
        releasedFeishuApps: {},
        updatedAt: '2026-12-13T18:00:00.000Z',
      }),
    );
    ingressDb.close();
  `)
  await inside('chown', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  await inside('chown', '-R', 'dsh-im-ingress:dsh-im-ingress', '/var/lib/dsh-im/ingress/state')
  await inside('chmod', '600', '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite')
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  // Wait explicitly for TLS readiness + v5 unit stamp after Type=simple start!
  await waitForResidentTlsReady(5)

  // Enroll first admin on live v5 systemd and submit a Phase A v3 candidate revision (creating versions/v2 on disk!)
  // so binary rollback MUST reconcile v5 snapshot artifacts for legacy v4 to publish cleanly afterwards.
  const enrolledV5 = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
     import {
       AdminControlIpcClient,
       RemoteResidentAdminClient,
       deriveCloudReleaseFromLocalAuthoring,
       generateDeviceKeyPair,
       signDeviceProof,
     } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const client = new RemoteResidentAdminClient({
       endpointUrl: 'https://127.0.0.1:8444',
       caCertPem: ca,
       serverCertSha256: ${JSON.stringify(freshInstall.serverCertSha256)},
     });
     const keys = generateDeviceKeyPair();
     const begun = await client.beginFirstAdminEnrollment({
       memberId: 'admin-1',
       deviceLabel: 'Linux QA Mac',
       publicKeyPem: keys.publicKeyPem,
     });
     const ctrl = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 10000);
     await ctrl.verifySshChallenge({
       tenantId: 'tenant-a',
       challengeId: begun.challengeId,
       nonce: begun.nonce,
       memberId: 'admin-1',
       deviceId: begun.deviceId,
       publicKeyFingerprint: keys.publicKeyFingerprint,
       verifiedSshPrincipal: 'admin-1@host',
       sshKeyKind: 'admin_personal',
     });
     const enrolled = await client.completeFirstAdminEnrollment({
       enrollmentId: begun.enrollmentId,
       challengeId: begun.challengeId,
       signatureBase64: signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
     });
     mkdirSync('/var/tmp/qa-emp-ws', { recursive: true });
     writeFileSync('/var/tmp/qa-emp-ws/guidelines.md', '# QA Guidelines\\nAnswer clearly.\\n');
     const caps = await client.probeCapabilities();
     const readiness = (await client.probeWebReadiness()).webReadiness;
     const alice = { provider: 'feishu', appId: 'cli_a', tenantId: 'org_a', family: 'open_id', value: 'ou_alice_a' };
     const derived = await deriveCloudReleaseFromLocalAuthoring({
       source: { kind: 'employee', profile: { id: 'emp-v5-web-qa', name: 'V5 Web Fetch QA', responsibility: 'fetch', instructions: 'fetch', revision: 1 } },
       tenantId: 'tenant-a',
       projectCode: 'proj-default',
       workspaceDir: '/var/tmp/qa-emp-ws',
       selectedRelativePaths: ['guidelines.md'],
       guidelinesFile: 'guidelines.md',
       defaultModelRoute: caps.capabilities.availableModelRoutes[0],
       defaultModelCredentialRef: 'cred-default',
       inventory: caps.capabilities,
       webReadiness: readiness,
       webGrants: { private: { search: false, fetch: true }, group: { search: false, fetch: false } },
       desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
     });
     const sub = await client.submitPublicationRequest(enrolled.deviceToken, {
       submissionRequestId: 'sub-qa-v5-draft-v2',
       manifest: derived.manifest,
       files: derived.files,
       audienceScope: 'narrow',
       includeCapabilityDetails: true,
     });
     console.log(JSON.stringify({
       deviceToken: enrolled.deviceToken,
       sessionToken: enrolled.adminSession.sessionToken,
       v5CandidateRevId: sub.request.candidateRevisionId,
     }));`,
  )) as {
    readonly deviceToken: string
    readonly sessionToken: string
    readonly v5CandidateRevId: string
  }
  requireCondition(
    enrolledV5.v5CandidateRevId.length > 0 && enrolledV5.deviceToken.length > 0 && enrolledV5.sessionToken.length > 0,
    `Expected live v5 enrollment and candidate staging metadata, got ${JSON.stringify(enrolledV5)}`,
  )
  const v5VersionsOnDisk = (await inside('ls', '/var/lib/dsh-im/a/state/deployments/snapshots/versions')).split(/\s+/).filter(Boolean).sort()
  requireCondition(v5VersionsOnDisk.includes('v2'), `Expected v5 candidate staging to create versions/v2, got ${JSON.stringify(v5VersionsOnDisk)}`)

  // Step 4 rolled back a corrupted candidate upgrade and automatically re-upgraded v4 -> v5 via
  // ensureCloudDeploymentStoreUpgraded, retiring Step 3's v4BackupDir and recording the active
  // current-cycle backup in /var/lib/dsh-im/a/state/backups/. Resolve that verified current backup.
  const activeV4BackupDir = await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readdirSync, readFileSync } from 'node:fs';
     import { join } from 'node:path';
     const ledger = JSON.parse(readFileSync('/var/lib/dsh-im/a/state/revocations-carryforward.json', 'utf8'));
     const root = '/var/lib/dsh-im/a/state/backups';
     for (const entry of readdirSync(root).sort()) {
       const dir = join(root, entry);
       const manifest = JSON.parse(readFileSync(join(dir, 'backup-manifest.json'), 'utf8'));
       if (manifest.sha256 === ledger.verifiedBackupSha256) {
         process.stdout.write(dir);
         process.exit(0);
       }
     }
     throw new Error('Could not locate active pre-upgrade backup matching ledger verifiedBackupSha256');`,
  )
  requireCondition(
    activeV4BackupDir.startsWith('/var/lib/dsh-im/a/state/backups/pre-upgrade-v4-to-v5-'),
    `Expected active post-Step-4 pre-upgrade backup dir, got ${activeV4BackupDir}`,
  )

  // (a) Active service guard MUST refuse recovery while resident unit is running!
  const activeGuard = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', activeV4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(activeGuard.code !== 0 && activeGuard.stderr.includes('SERVICE_ACTIVE'), `Expected SERVICE_ACTIVE refusal, got: ${activeGuard.stderr}`)

  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')

  // (b) Attempting downgrade via `upgrade --target-schema-version 4` MUST fail closed (`STORE_VERSION_NEWER`)!
  const downgradeRefused = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'upgrade',
    '--sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--backup-dir', '/var/tmp/should-not-downgrade',
    '--target-schema-version', '4',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(downgradeRefused.code !== 0 && downgradeRefused.stderr.includes('STORE_VERSION_NEWER'), `Expected STORE_VERSION_NEWER, got: ${downgradeRefused.stderr}`)

  // (c) Stage ACTUAL legacy v4 release while `/opt/octopus/current` STILL points to v5!
  const legacyV4Dir = '/opt/octopus/releases/0.2.0-v4-baseline'
  await stageActualLegacyV4Release(legacyV4Dir)

  // (d) Actual legacy v4 binary MUST fail closed with `version-mismatch` on the v5 store BEFORE recovery!
  const oldV4FailClosed = await insideExit([
    `${legacyV4Dir}/bin/node`, '--input-type=module', '-e',
    `import { SqliteStorageBackend } from '${legacyV4Dir}/node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js';
     import { CLOUD_DEPLOYMENT_SCHEMA_VERSION } from '${legacyV4Dir}/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const backend = new SqliteStorageBackend({ path: '/var/lib/dsh-im/a/state/tenant-runtime.sqlite', journalMode: 'wal' });
     try {
       await backend.kv.open({ name: 'im_cloud_deployment', version: CLOUD_DEPLOYMENT_SCHEMA_VERSION, compatibleVersions: [1, 2, 3], tables: ['revisions'], hasGlobal: false });
       process.exit(99);
     } catch (err) {
       console.log(JSON.stringify({ schemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, code: err?.code ?? 'UNKNOWN' }));
     } finally {
       await backend.close();
     }`,
  ])
  requireCondition(oldV4FailClosed.code === 0, `Legacy v4 probe failed: ${oldV4FailClosed.stderr}`)
  const v4FailClosedParsed = JSON.parse(oldV4FailClosed.stdout) as { readonly schemaVersion: number; readonly code: string }
  requireCondition(v4FailClosedParsed.schemaVersion === 4 && v4FailClosedParsed.code === 'version-mismatch', `Legacy v4 open must fail closed with version-mismatch at schemaVersion=4, got ${oldV4FailClosed.stdout}`)

  // (e0) Retired prior-cycle backup check: passing Step 3's retired v4BackupDir after Step 4's
  //      automatic rollback & re-upgrade MUST fail closed (`ROLLBACK_PROJECTION_UNSAFE`) with ZERO mutations!
  // (e1) Ordering check: omitting `--target-release-dir` while `/opt/octopus/current` still points to v5
  //      MUST fail closed (`TARGET_RELEASE_INCOMPATIBLE`) with ZERO mutations to storage, profiles, drop-in, or symlink!
  const snapshotHostRollbackSurface = async () => JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { createHash } from 'node:crypto';
     import { existsSync, readFileSync, realpathSync } from 'node:fs';
     const h = p => existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : null;
     console.log(JSON.stringify({
       currentTarget: realpathSync('/opt/octopus/current'),
       sqliteSha: h('/var/lib/dsh-im/a/state/tenant-runtime.sqlite'),
       ingressSha: h('/var/lib/dsh-im/ingress/state/ingress-routes.sqlite'),
       patchSha: h('/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml'),
       dropInExists: existsSync('/etc/systemd/system/dsh-im-a-resident.service.d/85-octopus-web-search.conf'),
       ledgerSha: h('/var/lib/dsh-im/a/state/revocations-carryforward.json'),
     }));`,
  )) as {
    readonly currentTarget: string
    readonly sqliteSha: string | null
    readonly ingressSha: string | null
    readonly patchSha: string | null
    readonly dropInExists: boolean
    readonly ledgerSha: string | null
  }
  const preRefusalSnapshot = await snapshotHostRollbackSurface()
  const staleStep3Refusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', v4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--target-release-dir', legacyV4Dir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    staleStep3Refusal.code !== 0 && staleStep3Refusal.stderr.includes('ROLLBACK_PROJECTION_UNSAFE'),
    `Expected ROLLBACK_PROJECTION_UNSAFE when passing retired Step-3 backup dir, got: ${staleStep3Refusal.stderr}`,
  )
  const postStaleRefusalSnapshot = await snapshotHostRollbackSurface()
  requireCondition(
    JSON.stringify(postStaleRefusalSnapshot) === JSON.stringify(preRefusalSnapshot),
    `Retired backup refusal must perform zero mutations: before=${JSON.stringify(preRefusalSnapshot)} after=${JSON.stringify(postStaleRefusalSnapshot)}`,
  )
  const incompatibleTargetRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', activeV4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    incompatibleTargetRefusal.code !== 0 && incompatibleTargetRefusal.stderr.includes('TARGET_RELEASE_INCOMPATIBLE'),
    `Expected TARGET_RELEASE_INCOMPATIBLE when current points to v5 without --target-release-dir, got: ${incompatibleTargetRefusal.stderr}`,
  )
  const postRefusalSnapshot = await snapshotHostRollbackSurface()
  requireCondition(
    JSON.stringify(postRefusalSnapshot) === JSON.stringify(preRefusalSnapshot),
    `TARGET_RELEASE_INCOMPATIBLE must perform zero mutations: before=${JSON.stringify(preRefusalSnapshot)} after=${JSON.stringify(postRefusalSnapshot)}`,
  )

  // Verify BOTH operator orderings cleanly with a genuine in-place double-run:
  // Ordering 1: recover-rollback with `--target-release-dir` while `current` still points to v5.
  // Ordering 2: in-place retry of recover-rollback WITHOUT `--target-release-dir` after `current` points to v4.

  // (e2) Ordering 1: retry with `--target-release-dir /opt/octopus/releases/0.2.0-v4-baseline` while `current -> v5`!
  const recoveryOrdering1 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', activeV4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--target-release-dir', legacyV4Dir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(recoveryOrdering1.code === 0, `Ordering 1 recover-rollback with --target-release-dir failed: ${recoveryOrdering1.stderr}`)
  const recoveryReceipt = JSON.parse(recoveryOrdering1.stdout) as {
    readonly ok: boolean
    readonly restoredSchemaVersion: number
    readonly preservedRevocations: {
      readonly highestAuthorizationSeq: number
      readonly revokedRevisionIds: readonly string[]
      readonly appliedRevokedRevisionIds: readonly string[]
      readonly purgedGenerationNumbers: readonly number[]
      readonly capabilityDisables: readonly unknown[]
    }
    readonly ingressReconciliation?: {
      readonly updated: boolean
      readonly activeRevisionId: string | null
      readonly activeGeneration: number | null
      readonly activeIngressEnabled: boolean | null
      readonly purgedGenerations: readonly number[]
    }
    readonly reconciliation: {
      readonly newerRevisionIds: readonly string[]
      readonly newerPublicationRequestIds: readonly string[]
      readonly changedPublicationRequestIds: readonly string[]
      readonly newerPinnedDeliveryKeys: readonly string[]
      readonly newerWebDispatchAuditCount: number
    }
    readonly snapshotReconciliation: {
      readonly onDiskSnapshotVersions: readonly string[]
      readonly reservedRevisionIds: readonly string[]
      readonly reservedSnapshotVersions: readonly string[]
      readonly nextAllocatedSnapshotVersion: string
      readonly reconciledCurrentPointer: string | null
    }
    readonly hostRollback?: {
      readonly targetReleaseDir: string | null
      readonly targetReleaseSchemaVersion: number | null
      readonly switchedCurrentSymlink: boolean
      readonly residentProfileRestored: boolean
      readonly removedSystemdDropIns: readonly string[]
      readonly systemdReloaded: boolean
    }
  }
  requireCondition(recoveryReceipt.ok && recoveryReceipt.restoredSchemaVersion === 4, 'Recovery must restore schema v4')
  requireCondition(JSON.stringify(recoveryReceipt.preservedRevocations.appliedRevokedRevisionIds) === '["rev-preexisting"]', 'Recovery must apply rev-preexisting revocation into restored SQLite')
  requireCondition(recoveryReceipt.preservedRevocations.purgedGenerationNumbers.includes(1), 'Recovery must purge generation 1 belonging to revoked rev-preexisting')
  requireCondition(recoveryReceipt.ingressReconciliation?.updated === true, 'Recovery must automatically reconcile ingress-routes.sqlite')
  requireCondition(recoveryReceipt.ingressReconciliation?.activeRevisionId === 'rev-0', 'Ingress routes must demote off revoked rev-preexisting onto rev-0')
  requireCondition(recoveryReceipt.ingressReconciliation?.activeIngressEnabled === false, 'Ingress routes must disable ingress on demoted rev-0')
  requireCondition(recoveryReceipt.ingressReconciliation?.purgedGenerations.includes(1), 'Ingress routes must purge revoked generation 1')
  requireCondition(recoveryReceipt.snapshotReconciliation.reservedSnapshotVersions.includes('v2'), 'Recovery must reserve v5 staged snapshot v2')
  requireCondition(recoveryReceipt.snapshotReconciliation.nextAllocatedSnapshotVersion === 'v3', `Expected nextAllocatedSnapshotVersion v3, got ${recoveryReceipt.snapshotReconciliation.nextAllocatedSnapshotVersion}`)
  requireCondition(recoveryReceipt.hostRollback?.switchedCurrentSymlink === true, 'Ordering 1 with --target-release-dir must switch /opt/octopus/current to v4')
  requireCondition(recoveryReceipt.hostRollback?.targetReleaseSchemaVersion === 4, 'Validated targetReleaseSchemaVersion must be 4')
  requireCondition(recoveryReceipt.hostRollback?.residentProfileRestored, 'Rollback must restore legacy v4 resident profile')
  requireCondition(
    recoveryReceipt.hostRollback?.removedSystemdDropIns.includes('/etc/systemd/system/dsh-im-a-resident.service.d/85-octopus-web-search.conf'),
    'Rollback must quarantine and remove v5-only 85-octopus-web-search.conf drop-in',
  )
  requireCondition(recoveryReceipt.hostRollback?.systemdReloaded, 'Rollback must reload systemd after drop-in cleanup')

  // (e3) Ordering 2: genuine in-place double-run against the already-recovered v4 SQLite store
  //      WITHOUT `--target-release-dir` after `/opt/octopus/current` points to v4 (via pinned wrapper).
  //      Must preserve every revocation, capability disable, authorization sequence, reconciliation
  //      record, and reservation without manufacturing new revocations or resurrecting rev-preexisting!
  const recoveryOrdering2 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', activeV4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(recoveryOrdering2.code === 0, `Ordering 2 in-place recover-rollback retry after current->v4 failed: ${recoveryOrdering2.stderr}`)
  const ordering2Parsed = JSON.parse(recoveryOrdering2.stdout) as typeof recoveryReceipt
  requireCondition(ordering2Parsed.ok && ordering2Parsed.restoredSchemaVersion === 4, 'In-place retry must remain on schema v4')
  requireCondition(ordering2Parsed.preservedRevocations.highestAuthorizationSeq === 5, `In-place retry must preserve highestAuthorizationSeq=5, got ${ordering2Parsed.preservedRevocations.highestAuthorizationSeq}`)
  requireCondition(ordering2Parsed.preservedRevocations.capabilityDisables.length === 1, `In-place retry must preserve capabilityDisables, got ${JSON.stringify(ordering2Parsed.preservedRevocations.capabilityDisables)}`)
  requireCondition(JSON.stringify(ordering2Parsed.preservedRevocations.revokedRevisionIds) === '["rev-preexisting"]', `In-place retry must preserve exact revokedRevisionIds without manufacturing new revocations, got ${JSON.stringify(ordering2Parsed.preservedRevocations.revokedRevisionIds)}`)
  requireCondition(JSON.stringify(ordering2Parsed.preservedRevocations.appliedRevokedRevisionIds) === '["rev-preexisting"]', 'In-place retry must keep rev-preexisting applied as revoked')
  requireCondition(ordering2Parsed.preservedRevocations.purgedGenerationNumbers.includes(1), 'In-place retry must keep generation 1 purged')
  requireCondition(
    ordering2Parsed.ingressReconciliation?.activeRevisionId === 'rev-0'
    && ordering2Parsed.ingressReconciliation?.activeGeneration === recoveryReceipt.ingressReconciliation?.activeGeneration
    && ordering2Parsed.ingressReconciliation?.activeIngressEnabled === false,
    `In-place retry must keep ingress demoted on rev-0 at idempotent generation, got ${JSON.stringify(ordering2Parsed.ingressReconciliation)}`,
  )
  requireCondition(
    ordering2Parsed.snapshotReconciliation.reservedRevisionIds.includes(enrolledV5.v5CandidateRevId)
    && ordering2Parsed.snapshotReconciliation.reservedSnapshotVersions.includes('v2')
    && ordering2Parsed.snapshotReconciliation.nextAllocatedSnapshotVersion === 'v3',
    `In-place retry must preserve v5 candidate reservation without revoking it, got ${JSON.stringify(ordering2Parsed.snapshotReconciliation)}`,
  )
  requireCondition(
    ordering2Parsed.reconciliation.newerRevisionIds.includes(enrolledV5.v5CandidateRevId),
    `In-place retry must preserve reconciliation evidence for ${enrolledV5.v5CandidateRevId}, got ${JSON.stringify(ordering2Parsed.reconciliation)}`,
  )
  requireCondition(ordering2Parsed.hostRollback?.switchedCurrentSymlink === false, 'Ordering 2 must not needlessly rewrite current symlink')
  requireCondition(
    ordering2Parsed.hostRollback?.targetReleaseSchemaVersion === 4 && ordering2Parsed.hostRollback.residentProfileRestored,
    'Ordering 2 must validate v4 current and restore profile',
  )

  const recoveredOwner = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  requireCondition(recoveredOwner === 'dsh-im-a:dsh-im-a:600', `Recovered SQLite owner/mode mismatch: ${recoveredOwner}`)
  const ingressOwner = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite')
  requireCondition(ingressOwner === 'dsh-im-ingress:dsh-im-ingress:600', `Reconciled ingress SQLite owner/mode mismatch: ${ingressOwner}`)
  const quarantinedDropInExists = await insideExit(['test', '-f', `${activeV4BackupDir}/quarantined-systemd/85-octopus-web-search.conf`])
  requireCondition(quarantinedDropInExists.code === 0, 'Quarantined copy of 85-octopus-web-search.conf must be preserved inside backupDir')

  await inside('mv', '/etc/dsh-im/tenant-a-resident.patch.yml', '/var/tmp/llm-override.patch.yml')
  const cloudModelProfileOnV4 = await runStandardProfileCheck(join(repo, 'apps/desktop/src-tauri/src/admin_broker/cloud_model.py'))
  await inside('mv', '/var/tmp/llm-override.patch.yml', '/etc/dsh-im/tenant-a-resident.patch.yml')
  requireCondition(cloudModelProfileOnV4 === 'OK', `cloud_model.py standard_profile must succeed after v4 rollback, got ${cloudModelProfileOnV4}`)

  const restoredInspection = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const unitRow = db.prepare('SELECT version FROM units WHERE name = ?').get('im_cloud_deployment');
     const revRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-preexisting').value);
     const activeRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_active_state" WHERE key = ?').get('current').value);
     const routeRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_feishu_routes" WHERE key = ?').get('route-pre-1').value);
     const gen1Row = db.prepare('SELECT value FROM "u_im_cloud_deployment_generations" WHERE key = ?').get('1');
     db.close();
     console.log(JSON.stringify({
       unitVersion: unitRow.version,
       revTenantId: revRow.tenantId,
       revStatus: revRow.status,
       revIngressEnabled: revRow.ingressEnabled,
       revHasRevokedAtKey: Object.prototype.hasOwnProperty.call(revRow, 'revokedAt'),
       revDmMode: revRow.manifest?.desiredAudience?.dmMode ?? null,
       activeRevisionId: activeRow.activeRevisionId,
       routeEnabled: routeRow.enabled,
       gen1Exists: gen1Row !== undefined,
     }));`,
  )) as {
    readonly unitVersion: number
    readonly revTenantId: string
    readonly revStatus: string
    readonly revIngressEnabled: boolean
    readonly revHasRevokedAtKey: boolean
    readonly revDmMode: string | null
    readonly activeRevisionId: string
    readonly routeEnabled: boolean
    readonly gen1Exists: boolean
  }
  requireCondition(restoredInspection.unitVersion === 4, 'Restored DB must be v4')
  requireCondition(restoredInspection.revTenantId === '__revoked_before_binary_rollback__', 'Revoked revision must carry isolated tombstone tenantId for v4 enforcement')
  requireCondition(restoredInspection.revStatus === 'failed', 'Revoked pre-existing revision must be status=failed in restored v4 DB')
  requireCondition(!restoredInspection.revIngressEnabled, 'Revoked pre-existing revision must disable ingress')
  requireCondition(!restoredInspection.revHasRevokedAtKey, 'Restored v4 revision must not inject unrecognized v5 revokedAt key')
  requireCondition(restoredInspection.revDmMode === 'disabled', 'Revoked revision tombstone manifest must disable DM delivery')
  requireCondition(restoredInspection.activeRevisionId === 'rev-0', 'Active revision must demote off revoked rev-preexisting onto rev-0')
  requireCondition(!restoredInspection.routeEnabled, 'Bound route for revoked revision must be disabled')
  requireCondition(!restoredInspection.gen1Exists, 'Revoked generation 1 must be purged from restored v4 DB')

  // (f) Boot the ACTUAL rolled-back legacy v4 resident under systemd, verify live TLS capabilities,
  //     confirm revoked rev-preexisting reactivation is denied, and publish+activate a replacement
  //     revision over HTTPS TLS 1.3 AFTER v5 had created versions/v2!
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  const liveV4Ready = await waitForResidentTlsReady(4)
  requireCondition(
    JSON.stringify(liveV4Ready.manifestVersions) === '[1,2]',
    `Rolled-back systemd resident must advertise legacy v4 manifestVersions [1,2], got ${JSON.stringify(liveV4Ready.manifestVersions)}`,
  )
  const liveV4PostRollbackPub = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync, readdirSync } from 'node:fs';
     import {
       AdminControlIpcClient,
       RemoteResidentAdminClient,
       deriveCloudReleaseFromLocalAuthoring,
       generateDeviceKeyPair,
       signDeviceProof,
     } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const client = new RemoteResidentAdminClient({
       endpointUrl: 'https://127.0.0.1:8444',
       caCertPem: ca,
       serverCertSha256: ${JSON.stringify(freshInstall.serverCertSha256)},
     });
     // Re-enroll admin on restored v4 store (enrollment in Step 5 happened after the v4 backup)
     const keys = generateDeviceKeyPair();
     const begun = await client.beginFirstAdminEnrollment({
       memberId: 'admin-1',
       deviceLabel: 'V4 Recovery Mac',
       publicKeyPem: keys.publicKeyPem,
     });
     const ctrl = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', 10000);
     await ctrl.verifySshChallenge({
       tenantId: 'tenant-a',
       challengeId: begun.challengeId,
       nonce: begun.nonce,
       memberId: 'admin-1',
       deviceId: begun.deviceId,
       publicKeyFingerprint: keys.publicKeyFingerprint,
       verifiedSshPrincipal: 'admin-1@host',
       sshKeyKind: 'admin_personal',
     });
     const enrolled = await client.completeFirstAdminEnrollment({
       enrollmentId: begun.enrollmentId,
       challengeId: begun.challengeId,
       signatureBase64: signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
     });
     let reactivateDenied = false;
     try {
       await client.activateRevision(enrolled.adminSession.sessionToken, {
         activationRequestId: 'act-qa-deny-rev-pre',
         revisionId: 'rev-preexisting',
         expectedActiveRevisionId: 'rev-0',
         enableIngress: false,
       });
     } catch {
       reactivateDenied = true;
     }
     const caps = await client.probeCapabilities();
     const alice = { provider: 'feishu', appId: 'cli_a', tenantId: 'org_a', family: 'open_id', value: 'ou_alice_a' };
     const derived = await deriveCloudReleaseFromLocalAuthoring({
       source: { kind: 'employee', profile: { id: 'emp-v4-replacement', name: 'V4 Replacement', responsibility: 'help', instructions: 'help', revision: 2 } },
       tenantId: 'tenant-a',
       projectCode: 'proj-default',
       workspaceDir: '/var/tmp/qa-emp-ws',
       selectedRelativePaths: ['guidelines.md'],
       guidelinesFile: 'guidelines.md',
       defaultModelRoute: caps.capabilities.availableModelRoutes[0],
       defaultModelCredentialRef: 'cred-default',
       inventory: caps.capabilities,
       desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
     });
     const sub = await client.submitPublicationRequest(enrolled.deviceToken, {
       submissionRequestId: 'sub-qa-v4-replacement-1',
       manifest: derived.manifest,
       files: derived.files,
       audienceScope: 'narrow',
     });
     const dec = await client.decidePublicationRequest(enrolled.adminSession.sessionToken, {
       requestId: sub.request.requestId,
       decision: 'approve',
       expectedCandidateRevisionId: sub.request.candidateRevisionId,
       expectedManifestDigest: sub.request.manifestDigest,
       expectedAudienceDigest: sub.request.requestedAudienceDigest,
       expectedAudienceScope: sub.request.audienceScope,
       autoActivate: true,
       enableIngress: false,
     });
     const versions = readdirSync('/var/lib/dsh-im/a/state/deployments/snapshots/versions').sort();
     const currentPtr = readFileSync('/var/lib/dsh-im/a/state/deployments/snapshots/current', 'utf8').trim();
     console.log(JSON.stringify({
       reactivateDenied,
       deviceToken: enrolled.deviceToken,
       sessionToken: enrolled.adminSession.sessionToken,
       replacementRevisionId: sub.request.candidateRevisionId,
       decisionStatus: dec.request.status,
       versions,
       currentPtr,
     }));`,
  )) as {
    readonly reactivateDenied: boolean
    readonly deviceToken: string
    readonly sessionToken: string
    readonly replacementRevisionId: string
    readonly decisionStatus: string
    readonly versions: readonly string[]
    readonly currentPtr: string
  }
  requireCondition(liveV4PostRollbackPub.reactivateDenied, 'Revoked rev-preexisting must be denied reactivation on live v4')
  requireCondition(liveV4PostRollbackPub.decisionStatus === 'activated', `Expected replacement v4 publication activated, got ${JSON.stringify(liveV4PostRollbackPub)}`)
  requireCondition(liveV4PostRollbackPub.currentPtr === 'v3', `Expected rolled-back v4 replacement snapshot v3, got ${liveV4PostRollbackPub.currentPtr}`)
  requireCondition(JSON.stringify(liveV4PostRollbackPub.versions) === '["v1","v2","v3"]', `Expected preserved v1,v2 and new v3, got ${JSON.stringify(liveV4PostRollbackPub.versions)}`)

  // (f2) Accidentally re-running recover-rollback against the old backup AFTER live v4 updates (v3 published)
  //      MUST fail closed (`ROLLBACK_PROJECTION_UNSAFE`) with ZERO mutations so live v4 updates are never clobbered!
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const postV4UpdateShaBefore = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  const retryAfterV4Updates = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', activeV4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    retryAfterV4Updates.code !== 0 && retryAfterV4Updates.stderr.includes('ROLLBACK_PROJECTION_UNSAFE'),
    `Expected ROLLBACK_PROJECTION_UNSAFE when retrying rollback after live v4 publication, got: ${retryAfterV4Updates.stderr}`,
  )
  const postV4UpdateShaAfter = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  requireCondition(postV4UpdateShaBefore === postV4UpdateShaAfter, 'Failed retry after live v4 updates must leave tenant-runtime.sqlite unchanged')
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(4)

  recordCheck('packaged_v4_binary_rollback_and_real_v4_startup', {
    v5CandidateRevId: enrolledV5.v5CandidateRevId,
    activeServiceGuardRefused: true,
    downgradeRefused: true,
    oldV4OpenResult: v4FailClosedParsed,
    incompatibleTargetRefusedNoMutation: true,
    ordering1TargetReleaseDirSwitchedCurrent: true,
    ordering2InPlaceDoubleRunPreservedRevocations: true,
    retryAfterLiveV4UpdatesRefusedNoMutation: true,
    cloudModelProfileOnV4,
    recoveredOwner,
    ingressOwner,
    removedSystemdDropIns: recoveryReceipt.hostRollback?.removedSystemdDropIns,
    restoredInspection,
    liveV4Capabilities: liveV4Ready,
    liveV4PostRollbackPublication: {
      reactivateDenied: liveV4PostRollbackPub.reactivateDenied,
      replacementRevisionId: liveV4PostRollbackPub.replacementRevisionId,
      decisionStatus: liveV4PostRollbackPub.decisionStatus,
      currentPtr: liveV4PostRollbackPub.currentPtr,
      versions: liveV4PostRollbackPub.versions,
    },
  })

  // (g) Re-upgrade from running legacy v4 back to v5 via `--upgrade-existing`, verify carry-forward,
  //     replacement revision preservation, and next snapshot allocation (v4) on re-upgraded v5!
  await unpackReleaseVariant('/var/tmp/unpack-reupg-v5', '-reupgv5')
  const reupgradeRes = await insideExit([
    '/var/tmp/unpack-reupg-v5/release/bin/node',
    '/var/tmp/unpack-reupg-v5/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-reupg-v5/release',
    '--upgrade-existing',
  ])
  requireCondition(reupgradeRes.code === 0, `Re-upgrade from rolled-back v4 to v5 failed: ${reupgradeRes.stderr}`)
  const reupgradeParsed = JSON.parse(reupgradeRes.stdout) as {
    readonly ok: boolean
    readonly sqliteUpgrade: { readonly backupDir: string }
  }
  const cycle2BackupDir = reupgradeParsed.sqliteUpgrade.backupDir
  requireCondition(cycle2BackupDir.startsWith('/var/lib/dsh-im/backups/a/'), `Expected Cycle-2 backupDir, got ${cycle2BackupDir}`)
  const reupgradedReady = await waitForResidentTlsReady(5)
  requireCondition(
    [1, 2, 3].every(v => reupgradedReady.manifestVersions.includes(v)),
    `Re-upgraded resident must advertise manifestVersions including [1,2,3], got ${JSON.stringify(reupgradedReady.manifestVersions)}`,
  )
  const reupgradeNextSub = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync, readdirSync } from 'node:fs';
     import {
       RemoteResidentAdminClient,
       deriveCloudReleaseFromLocalAuthoring,
     } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const client = new RemoteResidentAdminClient({
       endpointUrl: 'https://127.0.0.1:8444',
       caCertPem: ca,
       serverCertSha256: ${JSON.stringify(freshInstall.serverCertSha256)},
     });
     const caps = await client.probeCapabilities();
     const alice = { provider: 'feishu', appId: 'cli_a', tenantId: 'org_a', family: 'open_id', value: 'ou_alice_a' };
     const derived = await deriveCloudReleaseFromLocalAuthoring({
       source: { kind: 'employee', profile: { id: 'emp-v5-after-reup', name: 'V5 After Reup', responsibility: 'next', instructions: 'next', revision: 1 } },
       tenantId: 'tenant-a',
       projectCode: 'proj-default',
       workspaceDir: '/var/tmp/qa-emp-ws',
       selectedRelativePaths: ['guidelines.md'],
       guidelinesFile: 'guidelines.md',
       defaultModelRoute: caps.capabilities.availableModelRoutes[0],
       defaultModelCredentialRef: 'cred-default',
       inventory: caps.capabilities,
       desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
     });
     const sub = await client.submitPublicationRequest(${JSON.stringify(liveV4PostRollbackPub.deviceToken)}, {
       submissionRequestId: 'sub-qa-v5-after-reup-1',
       manifest: derived.manifest,
       files: derived.files,
       audienceScope: 'narrow',
     });
     const versions = readdirSync('/var/lib/dsh-im/a/state/deployments/snapshots/versions').sort();
     console.log(JSON.stringify({ nextV5RevisionId: sub.request.candidateRevisionId, versions }));`,
  )) as { readonly nextV5RevisionId: string; readonly versions: readonly string[] }
  requireCondition(JSON.stringify(reupgradeNextSub.versions) === '["v1","v2","v3","v4"]', `Expected preserved v1..v3 and next allocation v4 on re-upgraded v5, got ${JSON.stringify(reupgradeNextSub.versions)}`)

  const carryForwardVerification = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const authRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_capability_auth_state" WHERE key = ?').get('current').value);
     const disableRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_capability_disables" WHERE key = ?').get('emp-qa:web_search:private').value);
     const revRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-preexisting').value);
     const activeRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_active_state" WHERE key = ?').get('current').value);
     db.close();
     console.log(JSON.stringify({
       authorizationSeq: authRow.authorizationSeq,
       disabledEmployeeId: disableRow.employeeId,
       disabledCapability: disableRow.capability,
       disabledAtSeq: disableRow.disabledAtSeq,
       revHasRevokedAt: typeof revRow.revokedAt === 'string' && revRow.revokedAt.length > 0,
       activeRevisionId: activeRow.activeRevisionId,
     }));`,
  )) as {
    readonly authorizationSeq: number
    readonly disabledEmployeeId: string
    readonly disabledCapability: string
    readonly disabledAtSeq: number
    readonly revHasRevokedAt: boolean
    readonly activeRevisionId: string
  }
  requireCondition(carryForwardVerification.authorizationSeq >= 5, 'Carry-forward authorizationSeq must be >= 5 on re-upgrade')
  requireCondition(carryForwardVerification.disabledEmployeeId === 'emp-qa' && carryForwardVerification.disabledCapability === 'web_search', 'Carry-forward capability disable must survive v4 -> v5 re-upgrade')
  requireCondition(carryForwardVerification.revHasRevokedAt, 'Carry-forward revokedAt must be stamped onto rev-preexisting on re-upgrade')
  requireCondition(carryForwardVerification.activeRevisionId === liveV4PostRollbackPub.replacementRevisionId, `Expected replacement revision ${liveV4PostRollbackPub.replacementRevisionId} to remain active after re-upgrade, got ${carryForwardVerification.activeRevisionId}`)
  recordCheck('reupgrade_v4_to_v5_carry_forward', {
    reupgradedCapabilities: reupgradedReady,
    carryForwardVerification,
    reupgradeNextPublication: reupgradeNextSub,
  })

  // (h) Cycle 2 complete rollback -> immediate in-place retry (with Cycle-1 reservation tombstone in Cycle-2 backup!)
  //     -> live v4 controls + intervening invitation refusal -> Cycle 2 v4 -> v5 re-upgrade!
  const cycle2DisableStatus = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const body = JSON.stringify({
       employeeId: 'emp-qa',
       capability: 'web_fetch',
       audience: 'private',
       expectedAuthorizationSeq: ${carryForwardVerification.authorizationSeq},
       operationId: 'op-qa-c2-stop-fetch',
       reason: 'qa cycle 2 fetch stop',
     });
     const res = await new Promise((resolve, reject) => {
       const req = https.request('https://127.0.0.1:8444/v1/admin/deployments/capabilities/disable', {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: {
           'content-type': 'application/json',
           'content-length': Buffer.byteLength(body),
           authorization: 'Bearer ' + ${JSON.stringify(liveV4PostRollbackPub.sessionToken)},
         },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end(body);
     });
     console.log(JSON.stringify({ status: res.status, authorizationSeq: res.body?.authorizationSeq ?? null }));`,
  )) as { readonly status: number; readonly authorizationSeq: number | null }
  requireCondition(
    cycle2DisableStatus.status === 200 && cycle2DisableStatus.authorizationSeq !== null && cycle2DisableStatus.authorizationSeq >= 6,
    `Expected Cycle-2 web_fetch disable to advance authorizationSeq >= 6, got ${JSON.stringify(cycle2DisableStatus)}`,
  )

  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const c2RollbackRun1 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', cycle2BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--target-release-dir', legacyV4Dir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(c2RollbackRun1.code === 0, `Cycle 2 rollback Run #1 failed: ${c2RollbackRun1.stderr}`)
  const c2Run1Json = JSON.parse(c2RollbackRun1.stdout) as typeof recoveryReceipt

  const c2RollbackRun2 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', cycle2BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(c2RollbackRun2.code === 0, `Cycle 2 in-place retry Run #2 failed: ${c2RollbackRun2.stderr}`)
  const c2Run2Json = JSON.parse(c2RollbackRun2.stdout) as typeof recoveryReceipt
  for (const c2Receipt of [c2Run1Json, c2Run2Json]) {
    requireCondition(c2Receipt.preservedRevocations.highestAuthorizationSeq >= 6, `Cycle 2 rollback must preserve authorizationSeq >= 6, got ${c2Receipt.preservedRevocations.highestAuthorizationSeq}`)
    requireCondition(c2Receipt.preservedRevocations.capabilityDisables.length === 2, `Cycle 2 rollback must preserve both capability disables, got ${JSON.stringify(c2Receipt.preservedRevocations.capabilityDisables)}`)
    requireCondition(JSON.stringify(c2Receipt.preservedRevocations.revokedRevisionIds) === '["rev-preexisting"]', `Cycle 2 rollback must keep exact revokedRevisionIds without manufacturing revocations, got ${JSON.stringify(c2Receipt.preservedRevocations.revokedRevisionIds)}`)
    requireCondition(c2Receipt.reconciliation.newerRevisionIds.includes(reupgradeNextSub.nextV5RevisionId), `Cycle 2 rollback must preserve reconciliation for ${reupgradeNextSub.nextV5RevisionId}`)
    requireCondition(c2Receipt.snapshotReconciliation.nextAllocatedSnapshotVersion === 'v5', `Expected Cycle 2 nextAllocatedSnapshotVersion v5, got ${c2Receipt.snapshotReconciliation.nextAllocatedSnapshotVersion}`)
  }

  // Boot real legacy v4 after Cycle 2 double rollback, create a live v4 org invitation, and prove retry refuses without clobbering it!
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(4)
  const c2V4Invite = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync } from 'node:fs';
     import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const client = new RemoteResidentAdminClient({
       endpointUrl: 'https://127.0.0.1:8444',
       caCertPem: ca,
       serverCertSha256: ${JSON.stringify(freshInstall.serverCertSha256)},
     });
     const inv = await client.createInvitation(${JSON.stringify(liveV4PostRollbackPub.sessionToken)}, {
       intendedMemberId: 'member-qa-c2-v4',
       intendedDisplayName: 'QA C2 V4 Member',
       authorizedProjects: ['proj-default'],
     });
     console.log(JSON.stringify({ inviteId: inv.invitation.inviteId }));`,
  )) as { readonly inviteId: string }

  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const c2ShaBefore = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  const c2InterveningRetry = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', cycle2BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    c2InterveningRetry.code !== 0 && c2InterveningRetry.stderr.includes('ROLLBACK_PROJECTION_UNSAFE'),
    `Expected ROLLBACK_PROJECTION_UNSAFE after live v4 invitation, got: ${c2InterveningRetry.stderr}`,
  )
  const c2ShaAfter = (await inside('sha256sum', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')).split(/\s+/)[0]
  requireCondition(c2ShaBefore === c2ShaAfter, 'Failed Cycle-2 retry after live v4 invitation must leave tenant-runtime.sqlite unchanged')

  // Restart v4 and complete Cycle 2 v4 -> v5 re-upgrade, verifying BOTH disables + rev-preexisting + live v4 invitation survive!
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(4)
  await unpackReleaseVariant('/var/tmp/unpack-reupg2-v5', '-reupg2v5')
  const reupgrade2Res = await insideExit([
    '/var/tmp/unpack-reupg2-v5/release/bin/node',
    '/var/tmp/unpack-reupg2-v5/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-reupg2-v5/release',
    '--upgrade-existing',
  ])
  requireCondition(reupgrade2Res.code === 0, `Cycle 2 re-upgrade from rolled-back v4 to v5 failed: ${reupgrade2Res.stderr}`)
  const reupgrade2Parsed = JSON.parse(reupgrade2Res.stdout) as { readonly sqliteUpgrade: { readonly backupDir: string } }
  const cycle3V4BackupDir = reupgrade2Parsed.sqliteUpgrade.backupDir
  const reupgraded2Ready = await waitForResidentTlsReady(5)
  const cycle2FinalState = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const authRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_capability_auth_state" WHERE key = ?').get('current').value);
     const disables = db.prepare('SELECT key FROM "u_im_cloud_deployment_capability_disables"').all().map(r => r.key).sort();
     const revRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-preexisting').value);
     const activeRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_active_state" WHERE key = ?').get('current').value);
     const invRow = db.prepare('SELECT key FROM "u_im_cloud_deployment_org_invitations" WHERE key = ?').get(${JSON.stringify(c2V4Invite.inviteId)});
     db.close();
     console.log(JSON.stringify({
       authorizationSeq: authRow.authorizationSeq,
       disables,
       revHasRevokedAt: typeof revRow.revokedAt === 'string' && revRow.revokedAt.length > 0,
       activeRevisionId: activeRow.activeRevisionId,
       invitePreserved: invRow !== undefined,
     }));`,
  )) as {
    readonly authorizationSeq: number
    readonly disables: readonly string[]
    readonly revHasRevokedAt: boolean
    readonly activeRevisionId: string
    readonly invitePreserved: boolean
  }
  requireCondition(cycle2FinalState.authorizationSeq >= 6, `Expected Cycle 2 re-upgrade authorizationSeq >= 6, got ${cycle2FinalState.authorizationSeq}`)
  requireCondition(
    JSON.stringify(cycle2FinalState.disables) === '["emp-qa:web_fetch:private","emp-qa:web_search:private"]',
    `Expected both disables after Cycle 2 re-upgrade, got ${JSON.stringify(cycle2FinalState.disables)}`,
  )
  requireCondition(cycle2FinalState.revHasRevokedAt, 'rev-preexisting revokedAt must survive Cycle 2 re-upgrade')
  requireCondition(cycle2FinalState.activeRevisionId === liveV4PostRollbackPub.replacementRevisionId, 'Active replacement revision must survive Cycle 2 re-upgrade')
  requireCondition(cycle2FinalState.invitePreserved, 'Live v4 invitation must survive Cycle 2 failed retry and re-upgrade')

  recordCheck('cycle2_repeated_rollback_and_reupgrade', {
    cycle2BackupDir,
    cycle2DisableStatus,
    cycle2Run1AndRun2Ok: true,
    interveningInviteId: c2V4Invite.inviteId,
    interveningRetryRefusedNoMutation: true,
    reupgraded2Capabilities: reupgraded2Ready,
    cycle2FinalState,
  })

  // (i) Same-schema v5 -> v5 point upgrade, first-run rollback + retry (`--target-schema-version 5`),
  //     and retired Cycle-2 backup refusal on the post-reupgrade v5 store!
  const v5BeforePointDir = await inside('readlink', '-f', '/opt/octopus/current')
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const staleC2BeforeSnap = await snapshotHostRollbackSurface()
  const staleC2Refusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', cycle2BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--target-release-dir', legacyV4Dir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    staleC2Refusal.code !== 0 && staleC2Refusal.stderr.includes('ROLLBACK_PROJECTION_UNSAFE'),
    `Expected ROLLBACK_PROJECTION_UNSAFE when passing retired Cycle-2 backup on Cycle-3 v5, got: ${staleC2Refusal.stderr}`,
  )
  const staleC2AfterSnap = await snapshotHostRollbackSurface()
  requireCondition(
    JSON.stringify(staleC2AfterSnap) === JSON.stringify(staleC2BeforeSnap),
    'Retired Cycle-2 backup refusal must perform zero mutations',
  )
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(5)

  await unpackReleaseVariant('/var/tmp/unpack-v5-point', '-v5p1')
  const v5PointRes = await insideExit([
    '/var/tmp/unpack-v5-point/release/bin/node',
    '/var/tmp/unpack-v5-point/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-v5-point/release',
    '--upgrade-existing',
  ])
  requireCondition(v5PointRes.code === 0, `Same-schema v5 -> v5 point upgrade failed: ${v5PointRes.stderr}`)
  const v5PointParsed = JSON.parse(v5PointRes.stdout) as {
    readonly ok: boolean
    readonly sqliteUpgrade: { readonly backupDir: string; readonly previousSchemaVersion: number; readonly newSchemaVersion: number }
  }
  requireCondition(
    v5PointParsed.sqliteUpgrade.previousSchemaVersion === 5 && v5PointParsed.sqliteUpgrade.newSchemaVersion === 5,
    `Expected v5->v5 point upgrade, got ${JSON.stringify(v5PointParsed.sqliteUpgrade)}`,
  )
  const v5PointBackupDir = v5PointParsed.sqliteUpgrade.backupDir
  await waitForResidentTlsReady(5)

  const v5PointDisable = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const body = JSON.stringify({
       employeeId: 'emp-qa',
       capability: 'web_search',
       audience: 'group',
       expectedAuthorizationSeq: ${cycle2FinalState.authorizationSeq},
       operationId: 'op-qa-v5-point-group-stop',
       reason: 'qa same-schema v5 rollback stop',
     });
     const res = await new Promise((resolve, reject) => {
       const req = https.request('https://127.0.0.1:8444/v1/admin/deployments/capabilities/disable', {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: {
           'content-type': 'application/json',
           'content-length': Buffer.byteLength(body),
           authorization: 'Bearer ' + ${JSON.stringify(liveV4PostRollbackPub.sessionToken)},
         },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end(body);
     });
     console.log(JSON.stringify({ status: res.status, authorizationSeq: res.body?.authorizationSeq ?? null }));`,
  )) as { readonly status: number; readonly authorizationSeq: number | null }
  requireCondition(
    v5PointDisable.status === 200 && v5PointDisable.authorizationSeq !== null && v5PointDisable.authorizationSeq >= 7,
    `Expected v5.1 group web_search disable to advance authorizationSeq >= 7, got ${JSON.stringify(v5PointDisable)}`,
  )

  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const v5RollbackRun1 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', v5PointBackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--target-release-dir', v5BeforePointDir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(v5RollbackRun1.code === 0, `Same-schema v5 rollback Run #1 failed: ${v5RollbackRun1.stderr}`)
  const v5RollbackRun2 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', v5PointBackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(v5RollbackRun2.code === 0, `Same-schema v5 rollback retry Run #2 failed: ${v5RollbackRun2.stderr}`)
  const v5RollbackTargetAfter = await inside('readlink', '-f', '/opt/octopus/current')
  requireCondition(v5RollbackTargetAfter === v5BeforePointDir, `Expected current to switch back to ${v5BeforePointDir}, got ${v5RollbackTargetAfter}`)

  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(5)
  const v5AfterSameRollback = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const authRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_capability_auth_state" WHERE key = ?').get('current').value);
     const disables = db.prepare('SELECT key FROM "u_im_cloud_deployment_capability_disables"').all().map(r => r.key).sort();
     const invRow = db.prepare('SELECT key FROM "u_im_cloud_deployment_org_invitations" WHERE key = ?').get(${JSON.stringify(c2V4Invite.inviteId)});
     db.close();
     console.log(JSON.stringify({
       authorizationSeq: authRow.authorizationSeq,
       disables,
       invitePreserved: invRow !== undefined,
     }));`,
  )) as {
    readonly authorizationSeq: number
    readonly disables: readonly string[]
    readonly invitePreserved: boolean
  }
  requireCondition(v5AfterSameRollback.authorizationSeq >= 7, `Same-schema v5 rollback must preserve authorizationSeq >= 7, got ${v5AfterSameRollback.authorizationSeq}`)
  requireCondition(
    JSON.stringify(v5AfterSameRollback.disables) === '["emp-qa:web_fetch:private","emp-qa:web_search:group","emp-qa:web_search:private"]',
    `Same-schema v5 rollback must preserve all three disables, got ${JSON.stringify(v5AfterSameRollback.disables)}`,
  )
  requireCondition(v5AfterSameRollback.invitePreserved, 'Live v4 invitation must survive same-schema v5 rollback')

  recordCheck('same_schema_v5_rollback_and_retired_backup_refusal', {
    staleCycle2RefusedNoMutation: true,
    v5PointBackupDir,
    v5RollbackRun1AndRun2Ok: true,
    v5AfterSameRollback,
  })

  // (j) Findings 1.1i, 1.1k, 1.1l packaged operator verification:
  //     (1) Same-schema rollback preserved capability_disable_ops idempotency over live HTTPS.
  //     (2) Cross-tenant backup refusal fails closed with zero store/ingress/host mutation.
  //     (3) Manual `octopus-store-recovery backup` records lineage, preserves 0600 tenant ownership,
  //         and supports same-schema v5 rollback + retry after sibling tenant-b ingress mutation!
  const v5IdempReplay = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const body = JSON.stringify({
       employeeId: 'emp-qa',
       capability: 'web_search',
       audience: 'group',
       expectedAuthorizationSeq: ${cycle2FinalState.authorizationSeq},
       operationId: 'op-qa-v5-point-group-stop',
       reason: 'qa same-schema v5 rollback stop',
     });
     const res = await new Promise((resolve, reject) => {
       const req = https.request('https://127.0.0.1:8444/v1/admin/deployments/capabilities/disable', {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: {
           'content-type': 'application/json',
           'content-length': Buffer.byteLength(body),
           authorization: 'Bearer ' + ${JSON.stringify(liveV4PostRollbackPub.sessionToken)},
         },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end(body);
     });
     console.log(JSON.stringify({ status: res.status, idempotentReplay: res.body?.idempotentReplay ?? false }));`,
  )) as { readonly status: number; readonly idempotentReplay: boolean }
  requireCondition(
    v5IdempReplay.status === 200 && v5IdempReplay.idempotentReplay,
    `Expected idempotentReplay=true after same-schema v5 rollback, got ${JSON.stringify(v5IdempReplay)}`,
  )

  // Seed sibling tenant-b store + shared ingress route and create a verified tenant-b backup.
  await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { mkdirSync } from 'node:fs';
     import { DatabaseSync } from 'node:sqlite';
     mkdirSync('/var/lib/dsh-im/b/state', { recursive: true, mode: 0o700 });
     const bdb = new DatabaseSync('/var/lib/dsh-im/b/state/tenant-runtime.sqlite');
     bdb.exec('CREATE TABLE IF NOT EXISTS units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT');
     bdb.prepare('INSERT OR REPLACE INTO units (name, version) VALUES (?, 5)').run('im_cloud_deployment');
     for (const tbl of ['revisions','publication_requests','pinned_deliveries','active_state','generations','feishu_routes','shared_employees','org_devices','org_members','feishu_participants','admin_tokens']) {
       bdb.exec(\`CREATE TABLE IF NOT EXISTS "u_im_cloud_deployment_\${tbl}" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT\`);
     }
     const now = '2026-12-14T12:00:00.000Z';
     bdb.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_revisions" (key, value) VALUES (?, ?)').run('rev-0', JSON.stringify({
       revisionId: 'rev-0', tenantId: 'tenant-b', projectCode: 'proj-b', uploadRequestId: 'seed',
       manifestDigest: '0'.repeat(64), manifest: null, snapshotVersion: null, snapshotPath: null,
       status: 'active', generation: 0, ingressEnabled: true, createdAt: now, activatedAt: now,
       supersededAt: null, createdByTokenId: 'system', lastActivationRequestId: null, lastError: null,
     }));
     bdb.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_active_state" (key, value) VALUES (?, ?)').run('current', JSON.stringify({
       id: 'current', tenantId: 'tenant-b', activeRevisionId: 'rev-0', generation: 0,
       previousRevisionId: null, previousGeneration: null, pendingActivation: null, releasedFeishuApps: {}, updatedAt: now,
     }));
     bdb.close();
     const idb = new DatabaseSync('/var/lib/dsh-im/ingress/state/ingress-routes.sqlite');
     idb.prepare('INSERT OR REPLACE INTO "u_im_ingress_deployment_routes_active_routes" (key, value) VALUES (?, ?)').run('tenant-b', JSON.stringify({
       tenantId: 'tenant-b', activeRevisionId: 'rev-0', activeGeneration: 0, activeIngressEnabled: true, activeGroupRoute: null,
       previousRevisionId: null, previousGeneration: null, previousGroupRoute: null,
       retainedGenerations: { '0': { generation: 0, revisionId: 'rev-0', ingressEnabled: true, groupRoute: null } },
       inFlightDeliveryGenerations: {}, releasedFeishuApps: {}, updatedAt: now,
     }));
     idb.close();`,
  )
  await inside('chown', 'dsh-im-ingress:dsh-im-ingress', '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite')
  // Verify Finding 1.1x: live canonical paths (/var/lib/dsh-im/<slug>/state/tenant-runtime.sqlite)
  // and symlink aliases to them MUST refuse backup, upgrade, and in-place recover-rollback (even with
  // --skip-host-reconcile) when /etc/dsh-im/tenants/<slug>/admin-register.json is absent (ENOENT),
  // without creating root-owned `-wal`/`-shm` sidecars!
  await inside('bash', '-lc', 'ln -sfn /var/lib/dsh-im/b/state /tmp/qa-alias-b-state')
  const tenantBStateBeforeMissingReg = (await inside('ls', '-A', '/var/lib/dsh-im/b/state')).split('\n').filter(Boolean).sort()
  const missingRegBackupRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/var/lib/dsh-im/b/state/tenant-runtime.sqlite',
    '--backup-dir', '/var/lib/dsh-im/backups/b/should-not-exist-missing-reg',
  ])
  const missingRegAliasBackupRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/tmp/qa-alias-b-state/tenant-runtime.sqlite',
    '--backup-dir', '/var/lib/dsh-im/backups/b/should-not-exist-alias-missing-reg',
  ])
  const missingRegAliasUpgradeRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'upgrade',
    '--sqlite', '/tmp/qa-alias-b-state/tenant-runtime.sqlite',
    '--backup-dir', '/var/lib/dsh-im/backups/b/should-not-exist-upg-missing-reg',
  ])
  const missingRegAliasSkipRecRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', '/var/lib/dsh-im/backups/b/should-not-exist-missing-reg',
    '--newer-sqlite', '/tmp/qa-alias-b-state/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-alias-b-state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  const tenantBStateAfterMissingReg = (await inside('ls', '-A', '/var/lib/dsh-im/b/state')).split('\n').filter(Boolean).sort()
  requireCondition(
    missingRegBackupRefusal.code !== 0 && missingRegAliasBackupRefusal.code !== 0
      && missingRegAliasUpgradeRefusal.code !== 0 && missingRegAliasSkipRecRefusal.code !== 0,
    `Missing admin-register.json must refuse backup/upgrade/recover-rollback on live & aliased tenant-b paths, got codes: ${JSON.stringify([
      missingRegBackupRefusal.code,
      missingRegAliasBackupRefusal.code,
      missingRegAliasUpgradeRefusal.code,
      missingRegAliasSkipRecRefusal.code,
    ])}`,
  )
  requireCondition(
    JSON.stringify(tenantBStateAfterMissingReg) === JSON.stringify(tenantBStateBeforeMissingReg),
    `Failed pre-flight on missing admin-register.json must create zero sidecars, before=${JSON.stringify(tenantBStateBeforeMissingReg)} after=${JSON.stringify(tenantBStateAfterMissingReg)}`,
  )
  await inside('rm', '-f', '/tmp/qa-alias-b-state')
  await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { chmodSync, mkdirSync } from 'node:fs';
     import { initAdminRegister } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/admin-register.js';
     mkdirSync('/etc/dsh-im/tenants/b', { recursive: true, mode: 0o750 });
     await initAdminRegister({
       registerPath: '/etc/dsh-im/tenants/b/admin-register.json',
       tenantId: 'tenant-b',
       organizationName: 'Sibling Tenant B QA Org',
       firstAdmin: {
         memberId: 'admin-b',
         displayName: 'Admin B',
         sshPrincipal: 'admin-b@host',
         authorizedProjects: ['proj-b'],
       },
       hostActor: 'root',
     });
     chmodSync('/etc/dsh-im/tenants/b/admin-register.json', 0o640);`,
  )
  const tenantBBkpDir = '/var/lib/dsh-im/backups/b/manual-tenant-b-qa'
  const tenantBBkpRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/var/lib/dsh-im/b/state/tenant-runtime.sqlite',
    '--backup-dir', tenantBBkpDir,
  ])
  requireCondition(tenantBBkpRes.code === 0, `Sibling tenant-b backup failed: ${tenantBBkpRes.stderr}`)

  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const preCrossTenantSnap = await snapshotHostRollbackSurface()
  const crossTenantRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', tenantBBkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    crossTenantRefusal.code !== 0 && crossTenantRefusal.stderr.includes('ROLLBACK_PROJECTION_UNSAFE'),
    `Expected ROLLBACK_PROJECTION_UNSAFE for cross-tenant backup, got: ${crossTenantRefusal.stderr}`,
  )
  const postCrossTenantSnap = await snapshotHostRollbackSurface()
  requireCondition(
    JSON.stringify(postCrossTenantSnap) === JSON.stringify(preCrossTenantSnap),
    'Cross-tenant backup refusal must perform zero mutations to tenant-a store, ingress, or host surface',
  )

  // Manual `octopus-store-recovery backup` on upgraded tenant-a v5 -> rollback Run #1 -> sibling tenant-b ingress mutation -> retry Run #2!
  const manualV5BkpDir = '/var/lib/dsh-im/backups/a/manual-v5-qa'
  const manualV5BkpRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--backup-dir', manualV5BkpDir,
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(manualV5BkpRes.code === 0, `Manual v5 backup failed: ${manualV5BkpRes.stderr}`)
  const manualBkpParsed = JSON.parse(manualV5BkpRes.stdout) as {
    readonly ok: boolean
    readonly manifest: { readonly tenantId?: string; readonly storeInstanceId?: string }
  }
  requireCondition(
    manualBkpParsed.ok && manualBkpParsed.manifest.tenantId === 'tenant-a' && typeof manualBkpParsed.manifest.storeInstanceId === 'string',
    `Expected manual backup manifest with tenantId='tenant-a' and storeInstanceId, got ${manualV5BkpRes.stdout}`,
  )
  const manualBkpOwnerCheck = await inside('stat', '-c', '%U:%G %a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  requireCondition(
    manualBkpOwnerCheck === 'dsh-im-a:dsh-im-a 600',
    `Manual backup must preserve dsh-im-a:dsh-im-a 600 on tenant-runtime.sqlite, got ${manualBkpOwnerCheck}`,
  )

  // (k) Finding 1.1o packaged out-of-place isolation & conflicting-option refusal checks BEFORE in-place rollback:
  //     (1) Conflicting out-of-place host options (omitting `--skip-host-reconcile`, passing
  //         `--target-release-dir`, passing live `--ingress-sqlite`, or writing into live tenant
  //         state directory) refuse fail-closed (`INVALID_ARGUMENT`) with zero mutation.
  //     (2) Out-of-place staging with `--skip-host-reconcile` writes ONLY isolated output & ledger
  //         while leaving live tenant SQLite, shared ingress DB, live snapshots/current, profiles,
  //         drop-ins, and `/opt/octopus/current` 100% byte-identical so the subsequent real
  //         in-place rollback proceeds without side effects.
  const snapshotExtendedHostSurface = async () => JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { createHash } from 'node:crypto';
     import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
     const h = p => existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : null;
     console.log(JSON.stringify({
       currentTarget: realpathSync('/opt/octopus/current'),
       sqliteSha: h('/var/lib/dsh-im/a/state/tenant-runtime.sqlite'),
       ingressSha: h('/var/lib/dsh-im/ingress/state/ingress-routes.sqlite'),
       patchSha: h('/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml'),
       dropInExists: existsSync('/etc/systemd/system/dsh-im-a-resident.service.d/85-octopus-web-search.conf'),
       ledgerSha: h('/var/lib/dsh-im/a/state/revocations-carryforward.json'),
       snapshotCurrentSha: h('/var/lib/dsh-im/a/state/deployments/snapshots/current'),
       liveStateEntries: readdirSync('/var/lib/dsh-im/a/state').sort(),
     }));`,
  )) as Record<string, unknown>

  const preOopSurface = await snapshotExtendedHostSurface()
  const oopNoSkipRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-refuse/staged.sqlite',
    '--target-schema-version', '5',
  ])
  requireCondition(
    oopNoSkipRefusal.code !== 0 && oopNoSkipRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place without --skip-host-reconcile must refuse with INVALID_ARGUMENT, got: ${oopNoSkipRefusal.stderr}`,
  )
  const oopWithTargetReleaseRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-refuse/staged.sqlite',
    '--target-schema-version', '5',
    '--target-release-dir', v5BeforePointDir,
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopWithTargetReleaseRefusal.code !== 0 && oopWithTargetReleaseRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place with --target-release-dir must refuse with INVALID_ARGUMENT, got: ${oopWithTargetReleaseRefusal.stderr}`,
  )
  const oopLiveIngressRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-refuse/staged.sqlite',
    '--target-schema-version', '5',
    '--ingress-sqlite', '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopLiveIngressRefusal.code !== 0 && oopLiveIngressRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place with live ingress store must refuse with INVALID_ARGUMENT, got: ${oopLiveIngressRefusal.stderr}`,
  )
  const oopSameLiveDirRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/staged-out.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopSameLiveDirRefusal.code !== 0 && oopSameLiveDirRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place inside live tenant state dir must refuse with INVALID_ARGUMENT, got: ${oopSameLiveDirRefusal.stderr}`,
  )

  // Finding 1.1r packaged offline/live isolation vectors:
  // offline source -> live `/var/lib/dsh-im/...` (staged or live filename, with or without `--skip-host-reconcile`),
  // offline same-dir sibling, live `--publish-root` (same or sibling slug), backup-dir output, and symlink alias!
  await inside('bash', '-lc', 'mkdir -p /tmp/qa-oop-offline-src && cp /var/lib/dsh-im/a/state/tenant-runtime.sqlite /tmp/qa-oop-offline-src/tenant-runtime.sqlite && ln -sfn /var/lib/dsh-im/a/state /tmp/qa-oop-alias')
  const oopOfflineToLiveStagedNoSkip = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/staged-from-offline.sqlite',
    '--target-schema-version', '5',
  ])
  requireCondition(
    oopOfflineToLiveStagedNoSkip.code !== 0 && oopOfflineToLiveStagedNoSkip.stderr.includes('INVALID_ARGUMENT'),
    `Offline-to-live staged output without --skip-host-reconcile must refuse with INVALID_ARGUMENT, got: ${oopOfflineToLiveStagedNoSkip.stderr}`,
  )
  const oopOfflineToLiveStagedWithSkip = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/staged-from-offline.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopOfflineToLiveStagedWithSkip.code !== 0 && oopOfflineToLiveStagedWithSkip.stderr.includes('INVALID_ARGUMENT'),
    `Offline-to-live staged output with --skip-host-reconcile must refuse with INVALID_ARGUMENT, got: ${oopOfflineToLiveStagedWithSkip.stderr}`,
  )
  const oopOfflineToLiveSqliteRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopOfflineToLiveSqliteRefusal.code !== 0 && oopOfflineToLiveSqliteRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Offline-to-live tenant-runtime.sqlite must refuse with INVALID_ARGUMENT, got: ${oopOfflineToLiveSqliteRefusal.stderr}`,
  )
  const oopOfflineSameDirRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-offline-src/staged-sibling.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopOfflineSameDirRefusal.code !== 0 && oopOfflineSameDirRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Offline same-directory sibling must refuse with INVALID_ARGUMENT, got: ${oopOfflineSameDirRefusal.stderr}`,
  )
  const oopLivePublishRootRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-refuse/staged.sqlite',
    '--publish-root', '/var/lib/dsh-im/a/state/deployments/snapshots',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopLivePublishRootRefusal.code !== 0 && oopLivePublishRootRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place with live publish root must refuse with INVALID_ARGUMENT, got: ${oopLivePublishRootRefusal.stderr}`,
  )
  const oopBackupDirOutputRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', `${manualV5BkpDir}/staged-in-backup.sqlite`,
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopBackupDirOutputRefusal.code !== 0 && oopBackupDirOutputRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Output inside --backup-dir must refuse with INVALID_ARGUMENT, got: ${oopBackupDirOutputRefusal.stderr}`,
  )
  const oopSymlinkAliasRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-alias/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopSymlinkAliasRefusal.code !== 0 && oopSymlinkAliasRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Ambiguous in-place symlink alias must refuse with INVALID_ARGUMENT, got: ${oopSymlinkAliasRefusal.stderr}`,
  )

  // Finding 1.1u packaged canonical symlink & alias isolation checks:
  // (1) Omitted --publish-root with <outputDir>/deployments symlink -> live /var/lib/dsh-im/a/state/deployments
  // (2) Isolated --ingress-sqlite with <outputDir>/ingress-pre-rollback symlink -> live /var/lib/dsh-im/a/state
  // (3) Broken symlink at <outputDir>/deployments
  // (4) `backup` and `upgrade` via symlink alias `/tmp/qa-oop-alias/tenant-runtime.sqlite` enforce
  //     `/etc/dsh-im/tenants/a/admin-register.json` trust checks identically to literal live paths!
  await inside(
    'bash', '-lc',
    'mkdir -p /tmp/qa-oop-sym-live /tmp/qa-oop-sym-ing /tmp/qa-oop-broken && '
    + 'ln -sfn /var/lib/dsh-im/a/state/deployments /tmp/qa-oop-sym-live/deployments && '
    + 'cp /var/lib/dsh-im/ingress/state/ingress-routes.sqlite /tmp/qa-oop-sym-ing/ingress-copy.sqlite && '
    + 'ln -sfn /var/lib/dsh-im/a/state /tmp/qa-oop-sym-ing/ingress-pre-rollback && '
    + 'ln -sfn /nonexistent/qa-broken-target /tmp/qa-oop-broken/deployments',
  )
  const oopSymDeploymentsRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-sym-live/staged.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopSymDeploymentsRefusal.code !== 0 && oopSymDeploymentsRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place inferred deployments symlink to live state must refuse with INVALID_ARGUMENT, got: ${oopSymDeploymentsRefusal.stderr}`,
  )
  const oopSymIngPreRollbackRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-sym-ing/staged.sqlite',
    '--ingress-sqlite', '/tmp/qa-oop-sym-ing/ingress-copy.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopSymIngPreRollbackRefusal.code !== 0 && oopSymIngPreRollbackRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place ingress-pre-rollback symlink to live state must refuse with INVALID_ARGUMENT, got: ${oopSymIngPreRollbackRefusal.stderr}`,
  )
  const oopBrokenSymlinkRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-broken/staged.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(
    oopBrokenSymlinkRefusal.code !== 0 && oopBrokenSymlinkRefusal.stderr.includes('INVALID_ARGUMENT'),
    `Out-of-place broken deployments symlink must refuse with INVALID_ARGUMENT, got: ${oopBrokenSymlinkRefusal.stderr}`,
  )
  await inside('chmod', '0666', '/etc/dsh-im/tenants/a/admin-register.json')
  const aliasBackupUntrustedRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/tmp/qa-oop-alias/tenant-runtime.sqlite',
    '--backup-dir', '/tmp/qa-bkp-alias-untrusted',
  ])
  const aliasUpgradeUntrustedRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'upgrade',
    '--sqlite', '/tmp/qa-oop-alias/tenant-runtime.sqlite',
    '--backup-dir', '/tmp/qa-upg-alias-untrusted',
  ])
  await inside('chmod', '0640', '/etc/dsh-im/tenants/a/admin-register.json')
  requireCondition(
    aliasBackupUntrustedRefusal.code !== 0 && aliasBackupUntrustedRefusal.stderr.includes('UNSAFE_PATH'),
    `backup via live symlink alias must enforce trusted admin-register check (UNSAFE_PATH), got: ${aliasBackupUntrustedRefusal.stderr}`,
  )
  requireCondition(
    aliasUpgradeUntrustedRefusal.code !== 0 && aliasUpgradeUntrustedRefusal.stderr.includes('UNSAFE_PATH'),
    `upgrade via live symlink alias must enforce trusted admin-register check (UNSAFE_PATH), got: ${aliasUpgradeUntrustedRefusal.stderr}`,
  )

  // Finding 1.1x: out-of-place subdirectory inside source store directory (`<sourceDir>/sub-oop/staged.sqlite`),
  // zero root-owned `-wal`/`-shm` sidecars on failed pre-flight against live WAL store, and strictly
  // read-only (0500/0400) source & backupDir out-of-place inspection!
  const offSrcBeforeSubOop = (await inside('ls', '-A', '/tmp/qa-oop-offline-src')).split('\n').filter(Boolean).sort()
  const oopSubdirInSourceRefusal = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-offline-src/sub-oop/staged.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  const offSrcAfterSubOop = (await inside('ls', '-A', '/tmp/qa-oop-offline-src')).split('\n').filter(Boolean).sort()
  requireCondition(
    oopSubdirInSourceRefusal.code !== 0 && oopSubdirInSourceRefusal.stderr.includes('INVALID_ARGUMENT')
      && JSON.stringify(offSrcAfterSubOop) === JSON.stringify(offSrcBeforeSubOop),
    `Out-of-place output inside source store subtree must refuse without mutating source dir, code=${oopSubdirInSourceRefusal.code} stderr=${oopSubdirInSourceRefusal.stderr}`,
  )

  const liveSidecarsBeforeFail = (await inside('ls', '-A', '/var/lib/dsh-im/a/state')).split('\n').filter(n => n.startsWith('tenant-runtime.sqlite')).sort()
  const failedBackupTenantMismatch = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--backup-dir', '/var/lib/dsh-im/backups/a/should-not-exist-mismatch',
    '--expected-tenant-id', 'tenant-wrong-qa',
  ])
  const liveSidecarsAfterFail = (await inside('ls', '-A', '/var/lib/dsh-im/a/state')).split('\n').filter(n => n.startsWith('tenant-runtime.sqlite')).sort()
  requireCondition(
    failedBackupTenantMismatch.code !== 0 && JSON.stringify(liveSidecarsAfterFail) === JSON.stringify(liveSidecarsBeforeFail),
    `Failed live backup pre-flight must refuse and create zero -wal/-shm sidecars, before=${JSON.stringify(liveSidecarsBeforeFail)} after=${JSON.stringify(liveSidecarsAfterFail)}`,
  )

  await inside('bash', '-lc', `rm -rf /tmp/qa-ro-bkp /tmp/qa-ro-out && cp -a ${manualV5BkpDir} /tmp/qa-ro-bkp && chmod 0400 /tmp/qa-ro-bkp/store-backup.sqlite /tmp/qa-ro-bkp/backup-manifest.json && chmod 0500 /tmp/qa-ro-bkp`)
  const roOopRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', '/tmp/qa-ro-bkp',
    '--newer-sqlite', '/tmp/qa-oop-offline-src/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-ro-out/staged.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  await inside('bash', '-lc', 'chmod -R 0700 /tmp/qa-ro-bkp && rm -rf /tmp/qa-ro-bkp /tmp/qa-ro-out')
  requireCondition(roOopRes.code === 0, `Out-of-place recovery from 0400/0500 read-only backup must succeed: ${roOopRes.stderr}`)

  // Permitted isolated out-of-place control WITH isolated ingress copy: stages ingress-pre-rollback
  // under /tmp/qa-oop-ok/ and leaves manualV5BkpDir plus all live host surfaces byte-identical!
  await inside('bash', '-lc', 'mkdir -p /tmp/qa-oop-ok && cp /var/lib/dsh-im/ingress/state/ingress-routes.sqlite /tmp/qa-oop-ok/ingress-copy.sqlite')
  const oopIsolatedOk = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/tmp/qa-oop-ok/staged.sqlite',
    '--ingress-sqlite', '/tmp/qa-oop-ok/ingress-copy.sqlite',
    '--target-schema-version', '5',
    '--skip-host-reconcile',
  ])
  requireCondition(oopIsolatedOk.code === 0, `Isolated out-of-place staging failed: ${oopIsolatedOk.stderr}`)
  const oopOutputsPresent = await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { existsSync } from 'node:fs';
     console.log(JSON.stringify({
       stagedSqlite: existsSync('/tmp/qa-oop-ok/staged.sqlite'),
       stagedLedger: existsSync('/tmp/qa-oop-ok/revocations-carryforward.json'),
       isolatedIngressBackup: existsSync('/tmp/qa-oop-ok/ingress-pre-rollback/backup-manifest.json'),
       backupDirUntouched: !existsSync(${JSON.stringify(manualV5BkpDir)} + '/ingress-pre-rollback'),
     }));`,
  )
  requireCondition(
    oopOutputsPresent === '{"stagedSqlite":true,"stagedLedger":true,"isolatedIngressBackup":true,"backupDirUntouched":true}',
    `Expected isolated out-of-place outputs without mutating backupDir, got ${oopOutputsPresent}`,
  )
  const postOopSurface = await snapshotExtendedHostSurface()
  requireCondition(
    JSON.stringify(postOopSurface) === JSON.stringify(preOopSurface),
    `Out-of-place staging and refusals must leave all live host files byte-identical: before=${JSON.stringify(preOopSurface)} after=${JSON.stringify(postOopSurface)}`,
  )

  // (k2) Finding 1.1aa: offline in-place recovery targeting live host `--ingress-sqlite` or
  //      sibling live `--publish-root` (even with `--skip-host-reconcile` and missing
  //      admin-register.json), installed in-place targeting sibling `--publish-root`, and
  //      offline `backup` targeting `/var/lib/dsh-im/backups/...` MUST all fail closed with
  //      zero mutation to live ingress or sibling snapshot pointers.
  await inside(
    'bash', '-lc',
    'mkdir -p /var/tmp/qa-11aa-off /var/lib/dsh-im/b/state/deployments/snapshots/versions/v9 '
    + '&& cp /var/lib/dsh-im/a/state/tenant-runtime.sqlite /var/tmp/qa-11aa-off/tenant.sqlite '
    + '&& printf "v9\\n" > /var/lib/dsh-im/b/state/deployments/snapshots/current',
  )
  await inside('mv', '/etc/dsh-im/tenants/a/admin-register.json', '/tmp/qa-11aa-reg-bak.json')
  try {
    const offInPlaceLiveTargets = await insideExit([
      '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
      '--backup-dir', manualV5BkpDir,
      '--newer-sqlite', '/var/tmp/qa-11aa-off/tenant.sqlite',
      '--output-sqlite', '/var/tmp/qa-11aa-off/tenant.sqlite',
      '--ingress-sqlite', '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite',
      '--publish-root', '/var/lib/dsh-im/b/state/deployments/snapshots',
      '--target-schema-version', '5',
      '--skip-host-reconcile',
    ])
    requireCondition(
      offInPlaceLiveTargets.code !== 0,
      'Offline in-place recovery targeting live ingress and live publish-root without admin-register must fail closed',
    )
    const offBackupIntoLiveBackups = await insideExit([
      '/opt/octopus/bin/octopus-store-recovery', 'backup',
      '--sqlite', '/var/tmp/qa-11aa-off/tenant.sqlite',
      '--backup-dir', '/var/lib/dsh-im/backups/offline-should-not-exist',
    ])
    requireCondition(
      offBackupIntoLiveBackups.code !== 0,
      'Offline backup targeting /var/lib/dsh-im/backups must fail closed',
    )
  } finally {
    await inside('mv', '/tmp/qa-11aa-reg-bak.json', '/etc/dsh-im/tenants/a/admin-register.json')
  }
  const liveInPlaceSiblingPub = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--publish-root', '/var/lib/dsh-im/b/state/deployments/snapshots',
    '--target-schema-version', '5',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    liveInPlaceSiblingPub.code !== 0,
    'Installed tenant-a in-place recovery targeting sibling tenant-b --publish-root must fail closed',
  )
  const siblingCurrentAfter11aa = (await inside('cat', '/var/lib/dsh-im/b/state/deployments/snapshots/current')).trim()
  requireCondition(
    siblingCurrentAfter11aa === 'v9',
    `Sibling tenant-b snapshot current pointer must stay untouched ('v9'), got '${siblingCurrentAfter11aa}'`,
  )
  const post11aaSurface = await snapshotExtendedHostSurface()
  requireCondition(
    JSON.stringify(post11aaSurface) === JSON.stringify(preOopSurface),
    '1.1aa offline/cross-tenant refusals must leave live host surface byte-identical',
  )
  await inside(
    'rm', '-rf',
    '/var/tmp/qa-11aa-off', '/var/lib/dsh-im/b/state/deployments',
    '/tmp/qa-oop-refuse', '/tmp/qa-oop-ok', '/tmp/qa-oop-offline-src', '/tmp/qa-oop-alias',
    '/tmp/qa-oop-sym-live', '/tmp/qa-oop-sym-ing', '/tmp/qa-oop-broken',
    '/tmp/qa-bkp-alias-untrusted', '/tmp/qa-upg-alias-untrusted',
  )

  const manualRbRun1 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(manualRbRun1.code === 0, `Rollback from manual v5 backup Run #1 failed: ${manualRbRun1.stderr}`)

  // Mutate sibling tenant-b ONLY in shared ingress-routes.sqlite; tenant-a retry MUST succeed and leave tenant-b untouched!
  await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const idb = new DatabaseSync('/var/lib/dsh-im/ingress/state/ingress-routes.sqlite');
     const row = JSON.parse(idb.prepare('SELECT value FROM "u_im_ingress_deployment_routes_active_routes" WHERE key = ?').get('tenant-b').value);
     row.inFlightDeliveryGenerations = { 'deliv-sibling-b-qa': 0 };
     idb.prepare('UPDATE "u_im_ingress_deployment_routes_active_routes" SET value = ? WHERE key = ?').run(JSON.stringify(row), 'tenant-b');
     idb.close();`,
  )
  await inside('chown', 'dsh-im-ingress:dsh-im-ingress', '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite')
  const manualRbRun2AfterSibling = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', manualV5BkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(
    manualRbRun2AfterSibling.code === 0,
    `Tenant-a rollback retry after sibling tenant-b ingress mutation failed: ${manualRbRun2AfterSibling.stderr}`,
  )
  const siblingAfterRetry = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const idb = new DatabaseSync('/var/lib/dsh-im/ingress/state/ingress-routes.sqlite', { readOnly: true });
     const row = JSON.parse(idb.prepare('SELECT value FROM "u_im_ingress_deployment_routes_active_routes" WHERE key = ?').get('tenant-b').value);
     idb.close();
     console.log(JSON.stringify({ inFlight: row.inFlightDeliveryGenerations }));`,
  )) as { readonly inFlight: Record<string, number> }
  requireCondition(
    siblingAfterRetry.inFlight['deliv-sibling-b-qa'] === 0,
    `Sibling tenant-b ingress mutation must survive tenant-a retry untouched, got ${JSON.stringify(siblingAfterRetry)}`,
  )
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(5)

  // (l) Finding 1.1s packaged durable immutable shared-employee withdrawal identity over live HTTPS:
  //     enable direct publishing, take a verified v5 backup, publish a post-backup shared employee
  //     -> withdraw -> replace with clean v2, roll back same-schema v5 -> verify exact withdrawn
  //     replay returns HTTP 409 CAS_CONFLICT immediately on rolled-back v5 AND after 5 -> 5
  //     re-upgrade while a genuinely new clean replacement succeeds!
  const enableDirectPublishRes = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const body = JSON.stringify({ enabled: true });
     const res = await new Promise((resolve, reject) => {
       const req = https.request('https://127.0.0.1:8444/v1/org/employees/policy', {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: {
           'content-type': 'application/json',
           'content-length': Buffer.byteLength(body),
           authorization: 'Bearer ' + ${JSON.stringify(liveV4PostRollbackPub.sessionToken)},
         },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end(body);
     });
     console.log(JSON.stringify(res));`,
  )) as { readonly status: number }
  requireCondition(enableDirectPublishRes.status === 200, `Enabling direct publishing failed: ${JSON.stringify(enableDirectPublishRes)}`)
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const withdrawBkpDir = '/var/lib/dsh-im/backups/a/manual-v5-withdraw-11s'
  const withdrawBkpRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'backup',
    '--sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--backup-dir', withdrawBkpDir,
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(withdrawBkpRes.code === 0, `Pre-withdrawal v5 manual backup failed: ${withdrawBkpRes.stderr}`)
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(5)

  const withdrawSeed = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
     import {
       RemoteResidentAdminClient,
       deriveCloudReleaseFromLocalAuthoring,
     } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const client = new RemoteResidentAdminClient({
       endpointUrl: 'https://127.0.0.1:8444',
       caCertPem: ca,
       serverCertSha256: ${JSON.stringify(freshInstall.serverCertSha256)},
     });
     const postJson = (path, token, payload) => new Promise((resolve, reject) => {
       const body = JSON.stringify(payload);
       const req = https.request('https://127.0.0.1:8444' + path, {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: 'Bearer ' + token },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end(body);
     });
     const caps = await client.probeCapabilities();
     mkdirSync('/var/tmp/qa-11s-ws', { recursive: true });
     const alice = { provider: 'feishu', appId: 'cli_a', tenantId: 'org_a', family: 'open_id', value: 'ou_alice_a' };
     const mk = async (id, name, rev, text) => {
       writeFileSync('/var/tmp/qa-11s-ws/guidelines.md', '# ' + name + '\\n' + text + '\\n');
       const d = await deriveCloudReleaseFromLocalAuthoring({
         source: { kind: 'employee', profile: { id, name, responsibility: text, instructions: text, revision: rev } },
         tenantId: 'tenant-a', projectCode: 'proj-default', workspaceDir: '/var/tmp/qa-11s-ws',
         selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
         defaultModelRoute: caps.capabilities.availableModelRoutes[0], defaultModelCredentialRef: 'cred-default',
         inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
       });
       return {
         manifest: d.manifest,
         files: Array.from(d.files.entries(), ([relativePath, content]) => ({ relativePath, contentBase64: Buffer.from(content).toString('base64') })),
       };
     };
     const badV1 = await mk('emp-qa-11s', 'QA 11s Bad v1', 1, 'withdrawn bad payload');
     const goodV2 = await mk('emp-qa-11s', 'QA 11s Clean v2', 2, 'clean v2 payload');
     const freshV3 = await mk('emp-qa-11s', 'QA 11s Fresh v3', 3, 'genuinely new v3 payload');
     const pBad = await postJson('/v1/org/employees/publish', ${JSON.stringify(liveV4PostRollbackPub.deviceToken)}, badV1);
     const uBad = await postJson('/v1/org/employees/unpublish', ${JSON.stringify(liveV4PostRollbackPub.sessionToken)}, {
       employeeId: pBad.body.employee.employeeId, revisionId: pBad.body.employee.revisionId,
     });
     const pGood = await postJson('/v1/org/employees/publish', ${JSON.stringify(liveV4PostRollbackPub.deviceToken)}, goodV2);
     console.log(JSON.stringify({
       pBadStatus: pBad.status, uBadStatus: uBad.status, pGoodStatus: pGood.status,
       employeeId: pBad.body.employee.employeeId, badRevId: pBad.body.employee.revisionId, badV1, freshV3,
     }));`,
  )) as {
    readonly pBadStatus: number
    readonly uBadStatus: number
    readonly pGoodStatus: number
    readonly employeeId: string
    readonly badRevId: string
    readonly badV1: unknown
    readonly freshV3: unknown
  }
  requireCondition(
    withdrawSeed.pBadStatus === 200 && withdrawSeed.uBadStatus === 200 && withdrawSeed.pGoodStatus === 200,
    `Failed to seed post-backup publish->withdraw->replace sequence: ${JSON.stringify({ pBad: withdrawSeed.pBadStatus, uBad: withdrawSeed.uBadStatus, pGood: withdrawSeed.pGoodStatus })}`,
  )

  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const withdrawRbRes = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', withdrawBkpDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '5',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(withdrawRbRes.code === 0, `Same-schema v5 withdrawal rollback failed: ${withdrawRbRes.stderr}`)
  // Finding 1.1ab: simulate legacy unscoped `5 -> 5` state (withdrawnSharedEmployees dropped,
  // `withdrawn_shared_publications` row deleted, tombstone stripped to `reserved-before-binary-rollback:<revId>`,
  // and `restoredStateSha256` cleared) and verify Retry #1 backfills durable v5 state and Retry #2 matches cleanly!
  await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync, writeFileSync } from 'node:fs';
     import { DatabaseSync } from 'node:sqlite';
     const lp = '/var/lib/dsh-im/a/state/revocations-carryforward.json';
     const ledger = JSON.parse(readFileSync(lp, 'utf8'));
     ledger.preservedRevocations.withdrawnSharedEmployees = (ledger.preservedRevocations.withdrawnSharedEmployees ?? [])
       .filter(r => r.employeeId !== ${JSON.stringify(withdrawSeed.employeeId)});
     delete ledger.restoredStateSha256;
     writeFileSync(lp, JSON.stringify(ledger, null, 2));
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
     db.prepare('DELETE FROM "u_im_cloud_deployment_withdrawn_shared_publications" WHERE key = ?').run(${JSON.stringify(withdrawSeed.employeeId)});
     const revRow = db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(${JSON.stringify(withdrawSeed.badRevId)});
     if (revRow) {
       const parsed = JSON.parse(revRow.value);
       parsed.uploadRequestId = 'reserved-before-binary-rollback:' + ${JSON.stringify(withdrawSeed.badRevId)};
       db.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?').run(JSON.stringify(parsed), ${JSON.stringify(withdrawSeed.badRevId)});
     }
     db.close();`,
  )
  await inside('chown', '-R', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/state')
  await inside('chmod', '0600', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite', '/var/lib/dsh-im/a/state/revocations-carryforward.json')
  for (const retryNum of [1, 2]) {
    const withdrawRetry = await insideExit([
      '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
      '--backup-dir', withdrawBkpDir,
      '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
      '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
      '--target-schema-version', '5',
      '--owner', 'dsh-im-a:dsh-im-a',
      '--require-stopped-unit', 'dsh-im-a-resident.service',
    ])
    requireCondition(withdrawRetry.code === 0, `Same-schema 5->5 legacy unscoped retry #${retryNum} failed: ${withdrawRetry.stderr}`)
  }
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(5)

  const checkReplayHttps = async () => JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const postJson = (path, token, payload) => new Promise((resolve, reject) => {
       const body = JSON.stringify(payload);
       const req = https.request('https://127.0.0.1:8444' + path, {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: 'Bearer ' + token },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end(body);
     });
     const replayBad = await postJson('/v1/org/employees/publish', ${JSON.stringify(liveV4PostRollbackPub.deviceToken)}, ${JSON.stringify(withdrawSeed.badV1)});
     const listAfterBad = await postJson('/v1/org/employees/list', ${JSON.stringify(liveV4PostRollbackPub.deviceToken)}, {});
     console.log(JSON.stringify({
       replayStatus: replayBad.status,
       replayCode: replayBad.body?.code ?? null,
       listedIds: (listAfterBad.body?.employees ?? []).map(e => e.employeeId),
     }));`,
  )) as { readonly replayStatus: number; readonly replayCode: string | null; readonly listedIds: readonly string[] }

  const replayOnRolledBackV5 = await checkReplayHttps()
  requireCondition(
    replayOnRolledBackV5.replayStatus === 409 && replayOnRolledBackV5.replayCode === 'CAS_CONFLICT'
      && !replayOnRolledBackV5.listedIds.includes(withdrawSeed.employeeId),
    `Withdrawn post-backup manifest must be rejected on rolled-back v5 with 409 CAS_CONFLICT, got ${JSON.stringify(replayOnRolledBackV5)}`,
  )

  // Re-upgrade same-schema 5 -> 5 and confirm exact withdrawn manifest is STILL blocked while fresh v3 succeeds!
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const reup55BkpDir = '/var/lib/dsh-im/backups/a/upgrade-v5-reup-11s'
  const reup55Res = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'upgrade',
    '--sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--backup-dir', reup55BkpDir,
    '--target-schema-version', '5',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(reup55Res.code === 0, `Same-schema 5->5 re-upgrade after withdrawal rollback failed: ${reup55Res.stderr}`)
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(5)

  const replayAfterReup = await checkReplayHttps()
  requireCondition(
    replayAfterReup.replayStatus === 409 && replayAfterReup.replayCode === 'CAS_CONFLICT'
      && !replayAfterReup.listedIds.includes(withdrawSeed.employeeId),
    `Withdrawn post-backup manifest must remain rejected after 5->5 re-upgrade, got ${JSON.stringify(replayAfterReup)}`,
  )
  const freshAfterReup = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
     const postJson = (path, token, payload) => new Promise((resolve, reject) => {
       const body = JSON.stringify(payload);
       const req = https.request('https://127.0.0.1:8444' + path, {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: 'Bearer ' + token },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
       });
       req.on('error', reject);
       req.end(body);
     });
     const pubFresh = await postJson('/v1/org/employees/publish', ${JSON.stringify(liveV4PostRollbackPub.deviceToken)}, ${JSON.stringify(withdrawSeed.freshV3)});
     const listAfterFresh = await postJson('/v1/org/employees/list', ${JSON.stringify(liveV4PostRollbackPub.deviceToken)}, {});
     console.log(JSON.stringify({
       freshStatus: pubFresh.status,
       listedIds: (listAfterFresh.body?.employees ?? []).map(e => e.employeeId),
     }));`,
  )) as { readonly freshStatus: number; readonly listedIds: readonly string[] }
  requireCondition(
    freshAfterReup.freshStatus === 200 && freshAfterReup.listedIds.includes(withdrawSeed.employeeId),
    `Genuinely new clean replacement must publish after 5->5 re-upgrade, got ${JSON.stringify(freshAfterReup)}`,
  )

  // (m) Findings 1.1v + 1.1w packaged cross-schema systemd qualification:
  //     (1) Settle rev-0 confirmed (`sent`) and lost (`unknown`) deliveries plus an unsettled
  //         ordinary rev-0 allow control over live v5 IPC (`/run/dsh-im/a/rpc.sock`).
  //     (2) Roll back v5 -> packaged legacy v4 (`cycle3V4BackupDir`), downgrade one withdrawn
  //         shared-employee entry in `revocations-carryforward.json` to legacy digest-omitted
  //         format + legacy tombstone `uploadRequestId`, start ACTUAL packaged legacy v4, and
  //         verify live v4 IPC returns `deny` / `uncertain` / `allow`.
  //     (3) Re-upgrade v4 -> v5 via `--upgrade-existing` and verify legacy digest-omitted
  //         withdrawal replay returns `409 CAS_CONFLICT` AND rev-0 decisions stay `deny`/`uncertain`/`allow`
  //         with the synthetic `rev-settled-v4-guard` unwrapped cleanly!
  const rev0SeedKeys = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { encodeIngressDeliveryKey } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const mk = (eventId) => encodeIngressDeliveryKey({
       provider: 'feishu', appId: 'cli_a', tenantId: 'org_a', chatId: 'oc_dm_a',
       senderId: 'ou_alice_a', eventId, senderFamily: 'open_id', chatType: 'p2p',
     });
     console.log(JSON.stringify({
       kSent: mk('ev_qa_11w_sent'),
       kLost: mk('ev_qa_11w_lost'),
       kAllow: mk('ev_qa_11w_allow'),
       kTwoChanActive: mk('ev_qa_11z_twochan_active'),
       kTwoChanDemoted: mk('ev_qa_11z_twochan_demoted'),
     }));`,
  )) as {
    readonly kSent: string
    readonly kLost: string
    readonly kAllow: string
    readonly kTwoChanActive: string
    readonly kTwoChanDemoted: string
  }

  const rev0SeedOnV5 = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { TenantIpcClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const ipc = new TenantIpcClient({ socketPath: '/run/dsh-im/a/rpc.sock', ingressId: 'qa-ingress', targetTenantId: 'tenant-a', trustedUid: 0 });
     await ipc.connect();
     for (const [k, rid] of [[${JSON.stringify(rev0SeedKeys.kSent)}, 'req-11w-s'], [${JSON.stringify(rev0SeedKeys.kLost)}, 'req-11w-l'], [${JSON.stringify(rev0SeedKeys.kAllow)}, 'req-11w-a']]) {
       try {
         await ipc.submitDelivery({ deliveryKey: k, requestId: rid, operatorId: 'operator-feishu-a', prompt: 'qa 11w', sessionId: null, clientTimeZone: 'UTC' });
       } catch {
         // Active published revision may reject rev-0 admission; seed direct rev-0 pins below if needed.
       }
     }
     await ipc.close();
     console.log(JSON.stringify({ ok: true }));`,
  )) as { readonly ok: boolean }
  requireCondition(rev0SeedOnV5.ok, 'Failed to probe IPC before seeding rev-0 deliveries')

  // Seed direct rev-0 pinned deliveries (confirmed, lost, and unsettled pending control) cleanly on
  // stopped v5 so the test works deterministically even after a published revision became active!
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
     const now = '2026-12-14T13:00:00.000Z';
     const replRevRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(${JSON.stringify(liveV4PostRollbackPub.replacementRevisionId)}).value);
     const putPin = (deliveryKey, revisionId, generation, snapshotVersion, snapshotPath, resultDeliveryStatus, groupNoticeStatus = 'pending') => {
       db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_pinned_deliveries" (key, value) VALUES (?, ?)').run(
         deliveryKey,
         JSON.stringify({
           deliveryKey, tenantId: 'tenant-a', projectCode: 'proj-default', revisionId,
           generation, snapshotVersion, snapshotPath, groupReadable: false,
           routeId: null, boundGroupChatId: null, recipientPolicy: 'dm_only', boundRoute: null,
           requesterDmChatId: 'oc_dm_a', resultDeliveryStatus, groupNoticeStatus,
           pinnedAt: now,
         }),
       );
     };
     putPin(${JSON.stringify(rev0SeedKeys.kSent)}, 'rev-0', 0, null, null, 'sent', 'pending');
     putPin(${JSON.stringify(rev0SeedKeys.kLost)}, 'rev-0', 0, null, null, 'unknown', 'pending');
     putPin(${JSON.stringify(rev0SeedKeys.kTwoChanDemoted)}, 'rev-0', 0, null, null, 'pending', 'sent');
     putPin(
       ${JSON.stringify(rev0SeedKeys.kTwoChanActive)},
       replRevRow.revisionId,
       replRevRow.generation,
       replRevRow.snapshotVersion,
       replRevRow.snapshotPath,
       'pending',
       'sent',
     );
     putPin(
       ${JSON.stringify(rev0SeedKeys.kAllow)},
       replRevRow.revisionId,
       replRevRow.generation,
       replRevRow.snapshotVersion,
       replRevRow.snapshotPath,
       'pending',
       'pending',
     );
     db.close();`,
  )
  await inside('chown', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')

  const rb11vwToV4 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', cycle3V4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--target-release-dir', legacyV4Dir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(rb11vwToV4.code === 0, `Cross-schema v5->v4 rollback for 1.1v/1.1w failed: ${rb11vwToV4.stderr}`)

  // Simulate legacy digest-omitted scoped withdrawal on the rolled-back v4 store for `withdrawSeed.employeeId`:
  await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { readFileSync, writeFileSync } from 'node:fs';
     import { DatabaseSync } from 'node:sqlite';
     const lp = '/var/lib/dsh-im/a/state/revocations-carryforward.json';
     const ledger = JSON.parse(readFileSync(lp, 'utf8'));
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
     for (const rec of ledger.preservedRevocations.withdrawnSharedEmployees ?? []) {
       if (rec.employeeId === ${JSON.stringify(withdrawSeed.employeeId)}) {
         delete rec.withdrawnManifestDigests;
         for (const revId of rec.withdrawnRevisionIds ?? []) {
           const row = db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(revId);
           if (row) {
             const parsed = JSON.parse(row.value);
             parsed.uploadRequestId = 'reserved-before-binary-rollback:' + revId;
             db.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?').run(JSON.stringify(parsed), revId);
           }
         }
       }
     }
     delete ledger.restoredStateSha256;
     db.close();
     writeFileSync(lp, JSON.stringify(ledger, null, 2));`,
  )
  await inside('chown', '-R', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/state')
  await inside('chmod', '0600', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite', '/var/lib/dsh-im/a/state/revocations-carryforward.json')

  // Run idempotent retry #1 against the legacy digest-omitted tombstone so retry upgrades
  // `uploadRequestId` to `shared:<sha256>` for live v4 enforcement as well!
  const rb11vwRetry1 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', cycle3V4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--target-release-dir', legacyV4Dir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(rb11vwRetry1.code === 0, `Legacy digest-omitted rollback retry #1 failed: ${rb11vwRetry1.stderr}`)
  const rb11vwRetry2 = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', cycle3V4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--target-release-dir', legacyV4Dir,
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(rb11vwRetry2.code === 0, `Legacy digest-omitted rollback retry #2 failed: ${rb11vwRetry2.stderr}`)

  await inside('systemctl', 'start', 'dsh-im-a-resident.service')
  await waitForResidentTlsReady(4)

  const rev0OnLiveV4 = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { TenantIpcClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const ipc = new TenantIpcClient({ socketPath: '/run/dsh-im/a/rpc.sock', ingressId: 'qa-ingress', targetTenantId: 'tenant-a', trustedUid: 0 });
     await ipc.connect();
     const aSent = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kSent)}, sessionId: null });
     const aLost = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kLost)}, sessionId: null });
     const aAllow = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kAllow)}, sessionId: null });
     const a2cActGn = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanActive)}, purpose: 'group_notice', sessionId: null });
     const a2cActRes = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanActive)}, sessionId: null });
     const a2cDemGn = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanDemoted)}, purpose: 'group_notice', sessionId: null });
     const a2cDemRes = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanDemoted)}, sessionId: null });
     await ipc.close();
     console.log(JSON.stringify({
       sent: aSent.decision,
       sentReason: aSent.reason,
       lost: aLost.decision,
       allow: aAllow.decision,
       twoChanActiveGn: a2cActGn.decision,
       twoChanActiveResult: a2cActRes.decision,
       twoChanDemotedGn: a2cDemGn.decision,
       twoChanDemotedResult: a2cDemRes.decision,
     }));`,
  )) as {
    readonly sent: string
    readonly sentReason: string | null
    readonly lost: string
    readonly allow: string
    readonly twoChanActiveGn: string
    readonly twoChanActiveResult: string
    readonly twoChanDemotedGn: string
    readonly twoChanDemotedResult: string
  }
  requireCondition(
    rev0OnLiveV4.sent === 'deny'
      && (rev0OnLiveV4.sentReason ?? '').includes('already confirmed sent')
      && rev0OnLiveV4.lost === 'uncertain'
      && rev0OnLiveV4.allow === 'allow'
      && rev0OnLiveV4.twoChanActiveGn === 'deny'
      && rev0OnLiveV4.twoChanActiveResult === 'allow'
      && rev0OnLiveV4.twoChanDemotedGn === 'deny'
      && rev0OnLiveV4.twoChanDemotedResult === 'deny',
    `Live packaged legacy v4 must enforce deny(already-sent)/uncertain/allow plus partial two-channel active(deny/allow) and demoted-rev0(deny/deny), got ${JSON.stringify(rev0OnLiveV4)}`,
  )

  // Remove synthetic sibling tenant-b register directory created during the cross-tenant test so
  // single-tenant `--upgrade-existing` identifies tenant-a unambiguously.
  await inside('rm', '-rf', '/etc/dsh-im/tenants/b')
  // Re-upgrade v4 -> v5 via `--upgrade-existing` and verify both 1.1v digest backfill and 1.1w unwrap!
  await unpackReleaseVariant('/var/tmp/unpack-reupg-11vw-v5', '-reupg11vw')
  const reup11vwRes = await insideExit([
    '/var/tmp/unpack-reupg-11vw-v5/release/bin/node',
    '/var/tmp/unpack-reupg-11vw-v5/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-reupg-11vw-v5/release',
    '--upgrade-existing',
  ])
  requireCondition(reup11vwRes.code === 0, `v4->v5 re-upgrade for 1.1v/1.1w failed: ${reup11vwRes.stderr}`)
  await waitForResidentTlsReady(5)

  // Re-enable direct publishing (which was disabled in pre-section-(l) cycle3V4BackupDir) so the
  // replay request reaches withdrawn_shared_publications enforcement and proves 409 CAS_CONFLICT.
  const reenableDirectPublish = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import https from 'node:https';
     import { readFileSync } from 'node:fs';
     const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
     const body = JSON.stringify({ enabled: true });
     const res = await new Promise((resolve, reject) => {
       const req = https.request('https://127.0.0.1:8444/v1/org/employees/policy', {
         method: 'POST', ca, minVersion: 'TLSv1.3',
         headers: {
           'content-type': 'application/json',
           'content-length': Buffer.byteLength(body),
           authorization: 'Bearer ' + ${JSON.stringify(liveV4PostRollbackPub.sessionToken)},
         },
       }, r => {
         const chunks = [];
         r.on('data', c => chunks.push(c));
         r.on('end', () => resolve({ status: r.statusCode }));
       });
       req.on('error', reject);
       req.end(body);
     });
     console.log(JSON.stringify(res));`,
  )) as { readonly status: number }
  requireCondition(reenableDirectPublish.status === 200, `Re-enabling direct publish failed: ${JSON.stringify(reenableDirectPublish)}`)

  const replayLegacyNoDigestOnV5 = await checkReplayHttps()
  requireCondition(
    replayLegacyNoDigestOnV5.replayStatus === 409 && replayLegacyNoDigestOnV5.replayCode === 'CAS_CONFLICT',
    `Legacy digest-omitted withdrawal replay must be blocked with 409 CAS_CONFLICT after v4->v5 re-upgrade, got ${JSON.stringify(replayLegacyNoDigestOnV5)}`,
  )
  const rev0OnReupgradedV5 = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     import { TenantIpcClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const guardRow = db.prepare('SELECT key FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-settled-v4-guard');
     const partialGuardRow = db.prepare('SELECT key FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-settled-v4-guard-partial');
     db.close();
     const ipc = new TenantIpcClient({ socketPath: '/run/dsh-im/a/rpc.sock', ingressId: 'qa-ingress', targetTenantId: 'tenant-a', trustedUid: 0 });
     await ipc.connect();
     const aSent = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kSent)}, sessionId: null });
     const aLost = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kLost)}, sessionId: null });
     const aAllow = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kAllow)}, sessionId: null });
     const a2cActGn = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanActive)}, purpose: 'group_notice', sessionId: null });
     const a2cActRes = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanActive)}, sessionId: null });
     const a2cDemGn = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanDemoted)}, purpose: 'group_notice', sessionId: null });
     const a2cDemRes = await ipc.authorizeResult({ deliveryKey: ${JSON.stringify(rev0SeedKeys.kTwoChanDemoted)}, sessionId: null });
     await ipc.close();
     console.log(JSON.stringify({
       guardRemoved: guardRow === undefined && partialGuardRow === undefined,
       sent: aSent.decision,
       sentReason: aSent.reason,
       lost: aLost.decision,
       allow: aAllow.decision,
       twoChanActiveGn: a2cActGn.decision,
       twoChanActiveResult: a2cActRes.decision,
       twoChanDemotedGn: a2cDemGn.decision,
       twoChanDemotedResult: a2cDemRes.decision,
     }));`,
  )) as {
    readonly guardRemoved: boolean
    readonly sent: string
    readonly sentReason: string | null
    readonly lost: string
    readonly allow: string
    readonly twoChanActiveGn: string
    readonly twoChanActiveResult: string
    readonly twoChanDemotedGn: string
    readonly twoChanDemotedResult: string
  }
  requireCondition(
    rev0OnReupgradedV5.guardRemoved
      && rev0OnReupgradedV5.sent === 'deny'
      && (rev0OnReupgradedV5.sentReason ?? '').includes('already confirmed sent')
      && rev0OnReupgradedV5.lost === 'uncertain'
      && rev0OnReupgradedV5.allow === 'allow'
      && rev0OnReupgradedV5.twoChanActiveGn === 'deny'
      && rev0OnReupgradedV5.twoChanActiveResult === 'allow'
      && rev0OnReupgradedV5.twoChanDemotedGn === 'deny'
      && rev0OnReupgradedV5.twoChanDemotedResult === 'deny',
    `Re-upgraded v5 must unwrap both v4 guard revisions and preserve deny(already-sent)/uncertain/allow plus partial two-channel active(deny/allow) and demoted-rev0(deny/deny), got ${JSON.stringify(rev0OnReupgradedV5)}`,
  )

  recordCheck('tenant_ownership_manual_backup_and_sibling_ingress_isolation', {
    v5IdempReplay,
    missingAdminRegisterRefusedNoSidecars: true,
    crossTenantRefusedNoMutation: true,
    manualV5BkpManifest: manualBkpParsed.manifest,
    manualBkpOwnerCheck,
    manualRbRun1AndRun2AfterSiblingOk: true,
    siblingAfterRetry,
  })

  recordCheck('out_of_place_isolation_and_conflicting_option_refusals', {
    oopNoSkipRefused: true,
    oopWithTargetReleaseRefused: true,
    oopLiveIngressRefused: true,
    oopSameLiveDirRefused: true,
    oopOfflineToLiveRefused: true,
    oopOfflineSameDirRefused: true,
    oopSubdirInSourceRefused: true,
    failedLiveBackupZeroSidecars: true,
    roBackupOopOk: true,
    oopLivePublishRootRefused: true,
    oopBackupDirOutputRefused: true,
    oopSymlinkAliasRefused: true,
    oopSymDeploymentsRefused: true,
    oopSymIngPreRollbackRefused: true,
    oopBrokenSymlinkRefused: true,
    aliasBackupAndUpgradeEnforcedTrustedRegister: true,
    oopIsolatedWithIngressOk: true,
    oopBackupDirUntouched: true,
    liveHostSurfaceByteIdentical: true,
  })

  recordCheck('shared_employee_withdrawal_durability_across_rollback_and_reupgrade', {
    replayOnRolledBackV5,
    replayAfterReup,
    freshAfterReup,
    replayLegacyNoDigestOnV5,
    rev0OnLiveV4,
    rev0OnReupgradedV5,
  })

  console.log(JSON.stringify({ ok: true, passedChecks: checks.length, checks, report }, null, 2))
}

try {
  await main()
} finally {
  if (container) {
    await docker(['rm', '-f', container]).catch(() => undefined)
  }
}
