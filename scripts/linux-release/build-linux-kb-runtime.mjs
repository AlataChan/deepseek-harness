#!/usr/bin/env node
/**
 * Assemble and verify the self-contained headless Linux `octopus-kb` runtime closure
 * (`kb-runtime/`) from explicitly verified offline `.deb` + `.whl` artifacts and the
 * vendored `packages/experimental/desktop-ask-knowledge/python` source tree.
 *
 * Security & release invariants enforced before returning:
 * - Every `.deb` and `.whl` matches `scripts/linux-release/kb-runtime-lock.json` by exact SHA-256.
 * - Unpacking and offline self-test execute inside a disposable `--network none`, `--read-only`,
 *   non-root Linux container matching the target architecture (`arm64` or `x64`).
 * - Zero symbolic links (no absolute, escaping, or dangling links) survive in `kb-runtime/`.
 * - Zero dynamic library dependencies report `not found` via `ldd`.
 * - Zero developer machine paths (`/Users/`, `/home/`, `/var/folders/`, `C:\\Users\\`) appear
 *   in packaged text files or manifests.
 * - Writes `THIRD_PARTY_NOTICES.txt` and `kb-runtime-manifest.json` with verified digests.
 */
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  createCodedError,
  failWithError,
  optionalStringFlag,
  parseCliFlags,
  requireStringFlag,
  sha256File,
} from './release-lib.mjs'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
const LOCK_PATH = join(HERE, 'kb-runtime-lock.json')
const VENDORED_KB_SRC = join(REPO_ROOT, 'packages/experimental/desktop-ask-knowledge/python')

const DEV_PATH_PATTERNS = [
  /\/Users\/[A-Za-z0-9._-]+\//,
  /\/home\/[A-Za-z0-9._-]+\//,
  /\/var\/folders\/[A-Za-z0-9._-]+\//,
  /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/,
]

const TEXT_EXTENSIONS = new Set([
  '.py', '.txt', '.md', '.json', '.yaml', '.yml', '.toml', '.cfg', '.ini', '.pth',
])

/**
 * Verify all offline `.deb` and `.whl` artifacts for `arch` against `kb-runtime-lock.json`.
 *
 * @param {string} arch - Target Linux architecture (`arm64` or `x64`).
 * @param {string} cacheDir - Root directory containing `<arch>/debs` and `<arch>/wheels`.
 * @returns {Promise<{ lock: Record<string, unknown>, archSpec: Record<string, unknown>, archDir: string }>}
 */
export async function verifyOfflineKbCache(arch, cacheDir) {
  if (arch !== 'arm64' && arch !== 'x64') {
    throw createCodedError('UNSUPPORTED_ARCH', `Unsupported KB runtime architecture '${arch}'`)
  }
  const lock = JSON.parse(await fs.readFile(LOCK_PATH, 'utf8'))
  const archSpec = lock.architectures?.[arch]
  if (!archSpec) {
    throw createCodedError('LOCK_MISSING_ARCH', `Architecture '${arch}' not found in ${LOCK_PATH}`)
  }
  const archDir = resolve(cacheDir, arch)
  const debsDir = join(archDir, 'debs')
  const wheelsDir = join(archDir, 'wheels')
  if (!existsSync(debsDir) || !existsSync(wheelsDir)) {
    throw createCodedError(
      'KB_CACHE_MISSING',
      `KB offline cache missing expected '${arch}/debs' or '${arch}/wheels' under '${resolve(cacheDir)}'`,
    )
  }

  const verifyGroup = async (groupDir, lockedItems, label) => {
    const actualEntries = (await fs.readdir(groupDir)).filter(name => !name.startsWith('.')).sort()
    const expectedNames = lockedItems.map(item => item.filename).sort()
    if (actualEntries.length !== expectedNames.length || actualEntries.some((n, i) => n !== expectedNames[i])) {
      throw createCodedError(
        'KB_CACHE_SET_MISMATCH',
        `KB ${label} file set mismatch for ${arch}: expected ${expectedNames.length} locked file(s), found ${actualEntries.length}`,
      )
    }
    for (const item of lockedItems) {
      const fullPath = join(groupDir, item.filename)
      const st = await fs.lstat(fullPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw createCodedError('UNSAFE_PATH', `Refusing non-regular file or symlink '${fullPath}'`)
      }
      const actualHash = await sha256File(fullPath)
      if (actualHash !== item.sha256) {
        throw createCodedError(
          'KB_DIGEST_MISMATCH',
          `SHA-256 mismatch for ${label} '${item.filename}': expected ${item.sha256}, got ${actualHash}`,
        )
      }
    }
  }

  await verifyGroup(debsDir, archSpec.debs, 'deb')
  await verifyGroup(wheelsDir, archSpec.wheels, 'wheel')
  return { lock, archSpec, archDir }
}

