#!/usr/bin/env node
/**
 * Build a signed, digest-verified, self-contained Linux release bundle for Octopus cloud services.
 *
 * Includes:
 * - Matching Linux Node 24 binary extracted from the pinned Linux qualification image
 * - Complete `node_modules` runtime dependency closure via `scripts/collect-runtime-deps.mjs`
 * - Matching Linux native binaries (`system.node`, `landlock-run`, `node-addon-require-builtin-linux-<arch>-gnu`)
 * - Shipped systemd units, tmpfiles rules, and `im-ingress` / `tenant-a-resident` release profiles
 * - Host grant CLI (`octopus-admin-grant`), idempotent installer (`octopus-linux-install`),
 *   and both restricted SSH operations (`octopus-ssh-deploy`, `octopus-ssh-admin-verify`)
 * - Canonical manifest JSON + Ed25519 detached signature (`.sig`) + public key (`.pub.pem`)
 */
import { execFile } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { reuseSignedPlatform } from './reuse-signed-platform.mjs'
import { assembleLinuxKbRuntime } from './build-linux-kb-runtime.mjs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  createCodedError,
  failWithError,
  optionalStringFlag,
  parseCliFlags,
  sha256Buffer,
  sha256File,
  signEd25519Manifest,
} from './release-lib.mjs'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')

/** Mandatory staged ESM runtime specifiers verified inside the disposable target-arch container. */
export const IMPORT_CHECK_REQUIRED_SPECIFIERS = Object.freeze([
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/dsh-sandbox-local',
  '@deepseek-ai/dsh-win32-process',
  '@deepseek-ai/dsh-sandbox-windows-acl',
  '@deepseek-ai/node-addon-system/landlock-run',
  '@deepseek-ai/dsh-experimental-im-feishu',
  '@deepseek-ai/dsh-experimental-im-feishu/runtime',
])

/** Per-step Docker command timeouts (ms) and post-timeout container lifetime buffer for step 3c. */
export const IMPORT_CHECK_TIMEOUTS_MS = Object.freeze({
  start: 60_000,
  mkdir: 30_000,
  cpBin: 120_000,
  cpNodeModules: 180_000,
  execImport: 120_000,
  cleanup: 30_000,
  lifetimeBuffer: 120_000,
})

/**
 * Compute the disposable container backstop sleep lifetime in whole seconds so it strictly
 * exceeds the additive duration of all post-start Docker steps (`mkdir`, `cp bin`,
 * `cp node_modules`, and `exec` import verification) plus safety headroom.
 *
 * @param {typeof IMPORT_CHECK_TIMEOUTS_MS} [timeouts] - Per-step timeout budget in ms.
 * @returns {number} Positive integer sleep duration in seconds.
 */
export function computeImportCheckContainerLifetimeSeconds(timeouts = IMPORT_CHECK_TIMEOUTS_MS) {
  const totalMs = timeouts.mkdir
    + timeouts.cpBin
    + timeouts.cpNodeModules
    + timeouts.execImport
    + timeouts.lifetimeBuffer
  return Math.max(1, Math.ceil(totalMs / 1000))
}

/**
 * Build the ESM import verification snippet executed by the staged Linux Node binary.
 *
 * @param {readonly string[]} [requiredSpecifiers] - Module specifiers that must resolve and import cleanly.
 * @returns {string} Node `--input-type=module` source string.
 */
export function buildImportCheckScript(requiredSpecifiers = IMPORT_CHECK_REQUIRED_SPECIFIERS) {
  const specsJson = JSON.stringify([...requiredSpecifiers])
  return `const required = ${specsJson};
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const req = createRequire('/verify-release/node_modules/@deepseek-ai/dsh-experimental-im-feishu/package.json');
const checked = [];
for (const spec of required) {
  const resolved = req.resolve(spec);
  const mod = await import(pathToFileURL(resolved).href);
  checked.push({ spec, exports: Object.keys(mod).length });
}
console.log(JSON.stringify({ ok: true, checked }));`
}

