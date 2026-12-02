/** Build qualification-only native binaries inside the same Linux image used by the tenant gate. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const source = join(repo, 'native/system/packages/entry/src')
const name = `dsh-expansion-native-${randomUUID().slice(0, 8)}`
let container: string | undefined
let failure: unknown

async function docker(args: readonly string[]): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(), timeout: 60000, maxBuffer: 1024 * 1024,
  })).stdout.trim()
}

function readLockedPackage(lockfileText: string, packageName: string): { readonly version: string; readonly integrity: string } {
  const escaped = packageName.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `^  '?${escaped}@([^':\\s]+)'?:\\n(?:    [^\\n]+\\n)*?    resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`,
    'm',
  ).exec(lockfileText)
  if (!match?.[1] || !match[2]) {
    throw new Error(`Could not find pinned version and SHA-512 integrity for '${packageName}' in pnpm-lock.yaml`)
  }
  return { version: match[1], integrity: match[2] }
}

async function ensureRequireBuiltinLinuxPackage(arch: 'arm64' | 'x64'): Promise<{
  readonly packageName: string
  readonly version: string
  readonly integrity: string
  readonly binarySha256: string
}> {
  const packageName = `node-addon-require-builtin-linux-${arch}-gnu`
  const lockfileText = await readFile(join(repo, 'pnpm-lock.yaml'), 'utf8')
  const pinned = readLockedPackage(lockfileText, packageName)
  const targetDir = join(artifact, 'node_modules', packageName)
  const binaryRel = `prebuilt/linux-${arch}-gnu-napi-v9.node`

  let present = false
  try {
    const existingPkg = z.object({ name: z.literal(packageName), version: z.string() })
      .parse(JSON.parse(await readFile(join(targetDir, 'package.json'), 'utf8')))
    if (existingPkg.version === pinned.version) {
      await readFile(join(targetDir, binaryRel))
      present = true
    }
  } catch {
    present = false
  }

  if (!present) {
    const stage = await mkdtemp(join(tmpdir(), 'dsh-require-builtin-'))
    try {
      const { stdout } = await execute('npm', ['pack', `${packageName}@${pinned.version}`, '--pack-destination', stage], {
        env: scrubbedParentEnv(), timeout: 120000, maxBuffer: 4 * 1024 * 1024,
      })
      const tarballName = stdout.trim().split('\n').at(-1)?.trim()
      if (!tarballName) throw new Error(`npm pack returned no tarball name for ${packageName}@${pinned.version}`)
      const tarballPath = join(stage, tarballName)
      const tarballBytes = await readFile(tarballPath)
      const actualIntegrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`
      if (actualIntegrity !== pinned.integrity) {
        throw new Error(
          `Integrity mismatch for ${packageName}@${pinned.version}: expected ${pinned.integrity}, got ${actualIntegrity}`,
        )
      }
      await execute('tar', ['-xzf', tarballPath, '-C', stage], { env: scrubbedParentEnv(), timeout: 30000 })
      await rm(targetDir, { recursive: true, force: true })
      await cp(join(stage, 'package'), targetDir, { recursive: true })
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }

  const binarySha256 = createHash('sha256').update(await readFile(join(targetDir, binaryRel))).digest('hex')
  return { packageName, version: pinned.version, integrity: pinned.integrity, binarySha256 }
}

try {
  const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
  const host = z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host
  if (!host.startsWith('unix://')) throw new Error('Native qualification requires a local Docker endpoint')
  await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh/package.json'))
  const id = await docker(['run', '-d', '--name', name, '--label', 'dsh.expansion.run=run_defe54996fc5',
    '--network', 'none', image, 'sleep', '300'])
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker did not return an owned container ID')
  container = id
  const arch = z.enum(['arm64', 'x64']).parse(await docker(['exec', id, 'node', '-p', 'process.arch']))
  const requireBuiltin = await ensureRequireBuiltinLinuxPackage(arch)
  const packageDir = join(artifact, `node_modules/@deepseek-ai/node-addon-system-linux-${arch}`)
  await readFile(join(packageDir, 'package.json'))
  await mkdir(join(packageDir, 'bin/glibc'), { recursive: true })
  await docker(['exec', id, 'mkdir', '-p', '/opt/native-source', '/opt/check-builtin/node_modules'])
  await docker(['cp', join(artifact, 'node_modules/node-addon-require-builtin'), `${id}:/opt/check-builtin/node_modules/node-addon-require-builtin`])
  await docker(['cp', join(artifact, 'node_modules/node-addon-native-custom-loader'), `${id}:/opt/check-builtin/node_modules/node-addon-native-custom-loader`])
  await docker(['cp', join(artifact, 'node_modules', requireBuiltin.packageName), `${id}:/opt/check-builtin/node_modules/${requireBuiltin.packageName}`])
  await docker(['exec', id, 'node', '-e', "require('/opt/check-builtin/node_modules/node-addon-require-builtin')"])
  await docker(['cp', join(source, 'flock.c'), `${id}:/opt/native-source/flock.c`])
  await docker(['cp', join(source, 'main.c'), `${id}:/opt/native-source/main.c`])
  await docker(['exec', id, 'cc', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-fPIC', '-fvisibility=hidden',
    '-DNAPI_VERSION=8', '-I', '/usr/local/include/node', '-shared', '-o', '/opt/native-source/system.node', '/opt/native-source/flock.c'])
  await docker(['exec', id, 'musl-gcc', '-std=c11', '-Os', '-Wall', '-Wextra', '-Werror', '-static', '-s',
    '-o', '/opt/native-source/landlock-run', '/opt/native-source/main.c'])
  await docker(['exec', id, 'node', '-e', "require('/opt/native-source/system.node')"])
  const probe = await docker(['exec', id, '/opt/native-source/landlock-run', '--probe'])
  if (!probe.includes('fully enforced')) throw new Error(`Target Landlock probe failed: ${probe}`)
  await docker(['cp', `${id}:/opt/native-source/system.node`, join(packageDir, 'bin/glibc/system.node')])
  await docker(['cp', `${id}:/opt/native-source/landlock-run`, join(packageDir, 'bin/landlock-run')])
  const hashes = await Promise.all(['bin/glibc/system.node', 'bin/landlock-run'].map(async file => ({
    file, sha256: createHash('sha256').update(await readFile(join(packageDir, file))).digest('hex'),
  })))
  await writeFile(join(artifact, 'qualification-native.json'), JSON.stringify({ image, arch, probe, hashes, requireBuiltin }) + '\n')
  console.log(JSON.stringify({
    result: 'passed',
    scope: 'Native prerequisites only; actual profile gate is separate',
    arch,
    probe,
    hashes,
    requireBuiltin,
  }))
} catch (error) { failure = error }
finally {
  const failures: unknown[] = []
  if (failure) failures.push(failure)
  if (container) {
    try { await docker(['rm', '-f', container]) } catch (error) { failures.push(error) }
  }
  if (failures.length) throw new AggregateError(failures, 'Qualification native preparation failed')
}
