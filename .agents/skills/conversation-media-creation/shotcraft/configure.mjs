/** Record explicit local approval for the pinned Shotcraft runtime. */
import { constants } from 'node:fs'
import { access, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const [approval, sourceArg, browserArg, ...extra] = process.argv.slice(2)
if (approval !== '--accept-local-license' || !sourceArg || !browserArg || extra.length !== 0
  || !isAbsolute(sourceArg) || !isAbsolute(browserArg)) {
  throw new Error('Usage: node scripts/configure-shotcraft-runtime.mjs --accept-local-license /absolute/shotcraft /absolute/browser')
}
const source = await realpath(sourceArg)
const browser = await realpath(browserArg)
const item = (name) => join(source, 'template', 'node_modules', name, 'package.json')
for (const name of ['remotion', '@remotion/cli']) {
  if (JSON.parse(await readFile(item(name), 'utf8')).version !== '4.0.484') {
    throw new Error('Install the pinned Shotcraft dependencies with npm ci --ignore-scripts first')
  }
}
await access(browser, constants.X_OK)
const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const dir = join(home, 'media')
await mkdir(dir, { mode: 0o700, recursive: true })
const temp = join(dir, `.shotcraft-${randomUUID()}.json`)
try {
  await writeFile(temp, JSON.stringify({ source, browser }) + '\n', { flag: 'wx', mode: 0o600 })
  await rename(temp, join(dir, 'shotcraft-runtime.json'))
} finally {
  await rm(temp, { force: true })
}
console.log('Shotcraft was enabled in this local profile.')