/**
 * Recursively inspect a staged `kb-runtime` tree: reject any symlink and any identifying
 * developer machine path in packaged text files, and compute file count and total bytes.
 *
 * @param {string} rootDir - Root directory of staged `kb-runtime`.
 * @returns {Promise<{ fileCount: number, unpackedBytes: number }>}
 */
async function auditStagedKbTree(rootDir) {
  let fileCount = 0
  let unpackedBytes = 0

  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const st = await fs.lstat(fullPath)
      if (st.isSymbolicLink()) {
        throw createCodedError(
          'KB_SYMLINK_FORBIDDEN',
          `Packaged kb-runtime contains forbidden symlink at '${relative(rootDir, fullPath)}'`,
        )
      }
      if (st.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!st.isFile()) {
        throw createCodedError(
          'KB_SPECIAL_FILE_FORBIDDEN',
          `Packaged kb-runtime contains non-regular file at '${relative(rootDir, fullPath)}'`,
        )
      }
      fileCount += 1
      unpackedBytes += st.size
      const rel = relative(rootDir, fullPath)
      const extIdx = entry.name.lastIndexOf('.')
      const ext = extIdx >= 0 ? entry.name.slice(extIdx).toLowerCase() : ''
      if (TEXT_EXTENSIONS.has(ext) && st.size <= 512 * 1024) {
        const text = await fs.readFile(fullPath, 'utf8')
        for (const pattern of DEV_PATH_PATTERNS) {
          if (pattern.test(text)) {
            throw createCodedError(
              'KB_DEV_PATH_LEAK',
              `Packaged kb-runtime file '${rel}' contains an identifying developer machine path`,
            )
          }
        }
      }
    }
  }

  await walk(rootDir)
  return { fileCount, unpackedBytes }
}

/**
 * Build deterministic third-party license notices for the assembled Linux `kb-runtime`.
 *
 * @param {Record<string, unknown>} lock - Parsed `kb-runtime-lock.json`.
 * @param {string} arch - Architecture (`arm64` or `x64`).
 * @param {Record<string, unknown>} archSpec - Locked architecture entry.
 * @param {string} vendoredLicense - Vendored `octopus-kb` license text.
 * @returns {string} Formatted `THIRD_PARTY_NOTICES.txt`.
 */
function renderThirdPartyNotices(lock, arch, archSpec, vendoredLicense) {
  const lines = [
    `Octopus Headless Linux KB Runtime (${lock.runtimeId}, arch=${arch})`,
    `Python ${lock.pythonVersion} (Debian ${lock.debianRelease})`,
    `Supported converters: ${lock.supportedConverters.join(', ')}`,
    '',
    '== Embedded Debian Packages ==',
    ...archSpec.debs.map(d => `- ${d.filename} | license: ${d.license} | sha256: ${d.sha256}`),
    '',
    '== Embedded Python Wheels ==',
    ...archSpec.wheels.map(w => `- ${w.filename} | license: ${w.license} | sha256: ${w.sha256}`),
    '',
    '== Vendored octopus-kb License ==',
    vendoredLicense.trim(),
    '',
  ]
  return `${lines.join('\n')}`
}

/**
 * Assemble, audit, and offline-verify `kb-runtime/` inside `destDir`.
 *
 * @param {{
 *   arch: 'arm64' | 'x64'
 *   kbCacheDir: string
 *   destDir: string
 *   dockerContext?: string
 *   dockerImage?: string
 * }} options - Assembly options.
 * @returns {Promise<{
 *   arch: string
 *   runtimeId: string
 *   pythonVersion: string
 *   multiarch: string
 *   supportedConverters: string[]
 *   fileCount: number
 *   unpackedBytes: number
 *   pythonSha256: string
 *   sidecarSha256: string
 *   manifestSha256: string
 *   noticesSha256: string
 *   selfTest: Record<string, unknown>
 *   runtimeCheck: Record<string, unknown>
 * }>}
 */
