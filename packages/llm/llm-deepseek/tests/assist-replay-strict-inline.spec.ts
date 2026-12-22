import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId, ImageVariantId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import {
  createDeveloperMessage,
  createUserMessage,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DeepSeekAdapter } from '../src/adapter.ts'
import { resolveAdapterOptions } from '../src/config.ts'
import { DeepSeekFileStore } from '../src/file-store.ts'
import { DeepSeekFileId, DeepSeekFileScope } from '../src/file-id.ts'
import { serialize } from '../src/serialize.ts'
import type { DeepSeekPreDispatchRequest } from '../src/types.ts'
import { requestImageStore, server, sse } from './helpers.ts'

const APPROVED_ASSIST_MODEL = 'deepseek-flash'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=',
  'base64',
)

const textEvents = [
  { type: 'message_start', message: { id: 'msg_1', model: APPROVED_ASSIST_MODEL, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
]

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) await cleanups.pop()!()
})

function makeImageRef(id: string): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(id),
    mediaType: 'image/png',
    bytes: PNG_1X1.length,
    width: 1,
    height: 1,
    name: 'crop.png',
  }
}

describe('llm-deepseek strict inline, cancellation, metadata, and serialize branch coverage', () => {
  it('rejects file attachment blocks in strict inlineImagesOnly mode before dispatch', async () => {
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())

    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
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
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{
              type: 'file',
              attachment: {
                attachmentId: AttachmentId('att-file-pdf'),
                mediaType: 'application/pdf',
                bytes: 9,
                name: 'doc.pdf',
              },
            }],
          }),
        ],
      })) {
        // consume stream
      }
    }

    await expect(run()).rejects.toThrow(/rejects file attachment blocks/)
    expect(http.requests).toHaveLength(0)
  })

  it('rejects async beforeDispatch in strict inlineImagesOnly mode when assertDispatchSync is omitted', async () => {
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())

    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: async () => {
        await Promise.resolve()
      },
    })

    const run = async (): Promise<void> => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        sessionId: SessionId('sess-async-guard'),
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'hello' }],
          }),
        ],
      })) {
        // consume stream
      }
    }

    await expect(run()).rejects.toThrow(/requires assertDispatchSync/)
    expect(http.requests).toHaveLength(0)
  })

  it('invokes beforeDispatch without sessionId, handles cancellation during async beforeDispatch, and enforces assertDispatchSync', async () => {
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())

    const seen: DeepSeekPreDispatchRequest[] = []
    const controller = new AbortController()
    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: async (req) => {
        seen.push(req)
        controller.abort(new LlmError('cancelled during pre-dispatch', 'ABORTED'))
      },
      assertDispatchSync: () => {},
    })

    const run = async (): Promise<void> => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        signal: controller.signal,
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'check cancellation' }],
          }),
        ],
      })) {
        // consume stream
      }
    }

    await expect(run()).rejects.toThrow()
    expect(seen).toHaveLength(1)
    expect(seen[0]?.sessionId).toBeUndefined()
    expect(seen[0]?.attempt).toBe(1)
    expect(http.requests).toHaveLength(0)
  })

  it('rejects tool-removal in strict mode via serialize and emits tool-changes beta for tool-removal in standard mode', async () => {
    const connection = resolveAdapterOptions({
      baseURL: 'http://127.0.0.1:1/anthropic',
      models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
    })
    const imgRef = makeImageRef('att-file-1')
    const versions = new Map([[imgRef.attachmentId, {
      attachment: imgRef,
      variantId: ImageVariantId('var-1'),
      mediaType: 'image/png' as const,
      data: PNG_1X1,
      bytes: PNG_1X1.length,
      width: 1,
      height: 1,
      depth: 'uchar' as const,
      space: 'srgb' as const,
      hasAlpha: false,
    }]])

    /* Serialize with explicit fileIds emits file_id source block. */
    const withFile = serialize(
      {
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'image', attachment: imgRef }],
          }),
        ],
      },
      connection,
      [
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: imgRef }],
        }),
      ],
      versions,
      () => undefined,
      undefined,
      new Map([[imgRef.attachmentId, 'file_abc123' as DeepSeekFileId]]),
      { omitImageHandleText: true },
    )
    expect(withFile.messages[0]?.content).toEqual([
      { type: 'image', source: { type: 'file', file_id: 'file_abc123' } },
    ])

    /* Serialize rejects tool-removal when disallowToolChanges is true. */
    const removalHistory = [
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'first' }],
      }),
      createDeveloperMessage({
        source: { kind: 'tool-registry' },
        content: [{ type: 'tool-removal', toolName: 'observe_app' }],
      }),
    ]
    expect(() => serialize(
      {
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        messages: removalHistory,
      },
      connection,
      removalHistory,
      new Map(),
      () => undefined,
      undefined,
      undefined,
      { disallowToolChanges: true },
    )).toThrow(/tool-removal in fixed-tool strict mode/)

    /* Standard mode emits anthropic-beta when developer message contains tool-removal. */
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())
    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    })

    for await (const _chunk of llm.stream({
      provider: 'deepseek-official',
      model: APPROVED_ASSIST_MODEL,
      messages: removalHistory,
    })) {
      // consume stream
    }
    expect(http.requests).toHaveLength(1)
    expect(http.requests[0]?.headers['anthropic-beta']).toContain('tool-changes')
  })

  it('rethrows non-FileResolutionFailure errors from prepareFileIds and throws EMPTY_RESPONSE on null response body', async () => {
    const http = await server((res) => { res.end(sse(textEvents)) })
    cleanups.push(() => http.close())

    const imgRef = makeImageRef('att-err-1')
    const abortCtrl = new AbortController()
    const abortingFiles = new DeepSeekFileStore()
    vi.spyOn(abortingFiles, 'ensureUploaded').mockImplementation(async () => {
      abortCtrl.abort(new Error('aborted during files resolution'))
      throw abortCtrl.signal.reason
    })
    const llmWithBrokenFiles = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => requestImageStore(async ref => ({
        attachment: ref,
        variantId: ImageVariantId('var-err'),
        mediaType: 'image/png',
        data: PNG_1X1,
        bytes: PNG_1X1.length,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      })),
      resolveFiles: () => abortingFiles,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    })

    const runBrokenFiles = async (): Promise<void> => {
      for await (const _chunk of llmWithBrokenFiles.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        signal: abortCtrl.signal,
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'image', attachment: imgRef }],
          }),
        ],
      })) {
        // consume stream
      }
    }
    await expect(runBrokenFiles()).rejects.toMatchObject({ code: 'ABORTED' })

    /* Stub fetch to return a 200 Response with null body -> EMPTY_RESPONSE. */
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 200 }))
    const llmNullBody = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      inlineImagesOnly: true,
      beforeDispatch: () => {},
    })

    const runNullBody = async (): Promise<void> => {
      for await (const _chunk of llmNullBody.stream({
        provider: 'deepseek-official',
        model: APPROVED_ASSIST_MODEL,
        messages: [
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'empty body' }],
          }),
        ],
      })) {
        // consume stream
      }
    }
    await expect(runNullBody()).rejects.toThrow(/no response body/)

    /* Standard mode with uploaded fileId emits the files beta header. */
    const okFiles = new DeepSeekFileStore()
    vi.spyOn(okFiles, 'ensureUploaded').mockResolvedValue({
      record: {
        scope: DeepSeekFileScope('test-scope'),
        attachmentId: imgRef.attachmentId,
        fileId: DeepSeekFileId('file_uploaded_1'),
        variantId: ImageVariantId('var-ok'),
        bytes: PNG_1X1.length,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
      uploaded: true,
    })
    const llmWithFilesOk = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: APPROVED_ASSIST_MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '11111111-1111-4111-8111-111111111111' as AnonymousUserId,
      resolveAttachments: () => requestImageStore(async ref => ({
        attachment: ref,
        variantId: ImageVariantId('var-ok'),
        mediaType: 'image/png',
        data: PNG_1X1,
        bytes: PNG_1X1.length,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      })),
      resolveFiles: () => okFiles,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    })

    for await (const _chunk of llmWithFilesOk.stream({
      provider: 'deepseek-official',
      model: APPROVED_ASSIST_MODEL,
      messages: [
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: imgRef }],
        }),
      ],
    })) {
      // consume stream
    }
    expect(http.requests.at(-1)?.headers['anthropic-beta']).toContain('files-api')
  })
})
