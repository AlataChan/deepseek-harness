/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Phase A `--upgrade-existing`,
 * resident profile reconciliation and failed-cutover rollback, verified SQLite backup and
 * v4-to-v5 unit stamping, permission preservation, fail-closed binary rollback, and the
 * installed `/opt/octopus/bin/octopus-store-recovery` recovery CLI.
 *
 * Uses only ephemeral-QA-signed Linux release bundles and disposable containers; never touches
 * production hosts, production signing keys, or live external messaging APIs.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const tarballPath = resolve(
  process.argv[4] ?? join(repo, 'dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz'),
)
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

  // 1. POSITIVE FRESH INSTALL + LIVE TLS CAPABILITIES/READINESS + CLI ROLE CHECK.
  await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-fresh && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-fresh')
  const freshInstall = JSON.parse(await inside(
    '/var/tmp/unpack-fresh/release/bin/node',
    '/var/tmp/unpack-fresh/release/scripts/octopus-linux-install.mjs',
    '--release-dir', '/var/tmp/unpack-fresh/release',
    '--org-name', 'Phase A Systemd Upgrade QA',
    '--first-admin-member', 'admin-1',
  )) as { readonly ok: boolean; readonly tenantId: string }
  requireCondition(freshInstall.ok, 'Fresh install must succeed')
  const freshState = await inside('systemctl', 'is-active', 'dsh-im-a-resident.service')
  requireCondition(freshState === 'active', `Expected active resident after fresh install, got ${freshState}`)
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
      readonly body: {
        readonly webReadiness: {
          readonly fetch: { readonly ready: boolean }
          readonly search: { readonly code: string }
        }
      }
    }
    readonly unitVersion: number
  }
  requireCondition(freshProbe.caps.status === 200, 'Capabilities endpoint must return 200')
  requireCondition(JSON.stringify(freshProbe.caps.body.capabilities.manifestVersions) === '[1,2,3]', 'Must advertise manifestVersions [1,2,3]')
  requireCondition(freshProbe.readiness.body.webReadiness.fetch.ready, 'Fetch readiness must be true')
  requireCondition(freshProbe.unitVersion === 5, `Fresh install must stamp units.version=5, got ${freshProbe.unitVersion}`)
  recordCheck('fresh_install_v5_and_readiness', {
    serviceActive: freshState,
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

  // 3. POSITIVE POPULATED PRE-PHASE-A (v4 + stale profile) -> PHASE-A (v5) UPGRADE + PYTHON BROKER PROFILE CHECKS.
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
  const prePhaseAPatch = (await readFile(
    join(repo, 'packages/experimental/im-feishu/examples/profiles/tenant-a-resident/cordis.patch.yml'),
    'utf8',
  )).replace(
    '...(process.env.DSH_WEB_SEARCH_PROBE_STATUS_PATH ? { webSearchProbeStatusPath: process.env.DSH_WEB_SEARCH_PROBE_STATUS_PATH } : {}), ',
    '',
  )
  requireCondition(
    !prePhaseAPatch.includes('DSH_WEB_SEARCH_PROBE_STATUS_PATH'),
    'Synthetic pre-Phase-A cordis.patch.yml must omit DSH_WEB_SEARCH_PROBE_STATUS_PATH',
  )
  await inside('/opt/octopus/current/bin/node', '--input-type=module', '-e', `
    import { writeFileSync, chmodSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const patchPath = '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml';
    writeFileSync(patchPath, ${JSON.stringify(prePhaseAPatch)}, { mode: 0o600 });
    chmodSync(patchPath, 0o600);
    const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
    db.prepare('UPDATE units SET version = 4 WHERE name = ?').run('im_cloud_deployment');
    const now = '2026-12-12T10:00:00.000Z';
    const zero = '0'.repeat(64);
    db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_revisions" (key, value) VALUES (?, ?)').run(
      'rev-preexisting',
      JSON.stringify({
        revisionId: 'rev-preexisting', tenantId: 'tenant-a', projectCode: 'proj-default', uploadRequestId: 'req-pre-1',
        manifestDigest: zero, manifest: null, snapshotVersion: null, snapshotPath: null,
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
  await inside('chown', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')

  // Temporarily hide the QA-only LLM override patch while verifying Python standard_profile before vs after upgrade.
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
  const popSqliteVersion = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const row = db.prepare('SELECT version FROM units WHERE name = ?').get('im_cloud_deployment');
     db.close();
     console.log(JSON.stringify(row));`,
  )) as { readonly version: number }
  requireCondition(popSqliteVersion.version === 5, `Populated SQLite must be stamped v5, got ${popSqliteVersion.version}`)
  recordCheck('positive_populated_v4_to_v5_upgrade', {
    staleProfileBefore,
    webSearchProfileAfter,
    cloudModelProfileAfter,
    profileOwnerMode,
    v4BackupDir,
    unitVersionAfter: popSqliteVersion.version,
  })

  // 4. FAILED-UPGRADE CUTOVER & AUTOMATIC ROLLBACK CONTROL (restores symlink, resident profile, SQLite, and service!).
  const releaseBeforeFail = await inside('readlink', '-f', '/opt/octopus/current')
  const patchBeforeFail = await inside('cat', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml')
  await unpackReleaseVariant('/var/tmp/unpack-bad-upg', '-badcutover')
  // Corrupt the candidate release's resident profile patch so systemd startup fails during cutover!
  await inside('bash', '-lc', 'printf "not: [valid: yaml\\n" > /var/tmp/unpack-bad-upg/release/examples/profiles/tenant-a-resident/cordis.patch.yml')
  // Also stamp v4 while stopped to prove cutover rollback restores both profile AND pre-upgrade SQLite stamp!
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
  const stateAfterFail = await inside('systemctl', 'is-active', 'dsh-im-a-resident.service')
  const restoredProfileOwner = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/a/home/profiles/tenant-a-resident/cordis.patch.yml')
  const carryForwardAfterFail = JSON.parse(await inside('cat', '/var/lib/dsh-im/a/state/revocations-carryforward.json')) as {
    readonly restoredSchemaVersion: number
  }
  requireCondition(releaseAfterFail === releaseBeforeFail, `Current symlink not rolled back: ${releaseAfterFail} vs ${releaseBeforeFail}`)
  requireCondition(patchAfterFail === patchBeforeFail, 'Resident cordis.patch.yml was not restored verbatim on failed cutover')
  requireCondition(restoredProfileOwner === 'dsh-im-a:dsh-im-a:600', `Restored profile owner/mode mismatch: ${restoredProfileOwner}`)
  requireCondition(carryForwardAfterFail.restoredSchemaVersion === 4, 'Failed v4->v5 cutover must roll back SQLite to v4 backup before restarting previous release')
  requireCondition(stateAfterFail === 'active', `Previous resident service must recover active after rollback, got ${stateAfterFail}`)
  recordCheck('failed_upgrade_automatic_rollback', {
    failedExitCode: failedUpgradeRes.code,
    currentRestored: releaseAfterFail === releaseBeforeFail,
    profileRestoredByteForByte: patchAfterFail === patchBeforeFail,
    restoredProfileOwner,
    restoredSchemaVersionDuringRollback: carryForwardAfterFail.restoredSchemaVersion,
    serviceActiveAfterRollback: stateAfterFail,
  })

  // 5. FAIL-CLOSED BINARY ROLLBACK + OPERABLE `/opt/octopus/bin/octopus-store-recovery recover-rollback` CLI CONTROL.
  //    Commit v5 capability disable + pre-existing revision revocation on the active v5 store.
  await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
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
  `)
  await inside('chown', 'dsh-im-a:dsh-im-a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  await inside('systemctl', 'start', 'dsh-im-a-resident.service')

  // (a) Active service guard MUST refuse recovery while resident unit is running!
  const activeGuard = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', v4BackupDir,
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

  // (c) Simulated old v4 binary MUST fail closed with `version-mismatch` on the v5 store!
  const oldV4FailClosed = await insideExit([
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { SqliteStorageBackend } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js';
     const backend = new SqliteStorageBackend({ path: '/var/lib/dsh-im/a/state/tenant-runtime.sqlite', journalMode: 'wal' });
     try {
       await backend.kv.open({ name: 'im_cloud_deployment', version: 4, compatibleVersions: [1, 2, 3], tables: ['revisions'], hasGlobal: false });
       process.exit(99);
     } catch (err) {
       console.log(err?.code ?? 'UNKNOWN');
     } finally {
       await backend.close();
     }`,
  ])
  requireCondition(oldV4FailClosed.code === 0 && oldV4FailClosed.stdout === 'version-mismatch', `Old v4 open must fail closed with version-mismatch, got: ${oldV4FailClosed.stdout} / ${oldV4FailClosed.stderr}`)

  // (d) Explicit operator recovery via `/opt/octopus/bin/octopus-store-recovery recover-rollback` restores v4 with effective revocations!
  const recoveryRun = await insideExit([
    '/opt/octopus/bin/octopus-store-recovery', 'recover-rollback',
    '--backup-dir', v4BackupDir,
    '--newer-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--output-sqlite', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite',
    '--target-schema-version', '4',
    '--owner', 'dsh-im-a:dsh-im-a',
    '--require-stopped-unit', 'dsh-im-a-resident.service',
  ])
  requireCondition(recoveryRun.code === 0, `Operator recover-rollback failed: ${recoveryRun.stderr}`)
  const recoveryReceipt = JSON.parse(recoveryRun.stdout) as {
    readonly ok: boolean
    readonly restoredSchemaVersion: number
    readonly preservedRevocations: {
      readonly highestAuthorizationSeq: number
      readonly revokedRevisionIds: readonly string[]
      readonly appliedRevokedRevisionIds: readonly string[]
      readonly capabilityDisables: readonly unknown[]
    }
  }
  requireCondition(recoveryReceipt.ok && recoveryReceipt.restoredSchemaVersion === 4, 'Recovery must restore schema v4')
  requireCondition(JSON.stringify(recoveryReceipt.preservedRevocations.appliedRevokedRevisionIds) === '["rev-preexisting"]', 'Recovery must apply rev-preexisting revocation into restored SQLite')
  const recoveredOwner = await inside('stat', '-c', '%U:%G:%a', '/var/lib/dsh-im/a/state/tenant-runtime.sqlite')
  requireCondition(recoveredOwner === 'dsh-im-a:dsh-im-a:600', `Recovered SQLite owner/mode mismatch: ${recoveredOwner}`)

  const restoredInspection = JSON.parse(await inside(
    '/opt/octopus/current/bin/node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
     const unitRow = db.prepare('SELECT version FROM units WHERE name = ?').get('im_cloud_deployment');
     const revRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-preexisting').value);
     const activeRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_active_state" WHERE key = ?').get('current').value);
     const routeRow = JSON.parse(db.prepare('SELECT value FROM "u_im_cloud_deployment_feishu_routes" WHERE key = ?').get('route-pre-1').value);
     db.close();
     console.log(JSON.stringify({
       unitVersion: unitRow.version,
       revStatus: revRow.status,
       revIngressEnabled: revRow.ingressEnabled,
       revHasRevokedAtKey: Object.prototype.hasOwnProperty.call(revRow, 'revokedAt'),
       activeRevisionId: activeRow.activeRevisionId,
       routeEnabled: routeRow.enabled,
     }));`,
  )) as {
    readonly unitVersion: number
    readonly revStatus: string
    readonly revIngressEnabled: boolean
    readonly revHasRevokedAtKey: boolean
    readonly activeRevisionId: string
    readonly routeEnabled: boolean
  }
  requireCondition(restoredInspection.unitVersion === 4, 'Restored DB must be v4')
  requireCondition(restoredInspection.revStatus === 'failed', 'Revoked pre-existing revision must be status=failed in restored v4 DB')
  requireCondition(!restoredInspection.revIngressEnabled, 'Revoked pre-existing revision must disable ingress')
  requireCondition(!restoredInspection.revHasRevokedAtKey, 'Restored v4 revision must not inject unrecognized v5 revokedAt key')
  requireCondition(restoredInspection.activeRevisionId === 'rev-0', 'Active revision must demote off revoked rev-preexisting onto rev-0')
  requireCondition(!restoredInspection.routeEnabled, 'Bound route for revoked revision must be disabled')
  recordCheck('fail_closed_binary_rollback_and_operator_recovery', {
    activeServiceGuardRefused: true,
    downgradeRefused: true,
    oldV4OpenError: oldV4FailClosed.stdout,
    recoveredOwner,
    restoredInspection,
    preservedCapabilityDisables: recoveryReceipt.preservedRevocations.capabilityDisables.length,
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
