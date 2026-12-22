/**
 * Read-only desktop assistance history on SessionController:
 * - cold list/search/page/follow/projections/attachment without activating Agents
 * - follow terminates cleanly right after the frozen snapshot with displayTitle
 * - direct mutation commands reject before Agent creation or side effects
 * - ordinary sessions remain fully writable (positive control)
 * - thin optional ctx.desktopAssist Recovery remotes sanitize DTOs and never activate Agents
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, MessageId } from '@deepseek-ai/dsh-llm'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { inspectApiSession } from '../src/agent.ts'
import type { SessionSkillCatalog } from '../src/skill-catalog.ts'
import { createSessionTestRemote, testSessionPersistence } from './test-remote.ts'

const sid = (id: string): SessionId => id as SessionId

let reqSeq = 1
function promptRequest(
  payload: Omit<SessionPromptRequest, 'requestId'>,
): SessionPromptRequest {
  return { ...payload, requestId: `ro-${String(reqSeq++)}` as SessionRequestId }
}

function makeHeader(id: string, createdAt: number, extra: Partial<SessionHeader> = {}): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt,
    isSeeded: false,
    ...extra,
  }
}

function userTurnEvents(text: string, imageRef?: ImageAttachmentRef): SessionEvent[] {
  const content = imageRef === undefined
    ? [{ type: 'text' as const, text }]
    : [{ type: 'text' as const, text }, { type: 'image' as const, attachment: imageRef }]
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 1001,
      data: createUserMessage({ content, source: { kind: 'user' } }),
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: SessionSeq(2), time: 1002, data: { turn: 1, reason: { kind: 'complete' } } },
  ] as SessionEvent[]
}

describe('SessionController read-only desktop assistance history', () => {
  it('serves cold list, follow with displayTitle, page, projections, and attachment without promoting or mutating', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)

    const imageRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('att-masked-1'),
      mediaType: 'image/png',
      bytes: 4,
      width: 10,
      height: 10,
    }

    const visibleReadOnly = makeHeader('assist-visible', 2000, { agentPreset: 'desktop-assist' })
    const hiddenReadOnly = makeHeader('assist-hidden', 1900, { agentPreset: 'desktop-assist' })
    const malformedWithCwd = makeHeader('assist-malformed', 1800, { agentPreset: 'desktop-assist', cwd: '/tmp/forbidden' })
    const ordinary = makeHeader('ordinary-1', 1500, { cwd: '/tmp/ordinary-proj' })
    const ordinaryNoCwd = makeHeader('ordinary-nocwd', 1400)

    const metas = [visibleReadOnly, hiddenReadOnly, malformedWithCwd, ordinary, ordinaryNoCwd]
    const eventsById = new Map<SessionId, SessionEvent[]>([
      [visibleReadOnly.id, userTurnEvents('Assist task prompt', imageRef)],
      [hiddenReadOnly.id, userTurnEvents('Unconfirmed task')],
      [malformedWithCwd.id, userTurnEvents('Malformed assist')],
      [ordinary.id, userTurnEvents('Ordinary prompt')],
      [ordinaryNoCwd.id, userTurnEvents('Hidden cold ordinary')],
    ])

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(metas),
      stat: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({
          header: meta,
          revision: SessionPersistenceRevision(`test:${id}:stat`),
          eventCount: eventsById.get(id)?.length ?? 0,
        })
      },
      inspect: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({ meta, events: eventsById.get(id) ?? [] })
      },
    }) as never)

    const readOnlyPolicy = {
      evaluateHeader: (header: SessionHeader) => {
        if (header.id === visibleReadOnly.id && header.cwd === undefined) {
          return { visible: true, readOnly: true as const, displayTitle: 'Training App' }
        }
        return { visible: false, readOnly: true as const }
      },
      prepareOperation: async () => readOnlyPolicy,
    }

    ctx.provide('agentPresets', {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => undefined),
      presetOf: vi.fn(() => undefined),
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        preset === 'desktop-assist' ? readOnlyPolicy : undefined,
      acquireScope: vi.fn(async () => undefined),
      serviceFor: vi.fn(() => undefined),
    } as never)

    const workspaceEntriesList = vi.fn(async () => ({
      path: '/tmp/ordinary-proj',
      root: '/tmp/ordinary-proj',
      entries: [],
      truncated: false,
    }))
    ctx.provide('workspaceEntries', { list: workspaceEntriesList } as never)

    const readImage = vi.fn(async (ref: ImageAttachmentRef) => ({
      ref,
      data: new Uint8Array([1, 2, 3, 4]),
    }))
    ctx.provide('attachments', {
      readImage,
      admitPromptContent: vi.fn(async (c: unknown) => c),
      imageLimits: {
        maxImageBytes: 1024 * 1024,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 4 * 1024 * 1024,
        maxImagePixels: 1_000_000,
        maxImageDimension: 2048,
        mediaTypes: ['image/png'],
      },
    } as never)
    const saveSelection = vi.fn(async () => undefined)
    const resumeSpy = vi.fn(async () => { throw new Error('resume must not be called for read-only history') })
    const createSpy = vi.fn(async () => { throw new Error('create must not be called for read-only history') })
    ctx.provide('agents', {
      get: () => undefined,
      list: () => [],
      isOwnedBy: () => false,
      resume: resumeSpy,
      create: createSpy,
    } as never)

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      saveDefaultModelSelection: saveSelection,
      cwd: '/tmp/ordinary-proj',
    })

    // 1. Listing exposes visible read-only entry with explicit readOnly + displayTitle, hides unconfirmed/malformed/no-cwd.
    const listed = await remote.list({})
    expect(listed.ok).toBe(true)
    if (!listed.ok) return
    expect(listed.value.items.map(item => item.sessionId)).toEqual([visibleReadOnly.id, ordinary.id])
    expect(listed.value.items[0]).toMatchObject({
      sessionId: visibleReadOnly.id,
      readOnly: true,
      displayTitle: 'Training App',
      blank: false,
      agentAvailable: false,
    })
    expect(listed.value.items[1]).not.toHaveProperty('readOnly')

    // 2. Follow yields frozen snapshot with readOnly + displayTitle and terminates immediately without promoting.
    const frames = []
    for await (const frame of remote.follow({
      address: { kind: 'session', sessionId: visibleReadOnly.id },
      assistantStream: true,
    })) {
      frames.push(frame)
    }
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      type: 'snapshot',
      header: {
        id: visibleReadOnly.id,
        readOnly: true,
        displayTitle: 'Training App',
      },
      cursor: 2,
    })
    expect(resumeSpy).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()
    expect(ctx.agents.get(visibleReadOnly.id)).toBeUndefined()

    // 3. Page & projections work cold for visible read-only; invisible read-only returns null / not-found.
    const paged = await remote.page({
      address: { kind: 'session', sessionId: visibleReadOnly.id },
      throughSeq: 2,
    })
    expect(paged.ok).toBe(true)
    const hiddenPage = await remote.page({
      address: { kind: 'session', sessionId: hiddenReadOnly.id },
      throughSeq: 2,
    })
    expect(hiddenPage).toMatchObject({ ok: false, error: { code: 'session/not-found' } })
    const visibleProj = await remote.projections({ sessionId: visibleReadOnly.id })
    expect(visibleProj.ok).toBe(true)
    if (visibleProj.ok) expect(visibleProj.value).not.toBeNull()
    const hiddenProj = await remote.projections({ sessionId: hiddenReadOnly.id })
    expect(hiddenProj).toEqual({ ok: true, value: null })

    // 4. Attachment read & inspectApiSession succeed for visible read-only (with cwd === undefined) and hide unconfirmed.
    const inspected = await inspectApiSession(ctx, visibleReadOnly.id)
    expect(inspected.meta.id).toBe(visibleReadOnly.id)
    expect(inspected.inheritedEventCount).toBe(SessionLogOffset(0))
    const attachment = await remote.attachment({
      sessionId: visibleReadOnly.id,
      attachmentId: imageRef.attachmentId,
    })
    expect(attachment.ok).toBe(true)
    expect(readImage).toHaveBeenCalledTimes(1)
    const hiddenAttachment = await remote.attachment({
      sessionId: hiddenReadOnly.id,
      attachmentId: imageRef.attachmentId,
    })
    expect(hiddenAttachment).toMatchObject({ ok: false, error: { code: 'session/not-found' } })

    // 5. Direct mutation commands reject BEFORE Agent creation or side effects.
    const queuePrompt = await remote.prompt(promptRequest({
      sessionId: visibleReadOnly.id,
      mode: 'queue',
      content: [{ type: 'text', text: 'mutating prompt' }],
    }))
    expect(queuePrompt).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    const steerPrompt = await remote.prompt(promptRequest({
      sessionId: visibleReadOnly.id,
      mode: 'steer',
      content: [{ type: 'text', text: 'mutating steer' }],
    }))
    expect(steerPrompt).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    const renameResult = await remote.rename({ sessionId: visibleReadOnly.id, title: 'New Title' })
    expect(renameResult).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    const selectModelResult = await remote.selectModel({
      sessionId: visibleReadOnly.id,
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(selectModelResult).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    expect(saveSelection).not.toHaveBeenCalled()

    const forkResult = await remote.fork({ sessionId: visibleReadOnly.id })
    expect(forkResult).toMatchObject({ ok: false, error: { code: 'session/fork-unavailable' } })

    const updateQueueResult = await remote.updateQueue({
      sessionId: visibleReadOnly.id,
      itemId: MessageId('msg-1'),
      action: { kind: 'remove' },
    })
    expect(updateQueueResult).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    const adoptCreate = await remote.create({
      sessionId: visibleReadOnly.id,
      cwd: '/tmp/ordinary-proj',
    })
    expect(adoptCreate).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    const reservedCreate = await remote.create({
      cwd: '/tmp/should-never-be-created-assist-dir',
      agentPreset: 'desktop-assist',
    })
    expect(reservedCreate).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    // Even a malformed reserved record with cwd refuses listEntries and never touches workspaceEntries.
    const entriesResult = await remote.listEntries({ sessionId: malformedWithCwd.id })
    expect(entriesResult).toMatchObject({ ok: false, error: { code: 'session/entries-unreadable' } })
    expect(workspaceEntriesList).not.toHaveBeenCalled()

    // Zero Agents were created or resumed across every read and rejected mutation.
    expect(resumeSpy).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()

    // 6. Positive controls: ordinary session accepts listEntries normally.
    const ordinaryEntries = await remote.listEntries({ sessionId: ordinary.id })
    expect(ordinaryEntries.ok).toBe(true)
    expect(workspaceEntriesList).toHaveBeenCalledTimes(1)
  })
})

describe('SessionController Recovery remotes', () => {
  it('returns unavailable when ctx.desktopAssist is absent and validates request boundaries', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const resumeSpy = vi.fn(async () => { throw new Error('resume must not be called') })
    const createSpy = vi.fn(async () => { throw new Error('create must not be called') })
    ctx.provide('agents', {
      get: () => undefined,
      list: () => [],
      isOwnedBy: () => false,
      resume: resumeSpy,
      create: createSpy,
    } as never)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    expect(await remote.readRecoveryActions({ kind: 'session', sessionId: sid('s-1') }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await remote.readRecoveryActions({ kind: 'orphaned' }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-1' }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })

    // Invalid requests reject with gateway/bad-request before touching any service.
    expect(await remote.readRecoveryActions({ kind: 'session', sessionId: sid('   ') }))
      .toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(await remote.readRecoveryActions({ kind: 'invalid' } as never))
      .toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid(''), actionId: 'act-1' }))
      .toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: '   ' }))
      .toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })

    expect(resumeSpy).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('sanitizes Recovery DTOs from optional ctx.desktopAssist, enforces eligibility, and honors cancellation', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)

    const readRecoveryActions = vi.fn(async (request: { kind: string; sessionId?: SessionId }, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error('aborted')
      if (request.kind === 'orphaned') {
        return {
          status: 'ok' as const,
          actions: [
            {
              sessionId: sid('orphan-1'),
              actionId: 'act-orphan-1',
              fieldLabel: 'Department',
              outcome: 'unresolved' as const,
              recoveryEligible: true,
              rawFieldValue: 'SECRET-VALUE',
              documentPath: '/Users/alice/secret.txt',
              credentialRef: 'secret-cred',
            },
            {
              sessionId: sid('orphan-2'),
              actionId: 'act-verified-ignored',
              fieldLabel: 'Contact',
              outcome: 'verified' as const,
              recoveryEligible: true,
            },
          ],
        }
      }
      if (request.sessionId === sid('s-unavail')) return { status: 'unavailable' as const }
      if (request.sessionId === sid('s-throws')) throw new Error('sqlite busy /private/path')
      if (request.sessionId === sid('s-remote-err')) throw new RemoteError('session/agent-busy', 'busy', { reason: 'busy' })
      return {
        status: 'ok' as const,
        actions: [
          {
            sessionId: sid('s-1'),
            actionId: 'act-1',
            fieldLabel: 'Department',
            outcome: 'unresolved' as const,
            recoveryEligible: true,
            targetPid: 9999,
            hash: 'deadbeef',
          },
          {
            sessionId: sid('s-1'),
            actionId: 'act-2',
            fieldLabel: 'Contact',
            outcome: 'verified' as const,
            // Even if upstream mistakenly flagged true, non-unresolved must clamp to false.
            recoveryEligible: true,
          },
          // Wrong sessionId and malformed entries are filtered out.
          {
            sessionId: sid('other-session'),
            actionId: 'act-foreign',
            fieldLabel: 'Other',
            outcome: 'unresolved' as const,
            recoveryEligible: true,
          },
          null,
          { sessionId: sid('s-1'), actionId: '', fieldLabel: 'Bad', outcome: 'unresolved', recoveryEligible: true },
        ],
      }
    })

    const runRecoveryCheck = vi.fn(async (request: { sessionId: SessionId; actionId: string }) => {
      if (request.actionId === 'act-empty') {
        return { status: 'checked' as const, empty: true, rawText: 'SHOULD_NOT_LEAK' }
      }
      if (request.actionId === 'act-filled') {
        return { status: 'checked' as const, empty: false }
      }
      if (request.actionId === 'act-manual') return { status: 'manual-inspection' as const }
      if (request.actionId === 'act-cancel') return { status: 'cancelled' as const }
      if (request.actionId === 'act-bad') return { status: 'bogus' } as never
      if (request.actionId === 'act-null') return null as never
      if (request.actionId === 'act-remote-err') throw new RemoteError('session/agent-busy', 'busy', { reason: 'busy' })
      throw new Error('helper failure /private/path')
    })

    ctx.provide('desktopAssist', { readRecoveryActions, runRecoveryCheck } as never)
    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    // Session query strictly projects sanitized DTO fields only (no raw values, paths, hashes, pids, credentials).
    const sessionRead = await remote.readRecoveryActions({ kind: 'session', sessionId: sid('s-1') })
    expect(sessionRead).toEqual({
      ok: true,
      value: {
        status: 'ok',
        actions: [
          {
            sessionId: sid('s-1'),
            actionId: 'act-1',
            fieldLabel: 'Department',
            outcome: 'unresolved',
            recoveryEligible: true,
          },
          {
            sessionId: sid('s-1'),
            actionId: 'act-2',
            fieldLabel: 'Contact',
            outcome: 'verified',
            recoveryEligible: false,
          },
        ],
      },
    })

    // Orphaned query returns only unresolved sanitized rows.
    const orphanRead = await remote.readRecoveryActions({ kind: 'orphaned' })
    expect(orphanRead).toEqual({
      ok: true,
      value: {
        status: 'ok',
        actions: [
          {
            sessionId: sid('orphan-1'),
            actionId: 'act-orphan-1',
            fieldLabel: 'Department',
            outcome: 'unresolved',
            recoveryEligible: true,
          },
        ],
      },
    })

    // Unavailable / thrown errors fail closed to unavailable without leaking details; RemoteError passes through.
    expect(await remote.readRecoveryActions({ kind: 'session', sessionId: sid('s-unavail') }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await remote.readRecoveryActions({ kind: 'session', sessionId: sid('s-throws') }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await remote.readRecoveryActions({ kind: 'session', sessionId: sid('s-remote-err') }))
      .toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    // Check outcomes project strictly without leaking extra fields.
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-empty' }))
      .toEqual({ ok: true, value: { status: 'checked', empty: true } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-filled' }))
      .toEqual({ ok: true, value: { status: 'checked', empty: false } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-manual' }))
      .toEqual({ ok: true, value: { status: 'manual-inspection' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-cancel' }))
      .toEqual({ ok: true, value: { status: 'cancelled' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-bad' }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-null' }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-throws' }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-remote-err' }))
      .toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })

    // Aborted signal maps cleanly to gateway/cancelled (both pre-aborted and mid-flight).
    const abort = new AbortController()
    abort.abort()
    expect(await remote.readRecoveryActions({ kind: 'orphaned' }, abort.signal))
      .toMatchObject({ ok: false, error: { code: 'gateway/cancelled' } })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-empty' }, abort.signal))
      .toMatchObject({ ok: false, error: { code: 'gateway/cancelled' } })

    const midReadAbort = new AbortController()
    readRecoveryActions.mockImplementationOnce(async () => {
      midReadAbort.abort()
      throw new Error('aborted during read')
    })
    expect(await remote.readRecoveryActions({ kind: 'orphaned' }, midReadAbort.signal))
      .toMatchObject({ ok: false, error: { code: 'gateway/cancelled' } })

    const midCheckAbort = new AbortController()
    runRecoveryCheck.mockImplementationOnce(async () => {
      midCheckAbort.abort()
      throw new Error('aborted during check')
    })
    expect(await remote.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-empty' }, midCheckAbort.signal))
      .toMatchObject({ ok: false, error: { code: 'gateway/cancelled' } })
  })

  it('rejects live read-only agents, skill catalogs, workspace entries, and fails closed without a policy', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)

    const liveRoId = sid('assist-live-ro')
    const malformedRoId = sid('assist-malformed-cwd')
    const liveRoHeader = makeHeader('assist-live-ro', 3000, { agentPreset: 'desktop-assist', cwd: '/tmp/forbidden-live' })
    const malformedHeader = makeHeader('assist-malformed-cwd', 2900, { agentPreset: 'desktop-assist', cwd: '/tmp/forbidden-cold' })
    const metas = [liveRoHeader, malformedHeader]

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(metas),
      stat: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({
          header: meta,
          revision: SessionPersistenceRevision(`test:${id}:stat`),
          eventCount: 2,
        })
      },
      inspect: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({ meta, events: userTurnEvents('Assist prompt') })
      },
    }) as never)

    // Policy WITHOUT prepareOperation exercises the synchronous evaluator path.
    const syncPolicy = {
      evaluateHeader: (header: SessionHeader) => ({
        visible: header.id === liveRoId,
        readOnly: true as const,
        displayTitle: 'Sync Policy Title',
      }),
    }
    let policyEnabled = true
    ctx.provide('agentPresets', {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => undefined),
      presetOf: vi.fn(() => undefined),
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        policyEnabled && preset === 'desktop-assist' ? syncPolicy : undefined,
    } as never)

    ctx.provide('workspaceEntries', {
      list: vi.fn(async () => ({ root: '/tmp', path: '', entries: [], truncated: false })),
    } as never)

    const liveState: { agent: unknown } = { agent: undefined }
    ctx.provide('agents', {
      get: (id: SessionId) => id === liveRoId ? liveState.agent : undefined,
      list: () => liveState.agent === undefined ? [] : [liveState.agent],
      isOwnedBy: () => false,
      resume: vi.fn(async () => { throw new Error('resume must not be called') }),
      create: vi.fn(async () => { throw new Error('create must not be called') }),
    } as never)

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    // Sync policy works for inspectApiSession, follow, and projections.
    const inspected = await inspectApiSession(ctx, liveRoId)
    expect(inspected.meta.id).toBe(liveRoId)
    const proj = await remote.projections({ sessionId: liveRoId })
    expect(proj.ok).toBe(true)
    if (proj.ok) expect(proj.value).not.toBeNull()
    const syncFollow = remote.follow({ address: { kind: 'session', sessionId: liveRoId } })
    const syncFrames: unknown[] = []
    for await (const frame of syncFollow) syncFrames.push(frame)
    expect(syncFrames).toHaveLength(1)

    // Without any registered policy, desktop-assist fails closed across projections, follow, and inspectApiSession.
    policyEnabled = false
    expect(await remote.projections({ sessionId: liveRoId })).toEqual({ ok: true, value: null })
    await expect(inspectApiSession(ctx, liveRoId)).rejects.toThrow(/not found/)
    const closedFollow = remote.follow({ address: { kind: 'session', sessionId: liveRoId } })
    let closedErr: unknown
    try {
      for await (const _frame of closedFollow) { /* empty */ }
    } catch (error: unknown) {
      closedErr = error
    }
    expect(closedErr).toBeDefined()

    // Skill catalog treats reserved read-only presets as having no cwd even if malformed header carries cwd.
    const skillCatalog = ctx.get('sessionSkillCatalog') as SessionSkillCatalog
    await expect(skillCatalog.list({ sessionId: malformedRoId }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'gateway/internal' })

    // Live agent carrying desktop-assist preset is still rejected across prompt, create, updateQueue, cancel, and listEntries.
    const fakeLiveAgent = {
      session: { id: liveRoId, header: liveRoHeader, isOwnSeq: () => true },
      status: 'running',
      inbox: { nextTurn: [], nextStep: [] },
      cancel: vi.fn(),
    }
    liveState.agent = fakeLiveAgent

    expect(await remote.prompt(promptRequest({
      sessionId: liveRoId,
      mode: 'queue',
      content: [{ type: 'text', text: 'blocked' }],
    }))).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    expect(await remote.create({ sessionId: liveRoId, cwd: '/tmp/any' }))
      .toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    expect(await remote.updateQueue({
      sessionId: liveRoId,
      itemId: MessageId('q-1'),
      action: { kind: 'remove' },
    })).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    expect(await remote.cancel({ sessionId: liveRoId }))
      .toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    expect(fakeLiveAgent.cancel).not.toHaveBeenCalled()
    expect(await remote.listEntries({ sessionId: liveRoId }))
      .toMatchObject({ ok: false, error: { code: 'session/entries-unreadable' } })
  })

  it('suppresses denied attached reserved records in events, list, search, and attachments and forwards payload-free history invalidations on late mount', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)

    const imageRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('att-attached-ro'),
      mediaType: 'image/png',
      bytes: 4,
      width: 10,
      height: 10,
    }
    const visibleRo = makeHeader('assist-attached-ok', 3100, { agentPreset: 'desktop-assist' })
    const deniedRo = makeHeader('assist-attached-denied', 3000, { agentPreset: 'desktop-assist' })
    const ordinaryWithPreset = makeHeader('ordinary-preset', 2500, { cwd: '/tmp/proj', agentPreset: 'standard' })
    const metas = [visibleRo, deniedRo, ordinaryWithPreset]
    const eventsById = new Map<SessionId, SessionEvent[]>([
      [visibleRo.id, userTurnEvents('Visible assist', imageRef)],
      [deniedRo.id, userTurnEvents('Denied assist', imageRef)],
      [ordinaryWithPreset.id, userTurnEvents('Ordinary standard')],
    ])

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(metas),
      stat: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({
          header: meta,
          revision: SessionPersistenceRevision(`test:${id}:stat`),
          eventCount: eventsById.get(id)?.length ?? 0,
        })
      },
      inspect: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({ meta, events: eventsById.get(id) ?? [] })
      },
    }) as never)

    let policyEnabled = true
    const policy = {
      evaluateHeader: (header: SessionHeader) => ({
        visible: header.id === visibleRo.id,
        readOnly: true as const,
        displayTitle: 'Notes',
      }),
      prepareOperation: async () => policy,
    }
    ctx.provide('agentPresets', {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => undefined),
      presetOf: vi.fn(() => undefined),
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        policyEnabled && preset === 'desktop-assist' ? policy : undefined,
    } as never)

    const readImage = vi.fn(async (ref: ImageAttachmentRef) => ({
      ref,
      data: new Uint8Array([1, 2, 3, 4]),
    }))
    ctx.provide('attachments', {
      readImage,
      admitPromptContent: vi.fn(async (c: unknown) => c),
      imageLimits: {
        maxImageBytes: 1024 * 1024,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 4 * 1024 * 1024,
        maxImagePixels: 1_000_000,
        maxImageDimension: 2048,
        mediaTypes: ['image/png'],
      },
    } as never)
    const createSpy = vi.fn(async () => { throw new Error('must not create') })
    const resumeSpy = vi.fn(async () => { throw new Error('must not resume') })
    ctx.provide('agents', {
      get: () => undefined,
      list: () => [],
      isOwnedBy: () => false,
      create: createSpy,
      resume: resumeSpy,
    } as never)

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    // Cold search filters denied hits through read-only policy and handles ordinary presets with null policy cache.
    vi.spyOn(ctx.sessionQuery, 'searchSessions').mockResolvedValue({
      items: metas.map(header => ({
        header,
        live: false,
        persisted: true,
        bestMatch: {
          sessionId: header.id,
          type: 'user/message',
          surface: 'current',
          snippet: 'query',
          time: 100,
          seq: SessionSeq(1),
        },
      })),
    })
    expect(await remote.search({ query: 'query' })).toMatchObject({
      ok: true,
      value: {
        items: [
          { sessionId: visibleRo.id },
          { sessionId: ordinaryWithPreset.id },
        ],
      },
    })

    // Attaching a denied reserved session without an Agent emits no added/activity events,
    // does not appear in list, and refuses attachment reads before calling readImage.
    const added: unknown[] = []
    const activities: unknown[] = []
    ctx.on('api-session/added', (summary) => { added.push(summary) })
    ctx.on('api-session/activity', (id) => { activities.push(id) })

    const deniedAttached = ctx.sessions.create(deniedRo.id, { meta: deniedRo })
    deniedAttached.append('user/message', userTurnEvents('probe', imageRef)[1]!.data as never, { surfaceOp: 'append' })

    const visibleAttached = ctx.sessions.create(visibleRo.id, { meta: visibleRo })
    visibleAttached.append('user/message', userTurnEvents('visible', imageRef)[1]!.data as never, { surfaceOp: 'append' })

    // Agent lifecycle events on an attached reserved session also never publish api-session/added.
    ctx.emit('agent/created', {
      agent: { id: deniedRo.id, session: deniedAttached },
    } as never)

    expect(added).toHaveLength(0)
    expect(activities).toHaveLength(0)

    const listed = await remote.list({})
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.value.items.some(row => row.sessionId === deniedRo.id)).toBe(false)
      const visibleRow = listed.value.items.find(row => row.sessionId === visibleRo.id)
      expect(visibleRow).toMatchObject({
        sessionId: visibleRo.id,
        readOnly: true,
        displayTitle: 'Notes',
        agentAvailable: false,
        running: false,
      })
      expect(listed.value.items.some(row => row.sessionId === ordinaryWithPreset.id)).toBe(true)
    }

    const deniedAtt = await remote.attachment({ sessionId: deniedRo.id, attachmentId: imageRef.attachmentId })
    expect(deniedAtt).toMatchObject({ ok: false, error: { code: 'session/not-found' } })
    expect(readImage).not.toHaveBeenCalled()

    // Admitted attached reserved session can read its referenced attachment; disabling policy fails closed.
    const visibleAtt = await remote.attachment({ sessionId: visibleRo.id, attachmentId: imageRef.attachmentId })
    expect(visibleAtt.ok).toBe(true)
    expect(readImage).toHaveBeenCalledTimes(1)

    // Synchronous policy (no prepareOperation) also gates attached reserved attachment reads,
    // and ordinary list() caches negative non-reserved presets + surfaces live hidden sessions.
    let useSyncPolicy = false
    const originalPolicyFor = (ctx.get('agentPresets') as {
      readOnlyHistoryPolicyFor: (preset: string | undefined) => unknown
    }).readOnlyHistoryPolicyFor
    ;(ctx.get('agentPresets') as {
      readOnlyHistoryPolicyFor: (preset: string | undefined) => unknown
    }).readOnlyHistoryPolicyFor = (preset: string | undefined) => {
      if (useSyncPolicy && preset === 'desktop-assist') {
        return {
          evaluateHeader: (header: SessionHeader) => ({
            visible: header.id === visibleRo.id,
            readOnly: true as const,
            displayTitle: 'Notes',
          }),
        }
      }
      return originalPolicyFor(preset)
    }
    useSyncPolicy = true
    const syncAttachedAtt = await remote.attachment({ sessionId: visibleRo.id, attachmentId: imageRef.attachmentId })
    expect(syncAttachedAtt.ok).toBe(true)
    const syncListed = await remote.list({})
    expect(syncListed.ok).toBe(true)
    useSyncPolicy = false

    const secondOrdinary = makeHeader('ordinary-standard-2', 3050, { cwd: '/tmp/ordinary-2', agentPreset: 'standard' })
    const hiddenLive = makeHeader('ordinary-hidden-live', 3025, { cwd: '/tmp/hidden-live', agentPreset: 'standard' })
    metas.push(secondOrdinary, hiddenLive)
    ctx.sessions.create(hiddenLive.id, { meta: hiddenLive })
    ctx.provide('desktopMedia', {
      isDedicatedProjectSession: (id: SessionId) => id === hiddenLive.id,
    } as never)
    const listedWithHidden = await remote.list({})
    expect(listedWithHidden.ok).toBe(true)
    if (listedWithHidden.ok) {
      expect(listedWithHidden.value.items.find(row => row.sessionId === hiddenLive.id)?.hidden).toBe(true)
      expect(listedWithHidden.value.items.some(row => row.sessionId === secondOrdinary.id)).toBe(true)
    }

    policyEnabled = false
    const closedAtt = await remote.attachment({ sessionId: visibleRo.id, attachmentId: imageRef.attachmentId })
    expect(closedAtt).toMatchObject({ ok: false, error: { code: 'session/not-found' } })
    const closedList = await remote.list({})
    expect(closedList.ok).toBe(true)
    if (closedList.ok) {
      expect(closedList.value.items.some(row => row.sessionId === visibleRo.id)).toBe(false)
    }
    expect(createSpy).not.toHaveBeenCalled()
    expect(resumeSpy).not.toHaveBeenCalled()

    // Late-mounted ctx.desktopAssist without onHistoryChanged is a safe no-op.
    const noHookFiber = ctx.plugin((child) => {
      child.provide('desktopAssist', {} as never)
    })
    await noHookFiber.await()
    await noHookFiber.dispose()

    // Late-mounted ctx.desktopAssist with onHistoryChanged forwards payload-free api-session/history-invalidated
    // and unsubscribes cleanly when the providing fiber disposes.
    const invalidations: unknown[][] = []
    ctx.on('api-session/history-invalidated', (...args: unknown[]) => {
      invalidations.push(args)
    })

    let historyListener: (() => void) | undefined
    const unsubscribe = vi.fn(() => { historyListener = undefined })
    const lateAssistFiber = ctx.plugin((child) => {
      child.provide('desktopAssist', {
        onHistoryChanged: (listener: () => void) => {
          historyListener = listener
          return unsubscribe
        },
      } as never)
    })
    await lateAssistFiber.await()
    expect(historyListener).toBeDefined()
    historyListener!()
    expect(invalidations).toEqual([[]])

    await lateAssistFiber.dispose()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
