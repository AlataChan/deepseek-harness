import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId, ImageVariantId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmError,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DeepSeekAdapter } from '../src/adapter.ts'
import { resolveAdapterOptions } from '../src/config.ts'
import { DeepSeekFileId, DeepSeekFileScope } from '../src/file-id.ts'
import { DeepSeekFileStore } from '../src/file-store.ts'
import { serialize } from '../src/serialize.ts'
import type { DeepSeekPreDispatchRequest } from '../src/types.ts'
import { requestImageStore, server, sse } from './helpers.ts'

const APPROVED_ASSIST_MODEL = 'deepseek-flash'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=',
  'base64',
)
const PNG_1X1_BASE64 = PNG_1X1.toString('base64')

const textEvents = [
  { type: 'message_start', message: { id: 'msg_ev_1', model: APPROVED_ASSIST_MODEL, usage: { input_tokens: 8, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) await cleanups.pop()!()
})

function makeImageRef(id: string, bytes = PNG_1X1.length): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(id),
    mediaType: 'image/png',
    bytes,
    width: 1,
    height: 1,
    name: `${id}.png`,
  }
}

describe('DeepSeekAdapter strict image dispatch, redirects, bounds, cancellation, and retry re-authorization', () => {
  it('refuses HTTP 302 redirects locally without contacting the redirect target', async () => {
    const redirectTarget = await server((res) => {
      res.end(sse(textEvents))
    })
    cleanups.push(() => redirectTarget.close())

    const redirector = await server((res) => {
      res.statusCode = 302
      res.setHeader('location', `${redirectTarget.url}/v1/messages`)
      res.end()
    })
    cleanups.push(() => redirector.close())

    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: redirector.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: () => {},
    })

    const run = async (): Promise<void> => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-redirect'),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'no redirects' }] })],
      })) { /* consume */ }
    }

    await expect(run()).rejects.toMatchObject({ code: 'TRANSPORT' })
    expect(redirector.requests).toHaveLength(1)
    expect(redirectTarget.requests).toHaveLength(0)
  })

  it('rejects inline images exceeding base64 byte or count budgets or unavailable vision modality before beforeDispatch and fetch', async () => {
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())

    const beforeDispatchSpy = vi.fn()
    const oversizedBytes = Buffer.alloc(600, 0x41)
    const oversizedRef = makeImageRef('att-oversized', oversizedBytes.length)

    const llmTightBytes = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        maxInlineRequestImageBytes: 256,
        inlineImageOffloadByteQuantum: 256,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => requestImageStore(async ref => ({
        attachment: ref,
        variantId: ImageVariantId('var-big'),
        mediaType: 'image/png',
        data: oversizedBytes,
        bytes: oversizedBytes.length,
        width: 10,
        height: 10,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      })),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: beforeDispatchSpy,
    })

    const runOversized = async (): Promise<void> => {
      for await (const _chunk of llmTightBytes.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-oversized'),
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: oversizedRef }],
        })],
      })) { /* consume */ }
    }
    await expect(runOversized()).rejects.toMatchObject({ code: IMAGE_OFFLOAD_REQUIRED_CODE })
    expect(beforeDispatchSpy).not.toHaveBeenCalled()
    expect(http.requests).toHaveLength(0)

    /* Image count exceeding maxImagesPerRequest is rejected before beforeDispatch and fetch. */
    const refA = makeImageRef('att-count-a')
    const refB = makeImageRef('att-count-b')
    const llmTightCount = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        maxImagesPerRequest: 1,
        imageOffloadCountQuantum: 1,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => requestImageStore(async ref => ({
        attachment: ref,
        variantId: ImageVariantId('var-small'),
        mediaType: 'image/png',
        data: PNG_1X1,
        bytes: PNG_1X1.length,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      })),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: beforeDispatchSpy,
    })

    const runCount = async (): Promise<void> => {
      for await (const _chunk of llmTightCount.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-count'),
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [
            { type: 'image', attachment: refA },
            { type: 'image', attachment: refB },
          ],
        })],
      })) { /* consume */ }
    }
    await expect(runCount()).rejects.toMatchObject({ code: IMAGE_OFFLOAD_REQUIRED_CODE })
    expect(beforeDispatchSpy).not.toHaveBeenCalled()
    expect(http.requests).toHaveLength(0)

    /* Text-only model route rejects image input before beforeDispatch and fetch. */
    const llmTextOnlyModel = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => requestImageStore(async ref => ({
        attachment: ref,
        variantId: ImageVariantId('var-small'),
        mediaType: 'image/png',
        data: PNG_1X1,
        bytes: PNG_1X1.length,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      })),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: beforeDispatchSpy,
    })

    const runTextOnlyModel = async (): Promise<void> => {
      for await (const _chunk of llmTextOnlyModel.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-text-only-route'),
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: refA }],
        })],
      })) { /* consume */ }
    }
    await expect(runTextOnlyModel()).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    expect(beforeDispatchSpy).not.toHaveBeenCalled()
    expect(http.requests).toHaveLength(0)
  })

  it('rejects inline image input with UNSUPPORTED_CONTENT before beforeDispatch and fetch when attachment store is absent on a vision-capable model', async () => {
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())

    const beforeDispatchSpy = vi.fn()
    const imgRef = makeImageRef('att-no-store')

    for (const resolveAttachments of [undefined, () => undefined] as const) {
      const llm = new DeepSeekAdapter({
        options: () => resolveAdapterOptions({
          baseURL: http.url,
          models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
        }),
        resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
        resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
        ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
        prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
        inlineImagesOnly: true,
        beforeDispatch: beforeDispatchSpy,
      })

      const run = async (): Promise<void> => {
        for await (const _chunk of llm.stream({
          provider: 'deepseek-official',
          model: APPROVED_ASSIST_MODEL,
          sessionId: SessionId('sess-missing-store'),
          messages: [createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'image', attachment: imgRef }],
          })],
        })) { /* consume */ }
      }

      await expect(run()).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    }
    expect(beforeDispatchSpy).not.toHaveBeenCalled()
    expect(http.requests).toHaveLength(0)
  })

  it('aborts cleanly during async image preparation and auth resolution with zero beforeDispatch or HTTP traffic', async () => {
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())

    const beforeDispatchSpy = vi.fn()
    const imgRef = makeImageRef('att-abort-prep')
    const abortPrep = new AbortController()

    const llmAbortImages = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => requestImageStore(async (_ref, _target, signal) => {
        abortPrep.abort(new LlmError('revoked during image preparation', 'ABORTED'))
        signal?.throwIfAborted()
        throw new Error('unreachable')
      }),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: beforeDispatchSpy,
    })

    const runAbortImg = async (): Promise<void> => {
      for await (const _chunk of llmAbortImages.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        signal: abortPrep.signal,
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: imgRef }],
        })],
      })) { /* consume */ }
    }
    await expect(runAbortImg()).rejects.toMatchObject({ code: 'ABORTED' })
    expect(beforeDispatchSpy).not.toHaveBeenCalled()
    expect(http.requests).toHaveLength(0)

    /* Abort during resolveAuth stops before serialization, beforeDispatch, or fetch. */
    const abortAuth = new AbortController()
    const llmAbortAuth = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => {
        abortAuth.abort(new LlmError('revoked during auth', 'ABORTED'))
        return { headers: { 'x-api-key': 'test-key' } }
      },
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: beforeDispatchSpy,
    })

    const runAbortAuth = async (): Promise<void> => {
      for await (const _chunk of llmAbortAuth.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        signal: abortAuth.signal,
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })],
      })) { /* consume */ }
    }
    await expect(runAbortAuth()).rejects.toMatchObject({ code: 'ABORTED' })
    expect(beforeDispatchSpy).not.toHaveBeenCalled()
    expect(http.requests).toHaveLength(0)
  })

  it('exposes compaction headers and defer_loading tool metadata to beforeDispatch for local blocking and re-runs beforeDispatch on internal retry attempts', async () => {
    const http = await server((res, count) => {
      if (count === 1) {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          error: { type: 'invalid_request_error', message: 'file_id file_stale_1 not found' },
        }))
        return
      }
      res.end(sse(textEvents))
    })
    cleanups.push(() => http.close())

    /* 1. Compaction header and defer_loading tool metadata are visible in beforeDispatch and rejected before HTTP. */
    const seenStrict: DeepSeekPreDispatchRequest[] = []
    const llmStrict = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: (req) => {
        seenStrict.push(req)
        if ('x-deepseek-harness-compact' in req.headers) {
          throw new LlmError('blocked compaction header', 'INVALID_REQUEST')
        }
        if (req.payload.includes('"defer_loading"')) {
          throw new LlmError('blocked defer_loading tool field', 'INVALID_REQUEST')
        }
      },
    })

    const runCompaction = async (): Promise<void> => {
      for await (const _chunk of llmStrict.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        purpose: 'compaction',
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'compact' }] })],
      })) { /* consume */ }
    }
    await expect(runCompaction()).rejects.toThrow(/blocked compaction header/)

    const runDeferTool = async (): Promise<void> => {
      for await (const _chunk of llmStrict.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        tools: [{
          name: 'observe_app',
          description: 'Observe',
          parameters: { type: 'object', properties: {} },
          deferLoading: true,
        }],
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'tools' }] })],
      })) { /* consume */ }
    }
    await expect(runDeferTool()).rejects.toThrow(/blocked defer_loading tool field/)
    expect(seenStrict).toHaveLength(2)
    expect(http.requests).toHaveLength(0)

    /* 2. Internal Files-API retry re-invokes beforeDispatch with attempt=2; blocking attempt=2 stops the retry before fetch. */
    const imgRef = makeImageRef('att-retry-1')
    const store = new DeepSeekFileStore()
    vi.spyOn(store, 'ensureUploaded')
      .mockResolvedValueOnce({
        record: {
          scope: DeepSeekFileScope('scope-1'),
          attachmentId: imgRef.attachmentId,
          fileId: DeepSeekFileId('file_stale_1'),
          variantId: ImageVariantId('var-1'),
          bytes: PNG_1X1.length,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
        uploaded: false,
      })
      .mockResolvedValueOnce({
        record: {
          scope: DeepSeekFileScope('scope-1'),
          attachmentId: imgRef.attachmentId,
          fileId: DeepSeekFileId('file_fresh_2'),
          variantId: ImageVariantId('var-1'),
          bytes: PNG_1X1.length,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
        uploaded: true,
      })

    const attempts: number[] = []
    const llmRetry = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => requestImageStore(async ref => ({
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
      })),
      resolveFiles: () => store,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      beforeDispatch: (req) => {
        attempts.push(req.attempt)
        if (req.attempt === 2) {
          throw new LlmError('revoked before internal retry dispatch', 'ABORTED')
        }
      },
    })

    const runRetry = async (): Promise<void> => {
      for await (const _chunk of llmRetry.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: imgRef }],
        })],
      })) { /* consume */ }
    }
    await expect(runRetry()).rejects.toThrow(/revoked before internal retry dispatch/)
    expect(attempts).toEqual([1, 2])
    expect(http.requests).toHaveLength(1)
  })

  it('serialize omits handle text on user and tool-result images while keeping developer text updates and rejecting tool changes in strict mode', () => {
    const connection = resolveAdapterOptions({
      baseURL: 'http://127.0.0.1:1/anthropic',
      models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
    })
    const imgRef = makeImageRef('att-ser-1')
    const callId = ToolCallId('call-ser-1')
    const versions = new Map([[imgRef.attachmentId, {
      attachment: imgRef,
      variantId: ImageVariantId('var-ser-1'),
      mediaType: 'image/png' as const,
      data: PNG_1X1,
      bytes: PNG_1X1.length,
      width: 1,
      height: 1,
      depth: 'uchar' as const,
      space: 'srgb' as const,
      hasAlpha: false,
    }]])
    const accessSpy = vi.fn(() => ({ readonlyPath: '/private/secret/image.png' }))

    const history = [
      createUserMessage({
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'check form' },
          { type: 'image', attachment: imgRef },
        ],
      }),
      createDeveloperMessage({
        source: { kind: 'tool-registry' },
        content: [{ type: 'text', text: 'system notice' }],
      }),
      createAssistantMessage({
        source: { provider: 'deepseek-official', model: APPROVED_ASSIST_MODEL },
        content: [{ type: 'tool-call', id: callId, name: 'observe_app', arguments: '{}' }],
      }),
      createToolResultMessage({
        callId,
        isError: false,
        content: [{ type: 'image', attachment: imgRef }],
      }),
    ]

    const wire = serialize(
      { provider: 'deepseek-official', model: APPROVED_ASSIST_MODEL, messages: history },
      connection,
      history,
      versions,
      accessSpy,
      undefined,
      undefined,
      { omitImageHandleText: true, disallowToolChanges: true },
    )

    expect(accessSpy).not.toHaveBeenCalled()
    expect(wire.messages[0]?.content).toEqual([
      { type: 'text', text: 'check form' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1_BASE64 } },
    ])
    expect(wire.messages[1]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'system notice' }],
    })
    expect(wire.messages[3]?.content).toEqual([{
      type: 'tool_result',
      tool_use_id: callId,
      is_error: false,
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1_BASE64 } }],
    }])
  })
})
