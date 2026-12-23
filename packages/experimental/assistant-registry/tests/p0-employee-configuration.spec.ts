import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import {
  AmbiguousAllocationError,
  AssistantCatalog,
  AssistantConversationId,
  AssistantProfileId,
  AssistantService,
  REVISION_CONFLICT_CODE,
  RevisionConflictError,
  RoundBoundsExceededError,
  getRevisionConflictDetails,
  isRevisionConflictError,
} from '../src/index.ts'
import { isRevisionConflictCode } from '../src/types.ts'

describe('AI Employee P0 Registry Contracts', () => {
  let tmpDir: string
  let storageDir: string
  let lockPath: string
  let disposers: Array<() => Promise<void> | void>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dsh-p0-emp-'))
    storageDir = join(tmpDir, 'storages')
    lockPath = join(storageDir, 'assistants.lock')
    disposers = []
  })

  afterEach(async () => {
    for (const dispose of disposers.reverse()) {
      await dispose()
    }
    rmSync(tmpDir, { recursive: true, force: true })
  })

  async function createDurableService(options?: {
    appDefault?: { provider: string; model: string } | undefined
    validRoutes?: readonly string[]
  }) {
    const ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: storageDir })
    await ctx.plugin(StorageDomain, { backend: 'json' })

    let currentAppDefault = options?.appDefault
    const validRoutes = new Set(options?.validRoutes ?? [])
    ctx.provide('agentDefaultModel', {
      currentSelection: () => currentAppDefault,
    } as never)
    ctx.provide('llm', {
      resolveCallConfig: async (callConfig: { provider: string; model: string }) => {
        const key = `${callConfig.provider}:${callConfig.model}`
        if (!validRoutes.has(key)) {
          throw new Error(`Model route unavailable: ${key}`)
        }
        return callConfig
      },
    } as never)

    const service = new AssistantService(ctx, { lockPath, autoOpen: true })
    await service.initCatalog({ lockPath })
    disposers.push(async () => {
      if (service.catalog?.isHeld) await service.catalog.close()
      await ctx.fiber.dispose()
    })

    return {
      ctx,
      service,
      setAppDefault: (next: { provider: string; model: string } | undefined) => {
        currentAppDefault = next
      },
      setValidRoutes: (routes: readonly string[]) => {
        validRoutes.clear()
        for (const r of routes) validRoutes.add(r)
      },
    }
  }

  function createInMemoryService(options?: {
    appDefault?: { provider: string; model: string } | undefined
    validRoutes?: readonly string[]
  }) {
    const ctx = new Context()
    const validRoutes = new Set(options?.validRoutes ?? [])
    ctx.provide('agentDefaultModel', {
      currentSelection: () => options?.appDefault,
    } as never)
    ctx.provide('llm', {
      resolveCallConfig: async (callConfig: { provider: string; model: string }) => {
        const key = `${callConfig.provider}:${callConfig.model}`
        if (!validRoutes.has(key)) {
          throw new Error(`Model route unavailable: ${key}`)
        }
        return callConfig
      },
    } as never)
    const service = new AssistantService(ctx, { autoOpen: false })
    disposers.push(async () => {
      await ctx.fiber.dispose()
    })
    return {
      ctx,
      service,
      setValidRoutes: (routes: readonly string[]) => {
        validRoutes.clear()
        for (const r of routes) validRoutes.add(r)
      },
    }
  }

  describe('Structured RevisionConflictError helpers', () => {
    it('extracts details from local RevisionConflictError and serialized RemoteError', () => {
      const localErr = new RevisionConflictError('profile', 'asst-1', 1, 2)
      expect(localErr.code).toBe(REVISION_CONFLICT_CODE)
      expect(isRevisionConflictError(localErr)).toBe(true)
      expect(isRevisionConflictCode(localErr)).toBe(true)
      expect(getRevisionConflictDetails(localErr)).toEqual({
        entityKind: 'profile',
        entityId: 'asst-1',
        expectedRevision: 1,
        actualRevision: 2,
      })

      const remoteErr = new RemoteError(REVISION_CONFLICT_CODE, 'stale', {
        entityKind: 'profile',
        entityId: 'asst-1',
        expectedRevision: 2,
        actualRevision: 3,
      })
      expect(isRevisionConflictError(remoteErr)).toBe(true)
      expect(getRevisionConflictDetails(remoteErr)).toEqual({
        entityKind: 'profile',
        entityId: 'asst-1',
        expectedRevision: 2,
        actualRevision: 3,
      })

      expect(isRevisionConflictCode(null)).toBe(false)
      expect(isRevisionConflictError(new Error('other'))).toBe(false)
      expect(getRevisionConflictDetails(new Error('other'))).toBeUndefined()
      expect(getRevisionConflictDetails({ code: REVISION_CONFLICT_CODE, details: null })).toBeUndefined()
      expect(getRevisionConflictDetails({
        code: REVISION_CONFLICT_CODE,
        details: { entityKind: 'profile', entityId: 123, expectedRevision: 1, actualRevision: 2 },
      })).toBeUndefined()

      const ambigNoReason = new AmbiguousAllocationError('op-1', 'ckpt-1')
      expect(ambigNoReason.message).toContain('ckpt-1')
      const boundsErr = new RoundBoundsExceededError('limit exceeded')
      expect(boundsErr.name).toBe('RoundBoundsExceededError')
    })
  })

  describe('Profile validation, default model capture, and whitespace-only instructions clearing', () => {
    it('captures resolving app default once at creation, leaves unset when unconfigured, and rejects explicit invalid routes', async () => {
      const env = await createDurableService({
        appDefault: { provider: 'deepseek', model: 'deepseek-chat' },
        validRoutes: ['deepseek:deepseek-chat', 'deepseek:deepseek-reasoner'],
      })

      // Omitted defaultModel captures current valid app default.
      const captured = await env.service.createProfile({
        name: '  林溪  ',
        responsibility: '  整理项目记录，起草周报  ',
        instructions: '   ',
      })
      expect(captured.name).toBe('林溪')
      expect(captured.responsibility).toBe('整理项目记录，起草周报')
      expect(captured.instructions).toBeUndefined()
      expect(captured.defaultModel).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })

      // Changing app default does NOT mutate already created profile.
      env.setAppDefault({ provider: 'deepseek', model: 'deepseek-reasoner' })
      expect((await env.service.getProfile(captured.id))?.defaultModel).toEqual({
        provider: 'deepseek',
        model: 'deepseek-chat',
      })

      // When no provider route resolves yet (offline / unconfigured), creation still succeeds with defaultModel unset.
      env.setAppDefault({ provider: 'unconfigured', model: 'missing-model' })
      const offlineProfile = await env.service.createProfile({
        name: '离线助理',
        responsibility: '本地整理材料',
      })
      expect(offlineProfile.defaultModel).toBeUndefined()

      // Explicit invalid route is rejected immediately.
      await expect(
        env.service.createProfile({
          name: '无效路由',
          responsibility: '测试',
          defaultModel: { provider: 'bad', model: 'nope' },
        }),
      ).rejects.toThrow('Model route unavailable')

      // Blank/whitespace name or responsibility rejected.
      await expect(env.service.createProfile({ name: '   ', responsibility: '有效职责' })).rejects.toThrow('name cannot be empty')
      await expect(env.service.createProfile({ name: '有效姓名', responsibility: '   ' })).rejects.toThrow('responsibility cannot be empty')
    })

    it('enforces expectedRevision, clears whitespace-only instructions, and allows text edits while saved defaultModel is unavailable (durable + in-memory)', async () => {
      const durable = await createDurableService({
        validRoutes: ['deepseek:deepseek-chat'],
      })
      const created = await durable.service.createProfile({
        name: '林溪',
        responsibility: '整理项目记录',
        instructions: '保留出处',
        defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
      })

      // Make saved defaultModel unavailable; editing changed text fields only must still succeed.
      durable.setValidRoutes([])
      const updated = await durable.service.updateProfile(
        created.id,
        { responsibility: '  整理项目记录，起草周报  ', instructions: '   ' },
        created.revision,
      )
      expect(updated.revision).toBe(2)
      expect(updated.responsibility).toBe('整理项目记录，起草周报')
      expect(updated.instructions).toBeUndefined()
      expect(updated.defaultModel).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })

      // Stale revision throws RevisionConflictError with structured code.
      await expect(
        durable.service.updateProfile(created.id, { name: '过期修改' }, 1),
      ).rejects.toMatchObject({
        name: 'RevisionConflictError',
        code: REVISION_CONFLICT_CODE,
        entityKind: 'profile',
        entityId: created.id,
        expectedRevision: 1,
        actualRevision: 2,
      })

      // Empty trimmed name/responsibility rejected in updateProfile (both service and catalog).
      await expect(durable.service.updateProfile(created.id, { name: '   ' }, 2)).rejects.toThrow('name cannot be empty')
      await expect(durable.service.updateProfile(created.id, { responsibility: '  ' }, 2)).rejects.toThrow('responsibility cannot be empty')
      await expect(durable.service.catalog!.updateProfile(created.id, { name: '   ' }, 2)).rejects.toThrow('name cannot be empty')
      await expect(durable.service.catalog!.updateProfile(created.id, { responsibility: '   ' }, 2)).rejects.toThrow('responsibility cannot be empty')

      // Translates RevisionConflictError into RemoteError('assistants/revision-conflict') under Remote invocation.
      const prevInvocation = Object.getOwnPropertyDescriptor(durable.ctx, 'invocation')
      Object.defineProperty(durable.ctx, 'invocation', { value: { peer: {} }, configurable: true })
      try {
        let caught: unknown
        try {
          await durable.service.remoteUpdateProfile(created.id, { name: '远程冲突' }, 1)
        } catch (err) {
          caught = err
        }
        const remoteFailure = remoteErrorOf(caught)
        expect(remoteFailure?.code).toBe(REVISION_CONFLICT_CODE)
        expect(remoteFailure?.details).toEqual({
          entityKind: 'profile',
          entityId: created.id,
          expectedRevision: 1,
          actualRevision: 2,
        })
      } finally {
        if (prevInvocation) Object.defineProperty(durable.ctx, 'invocation', prevInvocation)
        else delete (durable.ctx as { invocation?: unknown }).invocation
      }

      // In-memory service path (no catalog) enforces identical validation, revision guard, and whitespace clearing.
      const mem = createInMemoryService({ validRoutes: ['deepseek:deepseek-chat'] })
      const memCreated = await mem.service.createProfile({
        name: '  内存员工  ',
        responsibility: '  处理任务  ',
        instructions: '  保留  ',
        defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
      })
      expect(memCreated.name).toBe('内存员工')
      expect(memCreated.instructions).toBe('保留')

      mem.setValidRoutes([])
      const memUpdated = await mem.service.updateProfile(
        memCreated.id,
        { name: '新名字', instructions: '   ' },
        1,
      )
      expect(memUpdated.name).toBe('新名字')
      expect(memUpdated.instructions).toBeUndefined()
      expect(memUpdated.revision).toBe(2)

      await expect(mem.service.updateProfile(memCreated.id, { name: '冲突' }, 1)).rejects.toThrow(RevisionConflictError)
      await expect(mem.service.createProfile({ id: memCreated.id, name: '重复', responsibility: '职责' })).rejects.toThrow('already exists')
    })
  })

  describe('Atomic rootSessionId exclusivity across concurrent binds, teams, seats, and restart', () => {
    it('allows only one persisted owner when two employees concurrently bind the same rootSessionId', async () => {
      const env = await createDurableService({ validRoutes: ['deepseek:deepseek-chat'] })
      const empA = await env.service.createProfile({ name: '员工A', responsibility: '职责A' })
      const empB = await env.service.createProfile({ name: '员工B', responsibility: '职责B' })
      const sharedSession = SessionId('sess-concurrent-race')

      const results = await Promise.allSettled([
        env.service.createConversation(empA.id, { rootSessionId: sharedSession }),
        env.service.createConversation(empB.id, { rootSessionId: sharedSession }),
      ])
      const fulfilled = results.filter(r => r.status === 'fulfilled')
      const rejected = results.filter(r => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      const winner = (fulfilled[0] as PromiseFulfilledResult<{ id: AssistantConversationId; profileId: AssistantProfileId }>).value

      // Also verify catalog-level serialized write rejects duplicate rootSessionId directly.
      await expect(
        env.service.catalog!.createConversation({
          id: AssistantConversationId('direct-dup'),
          profileId: empB.id,
          rootSessionId: sharedSession,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      ).rejects.toThrow('already bound to conversation')

      // Close and reopen catalog (simulated cold restart): strictly one persisted owner remains.
      await env.service.catalog!.close()
      const reopenCtx = new Context()
      await reopenCtx.plugin(Storage)
      await reopenCtx.plugin(StorageJson, { root: storageDir })
      await reopenCtx.plugin(StorageDomain, { backend: 'json' })
      const reopened = await AssistantCatalog.open(reopenCtx, { lockPath })
      disposers.push(async () => {
        await reopened.close()
        await reopenCtx.fiber.dispose()
      })

      const persistedForSession = reopened
        .listConversations(undefined, true)
        .filter(c => c.rootSessionId === sharedSession)
      expect(persistedForSession).toHaveLength(1)
      expect(persistedForSession[0]?.id).toBe(winner.id)
      expect(persistedForSession[0]?.profileId).toBe(winner.profileId)
    })

    it('rejects foreign or remote private binds onto a standing team lead or seat while keeping same-owner internal overrides intact', async () => {
      const env = await createDurableService({ validRoutes: ['deepseek:deepseek-chat'] })
      const coord = await env.service.createProfile({ name: '协调员', responsibility: '负责协调' })
      const outsider = await env.service.createProfile({ name: '外部员工', responsibility: '独立任务' })
      const leadSession = SessionId('sess-team-lead')
      const seatSession = SessionId('sess-team-seat')

      const team = await env.service.createTeam({
        name: '文书团队',
        coordinatorProfileId: coord.id,
        leadSessionId: leadSession,
      })
      const seat = await env.service.catalog!.createSeat({
        teamId: team.id,
        profileId: coord.id,
        name: 'drafter',
        role: 'teammate',
        duty: '起草',
      })
      await env.service.bindSeatSession(seat.id, seatSession)

      // Foreign employee rejected at both service and catalog layers.
      await expect(
        env.service.createConversation(outsider.id, { rootSessionId: leadSession }),
      ).rejects.toThrow('already bound to team')
      await expect(
        env.service.createConversation(outsider.id, { rootSessionId: seatSession }),
      ).rejects.toThrow('already bound to team seat')
      await expect(
        env.service.catalog!.createConversation({
          id: AssistantConversationId('direct-lead-collision'),
          profileId: outsider.id,
          rootSessionId: leadSession,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      ).rejects.toThrow('already bound to team')
      await expect(
        env.service.catalog!.createConversation({
          id: AssistantConversationId('direct-seat-collision'),
          profileId: outsider.id,
          rootSessionId: seatSession,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      ).rejects.toThrow('already bound to team seat')

      // Remote UI boundary rejects ANY bind (even same profile) onto a team lead or seat session.
      await expect(
        env.service.remoteCreateConversation(coord.id, { rootSessionId: leadSession }),
      ).rejects.toThrow('already bound to team')
      await expect(
        env.service.remoteCreateConversation(coord.id, { rootSessionId: seatSession }),
      ).rejects.toThrow('already bound to team seat')
      await expect(
        env.service.remoteStartNewTopic(coord.id, { rootSessionId: leadSession }),
      ).rejects.toThrow('already bound to team')
      await expect(
        env.service.remoteStartNewTopic(coord.id, { rootSessionId: seatSession }),
      ).rejects.toThrow('already bound to team seat')

      // Internal Host same-owner override attachment succeeds once and rejects duplicate binds.
      const leadConv = await env.service.createConversation(coord.id, { rootSessionId: leadSession })
      expect(leadConv.profileId).toBe(coord.id)
      await expect(
        env.service.createConversation(coord.id, { rootSessionId: leadSession }),
      ).rejects.toThrow('already bound to conversation')
    })
  })
})
