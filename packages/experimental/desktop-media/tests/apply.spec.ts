import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from '../src/index.ts'
import { MEDIA_CREATION_PROMPT } from '../src/prompt.ts'
import { mediaProjectionDefinition } from '../src/projection.ts'

describe('host apply', () => {
  const dirs: string[] = []
  afterEach(async () => {
    vi.unstubAllEnvs()
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })
  it('registers projection, prompt, tools, and recovers on agent/created', async () => {
    const ctx = new Context()
    const registered: unknown[] = []
    const sections: Array<{ name: string; text: () => string }> = []
    const started: string[] = []
    const mediaState = {
      requests: {
        a: {
          requestId: 'r_a',
          kind: 'speech',
          stage: 'running',
          label: 'keep',
          inputHashes: [],
          estimatedYuan: 0.01,
          providerTaskId: 't1',
        },
      },
      artifacts: {},
    }
    ctx.provide('sessionProjections', {
      register(definition: unknown) {
        registered.push(definition)
        return {
          stateOf: () => mediaState,
          dispose: () => Promise.resolve(),
        }
      },
    })
    ctx.provide('systemPrompt', {
      section(entry: { name: string; text: () => string }) {
        sections.push(entry)
        return () => {}
      },
    })
    ctx.provide('tools', {
      register() { return () => {} },
    })
    ctx.provide('jobs', {
      start(input: { label: string }) {
        started.push(input.label)
        return 'job-1' as JobId
      },
    })
    const config = { ...plugin.Config({} as never) }
    delete config.mediaRuntimePath
    await plugin.apply(ctx, config)
    expect(registered).toContain(mediaProjectionDefinition)
    expect(sections[0]?.name).toBe('desktop-media:creation')
    expect(sections[0]?.text()).toBe(MEDIA_CREATION_PROMPT)

    const owner = { session: { id: 's-1' } } as unknown as Agent
    ctx.emit('agent/created', { agent: owner, source: 'resume' })
    expect(started).toEqual(['keep'])
  })

  it('skips optional seams and still recovers with no jobs', async () => {
    const ctx = new Context()
    await plugin.apply(ctx, plugin.Config({} as never))
    ctx.emit('agent/created', { agent: { session: { id: 's-1' } } as never, source: 'resume' })
    expect(plugin.name).toBe('experimental-desktop-media')
    expect(plugin.inject).toEqual(['tools', 'jobs', 'sessionProjections', 'systemPrompt', 'sessions'])
    expect(plugin.Config).toBeDefined()
  })

  it('guards project-referenced sessions from archival via workspace/session-archive-guard', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-media-apply-'))
    dirs.push(root)
    vi.stubEnv('DSH_HOME', root)
    const ctx = new Context()
    const createdWorkspaces: Array<{ id: string; title: string; path: string; sessionIds: SessionId[] }> = []
    ctx.provide('workspaceRegistry', {
      list: () => createdWorkspaces,
      get: (id: string) => createdWorkspaces.find(item => item.id === id),
      async create(path: string, title = 'default') {
        const item = {
          id: 'ws-default',
          title,
          path,
          sessionIds: [] as SessionId[],
          async attachSession(sid: SessionId) {
            item.sessionIds.push(sid)
          },
        }
        createdWorkspaces.push(item)
        return item
      },
    } as never)
    await plugin.apply(ctx, plugin.Config({} as never))
    const saved = await ctx.desktopMedia.videoProject({
      operation: { kind: 'create', createRequestId: 'guard-check', title: 'Guard', shots: [] },
    }, new AbortController().signal)
    if (saved.kind !== 'create' || saved.project.backingSessionId === undefined) {
      throw new Error('Expected backingSessionId')
    }
    const reason = await ctx.waterfall(
      'workspace/session-archive-guard',
      { sessionId: saved.project.backingSessionId },
      () => Promise.resolve(undefined),
    )
    expect(reason).toBe('this session is referenced by a video project')
    const unrelated = await ctx.waterfall(
      'workspace/session-archive-guard',
      { sessionId: SessionId('s-unrelated') },
      () => Promise.resolve(undefined),
    )
    expect(unrelated).toBeUndefined()
  })
})
