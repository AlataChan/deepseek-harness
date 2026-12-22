import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId, ImageVariantId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  LlmError,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DeepSeekAdapter } from '../src/adapter.ts'
import { resolveAdapterOptions } from '../src/config.ts'
import type { DeepSeekPreDispatchRequest } from '../src/types.ts'
import { requestImageStore, server, sse } from './helpers.ts'

const APPROVED_ASSIST_MODEL = 'deepseek-flash'

const assistTextEvents = [
  { type: 'message_start', message: { id: 'msg_assist_1', model: APPROVED_ASSIST_MODEL, usage: { input_tokens: 12, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello 世界' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
]

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=',
  'base64',
)

const PNG_1X1_BASE64 = PNG_1X1.toString('base64')

function makeImageRef(id: string): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(id),
    mediaType: 'image/png',
    bytes: PNG_1X1.length,
    width: 1,
    height: 1,
    name: 'masked-crop.png',
  }
}

function makeFakeAttachments() {
  return requestImageStore(async ref => ({
    attachment: ref,
    variantId: ImageVariantId('var-1'),
    mediaType: 'image/png',
    data: PNG_1X1,
    bytes: PNG_1X1.length,
    width: 1,
    height: 1,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: false,
  }))
}

describe('DeepSeekAdapter strict inline-only and pre-dispatch gate (desktop-assist)', () => {
  it('bypasses Files API and prepareExtensions, omits handle text and paths in user and tool-result images, and verifies exact received bytes and headers', async () => {
    const http = await server((res) => {
      res.end(sse(assistTextEvents))
    })
    cleanup.push(() => http.close())

    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-assist-strict-home-'))
    cleanup.push(() => rm(dshHome, { recursive: true, force: true }))

    const inspected: DeepSeekPreDispatchRequest[] = []
    const resolveImageAccess = vi.fn(() => ({ readonlyPath: '/Users/secret/private/crop.png' }))
    const prepareExtensionsSpy = vi.fn(async () => ({ fields: { injected_ext: true }, accept: async () => {} }))

    const imgRef = makeImageRef('att-masked-1')
    const toolCallId = ToolCallId('call-obs-1')

    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-managed-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => makeFakeAttachments(),
      resolveImageAccess,
      prepareExtensions: prepareExtensionsSpy,
      inlineImagesOnly: true,
      beforeDispatch: (req) => {
        if (!req.url.startsWith('http://127.0.0.1:')) {
          throw new LlmError(`Test endpoint guard rejected non-loopback URL: ${req.url}`, 'INVALID_REQUEST')
        }
        inspected.push(req)
      },
    })

    const chunks: string[] = []
    for await (const chunk of llm.stream({
      provider: 'deepseek-official',
      model: APPROVED_ASSIST_MODEL,
      sessionId: SessionId('sess-assist-1'),
      system: 'Sealed desktop assistance prompt.',
      messages: [
        createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'text', text: 'Check this window' },
            { type: 'image', attachment: imgRef },
          ],
        }),
        createAssistantMessage({
          source: { provider: 'deepseek-official', model: APPROVED_ASSIST_MODEL },
          content: [{ type: 'tool-call', id: toolCallId, name: 'observe_app', arguments: '{}' }],
        }),
        createToolResultMessage({
          callId: toolCallId,
          isError: false,
          content: [
            { type: 'text', text: '{"ok":true}' },
            { type: 'image', attachment: imgRef },
          ],
        }),
      ],
    })) {
      if (chunk.type === 'text-delta') chunks.push(chunk.text)
    }

    expect(chunks.join('')).toBe('Hello 世界')
    expect(http.requests.length).toBe(1)
    expect(http.requests[0]?.path).toBe('/anthropic/v1/messages')
    expect(inspected.length).toBe(1)

    /* Strict mode MUST NOT invoke prepareExtensions or resolveImageAccess at all! */
    expect(prepareExtensionsSpy).not.toHaveBeenCalled()
    expect(resolveImageAccess).not.toHaveBeenCalled()

    /* Assert headers and exact base64 bytes at the receiving loopback endpoint. */
    const received = http.requests[0]!
    expect(received.headers['x-deepseek-harness-user-id']).toBe('11111111-1111-4111-8111-111111111111')
    expect(received.headers['x-deepseek-harness-session-id']).toBe('sess-assist-1')
    expect(received.headers['anthropic-version']).toBe('2023-06-01')
    expect(received.headers['anthropic-beta']).toBeUndefined()
    expect(received.headers['x-deepseek-harness-compact']).toBeUndefined()

    const receivedJson = JSON.stringify(received.body)
    expect(receivedJson).not.toContain('/Users/secret')
    expect(receivedJson).not.toContain('att-masked-1')
    expect(receivedJson).not.toContain('file_id')
    expect(receivedJson).not.toContain('injected_ext')
    expect(receivedJson).toContain(`"data":"${PNG_1X1_BASE64}"`)

    /* Both direct user image AND nested tool-result image arrived as base64 only. */
    const base64Occurrences = receivedJson.split(PNG_1X1_BASE64).length - 1
    expect(base64Occurrences).toBe(2)

    /* Read-only user ID resolver MUST NOT create `.anonymous-user-id` in isolated DSH_HOME. */
    expect(existsSync(join(dshHome, '.anonymous-user-id'))).toBe(false)
  })

  it('rejects offloaded image blocks in BOTH direct user messages and nested tool results with zero HTTP requests', async () => {
    const http = await server((res) => {
      res.end(sse(assistTextEvents))
    })
    cleanup.push(() => http.close())

    const imgRef = makeImageRef('att-offloaded-1')
    const toolCallId = ToolCallId('call-obs-offload')

    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => makeFakeAttachments(),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: () => {},
    })

    /* 1. Direct user message with `{ type: 'image', offloaded: true }`. */
    await expect(async () => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-offload-direct'),
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [
              { type: 'text', text: 'Inspect offloaded image' },
              { type: 'image', attachment: imgRef, offloaded: true },
            ],
          }),
        ],
      })) { /* consume */ }
    }).rejects.toThrow(/rejects offloaded image placeholders/)
    expect(http.requests.length).toBe(0)

    /* 2. Nested tool-result message with `{ type: 'image', offloaded: true }`. */
    await expect(async () => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-offload-tool'),
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Inspect window' }],
          }),
          createAssistantMessage({
            source: { provider: 'deepseek-official', model: APPROVED_ASSIST_MODEL },
            content: [{ type: 'tool-call', id: toolCallId, name: 'observe_app', arguments: '{}' }],
          }),
          createToolResultMessage({
            callId: toolCallId,
            isError: false,
            content: [
              { type: 'text', text: '{"ok":true}' },
              { type: 'image', attachment: imgRef, offloaded: true },
            ],
          }),
        ],
      })) { /* consume */ }
    }).rejects.toThrow(/rejects offloaded image placeholders/)
    expect(http.requests.length).toBe(0)
  })

  it('rejects strict mode without beforeDispatch, rejects tool-addition, and prevents microtask revocation races', async () => {
    const http = await server((res) => {
      res.end(sse(assistTextEvents))
    })
    cleanup.push(() => http.close())

    /* 1. Strict mode without beforeDispatch fails closed with zero requests. */
    const llmNoHook = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({ baseURL: http.url }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
    })
    await expect(async () => {
      for await (const _chunk of llmNoHook.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-no-hook'),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })],
      })) { /* consume */ }
    }).rejects.toThrow(/requires a beforeDispatch/)
    expect(http.requests.length).toBe(0)

    /* 2. Historical tool-addition block is rejected locally (never triggers anthropic-beta). */
    let revoked = false
    const abortController = new AbortController()
    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({ baseURL: http.url }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: () => {
        if (revoked) throw new LlmError('grant revoked before dispatch', 'ABORTED')
      },
      assertDispatchSync: () => {
        if (revoked) throw new LlmError('grant revoked synchronously before fetch', 'ABORTED')
      },
    })

    await expect(async () => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-assist-2'),
        messages: [
          createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
          createDeveloperMessage({
            source: { kind: 'tool-change', headerId: 'hdr-1' },
            content: [{ type: 'tool-addition', toolName: 'propose_edit' }],
          }),
        ],
      })) { /* consume */ }
    }).rejects.toThrow(/fixed-tool strict mode/)
    expect(http.requests.length).toBe(0)

    /* 3. Microtask-queued revocation during async beforeDispatch is caught by assertDispatchSync + AbortSignal. */
    const llmAsyncMicrotask = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({ baseURL: http.url }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: async () => {
        queueMicrotask(() => {
          revoked = true
          abortController.abort(new LlmError('microtask revocation', 'ABORTED'))
        })
        await Promise.resolve()
      },
      assertDispatchSync: () => {
        if (revoked) throw new LlmError('blocked synchronously after async beforeDispatch', 'ABORTED')
      },
    })

    await expect(async () => {
      for await (const _chunk of llmAsyncMicrotask.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-assist-microtask'),
        signal: abortController.signal,
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })],
      })) { /* consume */ }
    }).rejects.toThrow(/aborted|revoked|blocked/i)
    expect(http.requests.length).toBe(0)
  })
})
