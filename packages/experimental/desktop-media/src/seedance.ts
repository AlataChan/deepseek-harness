/** Fire-and-poll adapter for the domestic Volcengine Ark video API. */

import { setTimeout as delay } from 'node:timers/promises'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { MediaError } from './error.ts'
import type { CreateVideoTaskRequest, VideoImageInput, VideoWaitTiming } from './provider.ts'

import { SEEDANCE_BASE_URL, SEEDANCE_TASK_PATH, SEEDANCE_TARGET_PATTERN, seedanceBaseUrl } from './seedance-route.ts'

export { SEEDANCE_MODEL } from './seedance-route.ts'

/** Ark credential shared by the Host and the desktop Models card. */
export const ARK_API_KEY_REF = credentialRef('ARK_API_KEY')

/** Seedance parameters for generating an MP4 with no generated audio. */
export interface SeedanceRequest extends Pick<CreateVideoTaskRequest, 'prompt' | 'ratio' | 'duration' | 'images'> {
  readonly model: string
  readonly resolution: '480p' | '720p'
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

async function arkRequest(
  apiKey: string, baseUrl: string, path: string, signal: AbortSignal, fetchImpl: typeof fetch, body?: string,
): Promise<Record<string, unknown>> {
  const base = seedanceBaseUrl(baseUrl)
  if (base === undefined) throw new MediaError('provider-invalid', 'Seedance API URL must be HTTPS without credentials, query or fragment')
  const headers = new Headers({ Authorization: `Bearer ${apiKey}`, Accept: 'application/json' })
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  let response: Response
  try {
    response = await fetchImpl(`${base}${SEEDANCE_TASK_PATH}${path}`, {
      headers,
      method: body === undefined ? 'GET' : 'POST',
      signal,
      redirect: 'error',
      ...body === undefined ? {} : { body },
    })
  } catch {
    if (signal.aborted) throw signal.reason
    throw new MediaError('provider-http', body === undefined
      ? 'Seedance status query did not receive a response'
      : 'Seedance submission is unconfirmed. Check the Ark task list before submitting again.')
  }
  if (!response.ok) {
    const detail = object(object(await response.json().catch(() => undefined)).error)
    const code = typeof detail.code === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(detail.code)
      ? ` (${detail.code})` : ''
    if (detail.code === 'ModelNotOpen') {
      throw new MediaError('provider-http', 'Seedance HTTP 404 (ModelNotOpen). Enable the selected model or check the inference endpoint in the Ark project.')
    }
    const unknown = body !== undefined && response.status >= 500
      ? '. Submission may have succeeded. Check the Ark task list before submitting again.' : ''
    throw new MediaError('provider-http', `Seedance HTTP ${response.status}${code}${unknown}`)
  }
  return object(await response.json().catch(() => undefined))
}

function imageContent(image: VideoImageInput) {
  return {
    type: 'image_url',
    role: image.role === 'reference' ? 'reference_image' : image.role,
    image_url: { url: `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString('base64')}` },
  }
}

/**
 * Estimate yuan using Ark's published 16:9 examples for 2.0 without video inputs.
 * @param request - resolved duration and resolution.
 * @returns rounded estimate for approval and the session budget.
 */
export function estimateSeedanceYuan(request: Pick<SeedanceRequest, 'duration' | 'resolution'>): number {
  const fiveSecondCents = request.resolution === '480p' ? 231 : 497
  return Math.ceil(fiveSecondCents * request.duration / 5) / 100
}

/**
 * Validate Seedance format and duration before requesting approval.
 * @param request - resolved provider parameters.
 */
export function assertSeedanceFormat(request: Pick<SeedanceRequest, 'duration' | 'resolution'>): void {
  if (!Number.isInteger(request.duration) || request.duration < 4 || request.duration > 15) {
    throw new MediaError('provider-invalid', 'Seedance requires an integer duration from 4 to 15 seconds')
  }
  if (request.resolution !== '480p' && request.resolution !== '720p') {
    throw new MediaError('provider-invalid', 'Seedance resolution must be 480p or 720p')
  }
}

/**
 * Submit one Seedance video. An ambiguous response never triggers a second POST.
 * @param apiKey - Ark key.
 * @param request - selected generation settings and imported stills.
 * @param signal - job lifetime.
 * @param fetchImpl - HTTP implementation.
 * @param baseUrl - Ark API base address.
 * @returns Ark task id.
 */
export async function createSeedanceTask(
  apiKey: string, request: SeedanceRequest, signal: AbortSignal, fetchImpl = fetch, baseUrl = SEEDANCE_BASE_URL,
): Promise<string> {
  assertSeedanceFormat(request)
  if (!SEEDANCE_TARGET_PATTERN.test(request.model)) {
    throw new MediaError('provider-invalid', 'Seedance requires a 2.0 model ID or an ep- inference endpoint ID')
  }
  if (request.prompt.trim() === '') throw new MediaError('provider-invalid', 'video prompt must be non-empty')
  const images = request.images ?? []
  const hasEndpoints = images.some(image => image.role !== 'reference')
  if (hasEndpoints && (images.length !== 2 || images[0]?.role !== 'first_frame' || images[1]?.role !== 'last_frame')) {
    throw new MediaError('image-mode-conflict', 'Seedance first/last mode requires one ordered pair')
  }
  if (images.length > 9) throw new MediaError('provider-invalid', 'Seedance accepts at most 9 reference images')
  const body = {
    model: request.model,
    content: [{ type: 'text', text: request.prompt }, ...images.map(imageContent)],
    duration: request.duration,
    resolution: request.resolution,
    ratio: hasEndpoints ? 'adaptive' : request.ratio,
    generate_audio: false,
  }
  const payload = JSON.stringify(body)
  if (Buffer.byteLength(payload) > 64_000_000) throw new MediaError('provider-invalid', 'Seedance request exceeds 64 MB')
  const result = await arkRequest(apiKey, baseUrl, '', signal, fetchImpl, payload)
  if (typeof result.id !== 'string' || result.id.trim() === '') {
    throw new MediaError('provider-invalid', 'Seedance returned no task ID. Check the Ark task list before submitting again.')
  }
  return result.id
}

type SeedanceStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired'

/**
 * Read a Seedance task, including its temporary HTTPS download address on success.
 * @param apiKey - Ark key.
 * @param taskId - Ark task id.
 * @param signal - job lifetime.
 * @param fetchImpl - HTTP implementation.
 * @param baseUrl - Ark API base address.
 * @returns status and download address, if supplied.
 */
export async function querySeedanceTask(
  apiKey: string, taskId: string, signal: AbortSignal, fetchImpl = fetch, baseUrl = SEEDANCE_BASE_URL,
): Promise<{ status: SeedanceStatus; downloadUrl?: string }> {
  const doc = await arkRequest(apiKey, baseUrl, `/${encodeURIComponent(taskId)}`, signal, fetchImpl)
  if (doc.id !== taskId) throw new MediaError('provider-invalid', 'Seedance returned a different task ID')
  const { status } = doc
  switch (status) {
    case 'queued':
    case 'running':
    case 'failed':
    case 'cancelled':
    case 'expired':
      return { status }
    case 'succeeded': {
      const url = object(doc.content).video_url
      if (typeof url !== 'string' || !url.startsWith('https://')) {
        throw new MediaError('provider-invalid', 'Seedance did not return an HTTPS video URL')
      }
      return { status, downloadUrl: url }
    }
    default:
      throw new MediaError('provider-invalid', 'Seedance returned an unknown task status')
  }
}

/**
 * Poll a known task within the local deadline, without resubmitting it.
 * @param apiKey - Ark key.
 * @param taskId - Ark task id.
 * @param signal - job lifetime.
 * @param timing - polling interval and deadline.
 * @param fetchImpl - HTTP implementation.
 * @param baseUrl - Ark API base address.
 * @returns HTTPS video URL.
 */
export async function waitForSeedanceTask(
  apiKey: string, taskId: string, signal: AbortSignal, timing: VideoWaitTiming, fetchImpl = fetch, baseUrl = SEEDANCE_BASE_URL,
): Promise<string> {
  const deadline = AbortSignal.timeout(timing.timeoutMs)
  const polling = AbortSignal.any([signal, deadline])
  try {
    while (true) {
      polling.throwIfAborted()
      const task = await querySeedanceTask(apiKey, taskId, polling, fetchImpl, baseUrl)
      if (task.downloadUrl !== undefined) return task.downloadUrl
      if (task.status !== 'queued' && task.status !== 'running') {
        throw new MediaError('task-failed', `Seedance task ${task.status}`)
      }
      await delay(timing.intervalMs, undefined, { signal: polling })
    }
  } catch (error) {
    if (deadline.aborted && !signal.aborted) {
      throw new MediaError('task-timeout', 'Seedance task did not finish before the local deadline')
    }
    throw error
  }
}
