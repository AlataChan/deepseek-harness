// Reuse only the native binaries from a previously qualified release by the same publisher.
import { createPublicKey } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sha256Buffer, sha256File, verifySignedManifest } from './release-lib.mjs'

const exec = promisify(execFile)

/**
 * Recover a matching Linux Node binary and native addons from a signed build.
 * @param {object} args - Release file, production signing identity, staging and repository directories.
 * @returns {Promise<object>} Linux architecture, Node version, and signed native qualification results.
 */
export async function reuseSignedPlatform({ bundle, signingKeyPath, releaseDir, repoRoot }) {
  if (!signingKeyPath) throw new Error('A trusted production signing identity is required')
  const manifestBytes = await fs.readFile(bundle + '.manifest.json')
  const publicKeyPem = createPublicKey(await fs.readFile(signingKeyPath)).export({type: 'spki', format: 'pem'})
  const { manifest } = verifySignedManifest({
    manifestBytes, signatureBase64: await fs.readFile(bundle + '.manifest.json.sig', 'utf8'),
    publicKeyPem, expectedManifestSha256: sha256Buffer(manifestBytes),
  })
  const { arch, gitCommit, nodeVersion, nativeBinaries } = manifest
  if (!['x64', 'arm64'].includes(arch) || !/^[0-9a-f]{40}$/.test(gitCommit)
      || manifest.product !== 'octopus-cloud-linux' || manifest.qaOnly !== false || manifest.gitDirty !== false
      || manifest.signerMode !== 'provisioned-release-key' || nativeBinaries?.landlockProbe !== 'landlock: fully enforced'
      || await sha256File(bundle) !== manifest.bundleSha256) throw new Error('Unqualified Linux native release')
  // A change to a native source, its build recipe or a dependency pin requires a new native build.
  await exec('git', ['diff', '--quiet', gitCommit, '--', 'native', 'pnpm-lock.yaml', 'packages/experimental/im-feishu/tests/linux/prepare-runtime-artifact.ts'], {cwd: repoRoot})
  const systemPackage = '@deepseek-ai/node-addon-system-linux-' + arch
  const builtin = 'node-addon-require-builtin-linux-' + arch + '-gnu'
  if (nativeBinaries.requireBuiltin?.packageName !== builtin) throw new Error('Native dependency mismatch')
  const systemDir = join(releaseDir, 'node_modules', systemPackage)
  const builtinDir = join(releaseDir, 'node_modules', builtin)
  await fs.rm(systemDir, { recursive: true, force: true })
  await fs.rm(builtinDir, { recursive: true, force: true })
  await exec('tar', ['-xzf', bundle, '-C', releaseDir, '--strip-components', '1',
    'release/bin/node', 'release/node_modules/' + systemPackage, 'release/node_modules/' + builtin])
  if (await sha256File(join(releaseDir, 'bin/node')) !== manifest.nodeSha256) throw new Error('Node digest mismatch')
  const hashes = nativeBinaries.systemAndLandlock
  if (!Array.isArray(hashes) || hashes.length !== 2) throw new Error('Incomplete native system qualification')
  for (const name of ['bin/glibc/system.node', 'bin/landlock-run']) {
    const expected = hashes.find(row => row.file === name)
    if (!expected || await sha256File(join(systemDir, name)) !== expected.sha256) {
      throw new Error('Qualified native file digest mismatch: ' + name)
    }
  }
  const builtinBinary = join(builtinDir, 'prebuilt', `linux-${arch}-gnu-napi-v9.node`)
  if (await sha256File(builtinBinary) !== nativeBinaries.requireBuiltin.binarySha256) {
    throw new Error('Qualified require-builtin digest mismatch')
  }
  return { arch, nodeVersion, hashes: nativeBinaries.systemAndLandlock, requireBuiltin: nativeBinaries.requireBuiltin, probe: nativeBinaries.landlockProbe }
}
