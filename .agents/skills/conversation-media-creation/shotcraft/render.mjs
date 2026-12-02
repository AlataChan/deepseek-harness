/** On-demand local evaluation of the pinned Ink Press template on macOS. */
import { createHash } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { constants, createReadStream } from 'node:fs'
import { access, link, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const spec = JSON.parse(await readFile(new URL('./ink-press.json', import.meta.url), 'utf8'))
const localOnly = '(version 1) (allow default) (deny network*)'
  + ' (allow network-bind (local ip "localhost:*") (local unix-socket))'
  + ' (allow network-inbound (local ip "localhost:*") (local unix-socket))'
  + ' (allow network-outbound (remote ip "localhost:*") (remote unix-socket))'

function readProject(text) {
  const config = JSON.parse(text)
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new Error('Project must be a JSON object')
  if (Object.keys(config).some(key => !['theme', 'shot', 'frame', 'screenshots'].includes(key))) {
    throw new Error('Project fields are theme, shot, frame and screenshots')
  }
  const { theme = 'ink-press', shot, frame, screenshots = {} } = config
  if (!spec.themes.includes(theme)) throw new Error('Unknown Ink Press theme')
  if (shot !== undefined && (typeof shot !== 'string' || !Object.hasOwn(spec.shots, shot))) {
    throw new Error('Unknown shot ID')
  }
  if (screenshots === null || typeof screenshots !== 'object' || Array.isArray(screenshots)) {
    throw new Error('Screenshots must map texture names to project-relative PNG files')
  }
  if (theme !== 'ink-press' && Object.keys(screenshots).length > 0) {
    throw new Error('Use the ink-press theme when supplying real screenshots')
  }
  for (const [name, path] of Object.entries(screenshots)) {
    if (!/^[a-z0-9][a-z0-9-]*\.png$/i.test(name) || typeof path !== 'string' || !/\.png$/i.test(path) || isAbsolute(path)) {
      throw new Error('Use a template texture name and a project-relative PNG file')
    }
  }
  const [from, frames] = shot === undefined ? [0, spec.frames] : spec.shots[shot]
  if (frame !== undefined && (!Number.isInteger(frame) || frame < 0 || frame >= frames)) {
    throw new Error('Preview frame is outside the selected shot')
  }
  return { theme, screenshots, from, frames, frame: frame ?? Math.min(60, frames - 1) }
}

function requireAbsolute(value, message) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(message)
  return value
}

function inside(root, target) {
  const path = relative(root, target)
  return path !== '' && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function useScreenshots(template, projectDir, screenshots) {
  for (const [name, path] of Object.entries(screenshots)) {
    const original = await realpath(resolve(projectDir, path))
    if (!inside(projectDir, original)) throw new Error('A screenshot resolves outside the project folder')
    const input = await stat(original)
    if (!input.isFile() || input.size < 8 || input.size > 20_000_000) throw new Error('Invalid screenshot size')
    const png = await readFile(original)
    if (!png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('Screenshot is not PNG')
    const texture = join(template, 'public', 'textures', 'live', name)
    if (!(await stat(texture)).isFile()) throw new Error('Unknown Ink Press texture')
    await writeFile(texture, png)
  }
}

// Each render owns a process group so cancellation stops Chrome and encoder descendants.
function runLocal(binary, args, cwd, env, signal) {
  signal.throwIfAborted()
  return new Promise((accept, reject) => {
    const child = spawn('/usr/bin/sandbox-exec', ['-p', localOnly, binary, ...args], {
      cwd, env, detached: true, stdio: ['ignore', process.stderr, process.stderr],
    })
    let hardStop
    const stopGroup = (kind) => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, kind) } catch (error) {
          if (error?.code !== 'ESRCH') child.kill(kind)
        }
      }
    }
    const cancel = () => {
      stopGroup('SIGTERM')
      hardStop = setTimeout(() => stopGroup('SIGKILL'), 3000)
    }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(hardStop)
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) {
        stopGroup('SIGKILL')
        reject(signal.reason)
      } else if (code === 0) accept(undefined)
      else {
        stopGroup('SIGKILL')
        reject(new Error('Local renderer failed. See the diagnostic shown above'))
      }
    })
  })
}

async function userFfmpeg() {
  const explicit = process.env.OCTOPUS_MEDIA_HOME
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const prefix = explicit ?? (await readFile(join(home, 'media', 'user-runtime-home'), 'utf8')
    .catch((error) => {
      if (error?.code !== 'ENOENT') throw error
      throw new Error('Set up FFmpeg with 设置视频工具.command before exporting')
    })).trim()
  const bin = join(requireAbsolute(prefix, 'The FFmpeg prefix must be absolute'), 'bin', 'ffmpeg')
  await access(bin, constants.X_OK)
  return bin
}