/**
 * Run child command and return trimmed stdout.
 * @param {string} bin - Executable name/path.
 * @param {readonly string[]} args - Arguments.
 * @param {number} timeout - Timeout in milliseconds.
 * @param {Record<string, string>} [extraEnv] - Optional extra environment variables.
 * @returns {Promise<string>} Trimmed stdout.
 */
async function run(bin, args, timeout = 300_000, extraEnv = {}) {
  const { stdout } = await execFileAsync(bin, [...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  })
  return stdout.trim()
}

/**
 * Verify that the staged Linux Node binary can cleanly import all mandatory runtime ESM modules
 * inside a network-isolated disposable container matching `arch`, using portable `docker cp`
 * (no host bind-mounts) and guaranteed cleanup on every success, timeout, or error path.
 *
 * @param {{
 *   dockerContext: string,
 *   dockerImage: string,
 *   arch: 'arm64' | 'x64',
 *   releaseDir: string,
 *   containerName?: string,
 *   timeouts?: typeof IMPORT_CHECK_TIMEOUTS_MS,
 *   runCommand?: typeof run,
 * }} options - Import verification options.
 * @returns {Promise<{ ok: true, checked: readonly { spec: string, exports: number }[] }>} Parsed verification output.
 */
export async function verifyStagedReleaseImports(options) {
  const {
    dockerContext,
    dockerImage,
    arch,
    releaseDir,
    containerName = `octopus-import-check-${randomUUID().slice(0, 8)}`,
    timeouts = IMPORT_CHECK_TIMEOUTS_MS,
    runCommand = run,
  } = options
  const lifetimeSeconds = computeImportCheckContainerLifetimeSeconds(timeouts)
  const importScript = buildImportCheckScript(IMPORT_CHECK_REQUIRED_SPECIFIERS)
  let importCheckContainer = null
  let startAttempted = false
  let importCheckRaw = ''
  try {
    startAttempted = true
    importCheckContainer = await runCommand('docker', [
      '--context', dockerContext,
      'run', '-d', '--name', containerName,
      '--platform', arch === 'x64' ? 'linux/amd64' : 'linux/arm64',
      '--network', 'none',
      dockerImage, 'sleep', String(lifetimeSeconds),
    ], timeouts.start)
    await runCommand('docker', [
      '--context', dockerContext,
      'exec', importCheckContainer, 'mkdir', '-p', '/verify-release',
    ], timeouts.mkdir)
    await runCommand('docker', [
      '--context', dockerContext,
      'cp', join(releaseDir, 'bin'), `${importCheckContainer}:/verify-release/bin`,
    ], timeouts.cpBin)
    await runCommand('docker', [
      '--context', dockerContext,
      'cp', join(releaseDir, 'node_modules'), `${importCheckContainer}:/verify-release/node_modules`,
    ], timeouts.cpNodeModules)
    importCheckRaw = await runCommand('docker', [
      '--context', dockerContext,
      'exec', importCheckContainer,
      '/verify-release/bin/node', '--input-type=module', '-e',
      importScript,
    ], timeouts.execImport)
  } catch (err) {
    throw createCodedError(
      'RELEASE_IMPORT_CHECK_FAILED',
      `Staged Linux release failed mandatory ESM runtime import verification: ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    const cleanupTarget = importCheckContainer || (startAttempted ? containerName : null)
    if (cleanupTarget) {
      await runCommand('docker', ['--context', dockerContext, 'rm', '-f', cleanupTarget], timeouts.cleanup).catch(() => {})
    }
  }
  let importVerification
  try {
    importVerification = JSON.parse(importCheckRaw.split('\n').filter(Boolean).at(-1) ?? '{}')
  } catch {
    throw createCodedError(
      'RELEASE_IMPORT_CHECK_FAILED',
      `Unexpected import verification response: ${importCheckRaw}`,
    )
  }
  const checkedSpecs = Array.isArray(importVerification?.checked)
    ? new Set(
      importVerification.checked
        .filter(item => item && typeof item.spec === 'string' && typeof item.exports === 'number')
        .map(item => item.spec),
    )
    : new Set()
  const missingSpecs = IMPORT_CHECK_REQUIRED_SPECIFIERS.filter(spec => !checkedSpecs.has(spec))
  if (importVerification?.ok !== true || missingSpecs.length > 0) {
    throw createCodedError(
      'RELEASE_IMPORT_CHECK_FAILED',
      `Unexpected import verification response${missingSpecs.length > 0 ? ` (missing: ${missingSpecs.join(', ')})` : ''}: ${importCheckRaw}`,
    )
  }
  return importVerification
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2))
  const dockerContext = optionalStringFlag(flags, 'docker-context') ?? 'desktop-linux'
  const dockerImage = optionalStringFlag(flags, 'docker-image') ?? 'dsh-im-linux-qualification-pinned:latest'
  const outDir = resolve(optionalStringFlag(flags, 'out-dir') ?? join(REPO_ROOT, 'dist/linux-release'))
  const signingKeyPath = optionalStringFlag(flags, 'signing-key')
  const writeSigningKeyPath = optionalStringFlag(flags, 'write-signing-key')
  const kbCacheDir = optionalStringFlag(flags, 'kb-cache-dir') ?? process.env.OCTOPUS_KB_OFFLINE_CACHE_DIR
  const ephemeralQaKey = flags['ephemeral-qa-key'] === true
  const allowDirtyQa = flags['allow-dirty-qa'] === true
  const withoutKbRuntime = flags['without-kb-runtime'] === true

  if (!signingKeyPath && !ephemeralQaKey) {
    throw createCodedError(
      'RELEASE_SIGNING_KEY_REQUIRED',
      'Refusing to sign a release bundle without --signing-key <ed25519-pem>; pass --ephemeral-qa-key ONLY for disposable QA/qualification builds',
    )
  }
  if (!kbCacheDir && !withoutKbRuntime) {
    throw createCodedError(
      'KB_CACHE_DIR_REQUIRED',
      'Refusing to build a Linux P1 release bundle without --kb-cache-dir (or OCTOPUS_KB_OFFLINE_CACHE_DIR); pass --without-kb-runtime ONLY for explicit non-KB legacy tests',
    )
  }

  const rootPkg = JSON.parse(await fs.readFile(join(REPO_ROOT, 'package.json'), 'utf8'))
  const version = typeof rootPkg.version === 'string' ? rootPkg.version : '0.0.0'
  const gitCommit = await run('git', ['rev-parse', 'HEAD'], 15_000).catch(() => 'unknown')
  const gitSha = gitCommit === 'unknown' ? 'unknown' : gitCommit.slice(0, 10)
  const porcelain = await run('git', ['status', '--porcelain', '--untracked-files=no'], 15_000).catch(() => '')
  const gitDirty = porcelain.length > 0
  if (gitDirty && !allowDirtyQa) {
    throw createCodedError(
      'DIRTY_WORKTREE',
      'Refusing to build a release bundle from uncommitted source changes; commit first or pass --allow-dirty-qa for QA-only artifacts',
    )
  }

  const requiredBuilt = [
    join(REPO_ROOT, 'packages/experimental/im-feishu/lib/index.js'),
    join(REPO_ROOT, 'packages/experimental/im-feishu/lib/runtime-plugin.js'),
    join(REPO_ROOT, 'packages/experimental/im-feishu/lib/ingress-plugin.js'),
    join(REPO_ROOT, 'packages/experimental/im-feishu/lib/attachment-parser-worker.js'),
    join(REPO_ROOT, 'apps/cli/lib/bin.js'),
  ]
  const missingBuilt = requiredBuilt.filter(file => !existsSync(file))
  if (missingBuilt.length > 0 && flags['skip-workspace-build'] !== true) {
    throw createCodedError(
      'BUILD_REQUIRED',
      `Missing built workspace artifacts (${missingBuilt.join(', ')}); run \`pnpm run build:lib:host && pnpm exec tsc -b apps/cli && pnpm exec tsdown --config apps/cli/tsdown.config.ts\` first`,
    )
  }

  const stageRoot = await fs.mkdtemp(join(tmpdir(), 'octopus-linux-bundle-'))
  const releaseDir = join(stageRoot, 'release')
  let nodeContainer = null
  try {
    await fs.mkdir(join(releaseDir, 'bin'), { recursive: true })
    await fs.mkdir(join(releaseDir, 'scripts'), { recursive: true })
    await fs.mkdir(join(releaseDir, 'examples'), { recursive: true })

    // 1. Collect complete runtime node_modules closure using the official collector.
    const anchorManifest = join(REPO_ROOT, 'packages/experimental/im-feishu/tests/linux/artifact/package.json')
    await run(process.execPath, [
      join(REPO_ROOT, 'scripts/collect-runtime-deps.mjs'),
      '--preserve-dependency-versions',
      anchorManifest,
      join(releaseDir, 'node_modules'),
    ], 300_000)

    await fs.access(join(releaseDir, 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/admin-register.js'))
    await fs.access(join(releaseDir, 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js'))
    await fs.access(join(releaseDir, 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/attachment-parser-worker.js'))

    // 2. Compile matching Linux native binaries inside the pinned Linux image.
    const priorBundle = optionalStringFlag(flags, 'reuse-signed-platform')
    let nativePrep
    let nodeVersion
    if (priorBundle) {
      nativePrep = await reuseSignedPlatform({bundle: resolve(priorBundle), signingKeyPath, releaseDir, repoRoot: REPO_ROOT})
      nodeVersion = nativePrep.nodeVersion
    } else {
      const nativePrepRaw = await run('pnpm', [
        'exec', 'tsx',
        join(REPO_ROOT, 'packages/experimental/im-feishu/tests/linux/prepare-runtime-artifact.ts'),
        dockerContext,
        dockerImage,
        releaseDir,
      ], 300_000)
      nativePrep = JSON.parse(nativePrepRaw.split('\n').filter(Boolean).at(-1) ?? '{}')
      // 3. Extract matching Linux Node 24 binary from the pinned Linux image.
      const containerName = `octopus-node-extract-${randomUUID().slice(0, 8)}`
      nodeContainer = await run('docker', [
        '--context', dockerContext,
        'create', '--name', containerName,
        dockerImage, '/bin/true',
      ], 60_000)
      await run('docker', [
        '--context', dockerContext,
        'cp', `${nodeContainer}:/usr/local/bin/node`, join(releaseDir, 'bin/node'),
      ], 120_000)
      await fs.chmod(join(releaseDir, 'bin/node'), 0o755)
      nodeVersion = await run('docker', [
        '--context', dockerContext,
        'run', '--rm', dockerImage, '/usr/local/bin/node', '-v',
      ], 30_000)
    }
    const arch = typeof nativePrep.arch === 'string' ? nativePrep.arch : 'arm64'
    if (arch !== 'arm64' && arch !== 'x64') {
      throw createCodedError('UNSUPPORTED_ARCH', `Unexpected Linux architecture '${arch}'`)
    }

    const nodeSha256 = await sha256File(join(releaseDir, 'bin/node'))

    // 3b. Prune non-Linux or wrong-architecture optional platform packages to keep the Linux bundle lean,
    //     while preserving mandatory cross-platform @deepseek-ai/dsh-* ESM packages statically imported at runtime.
    const wrongArch = arch === 'arm64' ? 'x64' : 'arm64'
    const foreignPattern = new RegExp(`(?:darwin|win32|freebsd|android|linux-${wrongArch})`, 'i')
    const pruneDir = async (dir, scope = '') => {
      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const full = join(dir, entry.name)
        if (entry.name.startsWith('@')) {
          await pruneDir(full, entry.name)
          continue
        }
        if (scope === '@deepseek-ai' && entry.name.startsWith('dsh-')) {
          continue
        }
        if (foreignPattern.test(entry.name)) {
          await fs.rm(full, { recursive: true, force: true })
        }
      }
    }
    await pruneDir(join(releaseDir, 'node_modules'))

    // 3c. Verify bundled Linux Node can cleanly import mandatory subprocess, sandbox, Landlock, and IM modules
    //     from the symlink-free staged release tree without host bind-mounts (portable across local and remote Docker).
    await verifyStagedReleaseImports({
      dockerContext,
      dockerImage,
      arch,
      releaseDir,
    })

    // 4. Copy shipped systemd units, tmpfiles, and ingress/tenant profiles.
    const imExamples = join(REPO_ROOT, 'packages/experimental/im-feishu/examples')
    await fs.cp(join(imExamples, 'systemd'), join(releaseDir, 'examples/systemd'), { recursive: true })
    await fs.cp(join(imExamples, 'tmpfiles.d'), join(releaseDir, 'examples/tmpfiles.d'), { recursive: true })
    await fs.cp(
      join(imExamples, 'profiles/ingress'),
      join(releaseDir, 'examples/profiles/ingress'),
      { recursive: true },
    )
    await fs.cp(
      join(imExamples, 'profiles/tenant-a-resident'),
      join(releaseDir, 'examples/profiles/tenant-a-resident'),
      { recursive: true },
    )
    await fs.cp(
      join(imExamples, 'profiles/octopus-cloud-cli'),
      join(releaseDir, 'examples/profiles/octopus-cloud-cli'),
      { recursive: true },
    )

    // 5. Copy Linux host scripts into release/scripts.
    const scriptNames = [
      'release-lib.mjs',
      'octopus-admin-grant.mjs',
      'octopus-ssh-admin-verify.mjs',
      'octopus-first-admin.mjs',
      'octopus-ssh-deploy.mjs',
      'octopus-linux-install.mjs',
      'octopus-store-recovery.mjs',
      'octopus-ssh-deploy-bootstrap.sh',
      'octopus-server-init.sh',
    ]
    /** @type {Record<string, string>} */
    const scriptDigests = {}
    for (const fileName of scriptNames) {
      const srcPath = join(HERE, fileName)
      const dstPath = join(releaseDir, 'scripts', fileName)
      await fs.copyFile(srcPath, dstPath)
      await fs.chmod(dstPath, fileName.endsWith('.sh') || fileName.startsWith('octopus-') ? 0o755 : 0o644)
      scriptDigests[fileName] = await sha256File(dstPath)
    }

    const buildId = `${gitSha}-${randomUUID().slice(0, 6)}`
    let kbRuntimeSummary = null
    if (kbCacheDir) {
      kbRuntimeSummary = await assembleLinuxKbRuntime({
        arch,
        kbCacheDir: resolve(kbCacheDir),
        destDir: join(releaseDir, 'kb-runtime'),
        dockerContext,
        dockerImage,
      })
    }

    await fs.writeFile(
      join(releaseDir, 'release-meta.json'),
      `${JSON.stringify({
        version,
        arch,
        nodeVersion,
        gitSha,
        buildId,
        builtAt: new Date().toISOString(),
        ...(kbRuntimeSummary ? { kbRuntime: { runtimeId: kbRuntimeSummary.runtimeId, pythonVersion: kbRuntimeSummary.pythonVersion, manifestSha256: kbRuntimeSummary.manifestSha256 } } : {}),
      }, null, 2)}\n`,
      'utf8',
    )

    // 6. Pack self-contained .tar.gz release bundle with embedded Node & scripts first for fast bootstrap extraction.
    // Strip macOS extended attributes / AppleDouble files so GNU tar on Linux unpacks with zero xattr warnings.
    await fs.mkdir(outDir, { recursive: true })
    const bundleFileName = `octopus-linux-${arch}-${version}.tar.gz`
    const tarballPath = join(outDir, bundleFileName)
    const tarFlags = process.platform === 'darwin'
      ? ['--no-xattrs', '--no-mac-metadata', '-czf']
      : ['-czf']
    const tarEntries = [
      'release/bin',
      'release/scripts',
      'release/release-meta.json',
      'release/examples',
      'release/node_modules',
      ...(kbRuntimeSummary ? ['release/kb-runtime'] : []),
    ]
    await run('tar', [
      ...tarFlags, tarballPath,
      '-C', stageRoot,
      ...tarEntries,
    ], 300_000, { COPYFILE_DISABLE: '1' })
    const tarballStat = await fs.stat(tarballPath)
    const bundleSha256 = await sha256File(tarballPath)

    // 7. Sign canonical manifest JSON with Ed25519.
    let privateKeyPem
    let publicKeyPem
    /** @type {'provisioned-release-key' | 'ephemeral-qualification-only'} */
    let signerMode
    if (signingKeyPath) {
      privateKeyPem = await fs.readFile(resolve(signingKeyPath), 'utf8')
      const pubOut = await run('openssl', ['pkey', '-in', resolve(signingKeyPath), '-pubout'], 15_000)
      publicKeyPem = `${pubOut}\n`
      signerMode = 'provisioned-release-key'
    } else {
      signerMode = 'ephemeral-qualification-only'
      process.stderr.write('[octopus-linux-release] WARNING: signing with an ephemeral QA-only Ed25519 key; do NOT ship as a production release\n')
      const pair = generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      privateKeyPem = pair.privateKey
      publicKeyPem = pair.publicKey
      if (writeSigningKeyPath) {
        await fs.mkdir(dirname(resolve(writeSigningKeyPath)), { recursive: true })
        await fs.writeFile(resolve(writeSigningKeyPath), privateKeyPem, { mode: 0o600 })
      }
    }

    const qaOnly = signerMode !== 'provisioned-release-key' || gitDirty
    const manifestObj = {
      schemaVersion: 1,
      product: 'octopus-cloud-linux',
      version,
      arch,
      gitSha,
      gitCommit,
      gitDirty,
      signerMode,
      qaOnly,
      buildId,
      createdAt: new Date().toISOString(),
      nodeVersion,
      nodeSha256,
      bundleFileName,
      bundleBytes: tarballStat.size,
      bundleSha256,
      nativeBinaries: {
        systemAndLandlock: nativePrep.hashes ?? [],
        requireBuiltin: nativePrep.requireBuiltin ?? null,
        landlockProbe: nativePrep.probe ?? null,
      },
      scripts: scriptDigests,
      kbRuntime: kbRuntimeSummary
        ? {
            runtimeId: kbRuntimeSummary.runtimeId,
            pythonVersion: kbRuntimeSummary.pythonVersion,
            multiarch: kbRuntimeSummary.multiarch,
            supportedConverters: kbRuntimeSummary.supportedConverters,
            fileCount: kbRuntimeSummary.fileCount,
            unpackedBytes: kbRuntimeSummary.unpackedBytes,
            pythonSha256: kbRuntimeSummary.pythonSha256,
            sidecarSha256: kbRuntimeSummary.sidecarSha256,
            manifestSha256: kbRuntimeSummary.manifestSha256,
            noticesSha256: kbRuntimeSummary.noticesSha256,
          }
        : null,
    }
    const manifestBytes = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8')
    const manifestSha256 = sha256Buffer(manifestBytes)
    const signatureBase64 = signEd25519Manifest(manifestBytes, privateKeyPem)

    const manifestPath = `${tarballPath}.manifest.json`
    const sigPath = `${tarballPath}.manifest.json.sig`
    const pubKeyPath = `${tarballPath}.manifest.pub.pem`
    await fs.writeFile(manifestPath, manifestBytes)
    await fs.writeFile(sigPath, `${signatureBase64}\n`, 'utf8')
    await fs.writeFile(pubKeyPath, publicKeyPem, 'utf8')

    process.stdout.write(`${JSON.stringify({
      ok: true,
      arch,
      version,
      gitSha,
      gitCommit,
      gitDirty,
      signerMode,
      qaOnly,
      nodeVersion,
      tarballPath,
      bundleBytes: tarballStat.size,
      bundleSha256,
      manifestPath,
      manifestSha256,
      sigPath,
      pubKeyPath,
    }, null, 2)}\n`)
  } finally {
    if (nodeContainer) {
      await run('docker', ['--context', dockerContext, 'rm', '-f', nodeContainer], 30_000).catch(() => { /* ignore */ })
    }
    await fs.rm(stageRoot, { recursive: true, force: true }).catch(() => { /* ignore */ })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    failWithError(error, 1)
  })
}
