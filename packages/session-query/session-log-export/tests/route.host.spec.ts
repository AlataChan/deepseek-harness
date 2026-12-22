import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { BrowserAuth } from '@deepseek-ai/dsh-client-connection/src/browser-auth.ts'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  Config,
  SESSION_LOG_FILENAME,
  SESSION_LOG_EXPORT_PATH,
  apply,
  inject,
} from '../src/index.ts'

const sid = (value: string): SessionId => value as SessionId

function readHandle(id: string): SessionHandle {
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 1,
    isSeeded: false,
    cwd: '/workspace',
    delegationDepth: 0,
  }
  return {
    id: header.id,
    header,
    access: 'read',
    read: async () => ({ eventState: 'detached', events: [] }),
    close: async () => {},
  } as unknown as SessionHandle
}

async function mounted(withServices: boolean): Promise<{
  readonly connection: HostConnectionService
  readonly dispose: () => Promise<void>
}> {
  const ctx = new Context()
  ctx.provide('commands', { register: () => () => {} } as never)
  if (withServices) {
    ctx.provide('sessionQuery', {
      traceSession: async () => ({ descendants: [] }),
    } as never)
    ctx.provide('sessionPersistence', {
      stat: async (id: SessionId) => ({ header: readHandle(String(id)).header }),
      open: async (id: SessionId) => readHandle(String(id)),
    } as never)
    ctx.provide('attachments', {
      readImage: async () => { throw new Error('fixture has no images') },
    } as never)
  }
  const connection = new HostConnectionService(ctx, [], {} as BrowserAuth)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber
  return { connection, dispose: () => fiber.dispose() }
}

describe('Session log export Fetch route', () => {
  it('registers one GET/HEAD route and removes it with the plugin fiber', async () => {
    const { connection, dispose } = await mounted(true)
    const shared = connection.createSharedFetchHandler('/api')

    const response = await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`,
    ))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()))
    expect(strFromU8(files[SESSION_LOG_FILENAME] as Uint8Array)).toContain('"id":"session-1"')

    const head = await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`, { method: 'HEAD' },
    ))
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()

    await dispose()
    expect((await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`,
    ))).status).toBe(404)
  })

  it('validates the query before reporting missing export services', async () => {
    const { connection, dispose } = await mounted(false)
    const shared = connection.createSharedFetchHandler('/api')
    expect((await shared.fetch(new Request(`http://host${SESSION_LOG_EXPORT_PATH}`))).status).toBe(400)
    expect((await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1&includeDescendants=1`,
    ))).status).toBe(400)
    expect((await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`,
    ))).status).toBe(500)
    await dispose()
  })

  it('validates the compression level', () => {
    expect(Config({})).toEqual({ compressionLevel: 6 })
    expect(Config({ compressionLevel: 0 })).toEqual({ compressionLevel: 0 })
    expect(Config({ compressionLevel: 9 })).toEqual({ compressionLevel: 9 })
    for (const compressionLevel of [-1, 10, 1.5]) {
      expect(() => Config({ compressionLevel } as never)).toThrow()
    }
  })

  it('rejects stale-lineage reserved desktop-assist descendants and reads zero hidden attachments in parent ZIPs', async () => {
    for (const variant of ['parentSession', 'origin', 'isSeeded', 'idMismatch'] as const) {
      const ctx = new Context()
      ctx.provide('commands', { register: () => () => {} } as never)
      const rootHeader: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id: sid('parent-1'),
        createdAt: 1,
        isSeeded: false,
        cwd: '/workspace',
        delegationDepth: 0,
      }
      const queryChildHeader: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id: sid('child-assist-1'),
        createdAt: 2,
        isSeeded: false,
        cwd: '/workspace',
        parentSession: sid('parent-1'),
        origin: 'subagent',
        delegationDepth: 1,
      }
      const storedChildHeader: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id: variant === 'idMismatch' ? sid('child-other') : sid('child-assist-1'),
        createdAt: 2,
        isSeeded: variant === 'isSeeded',
        agentPreset: 'desktop-assist',
        ...(variant === 'parentSession' ? { parentSession: sid('parent-1') } : {}),
        ...(variant === 'origin' ? { origin: 'subagent' as const } : {}),
        delegationDepth: 0,
      }
      const childImageEvent = {
        seq: 0,
        time: 3,
        type: 'user/message',
        data: {
          content: [{
            type: 'image',
            attachment: {
              attachmentId: 'sha256:hidden-assist-image',
              mediaType: 'image/png',
              bytes: 4,
              width: 1,
              height: 1,
            },
          }],
        },
      }
      let imageReads = 0
      const assistPolicy = {
        evaluateHeader: (header: SessionHeader) => ({
          visible: header.agentPreset === 'desktop-assist'
            && header.cwd === undefined
            && !header.isSeeded
            && header.parentSession === undefined
            && header.origin === undefined
            && String(header.id) === 'child-assist-1',
          readOnly: true,
        }),
      }
      ctx.provide('agentPresets', {
        readOnlyHistoryPolicyFor: (preset: string | undefined) => (preset === 'desktop-assist' ? assistPolicy : undefined),
      } as never)
      ctx.provide('sessionQuery', {
        traceSession: async () => ({
          descendants: [{ session: { header: queryChildHeader }, descendants: [] }],
        }),
      } as never)
      ctx.provide('sessionPersistence', {
        open: async (id: SessionId) => {
          const isRoot = String(id) === 'parent-1'
          const header = isRoot ? rootHeader : storedChildHeader
          return {
            id: header.id,
            header,
            access: 'read',
            read: async () => ({
              eventState: 'detached',
              events: isRoot ? [] : [childImageEvent],
            }),
            close: async () => {},
          } as never
        },
      } as never)
      ctx.provide('attachments', {
        readImage: async () => {
          imageReads += 1
          return { data: new Uint8Array([1, 2, 3, 4]) }
        },
      } as never)

      const connection = new HostConnectionService(ctx, [], {} as BrowserAuth)
      const fiber = ctx.plugin({ inject: [...inject], apply })
      await fiber
      try {
        const shared = connection.createSharedFetchHandler('/api')
        const direct = await shared.fetch(new Request(
          `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=child-assist-1`,
        ))
        expect(direct.status).toBe(404)

        const parentZip = await shared.fetch(new Request(
          `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=parent-1&includeDescendants=true`,
        ))
        expect(parentZip.status).toBe(200)
        const files = unzipSync(new Uint8Array(await parentZip.arrayBuffer()))
        expect(Object.keys(files)).toEqual([SESSION_LOG_FILENAME])
        expect(imageReads).toBe(0)
      } finally {
        await fiber.dispose()
      }
    }
  })
})
