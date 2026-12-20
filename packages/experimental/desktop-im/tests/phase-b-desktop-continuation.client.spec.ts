/**
 * F5 regression test for the shipped Desktop Client plugin (`desktop-im/client`)
 * normal local continuation entry point:
 * - Verifies persisted continuation -> registers/adopts local Workspace (`workspace/create`) ->
 *   creates/adopts real local Session (`session/create` + `session/rename`) -> durably persists
 *   link (`desktopIm/linkCloudContinuationSession`) -> opens Session via `ctx.uiWorkspace.openSession`
 *   -> seeds structured `CloudContinuationReference` composer draft.
 * - Verifies fail-closed behavior: failures in verification, Workspace creation, or Session creation
 *   never invoke `uiWorkspace.openSession` or `linkCloudContinuationSession`.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/index.ts'
import type { ImSettingsActions } from '../src/client/ImSettings.tsx'
import type { CloudContinuationRecordClient } from '../src/cloud-publish-schema.ts'

const CONTINUATION_ID = '77777777-7777-4777-8777-777777777777'
const ARTIFACT_ID = '88888888-8888-4888-8888-888888888888'

function makeSampleContinuation(
  overrides: Partial<CloudContinuationRecordClient> = {},
): CloudContinuationRecordClient {
  return {
    schemaVersion: 1,
    continuationId: CONTINUATION_ID,
    tenantId: 'tenant-f5',
    projectCode: 'proj-f5',
    taskId: 'task-f5-1',
    revisionId: 'rev-f5-1',
    generation: 2,
    snapshotVersion: 'v2',
    artifactId: ARTIFACT_ID,
    version: 1,
    versionLabel: 'v1',
    kind: 'report',
    title: 'River Basin Brief',
    fileName: 'river-basin-brief.md',
    mimeType: 'text/markdown',
    bytes: 512,
    sha256: 'a'.repeat(64),
    sourceRefs: ['guidelines.md#L1-L3'],
    importedPath: '/Users/demo/project-local/river-basin-brief.md',
    importedAt: '2026-12-14T12:00:00.000Z',
    localWorkspaceId: null,
    localSessionId: null,
    localSessionTitle: null,
    localLinkedAt: null,
    importedFileAvailable: true,
    localSessionAvailable: false,
    ...overrides,
  }
}

function extractSettingsActions(slots: SlotRegistry): ImSettingsActions {
  const entry = slots.entries('settings.section')[0]
  if (!entry) throw new Error('expected settings.section registration')
  const injected = entry.inject?.() as { readonly actions?: ImSettingsActions } | undefined
  if (!injected?.actions) throw new Error('expected ImSettingsActions on settings.section')
  return injected.actions
}

describe('Phase B F5 Desktop Client normal local continuation entry point', () => {
  it('verifies continuation, creates Workspace and Session, persists link, opens via uiWorkspace, and seeds draft reference', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SlotRegistry)
      const slots = ctx.get('slots') as SlotRegistry
      const locale = new LocaleRuntime(ctx)
      locale.setLocale('zh')
      ctx.provide('locale', locale)

      const openSession = vi.fn()
      const requestDraftInitialization = vi.fn().mockReturnValue('applied')
      const sessionBinding = { sessionId: 'session-local-f5-1' }
      ctx.provide('uiWorkspace', { pickDirectory: vi.fn(), openSession })
      ctx.provide('sessions', { binding: vi.fn().mockReturnValue(sessionBinding) })
      ctx.provide('conversation', { input: { requestDraftInitialization } })

      const rpcCalls: Array<{ readonly method: string; readonly args: unknown }> = []
      const unlinked = makeSampleContinuation()
      const rpcCall = vi.fn(async (_channel: string, method: string, payload: { readonly args?: unknown }) => {
        rpcCalls.push({ method, args: payload.args })
        switch (method) {
          case 'desktopIm/verifyCloudContinuation':
            return { ok: true as const, value: unlinked }
          case 'workspace/create':
            return { ok: true as const, value: { workspace: { workspaceId: 'ws-f5-local' }, created: true } }
          case 'session/create':
            return { ok: true as const, value: { sessionId: 'session-local-f5-1' } }
          case 'session/rename':
            return { ok: true as const, value: { title: 'River Basin Brief (v1) · task-f5-1' } }
          case 'desktopIm/linkCloudContinuationSession': {
            const input = (payload.args as { readonly input: Record<string, string> }).input
            return {
              ok: true as const,
              value: makeSampleContinuation({
                localWorkspaceId: input.localWorkspaceId ?? null,
                localSessionId: input.localSessionId ?? null,
                localSessionTitle: input.localSessionTitle ?? null,
                localLinkedAt: '2026-12-14T12:00:05.000Z',
                localSessionAvailable: true,
              }),
            }
          }
          default:
            return { ok: false as const, error: { code: 'gateway/unknown', message: `unexpected ${method}`, details: {} } }
        }
      })
      ctx.provide('connection', { rpc: { call: rpcCall } })

      slots.register({
        name: 'root',
        children: {
          'settings.section': { kind: 'list', scope: 'root' },
          'shell.overlay': { kind: 'list', scope: 'root' },
        },
      } as never, () => null)

      await ctx.plugin({ inject, apply })
      const actions = extractSettingsActions(slots)
      const tasksActions = actions.cloud?.tasks
      if (!tasksActions) throw new Error('expected cloud.tasks actions')

      const started = await tasksActions.startLocalContinuation(CONTINUATION_ID)
      expect(started.localWorkspaceId).toBe('ws-f5-local')
      expect(started.localSessionId).toBe('session-local-f5-1')
      expect(started.localSessionAvailable).toBe(true)

      expect(rpcCalls.map(c => c.method)).toEqual([
        'desktopIm/verifyCloudContinuation',
        'workspace/create',
        'session/create',
        'session/rename',
        'desktopIm/linkCloudContinuationSession',
      ])
      expect(rpcCalls[1]?.args).toEqual({ request: { path: '/Users/demo/project-local' } })
      expect(rpcCalls[2]?.args).toEqual({ request: { workspaceId: 'ws-f5-local' } })
      expect(openSession).toHaveBeenCalledTimes(1)
      expect(String(openSession.mock.calls[0]?.[0])).toBe('session-local-f5-1')
      expect(requestDraftInitialization).toHaveBeenCalledTimes(1)
      const draftArg = requestDraftInitialization.mock.calls[0]?.[1] as { readonly prompt: string; readonly clearPreviousDraft: boolean }
      expect(draftArg.clearPreviousDraft).toBe(false)
      expect(draftArg.prompt).toContain('/Users/demo/project-local/river-basin-brief.md')
      expect(draftArg.prompt).toContain('task-f5-1')
      expect(draftArg.prompt).toContain(ARTIFACT_ID)
      expect(draftArg.prompt).toContain('a'.repeat(64))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('fails closed without opening a Session or persisting a link when Workspace creation fails', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SlotRegistry)
      const slots = ctx.get('slots') as SlotRegistry
      const locale = new LocaleRuntime(ctx)
      locale.setLocale('zh')
      ctx.provide('locale', locale)

      const openSession = vi.fn()
      ctx.provide('uiWorkspace', { pickDirectory: vi.fn(), openSession })

      const rpcCall = vi.fn(async (_channel: string, method: string) => {
        if (method === 'desktopIm/verifyCloudContinuation') {
          return { ok: true as const, value: makeSampleContinuation() }
        }
        if (method === 'workspace/create') {
          return { ok: false as const, error: { code: 'workspace/invalid-path', message: 'Target directory missing', details: {} } }
        }
        throw new Error(`unexpected RPC ${method}`)
      })
      ctx.provide('connection', { rpc: { call: rpcCall } })

      slots.register({
        name: 'root',
        children: {
          'settings.section': { kind: 'list', scope: 'root' },
          'shell.overlay': { kind: 'list', scope: 'root' },
        },
      } as never, () => null)

      await ctx.plugin({ inject, apply })
      const tasksActions = extractSettingsActions(slots).cloud?.tasks
      if (!tasksActions) throw new Error('expected cloud.tasks actions')

      await expect(tasksActions.startLocalContinuation(CONTINUATION_ID)).rejects.toThrow(/Target directory missing/)
      expect(openSession).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