export async function assembleLinuxKbRuntime(options) {
  const arch = options.arch
  const dockerContext = options.dockerContext ?? 'desktop-linux'
  const dockerImage = options.dockerImage ?? 'dsh-im-linux-qualification-pinned:latest'
  const destDir = resolve(options.destDir)
  const { lock, archSpec, archDir } = await verifyOfflineKbCache(arch, options.kbCacheDir)

  if (!existsSync(join(VENDORED_KB_SRC, 'sidecar.py'))) {
    throw createCodedError('KB_SOURCE_MISSING', `Missing vendored octopus-kb sidecar at '${VENDORED_KB_SRC}'`)
  }

  const workDir = await fs.mkdtemp(join(tmpdir(), `octopus-kb-assemble-${arch}-`))
  const inStageDir = join(workDir, 'in-stage')
  const cleanSrcDir = join(inStageDir, 'src')
  const inTar = join(workDir, 'kb-inputs.tar')
  const outTar = join(workDir, 'kb-runtime.tar')
  const containerName = `octopus-kb-build-${arch}-${randomUUID().slice(0, 8)}`
  try {
    // Stage verified debs, wheels, and clean vendored Python source into one portable input tar
    // streamed over container stdin so builds work identically across local Docker Desktop,
    // remote `--docker-context` hosts, and native Linux `0700` temp directories without host mounts.
    await fs.mkdir(join(inStageDir, 'debs'), { recursive: true })
    await fs.mkdir(join(inStageDir, 'wheels'), { recursive: true })
    for (const deb of archSpec.debs) {
      await fs.copyFile(join(archDir, 'debs', deb.filename), join(inStageDir, 'debs', deb.filename))
    }
    for (const wheel of archSpec.wheels) {
      await fs.copyFile(join(archDir, 'wheels', wheel.filename), join(inStageDir, 'wheels', wheel.filename))
    }
    // Copy vendored Python source cleanly without SOURCE.txt (which may contain non-release developer path notes)
    // and without any __pycache__ directories.
    await fs.cp(VENDORED_KB_SRC, cleanSrcDir, {
      recursive: true,
      filter: (srcPath) => {
        const rel = relative(VENDORED_KB_SRC, srcPath)
        if (rel === 'SOURCE.txt') return false
        if (rel.split('/').includes('__pycache__')) return false
        if (rel.endsWith('.pyc') || rel.endsWith('.pyo')) return false
        return true
      },
    })
    const hostTarArgs = process.platform === 'darwin'
      ? ['--no-mac-metadata', '--no-xattrs', '-cf', inTar, '-C', inStageDir, '.']
      : ['-cf', inTar, '-C', inStageDir, '.']
    await execFileAsync('tar', hostTarArgs, {
      timeout: 120_000,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })

    const containerScript = [
      'set -eu',
      'cd /tmp',
      'mkdir -p in kb kb/site',
      'tar -xf - -C /tmp/in',
      'for deb in /tmp/in/debs/*.deb; do dpkg-deb -x "$deb" kb; done',
      'cp -R /tmp/in/src kb/sidecar',
      'rm -f kb/usr/lib/python3.11/sitecustomize.py',
      'test -z "$(find kb -type l -lname "/*" -print -quit)"',
      'cp -RL kb payload',
      'rm -rf kb',
      'mv payload kb',
      'test -z "$(find kb -type l -print -quit)"',
      `export LD_LIBRARY_PATH=/tmp/kb/usr/lib/${archSpec.multiarch}:/tmp/kb/lib/${archSpec.multiarch}`,
      'export PYTHONHOME=/tmp/kb/usr PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp TMPDIR=/tmp',
      '/tmp/kb/usr/bin/python3.11 -B -s -S -c "',
      'import pathlib, zipfile',
      'files = sorted(pathlib.Path(\\"/tmp/in/wheels\\").glob(\\"*.whl\\"))',
      `assert len(files) == ${archSpec.wheels.length}`,
      'for path in files:',
      '    with zipfile.ZipFile(path) as w:',
      '        for n in w.namelist():',
      '            assert not n.startswith(\\"/\\") and \\"..\\" not in pathlib.Path(n).parts and \\".data/\\" not in n',
      '        w.extractall(\\"/tmp/kb/site\\")',
      '"',
      'rm -rf /tmp/in',
      'find kb -name "__pycache__" -type d -exec rm -rf {} +',
      'find kb/site -path "*.dist-info/sboms" -type d -exec rm -rf {} +',
      'find kb -name "*.pyc" -o -name "*.pyo" -delete',
      'for binary in kb/usr/bin/python3.11 kb/usr/lib/python3.11/lib-dynload/_sqlite*.so kb/site/*/*.so; do',
      '  if [ -f "$binary" ] && ldd "$binary" | grep -q "not found"; then echo "Missing library for $binary" >&2; exit 1; fi',
      'done',
      'test -z "$(find kb -type l -print -quit)"',
      'export PYTHONPATH=/tmp/kb/site:/tmp/kb/sidecar:/tmp/kb/sidecar/kb/src',
      'export OCTOPUS_KB_ROOT=/tmp/kb/sidecar/kb',
      'mkdir -p /tmp/selftest-vault',
      'SELF_OUT=$(printf \'{"command":"self-test","vault":"/tmp/selftest-vault"}\' | /tmp/kb/usr/bin/python3.11 -B -s -S /tmp/kb/sidecar/sidecar.py)',
      'RT_OUT=$(printf \'{"command":"runtime-check","vault":"/tmp/selftest-vault"}\' | /tmp/kb/usr/bin/python3.11 -B -s -S /tmp/kb/sidecar/sidecar.py)',
      'echo "SELF_TEST_JSON=$SELF_OUT" >&2',
      'echo "RUNTIME_CHECK_JSON=$RT_OUT" >&2',
      'tar --sort=name --mtime=@0 --owner=0 --group=0 -cf - -C /tmp/kb .',
    ].join('\n')

    const dockerArgs = [
      '--context', dockerContext,
      'run', '-i', '--rm',
      '--name', containerName,
      '--platform', archSpec.dockerPlatform,
      '--pull', 'never',
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt=no-new-privileges',
      '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=420m',
      '--pids-limit', '64',
      '--cpus', '2',
      '--memory', '512m',
      '--user', '65534:65534',
      '--entrypoint', '/bin/sh',
      dockerImage,
      '-ec', containerScript,
    ]
    const stderr = await new Promise((resolveRun, rejectRun) => {
      const child = spawn('docker', dockerArgs, {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stderrChunks = []
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          child.kill('SIGKILL')
          rejectRun(createCodedError('KB_BUILD_TIMEOUT', `Offline KB container build timed out after 240s (${arch})`))
        }
      }, 240_000)
      child.stderr.on('data', chunk => stderrChunks.push(chunk))
      const outPromise = pipeline(child.stdout, createWriteStream(outTar))
      const inPromise = pipeline(createReadStream(inTar), child.stdin).catch((err) => {
        // Ignore EPIPE on stdin if the container exited early; the exit handler reports stderr.
        if (err && typeof err === 'object' && 'code' in err && err.code === 'EPIPE') return
        throw err
      })
      child.once('error', (error) => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          rejectRun(error)
        }
      })
      child.once('close', async (code, signal) => {
        clearTimeout(timer)
        try {
          await Promise.all([outPromise, inPromise])
        } catch (pipeError) {
          if (!settled && code === 0) {
            settled = true
            rejectRun(pipeError)
            return
          }
        }
        const stderrText = Buffer.concat(stderrChunks).toString('utf8')
        if (!settled) {
          settled = true
          if (code !== 0) {
            rejectRun(createCodedError(
              'KB_BUILD_FAILED',
              `Offline KB container build exited with code ${String(code)} (signal=${String(signal)}): ${stderrText.slice(-1200)}`,
            ))
            return
          }
          resolveRun(stderrText)
        }
      })
    })

    const selfLine = stderr.split('\n').find(l => l.startsWith('SELF_TEST_JSON='))
    const rtLine = stderr.split('\n').find(l => l.startsWith('RUNTIME_CHECK_JSON='))
    if (!selfLine || !rtLine) {
      throw createCodedError('KB_SELF_TEST_MISSING', 'Offline KB container build did not emit self-test and runtime-check JSON')
    }
    const selfTest = JSON.parse(selfLine.slice('SELF_TEST_JSON='.length))
    const runtimeCheck = JSON.parse(rtLine.slice('RUNTIME_CHECK_JSON='.length))
    const requiredTrue = [
      'ok', 'compound', 'prompts', 'schemas', 'proposalSchema', 'applyRules',
      'rulesSchema', 'pageMetaFill', 'retrieveFold', 'convertFile', 'sqliteRuntime',
      'pypdf', 'documentPdf', 'xlsx',
    ]
    for (const key of requiredTrue) {
      if (selfTest[key] !== true) {
        throw createCodedError('KB_SELF_TEST_FAILED', `Offline KB self-test failed check '${key}': ${JSON.stringify(selfTest)}`)
      }
    }
    if (selfTest.hasDeepseekKey === true) {
      throw createCodedError('KB_SECRET_LEAK', 'Offline KB self-test observed unexpected DEEPSEEK_API_KEY in scrubbed container')
    }
    if (runtimeCheck.ok !== true || runtimeCheck.fts5 !== true || runtimeCheck.trigram !== true) {
      throw createCodedError('KB_RUNTIME_CHECK_FAILED', `Offline KB runtime-check failed: ${JSON.stringify(runtimeCheck)}`)
    }

    await fs.rm(destDir, { recursive: true, force: true })
    await fs.mkdir(destDir, { recursive: true })
    await execFileAsync('tar', ['-xf', outTar, '-C', destDir], { timeout: 120_000 })
    await fs.chmod(join(destDir, 'usr/bin/python3.11'), 0o755)

    const vendoredLicense = await fs.readFile(join(VENDORED_KB_SRC, 'LICENSE'), 'utf8')
    const noticesPath = join(destDir, 'THIRD_PARTY_NOTICES.txt')
    await fs.writeFile(noticesPath, renderThirdPartyNotices(lock, arch, archSpec, vendoredLicense), 'utf8')

    const { fileCount, unpackedBytes } = await auditStagedKbTree(destDir)
    const pythonSha256 = await sha256File(join(destDir, 'usr/bin/python3.11'))
    const sidecarSha256 = await sha256File(join(destDir, 'sidecar/sidecar.py'))
    const noticesSha256 = await sha256File(noticesPath)

    const manifestObj = {
      schemaVersion: 1,
      runtimeId: lock.runtimeId,
      arch,
      multiarch: archSpec.multiarch,
      pythonVersion: lock.pythonVersion,
      debianRelease: lock.debianRelease,
      supportedConverters: lock.supportedConverters,
      deniedSearchBehaviors: lock.deniedSearchBehaviors,
      zeroSymlinksVerified: true,
      zeroDevPathsVerified: true,
      offlineSelfTestPassed: true,
      fileCount,
      unpackedBytes,
      pythonRelPath: 'usr/bin/python3.11',
      sidecarRelPath: 'sidecar/sidecar.py',
      pythonSha256,
      sidecarSha256,
      noticesSha256,
      selfTestSummary: {
        sqliteRuntime: selfTest.sqliteRuntime,
        pypdf: selfTest.pypdf,
        xlsx: selfTest.xlsx,
        fts5: runtimeCheck.fts5,
        trigram: runtimeCheck.trigram,
      },
      lockedDebs: archSpec.debs.map(d => ({ filename: d.filename, sha256: d.sha256, license: d.license })),
      lockedWheels: archSpec.wheels.map(w => ({ filename: w.filename, sha256: w.sha256, license: w.license })),
    }
    const manifestPath = join(destDir, 'kb-runtime-manifest.json')
    await fs.writeFile(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8')
    const manifestSha256 = await sha256File(manifestPath)

    return {
      arch,
      runtimeId: lock.runtimeId,
      pythonVersion: lock.pythonVersion,
      multiarch: archSpec.multiarch,
      supportedConverters: lock.supportedConverters,
      fileCount,
      unpackedBytes,
      pythonSha256,
      sidecarSha256,
      manifestSha256,
      noticesSha256,
      selfTest,
      runtimeCheck,
    }
  } finally {
    await execFileAsync('docker', ['--context', dockerContext, 'rm', '-f', containerName], { timeout: 15_000 }).catch(() => {
      // Container already removed by --rm.
    })
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => { /* ignore */ })
  }
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2))
  const arch = requireStringFlag(flags, 'arch')
  const kbCacheDir = requireStringFlag(flags, 'kb-cache-dir')
  const destDir = requireStringFlag(flags, 'out-dir')
  const dockerContext = optionalStringFlag(flags, 'docker-context') ?? 'desktop-linux'
  const dockerImage = optionalStringFlag(flags, 'docker-image') ?? 'dsh-im-linux-qualification-pinned:latest'

  const result = await assembleLinuxKbRuntime({
    arch: /** @type {'arm64' | 'x64'} */ (arch),
    kbCacheDir,
    destDir,
    dockerContext,
    dockerImage,
  })
  process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    failWithError(error, 1)
  })
}