function mixArgs(template, picture, output, from, frames) {
  const seconds = frames / spec.fps
  const args = ['-nostdin', '-v', 'error', '-i', picture, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']
  const filters = []
  const labels = ['[1:a]']
  for (const [start, duration, asset, gain] of spec.audio) {
    const begin = Math.max(from, start)
    const end = Math.min(from + frames, start + duration)
    if (begin >= end) continue
    const index = labels.length + 1
    const label = `[cue${index}]`
    const delay = Math.round((begin - from) * 1000 / spec.fps)
    args.push('-i', join(template, 'public/audio', asset))
    filters.push(`[${index}:a]atrim=start=${(begin - start) / spec.fps}:duration=${(end - begin) / spec.fps},asetpts=PTS-STARTPTS,volume=${gain},adelay=${delay}:all=1${label}`)
    labels.push(label)
  }
  filters.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0,alimiter=limit=0.95[a]`)
  return [...args, '-filter_complex', filters.join(';'), '-map', '0:v', '-map', '[a]', '-c:v', 'copy',
    '-c:a', 'aac', '-t', String(seconds), '-movflags', '+faststart', output]
}

async function main() {
  const [mode, projectArg, outputArg, ...extra] = process.argv.slice(2)
  if (!['preview', 'render'].includes(mode) || !projectArg || !outputArg || extra.length > 0
    || !outputArg.endsWith(mode === 'preview' ? '.png' : '.mp4')) {
    throw new Error('Usage: node render.mjs preview project.json file.png | render project.json file.mp4')
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('This evaluation supports Apple Silicon macOS')
  const output = resolve(outputArg)
  const existing = await stat(output).catch((error) => {
    if (error?.code !== 'ENOENT') throw error
    return undefined
  })
  if (existing !== undefined) throw new Error('Choose an unused output filename')
  const project = await realpath(projectArg)
  const job = readProject(await readFile(project, 'utf8'))
  const source = await realpath(requireAbsolute(process.env.OCTOPUS_SHOTCRAFT_SOURCE, 'Set OCTOPUS_SHOTCRAFT_SOURCE to the locally installed Shotcraft clone'))
  const browser = requireAbsolute(process.env.OCTOPUS_SHOTCRAFT_BROWSER, 'Set OCTOPUS_SHOTCRAFT_BROWSER to a locally installed Chromium binary')
  await access(browser, constants.X_OK)
  const installed = join(source, 'template/node_modules')
  const cli = join(installed, '@remotion/cli/remotion-cli.js')
  await access(cli, constants.R_OK)
  for (const pkg of ['@remotion/cli', 'remotion']) {
    const manifest = JSON.parse(await readFile(join(installed, pkg, 'package.json'), 'utf8'))
    if (manifest.version !== spec.remotion) throw new Error(`The installed ${pkg} must be ${spec.remotion}`)
  }
  const cutter = mode === 'render' ? await userFfmpeg() : undefined
  const scratch = await mkdtemp(join(dirname(output), '.shotcraft-'))
  const lifetime = new AbortController()
  const stop = () => lifetime.abort(new Error('Render cancelled'))
  const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15 * 60_000)])
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const env = {
      HOME: homedir(), PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      TMPDIR: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    }
    const archive = join(scratch, 'pinned-template.tar')
    execFileSync('/usr/bin/git', ['-C', source, 'archive', '--format=tar', `--output=${archive}`, spec.revision, 'template'], { env })
    execFileSync('/usr/bin/tar', ['-xf', archive, '-C', scratch], { env })
    const template = join(scratch, 'template')
    await symlink(installed, join(template, 'node_modules'), 'dir')
    await useScreenshots(template, dirname(project), job.screenshots)
    const props = join(scratch, 'props.json')
    await writeFile(props, JSON.stringify({ theme: job.theme }))
    const extension = mode === 'preview' ? 'png' : 'mp4'
    const artifact = join(scratch, 'output.' + extension)
    const picture = join(scratch, 'picture.mp4')
    const common = [cli, mode === 'preview' ? 'still' : 'render', 'src/index.ts', spec.composition,
      mode === 'preview' ? artifact : picture, `--browser-executable=${browser}`, `--props=${props}`]
    const flags = mode === 'preview'
      ? [`--frame=${job.from + job.frame}`]
      : [`--frames=${job.from}-${job.from + job.frames - 1}`, '--muted']
    await runLocal(process.execPath, [...common, ...flags], template, env, signal)
    if (cutter !== undefined) await runLocal(cutter, mixArgs(template, picture, artifact, job.from, job.frames), template, env, signal)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(artifact)) hash.update(chunk)
    signal.throwIfAborted()
    await link(artifact, output)
    console.log(JSON.stringify({ path: output, sha256: hash.digest('hex'), revision: spec.revision }))
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    await rm(scratch, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Local Shotcraft evaluation failed')
  process.exitCode = 1
}
