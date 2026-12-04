// Stage only signed, production Linux releases that implement first-admin onboarding.
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256Buffer, sha256File, verifySignedManifest } from './release-lib.mjs'

const [input, output] = process.argv.slice(2)
const anchorPath = fileURLToPath(new URL('./desktop-release.pub.pem', import.meta.url))
const publicKeyPem = await fs.readFile(anchorPath, 'utf8')
const files = (await fs.readdir(input)).filter(file => file.endsWith('.tar.gz.manifest.json'))
if (!files.length) throw new Error('Provide the signed cloud runtime for Desktop Linux installation')
const archs = new Set()
for (const filename of files) {
  const manifestBytes = await fs.readFile(join(input, filename))
  const signature = await fs.readFile(join(input, filename + '.sig'), 'utf8')
  const { manifest } = verifySignedManifest({
    manifestBytes, signatureBase64: signature, publicKeyPem, expectedManifestSha256: sha256Buffer(manifestBytes),
  })
  const bundle = filename.slice(0, -'.manifest.json'.length)
  if (!['arm64', 'x64'].includes(manifest.arch) || archs.has(manifest.arch) ||
      manifest.product !== 'octopus-cloud-linux' || manifest.qaOnly !== false || manifest.gitDirty !== false ||
      manifest.signerMode !== 'provisioned-release-key' || bundle !== manifest.bundleFileName ||
      !manifest.scripts?.['octopus-first-admin.mjs'] || await sha256File(join(input,bundle)) !== manifest.bundleSha256) {
    throw new Error('Invalid Linux release for Desktop ' + basename(filename))
  }
  for (const name of ['octopus-first-admin.mjs', 'octopus-linux-install.mjs']) {
    const script = execFileSync('tar', ['-xOzf', join(input, bundle), 'release/scripts/' + name], { maxBuffer: 1_048_576 })
    if (sha256Buffer(script) !== manifest.scripts[name]) throw new Error('Linux onboarding script mismatch: ' + name)
  }
  archs.add(manifest.arch)
  const dest = join(output, manifest.arch)
  await fs.mkdir(dest, {recursive: true})
  await fs.copyFile(join(input, bundle), join(dest, 'release.tar.gz'))
  await fs.writeFile(join(dest, 'manifest.json'), manifestBytes)
  await fs.writeFile(join(dest, 'manifest.sig'), signature)
}
