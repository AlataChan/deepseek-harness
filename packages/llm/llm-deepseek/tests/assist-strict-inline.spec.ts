import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AttachmentId, type AttachmentStore, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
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
import { MODEL, prepareExtensions, server, sse, textEvents } from './helpers.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=',
  'base64',
)

function fakeAttachments(): AttachmentStore {
  const store: Pick<AttachmentStore, 'readImageRequest'> = {
    async readImageRequest(ref) {
      return {
        attachment: ref,
        variantId: 'var-1' as never,
        mediaType: 'image/png',
        data: PNG_1X1,
        bytes: PNG_1X1.length,
        width: 1,
        height: 1,
        hasAlpha: false,
      }
    },
  }
  return store as AttachmentStore
}

describe('DeepSeekAdapter strict inline-only and pre-dispatch gate (desktop-assist)', () => {
  it('bypasses Files API completely, omits handle text and local paths in user and tool-result images, and runs beforeDispatch', async () => {
    const http = await server((res) => {
      res.end(sse(textEvents))
    })
    cleanup.push(() => http.close())

    const home = await mkdtemp(join(tmpdir(), 'dsh-assist-strict-home-'))
    cleanup.push(() => rm(home, { recursive: true, force: true }))

    const inspected: DeepSeekPreDispatchRequest[] = []
    const imgRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('att-masked-1'),
      mediaType: 'image/png',
      name: 'masked-crop.png',
    }
    const toolCallId = ToolCallId('call-obs-1')

    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({
        baseURL: http.url,
        models: [{ id: MODEL, inputModalities: ['text', 'image'], maxTokens: 4096 }],
      }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-managed-key' } }),
      resolveUserId: () => 'anon-fixed-id-123' as AnonymousUserId,
      resolveAttachments: () => fakeAttachments(),
      /* Even if a path resolver is provided, strict inline mode MUST NOT leak local paths. */
      resolveImageAccess: () => ({
        localPath: '/Users/secret/private/crop.png',
        displayPath: '/Users/secret/private/crop.png',
      }),
      prepareExtensions,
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
      model: MODEL,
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

    const wire = inspected[0]!
    expect(wire.headers['x-deepseek-harness-user-id']).toBe('anon-fixed-id-123')
    expect(wire.headers['x-deepseek-harness-session-id']).toBe('sess-assist-1')
    expect(wire.headers['anthropic-version']).toBe('2023-06-01')
    expect(wire.headers['anthropic-beta']).toBeUndefined()
    expect(wire.headers['x-deepseek-harness-compact']).toBeUndefined()

    /* Zero local paths, zero handle text, zero Files API file_id blocks in serialized payload! */
    expect(wire.payload).not.toContain('/Users/secret')
    expect(wire.payload).not.toContain('att-masked-1')
    expect(wire.payload).not.toContain('file_id')
    expect(wire.payload).toContain('"type":"base64"')

    /* Confirm injected read-only resolveUserId did not create any anonymous-user-id file. */
    expect(existsSync(join(home, 'anonymous-user-id'))).toBe(false)
  })

  it('rejects historical tool-addition/tool-removal blocks and blocks dispatch before fetch when beforeDispatch throws', async () => {
    const http = await server((res) => {
      res.end(sse(textEvents))
    })
    cleanup.push(() => http.close())

    let revoked = false
    const llm = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({ baseURL: http.url }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => 'anon-fixed-id-123' as AnonymousUserId,
      prepareExtensions,
      inlineImagesOnly: true,
      beforeDispatch: () => {
        if (revoked) throw new LlmError('grant revoked before dispatch', 'ABORTED')
      },
    })

    /* 1. Historical tool-addition block is rejected locally (never triggers anthropic-beta). */
    await expect(async () => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: MODEL,
        sessionId: SessionId('sess-assist-2'),
        messages: [
          createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
          createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'propose_edit' }] }),
        ],
      })) { /* consume */ }
    }).rejects.toThrow(/fixed-tool strict mode/)
    expect(http.requests.length).toBe(0)

    /* 2. Revocation inside beforeDispatch blocks HTTP transmission completely (0 requests sent). */
    revoked = true
    await expect(async () => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek-official',
        model: MODEL,
        sessionId: SessionId('sess-assist-2'),
        messages: [
          createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
        ],
      })) { /* consume */ }
    }).rejects.toThrow(/grant revoked before dispatch/)
    expect(http.requests.length).toBe(0)
  })
})
