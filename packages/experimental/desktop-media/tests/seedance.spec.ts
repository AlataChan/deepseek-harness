import { describe, expect, it, vi } from 'vitest'
import { createSeedanceTask, querySeedanceTask, SEEDANCE_MODEL, waitForSeedanceTask } from '../src/seedance.ts'

const signal = new AbortController().signal

describe('Seedance', () => {
  it('submits an MP4 with the first and last frame roles and an adaptive ratio', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 'cgt-test' }))
    const first = { role: 'first_frame' as const, mediaType: 'image/png' as const, bytes: Uint8Array.of(1) }
    await expect(createSeedanceTask('test-key', {
      model: SEEDANCE_MODEL,
      prompt: 'A short pan',
      duration: 5,
      resolution: '480p',
      ratio: '16:9',
      images: [first, { ...first, role: 'last_frame' }],
    }, signal, fetchImpl)).resolves.toBe('cgt-test')
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks')
    expect(init?.body).toBe(JSON.stringify({
      model: SEEDANCE_MODEL,
      content: [
        { type: 'text', text: 'A short pan' },
        { type: 'image_url', role: 'first_frame', image_url: { url: 'data:image/png;base64,AQ==' } },
        { type: 'image_url', role: 'last_frame', image_url: { url: 'data:image/png;base64,AQ==' } },
      ],
      duration: 5,
      resolution: '480p',
      ratio: 'adaptive',
      generate_audio: false,
    }))
  })

  it('rejects an overlong request and reports activation errors without resubmitting', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code: 'ModelNotOpen' } }, { status: 404 }))
    const request = {
      model: SEEDANCE_MODEL,
      prompt: 'A short pan',
      duration: 16,
      resolution: '480p',
      ratio: '16:9',
    } as const
    await expect(createSeedanceTask('test-key', request, signal, fetchImpl)).rejects.toMatchObject({ code: 'provider-invalid' })
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(createSeedanceTask('test-key', { ...request, duration: 4 }, signal, fetchImpl))
      .rejects.toThrow('Enable the selected model or check the inference endpoint in the Ark project')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('polls queued and running tasks until the CDN result is ready', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'cgt-test', status: 'queued' }))
      .mockResolvedValueOnce(Response.json({ id: 'cgt-test', status: 'running' }))
      .mockResolvedValueOnce(Response.json({ id: 'cgt-test', status: 'succeeded', content: { video_url: 'https://example.com/test' } }))
    await expect(waitForSeedanceTask('test-key', 'cgt-test', signal, { intervalMs: 1, timeoutMs: 1000 }, fetchImpl))
      .resolves.toBe('https://example.com/test')
    expect(fetchImpl.mock.calls.map(([, request]) => request?.method)).toEqual(['GET', 'GET', 'GET'])
  })

  it('submits and polls a custom inference endpoint on the configured Ark address', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'cgt-custom' }))
      .mockResolvedValueOnce(Response.json({ id: 'cgt-custom', status: 'running' }))
    const baseUrl = 'https://ark.example.test/api/plan/v3'
    await expect(createSeedanceTask('test-key', {
      model: 'ep-test', prompt: 'A shot', duration: 4, resolution: '480p', ratio: '16:9',
    }, signal, fetchImpl, baseUrl)).resolves.toBe('cgt-custom')
    await expect(querySeedanceTask('test-key', 'cgt-custom', signal, fetchImpl, baseUrl)).resolves.toEqual({ status: 'running' })
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toContain('"model":"ep-test"')
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${baseUrl}/contents/generations/tasks`, `${baseUrl}/contents/generations/tasks/cgt-custom`,
    ])
  })

  it('queries a task and reads the CDN URL without including it in an error', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'cgt-test', status: 'succeeded', content: { video_url: 'https://example.com/test' } }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'secret' } }, { status: 403 }))
    await expect(querySeedanceTask('test-key', 'cgt-test', signal, fetchImpl)).resolves.toMatchObject({
      status: 'succeeded', downloadUrl: 'https://example.com/test',
    })
    await expect(querySeedanceTask('test-key', 'cgt-test', signal, fetchImpl)).rejects.toThrow('Seedance HTTP 403')
  })
})
