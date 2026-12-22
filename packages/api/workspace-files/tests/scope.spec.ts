import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { describe, expect, it, vi } from 'vitest'
import WorkspaceFiles from '../src/index.ts'

const CAPS = {
  maxBytes: 1024,
  maxFileBytes: 1024,
  maxLines: 100,
  maxEntries: 100,
}

function header(id: SessionId, cwd?: string): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: 1,
    isSeeded: false,
    origin: 'subagent',
    ...cwd === undefined ? {} : { cwd },
  }
}

describe('Workspace Files Session scope lookup', () => {
  it('uses live or stored headers without an Agent and leaves with its plugin', async () => {
    const liveId = SessionId('live-subagent')
    const coldId = SessionId('cold-subagent')
    const fallbackId = SessionId('cold-without-cwd')
    const missingId = SessionId('missing')
    const roColdId = SessionId('assist-ro-cold')
    const roMalformedId = SessionId('assist-ro-malformed')
    const roLiveId = SessionId('assist-ro-live')
    const customRoId = SessionId('custom-ro-cold')
    const liveRoot = resolve('live-workspace')
    const coldRoot = resolve('cold-workspace')
    const fallbackRoot = resolve('fallback-workspace')
    const stat = vi.fn(async (id: SessionId) => {
      if (id === coldId) return { header: header(coldId, coldRoot) }
      if (id === fallbackId) return { header: header(fallbackId) }
      if (id === roColdId) {
        return {
          header: {
            version: SESSION_FORMAT_VERSION,
            id,
            createdAt: 1,
            isSeeded: false,
            agentPreset: 'desktop-assist',
          },
        }
      }
      if (id === roMalformedId) {
        return {
          header: {
            version: SESSION_FORMAT_VERSION,
            id,
            createdAt: 1,
            isSeeded: false,
            agentPreset: 'desktop-assist',
            cwd: coldRoot,
          },
        }
      }
      if (id === customRoId) {
        return {
          header: {
            version: SESSION_FORMAT_VERSION,
            id,
            createdAt: 1,
            isSeeded: false,
            agentPreset: 'custom-ro-preset',
            cwd: coldRoot,
          },
        }
      }
      return undefined
    })
    const ctx = new Context()
    ctx.provide('fs', {} as never)
    ctx.provide('sandboxPolicy', { workspaceRoot: fallbackRoot } as never)
    ctx.provide('sessionPersistence', { stat } as never)
    ctx.provide('agentPresets', {
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        preset === 'custom-ro-preset' ? { evaluateHeader: () => ({ visible: true, readOnly: true as const }) } : undefined,
    } as never)
    const sessions = await ctx.plugin(SessionStore)
    const typert = await ctx.plugin(TypertRegistry)
    const workspaceFiles = await ctx.plugin(WorkspaceFiles, CAPS)

    try {
      ctx.sessions.create(liveId, { meta: { cwd: liveRoot, origin: 'subagent' } })
      ctx.sessions.create(roLiveId, { meta: { agentPreset: 'desktop-assist', cwd: liveRoot } })
      expect(ctx.get('agents')).toBeUndefined()
      const lookup = ctx.typert.lookups.get('workspaceFileScope')
      expect(lookup).toMatchObject({
        parameter: 'workspaceFileScope',
        wire: 'workspaceFileScopeId',
        hostTypeSymbol: '@deepseek-ai/dsh-api-workspace-files#WorkspaceFileScope',
        wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
      })
      if (lookup === undefined) throw new Error('workspaceFileScope lookup did not register')

      await expect(lookup.resolve(liveId)).resolves.toEqual({ sessionId: liveId, workspaceRoot: liveRoot })
      expect(stat).not.toHaveBeenCalled()
      await expect(lookup.resolve(coldId)).resolves.toEqual({ sessionId: coldId, workspaceRoot: coldRoot })
      await expect(lookup.resolve(fallbackId)).resolves.toEqual({ sessionId: fallbackId, workspaceRoot: fallbackRoot })
      await expect(lookup.resolve(missingId)).resolves.toBeUndefined()
      // Reserved read-only history headers never receive a workspace root or sandbox fallback.
      await expect(lookup.resolve(roColdId)).resolves.toBeUndefined()
      await expect(lookup.resolve(roMalformedId)).resolves.toBeUndefined()
      await expect(lookup.resolve(roLiveId)).resolves.toBeUndefined()
      await expect(lookup.resolve(customRoId)).resolves.toBeUndefined()
      expect(stat.mock.calls.map(([id]) => id)).toEqual([
        coldId, fallbackId, missingId, roColdId, roMalformedId, customRoId,
      ])

      await workspaceFiles.dispose()
      expect(ctx.typert.lookups.get('workspaceFileScope')).toBeUndefined()
    } finally {
      await workspaceFiles.dispose()
      await sessions.dispose()
      await typert.dispose()
    }
  })
})
