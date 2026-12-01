/** Reject stale application icons or missing portraits in the packaged Client plugins. */
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const app = process.argv[2]
const windows = process.argv[3] === '--windows'
if (!app) throw new Error('Usage: node scripts/verify-assistant-brand-assets.mjs <app-directory> [--windows]')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
if (windows) {
  const binary = ['dsh-desktop.exe', 'octopus_DSH.exe'].map(name => path.join(app, name)).find(file => existsSync(file))
  if (!binary) throw new Error('Installed Windows application binary is missing')
  const quote = text => `'${text.replaceAll("'", "''")}'`
  const icon = path.join(root, 'apps/desktop/src-tauri/icons/icon.ico')
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing
$expectedIcon=[System.Drawing.Icon]::new(${quote(icon)},32,32)
$actualIcon=[System.Drawing.Icon]::ExtractAssociatedIcon(${quote(binary)})
$expected=$expectedIcon.ToBitmap(); $actual=$actualIcon.ToBitmap()
try {
  if ($actual.Width -ne 32 -or $actual.Height -ne 32) { throw 'Unexpected installed application icon dimensions' }
  for ($y=0; $y -lt 32; $y++) { for ($x=0; $x -lt 32; $x++) {
    $a=$actual.GetPixel($x,$y); $e=$expected.GetPixel($x,$y)
    if ($a.A -ne $e.A -or ($a.A -gt 0 -and $a.ToArgb() -ne $e.ToArgb())) { throw 'Installed Windows application icon is stale' }
  } }
} finally { $expected.Dispose(); $actual.Dispose(); $expectedIcon.Dispose(); $actualIcon.Dispose() }`
  const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 30000 })
  if (probe.error) throw probe.error
  if (probe.status !== 0) throw new Error(probe.stderr || probe.stdout || 'Installed Windows application icon verification failed')
} else {
  const sourceIcon = readFileSync(path.join(root, 'apps/desktop/src-tauri/icons/icon.icns'))
  const packagedIcon = readFileSync(path.join(app, 'Contents/Resources/icon.icns'))
  if (digest(sourceIcon) !== digest(packagedIcon)) throw new Error('Packaged application icon is stale; rebuild the Tauri bundle')
}

const resources = windows ? path.join(app, 'resources') : path.join(app, 'Contents/Resources/resources')
const clientBundle = (name) => {
  const packageName = `@deepseek-ai/dsh-experimental-${name}`
  const directories = [path.join(resources, 'profile-plugins', packageName)]
  const runtimeCopy = path.join(resources, 'harness/node_modules', packageName)
  if (existsSync(runtimeCopy)) directories.push(runtimeCopy)
  return directories.map(dir => readFileSync(path.join(dir, 'lib/client.js'), 'utf8'))
}
const markerSets = {
  'desktop-ask-data': ['desktop-brand-mark', 'desktop-brand-notice', 'brandMark', 'settings.general.item'],
  'client-ui-assistants': ['assistants.selector', 'selector-current-name', 'data-assistant-selector', 'assistants.workspace-choice',
    'Assistant binding does not match the selected Session', 'avatarPeople', 'roomCharacterPortrait', 'data-team-badge'],
  'client-ui-agent-team': ['data-room-character', 'data-room-activity', 'roomCharacterPortrait'],
}
for (const [name, markers] of Object.entries(markerSets)) {
  for (const client of clientBundle(name)) {
    for (const marker of markers) {
      if (!client.includes(marker)) throw new Error(`Missing packaged ${name} control: ${marker}`)
    }
  }
}

const packageDir = name => path.join(root, 'packages/experimental', name, 'src/client')
const portraits = ['curl', 'bob', 'suit', 'glasses', 'hat', 'host'].map(id => {
  const file = path.join(packageDir('client-ui-agent-team'), 'assets', `team-room-portrait-${id}.webp`)
  return `data:image/webp;base64,${readFileSync(file).toString('base64')}`
})
const brand = readFileSync(path.join(packageDir('desktop-ask-data'), 'brand-marks.ts'), 'utf8')
  .match(/data:image\/webp;base64,[A-Za-z0-9+/=]+/g) ?? []
for (const [name, images, count] of [['client-ui-agent-team', portraits, 6], ['desktop-ask-data', brand, 3]]) {
  if (new Set(images).size !== count) throw new Error(`Expected ${count} unique images in ${name}`)
  for (const image of images) {
    const bytes = Buffer.from(image.split(',')[1], 'base64')
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') throw new Error(`Invalid WebP in ${name}`)
    for (const client of clientBundle(name)) {
      if (!client.includes(image)) throw new Error(`Missing approved image in ${name}; rebuild and reseed the Client bundle`)
    }
  }
}
console.log('Approved application icon and all nine embedded images match the packaged Client plugins')
