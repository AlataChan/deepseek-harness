/** Authorized Stage 0 smoke for domestic MiniMax and Seedance 2.0. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, lstat, readFile, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { parseEnv } from 'node:util'
import {
  DEFAULT_MINIMAX_BASE_URL, createMinimaxTransport, createVideoTask, downloadProviderFile,
  synthesizeSpeech, waitForVideoTask,
} from '../packages/experimental/desktop-media/src/provider.ts'
import { createSeedanceTask, waitForSeedanceTask } from '../packages/experimental/desktop-media/src/seedance.ts'
import { SEEDANCE_BASE_URL, SEEDANCE_MODEL, SEEDANCE_TARGET_PATTERN, seedanceBaseUrl } from '../packages/experimental/desktop-media/src/seedance-route.ts'

const [approval, envPath, evidence, ffprobe, ...extra] = process.argv.slice(2)
const checkOnly = approval === '--check-seedance'
const seedanceOnly = approval === '--approve-seedance-5-yuan'
if (!envPath || (checkOnly ? evidence !== undefined : (
  (!seedanceOnly && approval !== '--approve-10-yuan') || !evidence || !ffprobe || !isAbsolute(ffprobe) || extra.length > 0
))) {
  console.error('Usage: node --import tsx/esm scripts/verify-video-workbench-providers.mjs <approval> <env-file> <private-evidence-dir> <absolute-ffprobe>')
  console.error('Approval: --approve-seedance-5-yuan (Seedance 2.0 only) or --approve-10-yuan (all checks)')
  console.error('Read-only access check: --check-seedance <env-file>')
  process.exit(2)
}

const config = parseEnv(await readFile(envPath, 'utf8'))
const miniKey = seedanceOnly ? undefined : config.MINIMAX_API_KEY?.trim()
const arkKey = (config.ARK_API_KEY ?? (config.url && seedanceBaseUrl(config.url) === SEEDANCE_BASE_URL ? config.key : undefined))?.trim()
const arkBase = seedanceBaseUrl(config.ARK_BASE_URL?.trim() || SEEDANCE_BASE_URL)
if (arkBase === undefined || !/^ark(?:\.[a-z0-9-]+)?\.volces\.com$/u.test(new URL(arkBase).host)) {
  throw new Error('The live verifier requires an official HTTPS Ark API address')
}
const endpoint = config.ARK_ENDPOINT_ID?.trim()
const model = config.ARK_MODEL_ID?.trim()
if (endpoint && model) throw new Error('Set one Ark target using ARK_ENDPOINT_ID or ARK_MODEL_ID')
const arkTarget = endpoint || model || SEEDANCE_MODEL
if (!SEEDANCE_TARGET_PATTERN.test(arkTarget) || (endpoint && !endpoint.startsWith('ep-')) || (model && model.startsWith('ep-'))) {
  throw new Error('Select a Seedance 2.0 model or an endpoint confirmed to serve Seedance 2.0')
}
if (checkOnly) {
  if (!arkKey) {
    console.log(JSON.stringify({ check: 'seedanceAccess', status: 'blocked', reason: 'credential missing' }))
    process.exit(1)
  }
  const query = new URL(arkBase + '/contents/generations/tasks')
  query.searchParams.set('page_size', '20')
  if (endpoint) query.searchParams.set('filter.model', endpoint)
  const response = await fetch(query, {
    headers: { Authorization: 'Bearer ' + arkKey }, redirect: 'error', signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined)
  const result = await response?.json().catch(() => undefined)
  const items = Array.isArray(result?.items) ? result.items : undefined
  console.log(JSON.stringify({
    check: 'seedanceAccess', httpStatus: response?.status, returnedTasks: items?.length,
    seedance2Tasks: items?.filter(item => typeof item?.model === 'string' && /^doubao-seedance-2-0(?:-|$)/u.test(item.model)).length,
  }))
  process.exit(response?.ok && items !== undefined ? 0 : 1)
}
const output = await lstat(evidence)
if (!output.isDirectory() || (output.mode & 0o077) !== 0) throw new Error('Evidence must be a private local directory')
const probeOptions = { encoding: 'utf8', timeout: 30_000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }
if (spawnSync(ffprobe, ['-version'], probeOptions).status !== 0) throw new Error('ffprobe failed to start')
const prompt = 'Static wide view of a matte green ceramic cup on a wood table in daylight. No people, logos, or text.'
const timing = { intervalMs: 5_000, timeoutMs: 360_000 }

// These conservative reservations cover exactly one fixed request per row.
// The provider bills independently of this local ceiling.
const reservedFen = { image: 5, speech: 5, minimaxVideo: 300, seedanceVideo: 500 }
const totalFen = seedanceOnly ? reservedFen.seedanceVideo : Object.values(reservedFen).reduce((total, amount) => total + amount, 0)
if (totalFen > (seedanceOnly ? 500 : 1000)) throw new Error('Smoke request reservations exceed the approved ceiling')

const evidencePath = join(evidence, 'provider-evidence.jsonl')
await appendFile(evidencePath, '', { mode: 0o600 })
process.umask(0o077)

async function record(row) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...row })
  await appendFile(evidencePath, line + '\n')
  console.log(line)
}

async function run(name, enabled, execute) {
  if (!enabled) {
    await record({ check: name, status: 'blocked', reason: 'credential missing' })
    process.exitCode = 1
    return
  }
  try {
    await writeFile(join(evidence, name + '.reserved'), String(reservedFen[name]), { flag: 'wx' })
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    await record({ check: name, status: 'blocked', reason: 'existing reservation, no resubmission' })
    process.exitCode = 1
    return
  }
  await record({ check: name, status: 'reserved', fen: reservedFen[name] })
  try {
    const facts = await execute()
    await record({ check: name, status: 'passed', ...facts })
  } catch (error) {
    // Keep the reservation and redact the provider body and any signed URL.
    const safeDetail = error instanceof Error
      ? error.message.match(/^(?:Seedance|Image-01|MiniMax) HTTP \d{3}(?: \([A-Za-z0-9_.-]{1,80}\))?/)?.[0]
      : undefined
    await record({ check: name, status: 'failed', code: error?.code, detail: safeDetail })
    process.exitCode = 1
  }
}

async function commitMedia(name, stream, write) {
  const final = join(evidence, name)
  const temporary = final + '.part'
  await write(temporary)
  const probe = spawnSync(ffprobe, [
    '-v', 'error', '-select_streams', stream, '-show_entries', 'stream=codec_name',
    '-of', 'csv=p=0', temporary,
  ], probeOptions)
  if (probe.status !== 0 || !probe.stdout.trim()) throw Object.assign(new Error('Media validation failed'), { code: 'media-invalid' })
  const bytes = await readFile(temporary)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await rename(temporary, final)
  return { filename: name, bytes: bytes.length, sha256, codec: probe.stdout.trim() }
}

const strictlyHttps = async (input, options) => {
  if (typeof input !== 'string' || new URL(input).protocol !== 'https:') throw new Error('Expected HTTPS provider URL')
  return fetch(input, { ...options, redirect: 'error' })
}

function asset(name, url, signal, stream = 'v:0') {
  if (!url) throw Object.assign(new Error('Missing asset URL'), { code: 'missing-url' })
  return commitMedia(name, stream, dest => downloadProviderFile({ fetch: strictlyHttps }, url, dest, signal))
}

const image = seedanceOnly ? undefined : run('image', miniKey, async () => {
  const signal = AbortSignal.timeout(90_000)
  const response = await strictlyHttps(DEFAULT_MINIMAX_BASE_URL + '/v1/image_generation', {
    method: 'POST', redirect: 'error', signal,
    headers: { Authorization: 'Bearer ' + miniKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'image-01', prompt, n: 1, aspect_ratio: '16:9', response_format: 'url' }),
  })
  if (!response.ok) throw new Error('Image-01 HTTP ' + response.status)
  const result = await response.json()
  if (result?.base_resp?.status_code !== 0) {
    const code = result?.base_resp?.status_code
    throw Object.assign(new Error('Image-01 request refused'), { code: Number.isInteger(code) ? code : 'invalid-json' })
  }
  const urls = result?.data?.image_urls
  if (!Array.isArray(urls) || urls.length !== 1 || typeof urls[0] !== 'string') {
    throw Object.assign(new Error('Expected one Image-01 URL'), { code: 'invalid-image-count' })
  }
  return { model: 'image-01', count: 1, ...await asset('image-01.jpg', urls[0], signal) }
})

const minimax = miniKey ? createMinimaxTransport({ apiKey: miniKey, fetch: strictlyHttps }) : undefined
const speech = seedanceOnly ? undefined : run('speech', minimax, async () => {
  const speech = await synthesizeSpeech(minimax, {
    model: 'speech-2.8-hd', text: '小绿鲸，公益活动回顾。', voiceId: 'male-qn-qingse',
  }, AbortSignal.timeout(90_000))
  const media = await commitMedia('minimax-speech.mp3', 'a:0', dest => writeFile(dest, speech.audio))
  return { model: 'speech-2.8-hd', usageCharacters: speech.usageCharacters, ...media }
})

const minimaxVideo = seedanceOnly ? undefined : run('minimaxVideo', minimax, async () => {
  const id = await createVideoTask(minimax, {
    model: 'MiniMax-H3-Max', prompt, ratio: '16:9', duration: 5, resolution: '768P', promptExpansionMode: 'disabled',
  }, AbortSignal.timeout(90_000))
  await writeFile(join(evidence, 'minimax-task-id'), id)
  const signal = AbortSignal.timeout(390_000)
  const task = await waitForVideoTask(minimax, id, signal, timing)
  return { model: 'MiniMax-H3-Max', outputSeconds: task.outputSeconds, ...await asset('minimax-h3-max.mp4', task.downloadUrl, signal) }
})

const seedanceVideo = run('seedanceVideo', arkKey, async () => {
  const id = await createSeedanceTask(arkKey, {
    model: arkTarget, prompt, ratio: '16:9', duration: 5, resolution: '480p',
  }, AbortSignal.timeout(90_000), strictlyHttps, arkBase)
  await writeFile(join(evidence, 'ark-task-id'), id)
  const signal = AbortSignal.timeout(390_000)
  const url = await waitForSeedanceTask(arkKey, id, signal, timing, strictlyHttps, arkBase)
  return { model: arkTarget, ...await asset('seedance-2-0.mp4', url, signal) }
})

await Promise.all([image, speech, minimaxVideo, seedanceVideo])
