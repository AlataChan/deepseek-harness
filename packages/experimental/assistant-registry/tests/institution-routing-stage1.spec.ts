/**
 * Comprehensive Stage 0 & Stage 1 integration tests covering:
 * - Read-only Stage 0 inspection with unloaded Lead/children
 * - Recoverable durable adoption across crash injection, restart, and conflict rejection
 * - Partial legacy definition blocking and repair
 * - Cross-workspace / rebind authorization in Host and UI projections
 * - 4 legacy seats switching effective routes while preserving Session IDs + 429 failure propagation
 * - Separate single-route quota/concurrency (serial ok, parallel 429, unavailable loud fail)
 * - follow_coordinator routing (cold & loaded idle) + explicit seat conversation override precedence
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPersistedSession, TeamError, TeamId } from '@deepseek-ai/dsh-experimental-agent-team'
import {
  LlmError,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { ProvisioningConflictError } from '../src/index.ts'
import { TeamDefinitionId } from '../src/types.ts'
import { setupAssistantHarness, textResponse } from './harness.ts'

function rateLimitChunk(message: string = 'Too many requests (429)'): StreamChunk[] {
  return [
    {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'RATE_LIMIT',
          status: 429,
          message,
        },
      },
    },
  ]
}

function collectJsonlMtimes(rootDir: string): Map<string, number> {
  const mtimes = new Map<string, number>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.name.includes('.jsonl')) {
        mtimes.set(fullPath, statSync(fullPath).mtimeMs)
      }
    }
  }
  walk(rootDir)
  return mtimes
}

async function appendModelSelectionColdOrLive(
  h: Awaited<ReturnType<typeof setupAssistantHarness>>,
  sessionId: SessionId,
  selection: { readonly provider: string; readonly model: string },
): Promise<void> {
  const existing = h.ctx.sessions.get(sessionId)
  if (existing) {
    existing.append('model/selection', selection)
    await h.ctx.sessions.flush(existing)
    return
  }
  await vi.waitFor(async () => {
    const handle = await h.ctx.agentLoop.resume(h.ctx, { resumeSessionId: sessionId })
    try {
      handle.agent.session.append('model/selection', selection)
      await h.ctx.sessions.flush(handle.agent.session)
    } finally {
      await handle.dispose()
    }
  })
}

async function seedLegacySeat(
  h: Awaited<ReturnType<typeof setupAssistantHarness>>,
  lead: Awaited<ReturnType<typeof setupAssistantHarness>>['lead'],
  options: {
    readonly seatName: string
    readonly cwd?: string | undefined
    readonly phase: 'active' | 'failed' | 'provisioning'
    readonly agentRoute?: { readonly provider: string; readonly model: string } | undefined
  },
): Promise<SessionId> {
  const childId = SessionId(`child-${options.seatName}-${Math.random().toString(36).slice(2, 8)}`)
  const child = h.ctx.sessions.prepare(childId, {
    meta: {
      parentSession: lead.id,
      origin: 'subagent',
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    },
  })
  child.append('subagent/descriptor', snapshotSubagentDescriptor({
    mode: 'continuable',
    provider: 'spawn',
    label: options.seatName,
    ...(options.agentRoute !== undefined
      ? { agentProvider: options.agentRoute.provider, agentModel: options.agentRoute.model }
      : {}),
  }))
  const handle = await h.ctx.sessionPersistence.create(child.header, {
    inheritedEventCount: child.inheritedEventCount,
  })
  try {
    await handle.append(child.snapshotEvents(SessionLogOffset(0)))
  } finally {
    await handle.close()
  }
  lead.session.append('team/member', {
    version: 2,
    teamId: TeamId(lead.id),
    member: {
      id: childId,
      name: options.seatName,
      description: options.seatName,
      provider: 'spawn',
      context: 'fresh',
      phase: 'provisioning',
    },
  })
  if (options.phase !== 'provisioning') {
    lead.session.append('team/member', {
      version: 2,
      teamId: TeamId(lead.id),
      member: {
        id: childId,
        name: options.seatName,
        description: options.seatName,
        provider: 'spawn',
        context: 'fresh',
        phase: options.phase,
        ...(options.phase === 'failed' ? { error: 'Simulated failed member' } : {}),
      },
    })
  }
  return childId
}

class RoutingTestAdapter extends MockAdapter {
  readonly callLog: Array<{ readonly provider: string; readonly model: string; readonly time: number }> = []
  private inFlight = 0

  constructor(
    private readonly mode: {
      readonly throttleModels?: ReadonlySet<string> | ((provider: string, model: string) => boolean)
      readonly parallelQuotaLimit?: number
      readonly onCall?: (options: GenerateOptions) => StreamChunk[] | undefined
    } = {},
  ) {
    super([])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (model === 'missing-model' || provider === 'missing-provider') {
      return Promise.reject(new LlmError(`Unavailable model ${provider}:${model}`, 'MODEL_NOT_FOUND'))
    }
    return Promise.resolve({
      provider,
      id: model,
      name: model,
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const provider = options.provider
    const model = options.model
    this.callLog.push({ provider, model, time: Date.now() })
    this.inFlight += 1
    try {
      const scripted = this.mode.onCall?.(options)
      if (scripted !== undefined) {
        if (this.mode.parallelQuotaLimit !== undefined && this.inFlight > this.mode.parallelQuotaLimit) {
          for (const chunk of rateLimitChunk('Parallel quota exceeded (429 RATE_LIMIT)')) yield chunk
          return
        }
        // Hold briefly when parallel quota testing is active so concurrent starts overlap.
        if (this.mode.parallelQuotaLimit !== undefined) {
          await new Promise(resolve => setTimeout(resolve, 40))
        }
        for (const chunk of scripted) yield chunk
        return
      }
      const isThrottled = typeof this.mode.throttleModels === 'function'
        ? this.mode.throttleModels(provider, model)
        : this.mode.throttleModels?.has(`${provider}:${model}`) === true
      if (isThrottled) {
        for (const chunk of rateLimitChunk(`Model ${provider}:${model} quota exhausted`)) yield chunk
        return
      }
      if (this.mode.parallelQuotaLimit !== undefined) {
        if (this.inFlight > this.mode.parallelQuotaLimit) {
          for (const chunk of rateLimitChunk('Parallel quota exceeded (429 RATE_LIMIT)')) yield chunk
          return
        }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      for (const chunk of textResponse(`ok:${provider}:${model}`)) yield chunk
    } finally {
      this.inFlight -= 1
    }
  }
}

describe('Octopus Institution Standing Team Routing (Stage 0 & Stage 1)', { timeout: 45_000 }, () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Stage 0 read-only inspection validates unloaded Lead/children, pending catalog diff, and 429 turn failure without writing sessions', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-stage0-spec-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-a-'))
    dirs.push(storageRoot, wsPath)
    const leadId = SessionId('legacy-doc-lead')

    // Phase 1: create legacy Lead with bound cwd, unapplied catalog seat routes, and a child with turn-1 text + turn-2 429 failure.
    let throttleArchivist = false
    const stage0Adapter = new RoutingTestAdapter({
      throttleModels: (_provider, model) => throttleArchivist && model === 'old-throttled',
    })
    const h1 = await setupAssistantHarness(stage0Adapter, {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch-lead') })
    try {
      (h1.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsPath, title: 'Project Alpha' },
      ]
      const legacyLead = await h1.ctx.agentLoop.create(leadId, { provider: 'mock', model: 'mock' }, { cwd: wsPath })
      await h1.ctx.agentTeams.ensureInstitutionSquad(legacyLead, {
        squadId: 'document',
        workspaceId: 'ws-a',
        seats: [
          { name: 'archivist', mode: 'fixed', provider: 'mock', model: 'old-throttled' },
          { name: 'drafter', mode: 'fixed', provider: 'mock', model: 'old-throttled' },
          { name: 'metric-checker', mode: 'fixed', provider: 'mock', model: 'old-throttled' },
          { name: 'reviewer', mode: 'fixed', provider: 'mock', model: 'old-throttled' },
        ],
      })
      // Turn 1 succeeds, Turn 2 hits 429 RATE_LIMIT via real loop events.
      await h1.ctx.agentTeams.sendMessage(legacyLead, {
        target: 'archivist',
        content: [{ type: 'text', text: 'stage 0 turn 1' }],
        signal: new AbortController().signal,
      })
      await vi.waitFor(() => {
        const row = h1.ctx.agentTeams.listMembers(legacyLead).find(m => m.name === 'archivist')!
        expect(row.execution).toMatchObject({ phase: 'completed' })
      })
      throttleArchivist = true
      await h1.ctx.agentTeams.sendMessage(legacyLead, {
        target: 'archivist',
        content: [{ type: 'text', text: 'stage 0 turn 2' }],
        signal: new AbortController().signal,
      })
      await vi.waitFor(() => {
        const row = h1.ctx.agentTeams.listMembers(legacyLead).find(m => m.name === 'archivist')!
        expect(row.execution).toMatchObject({ phase: 'failed' })
      })
      // Simulate unapplied pending catalog edit for archivist without respawning child.
      await h1.ctx.agentTeams.remoteUpdateInstitutionSeat({
        squadId: 'document',
        name: 'archivist',
        mode: 'fixed',
        provider: 'mock',
        model: 'pending-new',
        workspaceId: 'ws-a',
      })
      await h1.ctx.sessions.flush(legacyLead.session)
    } finally {
      await h1.dispose(true)
    }

    // Record mtimes of all persisted session logs before Stage 0 inspection.
    const logMtimes = collectJsonlMtimes(storageRoot)
    expect(logMtimes.size).toBeGreaterThan(0)

    // Phase 2: fresh host with UNLOADED legacy Lead and UNLOADED children + workspace registry.
    const h2 = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch-lead-2') })
    try {
      (h2.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsPath, title: 'Project Alpha' },
      ]
      expect(h2.ctx.agents.get(leadId)).toBeUndefined()

      const inspections = await h2.assistants.inspectInstitutionSquads()
      const doc = inspections.find(i => i.squadId === 'document')!
      expect(doc.reasons).toEqual([])
      expect(doc.classification).toBe('adoptable')
      expect(doc.leadSessionId).toBe(leadId)
      expect(doc.leadWorkspacePath).toBeDefined()
      expect(doc.leadWorkspaceTitle).toBe('Project Alpha')
      const archivist = doc.seats.find(s => s.name === 'archivist')!
      expect(archivist.continuable).toBe(true)
      expect(archivist.descriptorRoute).toEqual({ provider: 'mock', model: 'old-throttled' })
      expect(archivist.catalogRoute).toEqual({ provider: 'mock', model: 'pending-new' })
      expect(archivist.pendingCatalogDiffers).toBe(true)
      expect(archivist.lastTurnOutcome).toBe('failed')
      expect(archivist.lastTurnFailure).toContain('429')
      expect(h2.ctx.agents.get(leadId)).toBeUndefined()

      // Verify Stage 0 performed zero writes to session logs.
      for (const [fp, prevMtime] of logMtimes) {
        expect(statSync(fp).mtimeMs).toBe(prevMtime)
      }
    } finally {
      await h2.dispose()
    }
  })

  it('persists durable adoption operation before entity creation, recovers across crash/restart without duplicates, rejects conflicts, and repairs partial older teams', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-adopt-crash-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-adopt-'))
    dirs.push(storageRoot, wsPath)
    const leadId = SessionId('adopt-lead')
    const opId = 'adopt-op-document-1'

    const h1 = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: leadId })
    try {
      const lead = await h1.ctx.agentLoop.create(SessionId('adopt-lead-real'), { provider: 'mock', model: 'mock' }, { cwd: wsPath })
      ;(h1.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsPath, title: 'Project Alpha' },
      ]
      await h1.ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'document' })

      // Crash #1: after initial operation commit & team created, before seats commit.
      await expect(h1.assistants.adoptInstitutionSquad({
        squadId: 'document',
        operationId: opId,
        teamName: 'Document Squad Clean',
        crashHook: (stage) => {
          if (stage === 'after-team-created') throw new Error('Simulated crash after team creation')
        },
      })).rejects.toThrow('Simulated crash after team creation')

      // Partial/pending state must block dispatch before completion.
      const partialTeams = await h1.assistants.listTeams(true)
      expect(partialTeams).toHaveLength(1)
      await expect(h1.assistants.dispatchCoordinator(partialTeams[0]!.id, {
        sessionId: lead.id,
        requestId: 'req-blocked' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'blocked' }],
      })).rejects.toThrow(/incomplete/)

      // Retry with SAME operationId but CONFLICTING teamName must reject loudly.
      await expect(h1.assistants.adoptInstitutionSquad({
        squadId: 'document',
        operationId: opId,
        teamName: 'Conflicting Name',
      })).rejects.toThrow(ProvisioningConflictError)
    } finally {
      await h1.dispose(true)
    }

    // Restart over same storageRoot and resume with SAME operationId -> recovers without creating duplicate profiles or teams.
    const h2 = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch-r2') })
    try {
      (h2.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsPath, title: 'Project Alpha' },
      ]
      const [res1, res2] = await Promise.all([
        h2.assistants.adoptInstitutionSquad({
          squadId: 'document',
          operationId: opId,
          teamName: 'Document Squad Clean',
        }),
        h2.assistants.adoptInstitutionSquad({
          squadId: 'document',
          operationId: opId,
          teamName: 'Document Squad Clean',
        }),
      ])
      expect(res1.team.id).toBe(res2.team.id)
      expect(res1.adoption.status).toBe('active')
      expect(res1.team.sharedWorkspaceId).toBe('ws-a')
      expect((await h2.assistants.listTeams(true))).toHaveLength(1)
      expect(await h2.assistants.listSeats(res1.team.id)).toHaveLength(4)
      for (const seat of await h2.assistants.listSeats(res1.team.id)) {
        expect(seat.routeMode).toBe('follow_coordinator')
        expect(seat.modelOverride).toBeUndefined()
      }
      // Different operationId after commit still fails as already adopted.
      await expect(h2.assistants.adoptInstitutionSquad({
        squadId: 'document',
        operationId: 'other-op',
      })).rejects.toThrow("Institution squad 'document' is already adopted")
    } finally {
      await h2.dispose(true)
    }

    // Also test detecting & repairing an older-version partial TeamDefinition without an adoption record.
    const storagePartial = mkdtempSync(join(tmpdir(), 'dsh-partial-old-'))
    dirs.push(storagePartial)
    const hp = await setupAssistantHarness([], {}, { storageRoot: storagePartial, withCatalog: true, withAgentTeams: true })
    try {
      await hp.ctx.agentTeams.ensureInstitutionSquad(hp.lead, { squadId: 'case' })
      const pCoord = await hp.assistants.createProfile({ name: 'Coord', responsibility: 'Lead' })
      // Create a legacy-like partial team bound to legacy Lead with no coordinator seat and no adoption record.
      const legacyPartial = await hp.assistants.createTeam({
        id: TeamDefinitionId('legacy-partial-case'),
        name: 'Legacy Partial Case',
        coordinatorProfileId: pCoord.id,
        leadSessionId: hp.lead.id,
        templateOrigin: 'case',
      })
      const insp = (await hp.assistants.inspectInstitutionSquads()).find(i => i.squadId === 'case')!
      expect(insp.classification).toBe('partial_adoption')
      await expect(hp.assistants.dispatchCoordinator(legacyPartial.id, {
        sessionId: hp.lead.id,
        requestId: 'req-partial' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'blocked' }],
      })).rejects.toThrow(/partial legacy adoption/)

      const repaired = await hp.assistants.repairInstitutionAdoption({ squadId: 'case' })
      expect(repaired.status).toBe('active')
      expect(repaired.teamId).toBe(legacyPartial.id)
      expect(await hp.assistants.listSeats(legacyPartial.id)).toHaveLength(4)
    } finally {
      await hp.dispose()
    }
  })

  it('denies missing, unknown, conflicting, and cross-workspace open/update/ensure/dispatch while allowing same-workspace and generic teams', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-ws-guard-'))
    const wsA = mkdtempSync(join(tmpdir(), 'dsh-ws-alpha-'))
    const wsB = mkdtempSync(join(tmpdir(), 'dsh-ws-beta-'))
    const wsUnreg = mkdtempSync(join(tmpdir(), 'dsh-ws-unreg-'))
    mkdirSync(join(wsA, 'sub'), { recursive: true })
    dirs.push(storageRoot, wsA, wsB, wsUnreg)

    const h = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch') })
    try {
      (h.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsA, title: 'Alpha Project' },
        { id: 'ws-b', path: wsB, title: 'Beta Project' },
      ]

      // First binding from an unregistered session workspace or unknown workspaceId must fail BEFORE mutating catalog.
      const unregLead = await h.ctx.agentLoop.create(SessionId('unreg-lead'), { provider: 'mock', model: 'mock' }, { cwd: wsUnreg })
      await expect(h.ctx.agentTeams.ensureInstitutionSquad(unregLead, { squadId: 'document' }))
        .rejects.toThrow(/Workspace access denied/)
      expect((await h.ctx.agentTeams.readInstitutionCatalog()).leads.document).toBeUndefined()

      const docLead = await h.ctx.agentLoop.create(SessionId('doc-lead-ws'), { provider: 'mock', model: 'mock' }, { cwd: wsA })
      await expect(h.ctx.agentTeams.ensureInstitutionSquad(docLead, { squadId: 'document', workspaceId: 'ws-unknown' }))
        .rejects.toThrow(/Workspace access denied/)
      expect((await h.ctx.agentTeams.readInstitutionCatalog()).leads.document).toBeUndefined()

      // Valid first binding with registered workspace succeeds.
      await h.ctx.agentTeams.ensureInstitutionSquad(docLead, { squadId: 'document', workspaceId: 'ws-a' })
      const { team } = await h.assistants.adoptInstitutionSquad({ squadId: 'document' })

      const forA = await h.ctx.agentTeams.remoteListInstitutionSquadsForWorkspace({ workspaceId: 'ws-a' })
      const forB = await h.ctx.agentTeams.remoteListInstitutionSquadsForWorkspace({ workspaceId: 'ws-b' })
      expect(forA.find(r => r.id === 'document')?.workspaceAllowed).toBe(true)
      expect(forB.find(r => r.id === 'document')?.workspaceAllowed).toBe(false)
      expect(forB.find(r => r.id === 'document')?.boundWorkspaceTitle).toBe('Alpha Project')

      // Supported same-workspace open, seat update, dispatch, and legacy history reads succeed.
      await expect(h.ctx.agentTeams.remoteOpenInstitutionSquad({ squadId: 'document', workspaceId: 'ws-a' }))
        .resolves.toMatchObject({ sessionId: docLead.id, squadId: 'document' })
      await expect(h.ctx.agentTeams.remoteUpdateInstitutionSeat({
        squadId: 'document',
        name: 'archivist',
        mode: 'fixed',
        provider: 'mock',
        model: 'mock',
        workspaceId: 'ws-a',
      })).resolves.toBeDefined()
      await expect(h.assistants.remoteDispatchCoordinator(team.id, {
        sessionId: docLead.id,
        requestId: 'req-same-ws' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'same workspace ok' }],
      }, { workspaceId: 'ws-a' })).resolves.toBeDefined()
      expect(h.assistants.listDiscussions(team.id)).toEqual([])
      expect((await h.assistants.inspectInstitutionSquads()).find(i => i.squadId === 'document')?.classification).toBe('adopted')

      // Direct remote calls omitting workspaceId, passing an unknown ID, passing workspacePath only, or mismatching fail closed.
      await expect(h.ctx.agentTeams.remoteOpenInstitutionSquad({ squadId: 'document' }))
        .rejects.toThrow(/workspaceId is required|Workspace access denied/)
      await expect(h.ctx.agentTeams.remoteOpenInstitutionSquad({ squadId: 'document', workspaceId: 'ws-unknown' }))
        .rejects.toThrow(/Workspace access denied/)
      await expect(h.ctx.agentTeams.remoteOpenInstitutionSquad({ squadId: 'document', workspaceId: 'ws-b' }))
        .rejects.toThrow(/Alpha Project/)

      await expect(h.ctx.agentTeams.remoteUpdateInstitutionSeat({
        squadId: 'document',
        name: 'archivist',
        mode: 'follow_coordinator',
      })).rejects.toThrow(/Workspace access denied/)
      await expect(h.ctx.agentTeams.remoteUpdateInstitutionSeat({
        squadId: 'document',
        name: 'archivist',
        mode: 'follow_coordinator',
        workspaceId: 'ws-unknown',
      })).rejects.toThrow(/Workspace access denied/)
      await expect(h.ctx.agentTeams.remoteUpdateInstitutionSeat({
        squadId: 'document',
        name: 'archivist',
        mode: 'follow_coordinator',
        workspaceId: 'ws-b',
      })).rejects.toThrow(/Alpha Project/)

      await expect(h.assistants.remoteDispatchCoordinator(team.id, {
        sessionId: docLead.id,
        requestId: 'req-omit' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'omitted workspace' }],
      })).rejects.toThrow(/Workspace access denied/)
      await expect(h.assistants.remoteDispatchCoordinator(team.id, {
        sessionId: docLead.id,
        requestId: 'req-path-spoof' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'path only' }],
      }, { workspacePath: wsA })).rejects.toThrow(/Workspace access denied/)
      await expect(h.assistants.remoteDispatchCoordinator(team.id, {
        sessionId: docLead.id,
        requestId: 'req-unknown' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'unknown ws' }],
      }, { workspaceId: 'ws-unknown' })).rejects.toThrow(/Workspace access denied/)
      await expect(h.assistants.dispatchCoordinator(team.id, {
        sessionId: docLead.id,
        requestId: 'req-cross' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'cross workspace' }],
      }, undefined, { workspaceId: 'ws-b' })).rejects.toThrow(/Alpha Project/)

      // Generic non-institution team dispatch remains compatible when workspaceOptions are omitted.
      const genericCoord = await h.assistants.createProfile({ name: 'Generic Coord', responsibility: 'Lead' })
      const genericTeam = await h.assistants.createTeam({
        name: 'Generic Research Team',
        coordinatorProfileId: genericCoord.id,
        templateOrigin: 'blank',
      })
      await expect(h.assistants.remoteDispatchCoordinator(genericTeam.id, {
        sessionId: genericTeam.leadSessionId ?? h.lead.id,
        requestId: 'req-generic' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'generic hello' }],
      })).resolves.toBeDefined()

      // Conflict between stored team.sharedWorkspaceId (ws-b) and Lead cwd (wsA) fails closed even if caller passes ws-a!
      await h.assistants.updateTeam(team.id, team.revision, { sharedWorkspaceId: 'ws-b' })
      await expect(h.ctx.agentTeams.remoteOpenInstitutionSquad({ squadId: 'document', workspaceId: 'ws-a' }))
        .rejects.toThrow(/Workspace access denied/)
      await expect(h.assistants.remoteDispatchCoordinator(team.id, {
        sessionId: docLead.id,
        requestId: 'req-conflict' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'conflict ws' }],
      }, { workspaceId: 'ws-a' })).rejects.toThrow(/Workspace access denied/)
    } finally {
      await h.dispose()
    }
  })

  it('starts independent squad tasks in the selected workspace or private temp directories and retains the historical Lead', async () => {
    const wsA = mkdtempSync(join(tmpdir(), 'dsh-team-history-'))
    const wsB = mkdtempSync(join(tmpdir(), 'dsh-team-task-'))
    dirs.push(wsA, wsB)
    const h = await setupAssistantHarness(undefined, {}, { withAgentTeams: true })
    try {
      const attached: SessionId[] = []
      const workspaces = [
        { id: 'history', path: wsA, title: 'History', attachSession: async () => {} },
        { id: 'current', path: wsB, title: 'Current', attachSession: async (id: SessionId) => { attached.push(id) } },
      ]
      const registry = h.ctx.get('workspaceRegistry')
      if (registry === undefined) throw new Error('Missing workspace registry fixture')
      Object.assign(registry, {
        list: () => workspaces,
        get: (id: string) => workspaces.find(workspace => workspace.id === id),
      })
      const old = await h.ctx.agentLoop.create(SessionId('historical-document-lead'), { provider: 'mock', model: 'mock' }, { cwd: wsA })
      await h.ctx.agentTeams.ensureInstitutionSquad(old, {
        squadId: 'document', workspaceId: 'history',
        seats: [{ name: 'archivist', provider: 'mock', model: 'archivist-model' }],
      })
      const start = (workspaceId?: string) => h.ctx.agentTeams.startInstitutionTask({
        squadId: 'document', ...(workspaceId === undefined ? {} : { workspaceId }),
      })
      await expect(start('missing')).rejects.toThrow(/not found/)
      const project = await start('current')
      const another = await start('current')
      expect(project.sessionId).not.toBe(another.sessionId)
      expect(attached).toEqual([project.sessionId, another.sessionId])
      expect(h.ctx.agents.get(project.sessionId)?.session.header.cwd).toBe(wsB)
      expect(project.members.find(member => member.name === 'archivist')?.model).toBe('archivist-model')
      expect(project.members.map(member => member.id)).not.toContain(old.session.id)
      expect(project.members.filter(member => member.role === 'teammate')).toHaveLength(4)
      expect(project.members.map(member => member.id).some(id => another.members.some(member => member.id === id))).toBe(false)
      const temp = await start()
      const tempAgain = await start()
      const tempCwds = [temp, tempAgain].map(task => h.ctx.agents.get(task.sessionId)?.session.header.cwd)
      expect(new Set(tempCwds).size).toBe(2)
      for (const cwd of tempCwds) {
        expect(cwd).toContain('octopus-institution-task-')
        if (cwd === undefined) throw new Error('Missing temporary working directory')
        dirs.push(cwd)
      }
      expect(attached).toEqual([project.sessionId, another.sessionId])
      await expect(h.ctx.agentTeams.openInstitutionSquad({ squadId: 'document', workspaceId: 'history' }))
        .resolves.toMatchObject({ sessionId: old.session.id })
      await expect(h.ctx.agentTeams.openInstitutionSquad({ squadId: 'document', workspaceId: 'current' }))
        .rejects.toThrow(/History/)
      const freshLead = h.ctx.agents.get(project.sessionId)
      if (freshLead === undefined) throw new Error('Missing new Lead')
      expect(h.ctx.agentTeams.standingSquadFor(freshLead)?.id).toBe('document')
      await h.ctx.agentTeams.remoteUpdateInstitutionSeat({
        squadId: 'document', name: 'drafter', provider: 'mock', model: 'mock', workspaceId: 'history',
      })
      expect(await h.ctx.agentTeams.readInstitutionCatalog()).toMatchObject({
        leads: { document: old.session.id },
        taskSquads: { [project.sessionId]: 'document', [another.sessionId]: 'document', [temp.sessionId]: 'document' },
      })
    } finally {
      await h.dispose()
    }
  })

  it('migrates all 4 old seats off a 429 route while preserving Session IDs, and separates single-route concurrency quota failures', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-4seats-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-4seats-'))
    dirs.push(storageRoot, wsPath)

    let throttleOld = false
    const adapterOld = new RoutingTestAdapter({
      throttleModels: (provider, model) => throttleOld && provider === 'oldprov' && model === 'throttled',
    })
    const adapterNew = new RoutingTestAdapter()

    const h = await setupAssistantHarness(adapterOld, {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch') })
    try {
      h.ctx.llm.registerAdapter(['oldprov'], adapterOld)
      h.ctx.llm.registerAdapter(['newprov'], adapterNew)
      const lead = await h.ctx.agentLoop.create(SessionId('doc-lead-4seats'), { provider: 'mock', model: 'mock' }, { cwd: wsPath })
      await h.ctx.agentTeams.ensureInstitutionSquad(lead, {
        squadId: 'document',
        seats: [
          { name: 'archivist', mode: 'fixed', provider: 'oldprov', model: 'throttled' },
          { name: 'drafter', mode: 'fixed', provider: 'oldprov', model: 'throttled' },
          { name: 'metric-checker', mode: 'fixed', provider: 'oldprov', model: 'throttled' },
          { name: 'reviewer', mode: 'fixed', provider: 'oldprov', model: 'throttled' },
        ],
      })
      const initialMembers = h.ctx.agentTeams.listMembers(lead).filter(m => m.role === 'teammate')
      const originalMemberIds = new Map(initialMembers.map(m => [m.name, m.id]))

      // Turn 1: oldprov/throttled succeeds normally on all 4 seats so prior completed summary exists in log.
      await Promise.all(initialMembers.map(async (m) => {
        await h.ctx.agentTeams.sendMessage(lead, {
          target: m.name,
          content: [{ type: 'text', text: 'run turn 1 ok' }],
          signal: new AbortController().signal,
        })
        await vi.waitFor(() => {
          const row = h.ctx.agentTeams.listMembers(lead).find(r => r.name === m.name)!
          expect(row.execution).toMatchObject({ phase: 'completed' })
          expect(row.result?.summary).toContain('ok:oldprov:throttled')
        })
      }))

      // Turn 2: oldprov/throttled hits real 429 on all 4 seats; stale prior summary must NEVER be reported as success.
      throttleOld = true
      await Promise.all(initialMembers.map(async (m) => {
        await h.ctx.agentTeams.sendMessage(lead, {
          target: m.name,
          content: [{ type: 'text', text: 'run old throttled' }],
          signal: new AbortController().signal,
        })
        await vi.waitFor(() => {
          const row = h.ctx.agentTeams.listMembers(lead).find(r => r.name === m.name)!
          expect(row.execution?.phase).toBe('failed')
        })
      }))
      for (const m of initialMembers) {
        const row = h.ctx.agentTeams.listMembers(lead).find(r => r.name === m.name)!
        expect(row.result?.outcome).toBe('failed')
        expect(row.result?.status).toBe(429)
        expect(row.result?.summary).not.toContain('ok:oldprov:throttled')
        expect(row.lastActualRoute).toEqual({ provider: 'oldprov', model: 'throttled', source: 'request-header' })
      }

      // Adopt squad and switch all 4 seats to healthy newprov/healthy while preserving Session IDs.
      const { team } = await h.assistants.adoptInstitutionSquad({ squadId: 'document' })
      const seats = await h.assistants.listSeats(team.id)
      expect(seats).toHaveLength(4)
      for (const seat of seats) {
        expect(seat.activeInstanceId).toBe(originalMemberIds.get(seat.name))
        expect(seat.modelOverride).toEqual({ provider: 'oldprov', model: 'throttled' })
        await h.assistants.updateSeat(seat.id, {
          routeMode: 'fixed',
          modelOverride: { provider: 'newprov', model: 'healthy' },
        })
      }

      // Verify IDs preserved and nextRoute updated before running, while lastActualRoute stays oldprov until actual send.
      for (const m of initialMembers) {
        const rowBefore = h.ctx.agentTeams.listMembers(lead).find(r => r.name === m.name)!
        expect(rowBefore.id).toBe(originalMemberIds.get(m.name))
        expect(rowBefore.nextRoute).toMatchObject({ provider: 'newprov', model: 'healthy' })
        expect(rowBefore.lastActualRoute).toMatchObject({ provider: 'oldprov', model: 'throttled' })
      }

      // Run new turns serially on all 4 seats -> newprov/healthy succeeds and updates lastActualRoute.
      for (const m of initialMembers) {
        await h.ctx.agentTeams.sendMessage(lead, {
          target: m.name,
          content: [{ type: 'text', text: 'run healthy route' }],
          signal: new AbortController().signal,
        })
        await vi.waitFor(() => {
          const row = h.ctx.agentTeams.listMembers(lead).find(r => r.name === m.name)!
          expect(row.execution?.phase).toBe('completed')
        })
        const rowAfter = h.ctx.agentTeams.listMembers(lead).find(r => r.name === m.name)!
        expect(rowAfter.id).toBe(originalMemberIds.get(m.name))
        expect(rowAfter.lastActualRoute).toMatchObject({ provider: 'newprov', model: 'healthy' })
        expect(rowAfter.result?.summary).toContain('ok:newprov:healthy')
      }
    } finally {
      await h.dispose()
    }

    // Separate single-route quota/concurrency & loud failure without config change or fallback.
    const quotaAdapter = new RoutingTestAdapter({ parallelQuotaLimit: 1 })
    const hQuota = await setupAssistantHarness(quotaAdapter, {}, { withCatalog: true, withAgentTeams: true })
    try {
      hQuota.ctx.llm.registerAdapter(['quota'], quotaAdapter)
      await hQuota.ctx.agentTeams.ensureInstitutionSquad(hQuota.lead, {
        squadId: 'comms',
        seats: [
          { name: 'sourcer', mode: 'fixed', provider: 'quota', model: 'shared-1' },
          { name: 'outliner', mode: 'fixed', provider: 'quota', model: 'shared-1' },
          { name: 'copywriter', mode: 'fixed', provider: 'quota', model: 'shared-1' },
          { name: 'compliance-reviewer', mode: 'fixed', provider: 'quota', model: 'shared-1' },
        ],
      })
      const { team } = await hQuota.assistants.adoptInstitutionSquad({ squadId: 'comms' })

      // 1) Serial run succeeds on unchanged config.
      await hQuota.ctx.agentTeams.sendMessage(hQuota.lead, {
        target: 'sourcer',
        content: [{ type: 'text', text: 'serial 1' }],
        signal: new AbortController().signal,
      })
      await vi.waitFor(() => {
        expect(hQuota.ctx.agentTeams.listMembers(hQuota.lead).find(m => m.name === 'sourcer')?.execution?.phase).toBe('completed')
      })

      // 2) Parallel burst triggers 429 concurrency quota failure without config changes or fallback.
      await Promise.all(['sourcer', 'outliner', 'copywriter'].map(target =>
        hQuota.ctx.agentTeams.sendMessage(hQuota.lead, {
          target,
          content: [{ type: 'text', text: 'parallel burst' }],
          signal: new AbortController().signal,
        }),
      ))
      await vi.waitFor(() => {
        const rows = ['sourcer', 'outliner', 'copywriter'].map(name =>
          hQuota.ctx.agentTeams.listMembers(hQuota.lead).find(m => m.name === name)!,
        )
        expect(rows.every(r => r.execution?.phase === 'completed' || r.execution?.phase === 'failed')).toBe(true)
        expect(rows.some(r => r.execution?.phase === 'failed' && r.result?.status === 429)).toBe(true)
      })

      // 3) Unavailable route fails loudly instead of silently falling back to mock:mock.
      const docSeat = (await hQuota.assistants.listSeats(team.id)).find(s => s.name === 'compliance-reviewer')!
      await expect(hQuota.assistants.updateSeat(docSeat.id, {
        routeMode: 'fixed',
        modelOverride: { provider: 'quota', model: 'missing-model' },
      })).rejects.toThrow(/Unavailable model/)
    } finally {
      await hQuota.dispose()
    }
  })

  it('implements follow_coordinator across Lead switch on loaded idle and cold-resumed seats with explicit conversation override precedence', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-follow-coord-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-follow-'))
    dirs.push(storageRoot, wsPath)

    const adapter = new RoutingTestAdapter()
    const h1 = await setupAssistantHarness(adapter, {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch') })
    let teamId!: TeamDefinitionId
    let coordConvId: string | undefined
    const leadId = SessionId('follow-lead')
    try {
      h1.ctx.llm.registerAdapter(['provA', 'provB', 'provC'], adapter)
      const lead = await h1.ctx.agentLoop.create(leadId, { provider: 'provA', model: 'lead-a' }, { cwd: wsPath })
      await h1.ctx.agentTeams.ensureInstitutionSquad(lead, {
        squadId: 'case',
        seats: [
          { name: 'notetaker', mode: 'fixed', provider: 'provA', model: 'seat-a' },
          { name: 'redactor', mode: 'fixed', provider: 'provA', model: 'seat-b' },
          { name: 'case-writer', mode: 'fixed', provider: 'provA', model: 'seat-c' },
          { name: 'librarian', mode: 'fixed', provider: 'provA', model: 'seat-d' },
        ],
      })
      const adopted = await h1.assistants.adoptInstitutionSquad({ squadId: 'case' })
      teamId = adopted.team.id
      const coordConv = await h1.assistants.createConversation(adopted.team.coordinatorProfileId, {
        rootSessionId: leadId,
        modelOverride: { provider: 'provA', model: 'lead-a' },
      })
      coordConvId = coordConv.id

      const seats = await h1.assistants.listSeats(teamId)
      const notetaker = seats.find(s => s.name === 'notetaker')!
      const caseWriter = seats.find(s => s.name === 'case-writer')!
      await h1.assistants.updateSeat(notetaker.id, { routeMode: 'follow_coordinator' })
      await h1.assistants.updateSeat(caseWriter.id, { routeMode: 'follow_coordinator' })

      // Give case-writer an explicit seat conversation override (`provC / override-c`) that beats follow_coordinator.
      const cwHandle = await h1.ctx.agentLoop.resume(h1.ctx, { resumeSessionId: caseWriter.activeInstanceId! })
      cwHandle.agent.session.append('model/selection', { provider: 'provC', model: 'override-c' })
      await h1.ctx.sessions.flush(cwHandle.agent.session)
      await cwHandle.dispose()

      // Resume `notetaker` into memory as an idle loaded agent so we verify loaded idle seat syncing as well as cold seats later.
      const ntHandle = await h1.ctx.agentLoop.resume(h1.ctx, { resumeSessionId: notetaker.activeInstanceId! })

      // Switch Lead model to provB / lead-b -> loaded idle `notetaker` syncs immediately!
      await h1.assistants.setConversationModelOverride(coordConv.id, { provider: 'provB', model: 'lead-b' })
      expect(ntHandle.agent.model.current()).toMatchObject({
        provider: 'provB',
        model: 'lead-b',
      })
      await h1.ctx.sessions.flush(ntHandle.agent.session)
      await ntHandle.dispose()

      // Loaded idle `notetaker` runs next turn on provB / lead-b; `redactor` keeps fixed `provA / seat-b`;
      // `case-writer` uses its explicit conversation override `provC / override-c`.
      await Promise.all(['notetaker', 'redactor', 'case-writer'].map(target =>
        h1.ctx.agentTeams.sendMessage(lead, {
          target,
          content: [{ type: 'text', text: `hello ${target}` }],
          signal: new AbortController().signal,
        }),
      ))
      await vi.waitFor(() => {
        const rows = h1.ctx.agentTeams.listMembers(lead)
        expect(rows.find(r => r.name === 'notetaker')?.execution).toMatchObject({ phase: 'completed' })
        expect(rows.find(r => r.name === 'redactor')?.execution).toMatchObject({ phase: 'completed' })
        expect(rows.find(r => r.name === 'case-writer')?.execution).toMatchObject({ phase: 'completed' })
      })
      const rows = h1.ctx.agentTeams.listMembers(lead)
      expect(rows.find(r => r.name === 'notetaker')?.lastActualRoute).toMatchObject({ provider: 'provB', model: 'lead-b' })
      expect(rows.find(r => r.name === 'redactor')?.lastActualRoute).toMatchObject({ provider: 'provA', model: 'seat-b' })
      expect(rows.find(r => r.name === 'case-writer')?.lastActualRoute).toMatchObject({ provider: 'provC', model: 'override-c' })
    } finally {
      await h1.dispose(true)
    }

    // Cold restart with Lead switching BEFORE resuming cold idle `notetaker`!
    const adapter2 = new RoutingTestAdapter()
    const h2 = await setupAssistantHarness(adapter2, {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch-cold') })
    try {
      h2.ctx.llm.registerAdapter(['provA', 'provB', 'provC'], adapter2)
      // Update Lead route while children are completely cold/unloaded.
      await h2.assistants.setConversationModelOverride(coordConvId as never, { provider: 'provC', model: 'lead-c' })
      const resumed = await h2.controller.resolveAgent(leadId)
      if ('error' in resumed) throw resumed.error
      const lead = resumed.agent

      await h2.ctx.agentTeams.sendMessage(lead, {
        target: 'notetaker',
        content: [{ type: 'text', text: 'cold follow turn' }],
        signal: new AbortController().signal,
      })
      await h2.ctx.agentTeams.sendMessage(lead, {
        target: 'case-writer',
        content: [{ type: 'text', text: 'cold explicit override turn' }],
        signal: new AbortController().signal,
      })
      await vi.waitFor(() => {
        const rows = h2.ctx.agentTeams.listMembers(lead)
        expect(rows.find(r => r.name === 'notetaker')?.execution?.phase).toBe('completed')
        expect(rows.find(r => r.name === 'case-writer')?.execution?.phase).toBe('completed')
      })
      const afterCold = h2.ctx.agentTeams.listMembers(lead)
      expect(afterCold.find(r => r.name === 'notetaker')?.lastActualRoute).toMatchObject({ provider: 'provC', model: 'lead-c' })
      expect(afterCold.find(r => r.name === 'case-writer')?.lastActualRoute).toMatchObject({ provider: 'provC', model: 'override-c' })
    } finally {
      await h2.dispose()
    }
  })

  it('serializes concurrent distinct adoption requests without duplicate teams, preserves post-commit crash recovery, and blocks submitPrompt/rounds on partial adoptions', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-race-adopt-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-race-'))
    dirs.push(storageRoot, wsPath)

    const h1 = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch-race') })
    try {
      (h1.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-race', path: wsPath, title: 'Race Workspace' },
      ]
      const lead = await h1.ctx.agentLoop.create(SessionId('race-lead-doc'), { provider: 'mock', model: 'mock' }, { cwd: wsPath })
      await h1.ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'document', workspaceId: 'ws-race' })

      // Crash AFTER adoption record is committed but BEFORE operation marks completed.
      const opCrashId = 'adopt-crash-post-commit'
      await expect(h1.assistants.adoptInstitutionSquad({
        squadId: 'document',
        operationId: opCrashId,
        crashHook: (stage) => {
          if (stage === 'before-completion-commit') throw new Error('Simulated crash after adoption record commit')
        },
      })).rejects.toThrow('Simulated crash after adoption record commit')

      // Partial/uncompleted operation blocks direct submitPrompt as well as discussion creation/round scheduling.
      const partialTeams = await h1.assistants.listTeams(true)
      expect(partialTeams).toHaveLength(1)
      await expect(h1.assistants.submitPrompt({
        sessionId: lead.id,
        requestId: 'req-blocked-prompt' as never,
        mode: 'queue',
        content: [{ type: 'text', text: 'should block' }],
      })).rejects.toThrow(/incomplete/)
      await expect(h1.assistants.createDiscussion({
        teamId: partialTeams[0]!.id,
        rootSessionId: lead.id,
        title: 'Blocked Discussion',
      })).rejects.toThrow(/incomplete/)

      // A DIFFERENT operationId must NOT overwrite or proceed while opCrashId is incomplete.
      await expect(h1.assistants.adoptInstitutionSquad({
        squadId: 'document',
        operationId: 'foreign-op-id',
      })).rejects.toThrow()

      // Retrying with the SAME opCrashId resumes cleanly without duplicate teams/profiles/seats.
      const recovered = await h1.assistants.adoptInstitutionSquad({
        squadId: 'document',
        operationId: opCrashId,
      })
      expect(recovered.adoption.status).toBe('active')
      expect(await h1.assistants.listTeams(true)).toHaveLength(1)
      expect(await h1.assistants.listSeats(recovered.team.id)).toHaveLength(4)

      // Race TWO concurrent adoptInstitutionSquad calls with DIFFERENT operationIds for 'case' from a clean state.
      const leadCase = await h1.ctx.agentLoop.create(SessionId('race-lead-case'), { provider: 'mock', model: 'mock' }, { cwd: wsPath })
      await h1.ctx.agentTeams.ensureInstitutionSquad(leadCase, { squadId: 'case', workspaceId: 'ws-race' })

      const settled = await Promise.allSettled([
        h1.assistants.adoptInstitutionSquad({ squadId: 'case', operationId: 'distinct-op-a', teamName: 'Case A' }),
        h1.assistants.adoptInstitutionSquad({ squadId: 'case', operationId: 'distinct-op-b', teamName: 'Case B' }),
      ])
      const fulfilled = settled.filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof h1.assistants.adoptInstitutionSquad>>> =>
          r.status === 'fulfilled',
      )
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)

      const caseTeams = (await h1.assistants.listTeams(true)).filter(t => t.templateOrigin === 'case')
      expect(caseTeams).toHaveLength(1)
      expect(await h1.assistants.listSeats(fulfilled[0]!.value.team.id)).toHaveLength(4)

      // Also verify an active team's discussion read path stays intact while repair_needed blocks rounds.
      const disc = await h1.assistants.createDiscussion({
        teamId: recovered.team.id,
        rootSessionId: lead.id,
        title: 'Readable History Discussion',
      })
      expect(h1.assistants.listDiscussions(recovered.team.id)).toHaveLength(1)
      await h1.catalog!.updateAdoption('document', recovered.adoption.revision, {
        ...recovered.adoption,
        status: 'repair_needed',
        error: 'Simulated divergence',
      })
      await expect(h1.assistants.scheduleRound({
        teamId: recovered.team.id,
        discussionId: disc.id,
        prompt: 'blocked round',
      })).rejects.toThrow(/requires repair/)
      expect(await h1.assistants.queryPublicTranscript({
        discussionId: disc.id,
        teamId: recovered.team.id,
      })).toMatchObject({ items: [], hasMore: false })
    } finally {
      await h1.dispose()
    }
  })

  it('sanitizes raw provider error bodies, URLs, and credentials while retaining HTTP 429 category and turn attribution', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-secret-err-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-secret-'))
    dirs.push(storageRoot, wsPath)
    const secretMarker = 'SYNTHETIC_SECRET_TOKEN_DO_NOT_LEAK_918273'
    const upstreamUrl = 'https://internal-gateway.secret.invalid/v1/chat/completions'

    const leakAdapter = new RoutingTestAdapter({
      onCall: () => [
        {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'RATE_LIMIT',
              status: 429,
              message: `POST ${upstreamUrl} Authorization: Bearer ${secretMarker} body={"error":"quota exceeded"}`,
            },
          },
        },
      ],
    })
    const h = await setupAssistantHarness(leakAdapter, {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('scratch-sec') })
    try {
      (h.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-sec', path: wsPath, title: 'Secret Guard WS' },
      ]
      const lead = await h.ctx.agentLoop.create(SessionId('sec-lead'), { provider: 'mock', model: 'mock' }, { cwd: wsPath })
      await h.ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'document', workspaceId: 'ws-sec' })

      await h.ctx.agentTeams.sendMessage(lead, {
        target: 'archivist',
        content: [{ type: 'text', text: 'trigger leak error' }],
        signal: new AbortController().signal,
      })
      await vi.waitFor(() => {
        const row = h.ctx.agentTeams.listMembers(lead).find(m => m.name === 'archivist')!
        expect(row.execution?.phase).toBe('failed')
      })

      const row = h.ctx.agentTeams.listMembers(lead).find(m => m.name === 'archivist')!
      expect(row.execution).toMatchObject({
        phase: 'failed',
        turn: 2,
        error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' },
      })
      expect(row.result).toMatchObject({ outcome: 'failed', code: 'RATE_LIMIT', status: 429 })
      expect(row.result?.summary).toContain('429')
      expect(row.result?.summary).toContain('RATE_LIMIT')
      expect(JSON.stringify(row)).not.toContain(secretMarker)
      expect(JSON.stringify(row)).not.toContain(upstreamUrl)

      const inspection = await h.assistants.inspectInstitutionSquads()
      const archivist = inspection.find(s => s.squadId === 'document')?.seats.find(s => s.name === 'archivist')
      expect(archivist?.lastTurnOutcome).toBe('failed')
      expect(archivist?.lastTurnFailure).toContain('429')
      expect(archivist?.lastTurnFailure).not.toContain(secretMarker)
      expect(archivist?.lastTurnFailure).not.toContain(upstreamUrl)

      // Also verify group round failure propagation scrubs raw provider errors/URLs/secrets.
      const { team } = await h.assistants.adoptInstitutionSquad({ squadId: 'document' })
      const seats = await h.assistants.listSeats(team.id)
      const archivistSeat = seats.find(s => s.name === 'archivist')!
      const disc = await h.assistants.createDiscussion({
        teamId: team.id,
        rootSessionId: lead.id,
        title: 'Secret Sanitization Round',
      })
      const round = await h.assistants.scheduleRound({
        teamId: team.id,
        discussionId: disc.id,
        prompt: 'test round leak',
        recipients: [archivistSeat.id],
      })
      const settledRound = await h.assistants.executeRound(round.id)
      const slot = settledRound.slots[0]!
      expect(slot.status).toBe('failed')
      expect(slot.error).toContain('429')
      expect(slot.error).toContain('RATE_LIMIT')
      expect(slot.error).not.toContain(secretMarker)
      expect(slot.error).not.toContain(upstreamUrl)
    } finally {
      await h.dispose()
    }
  })

  it('cold-resolves explicit later model/selection B over descriptor A while tracking lastActual A, and conflicts if changed mid-op', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-cold-sel-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-cold-sel-'))
    dirs.push(storageRoot, wsPath)
    const leadId = SessionId('cold-sel-lead')

    // Phase 1: spawn on A (`provA/model-a`), run turn 1 (lastActual = A), then record later `model/selection` B with NO subsequent request.
    const h1 = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('s1') })
    let archivistId!: SessionId
    try {
      (h1.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsPath, title: 'Cold Selection WS' },
      ]
      const adapter1 = new RoutingTestAdapter()
      h1.ctx.llm.registerAdapter(['provA', 'provB', 'provC'], adapter1)
      const lead = await h1.ctx.agentLoop.create(leadId, { provider: 'provA', model: 'lead-a' }, { cwd: wsPath })
      await h1.ctx.agentTeams.ensureInstitutionSquad(lead, {
        squadId: 'document',
        workspaceId: 'ws-a',
        seats: [
          { name: 'archivist', mode: 'fixed', provider: 'provA', model: 'model-a' },
          { name: 'drafter', mode: 'fixed', provider: 'provA', model: 'model-a' },
          { name: 'metric-checker', mode: 'fixed', provider: 'provA', model: 'model-a' },
          { name: 'reviewer', mode: 'fixed', provider: 'provA', model: 'model-a' },
        ],
      })
      archivistId = h1.ctx.agentTeams.listMembers(lead).find(m => m.name === 'archivist')!.id
      // Run turn 1 so request/header records lastActual = A (`provA/model-a`).
      await h1.ctx.agentTeams.sendMessage(lead, {
        target: 'archivist',
        content: [{ type: 'text', text: 'run on A' }],
        signal: new AbortController().signal,
      })
      await vi.waitFor(() => {
        const row = h1.ctx.agentTeams.listMembers(lead).find(m => m.name === 'archivist')!
        expect(row.execution?.phase).toBe('completed')
      })
      // Append later explicit model/selection B with NO subsequent request (`lastActual` stays A!).
      await appendModelSelectionColdOrLive(h1, archivistId, { provider: 'provB', model: 'model-b' })
      await h1.ctx.sessions.flush(lead.session)
    } finally {
      await h1.dispose(true)
    }

    // Phase 2: fresh Host with unloaded Lead and child; verify Stage 0 reports effective=B and actual=A without writing sessions.
    const logMtimes = collectJsonlMtimes(storageRoot)
    const h2 = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('s2') })
    try {
      h2.ctx.llm.registerAdapter(['provA', 'provB', 'provC'], new RoutingTestAdapter())
      ;(h2.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsPath, title: 'Cold Selection WS' },
      ]
      expect(h2.ctx.agents.get(leadId)).toBeUndefined()
      expect(h2.ctx.agents.get(archivistId)).toBeUndefined()

      const insp = (await h2.assistants.inspectInstitutionSquads()).find(s => s.squadId === 'document')!
      expect(insp.classification).toBe('adoptable')
      const arch = insp.seats.find(s => s.name === 'archivist')!
      expect(arch.descriptorRoute).toEqual({ provider: 'provA', model: 'model-a' })
      expect(arch.lastActualRoute).toEqual({ provider: 'provA', model: 'model-a' })
      expect(arch.effectiveRoute).toEqual({ provider: 'provB', model: 'model-b' })

      for (const [fp, prevMtime] of logMtimes) {
        expect(statSync(fp).mtimeMs).toBe(prevMtime)
      }

      // Crash mid-adoption on op-1 -> stable replay on same state, clear conflict if selection changes B -> C.
      await expect(h2.assistants.adoptInstitutionSquad({
        squadId: 'document',
        operationId: 'op-cold-crash',
        expectedWorkspaceId: 'ws-a',
        crashHook: (stage) => {
          if (stage === 'after-team-created') throw new Error('Simulated crash after team')
        },
      })).rejects.toThrow('Simulated crash after team')

      // Change child selection B -> C while op-cold-crash is pending: replay on same opId must surface ProvisioningConflictError.
      await appendModelSelectionColdOrLive(h2, archivistId, { provider: 'provC', model: 'model-c' })

      await expect(h2.assistants.remoteAdoptInstitutionSquad({
        squadId: 'document',
        operationId: 'op-cold-crash',
        expectedWorkspaceId: 'ws-a',
      })).rejects.toThrow(ProvisioningConflictError)

      // Test clean cold adoption of B on 'case' squad in Phase 3 without any subsequent request.
    } finally {
      await h2.dispose(true)
    }

    // Separate clean cold test proving adoption pins explicit B (not descriptor A) when adopted cleanly.
    const rootB = mkdtempSync(join(tmpdir(), 'dsh-cold-pin-b-'))
    const wsB = mkdtempSync(join(tmpdir(), 'dsh-ws-pin-b-'))
    dirs.push(rootB, wsB)
    const hb1 = await setupAssistantHarness([], {}, { storageRoot: rootB, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('sb1') })
    const leadBId = SessionId('cold-pin-lead-b')
    try {
      (hb1.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-b', path: wsB, title: 'Pin B WS' },
      ]
      hb1.ctx.llm.registerAdapter(['provA', 'provB'], new RoutingTestAdapter())
      const leadB = await hb1.ctx.agentLoop.create(leadBId, { provider: 'provA', model: 'lead-a' }, { cwd: wsB })
      await hb1.ctx.agentTeams.ensureInstitutionSquad(leadB, {
        squadId: 'case',
        workspaceId: 'ws-b',
        seats: [
          { name: 'notetaker', mode: 'fixed', provider: 'provA', model: 'model-a' },
          { name: 'redactor', mode: 'fixed', provider: 'provA', model: 'model-a' },
          { name: 'case-writer', mode: 'fixed', provider: 'provA', model: 'model-a' },
          { name: 'librarian', mode: 'fixed', provider: 'provA', model: 'model-a' },
        ],
      })
      const noteId = hb1.ctx.agentTeams.listMembers(leadB).find(m => m.name === 'notetaker')!.id
      await appendModelSelectionColdOrLive(hb1, noteId, { provider: 'provB', model: 'model-b' })
      await hb1.ctx.sessions.flush(leadB.session)
    } finally {
      await hb1.dispose(true)
    }

    const hb2 = await setupAssistantHarness([], {}, { storageRoot: rootB, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('sb2') })
    try {
      hb2.ctx.llm.registerAdapter(['provA', 'provB'], new RoutingTestAdapter())
      ;(hb2.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-b', path: wsB, title: 'Pin B WS' },
      ]
      const { team } = await hb2.assistants.remoteAdoptInstitutionSquad({
        squadId: 'case',
        expectedWorkspaceId: 'ws-b',
      })
      const seats = await hb2.assistants.listSeats(team.id)
      const notetaker = seats.find(s => s.name === 'notetaker')!
      expect(notetaker.routeMode).toBe('fixed')
      expect(notetaker.modelOverride).toEqual({ provider: 'provB', model: 'model-b' })
    } finally {
      await hb2.dispose()
    }
  })

  it('rejects mismatched child cwd, non-active member phase, missing route evidence, and public adopt/repair without workspaceId', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-neg-child-'))
    const wsA = mkdtempSync(join(tmpdir(), 'dsh-ws-neg-a-'))
    const wsB = mkdtempSync(join(tmpdir(), 'dsh-ws-neg-b-'))
    dirs.push(storageRoot, wsA, wsB)

    // 1. Mismatched child header cwd must classify invalid in Stage 0 and block adoption/remote adoption without creating records.
    const h = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('sn0') })
    try {
      (h.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsA, title: 'Alpha WS' },
        { id: 'ws-b', path: wsB, title: 'Beta WS' },
      ]
      // First check public remoteAdoptInstitutionSquad rejections on a valid established squad before testing mismatched child cwd.
      const cleanLead = await h.ctx.agentLoop.create(SessionId('clean-lead-pub'), { provider: 'mock', model: 'mock' }, { cwd: wsA })
      await h.ctx.agentTeams.ensureInstitutionSquad(cleanLead, { squadId: 'comms', workspaceId: 'ws-a' })
      await expect(h.assistants.remoteAdoptInstitutionSquad({ squadId: 'comms' }))
        .rejects.toThrow(/Workspace access denied/)
      await expect(h.assistants.remoteAdoptInstitutionSquad({ squadId: 'comms', expectedWorkspacePath: wsA }))
        .rejects.toThrow(/Workspace access denied/)
      await expect(h.assistants.remoteAdoptInstitutionSquad({ squadId: 'comms', expectedWorkspaceId: 'ws-unknown' }))
        .rejects.toThrow(/Workspace access denied/)
      await expect(h.assistants.remoteAdoptInstitutionSquad({ squadId: 'comms', expectedWorkspaceId: 'ws-b' }))
        .rejects.toThrow(/Alpha WS/)
      expect(await h.assistants.listTeams(true)).toHaveLength(0)

      // Seed legacy 'document' squad on wsA with `reviewer` child in wsB (mismatched child cwd).
      const lead = await h.ctx.agentLoop.create(SessionId('neg-lead-cwd'), { provider: 'mock', model: 'mock' }, { cwd: wsA })
      for (const name of ['archivist', 'drafter', 'metric-checker'] as const) {
        await seedLegacySeat(h, lead, { seatName: name, cwd: wsA, phase: 'active', agentRoute: { provider: 'mock', model: 'mock' } })
      }
      await seedLegacySeat(h, lead, { seatName: 'reviewer', cwd: wsB, phase: 'active', agentRoute: { provider: 'mock', model: 'mock' } })
      await h.ctx.agentTeams.transactInstitutionCatalog(file => ({
        next: { ...file, leads: { ...file.leads, document: lead.id } },
        result: true,
      }))
      await h.ctx.sessions.flush(lead.session)
    } finally {
      await h.dispose(true)
    }

    const hCheck = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('sn1') })
    try {
      (hCheck.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-a', path: wsA, title: 'Alpha WS' },
        { id: 'ws-b', path: wsB, title: 'Beta WS' },
      ]
      const insp = (await hCheck.assistants.inspectInstitutionSquads()).find(s => s.squadId === 'document')!
      expect(insp.classification).toBe('invalid')
      expect(insp.reasons.some(r => r.includes('does not match Lead workspace'))).toBe(true)

      await expect(hCheck.assistants.remoteAdoptInstitutionSquad({
        squadId: 'document',
        expectedWorkspaceId: 'ws-a',
      })).rejects.toThrow(/workspace mismatch/)
      expect(await hCheck.assistants.listTeams(true)).toHaveLength(0)
    } finally {
      await hCheck.dispose()
    }

    // 2. Non-active member.phase ('failed') & missing route evidence must classify invalid and block adoption,
    // and remoteRepairInstitutionAdoption must reject missing/conflicting expectedWorkspaceId.
    const root2 = mkdtempSync(join(tmpdir(), 'dsh-neg-phase-'))
    const ws2 = mkdtempSync(join(tmpdir(), 'dsh-ws-neg-2-'))
    dirs.push(root2, ws2)
    const h2 = await setupAssistantHarness([], {}, { storageRoot: root2, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('sp1') })
    try {
      (h2.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
        { id: 'ws-2', path: ws2, title: 'Phase WS' },
        { id: 'ws-other', path: wsB, title: 'Other WS' },
      ]
      const lead2 = await h2.ctx.agentLoop.create(SessionId('neg-phase-lead'), { provider: 'mock', model: 'mock' }, { cwd: ws2 })
      await h2.ctx.agentTeams.ensureInstitutionSquad(lead2, { squadId: 'comms', workspaceId: 'ws-2' })
      // Adopt 'comms' legitimately via remoteAdoptInstitutionSquad, then verify remoteRepairInstitutionAdoption checks workspaceId.
      const { adoption } = await h2.assistants.remoteAdoptInstitutionSquad({ squadId: 'comms', expectedWorkspaceId: 'ws-2' })
      await h2.catalog!.updateAdoption('comms', adoption.revision, { ...adoption, status: 'repair_needed', error: 'Test repair' })
      await expect(h2.assistants.remoteRepairInstitutionAdoption({ squadId: 'comms' }))
        .rejects.toThrow(/Workspace access denied/)
      await expect(h2.assistants.remoteRepairInstitutionAdoption({ squadId: 'comms', expectedWorkspaceId: 'ws-other' }))
        .rejects.toThrow(/Phase WS/)
      const repaired = await h2.assistants.remoteRepairInstitutionAdoption({ squadId: 'comms', expectedWorkspaceId: 'ws-2' })
      expect(repaired.status).toBe('active')

      // Seed 'document' with a failed member -> Stage 0 must classify 'invalid' and block adoption.
      const leadFailed = await h2.ctx.agentLoop.create(SessionId('neg-failed-lead'), { provider: 'mock', model: 'mock' }, { cwd: ws2 })
      for (const name of ['archivist', 'drafter', 'metric-checker'] as const) {
        await seedLegacySeat(h2, leadFailed, { seatName: name, cwd: ws2, phase: 'active', agentRoute: { provider: 'mock', model: 'mock' } })
      }
      await seedLegacySeat(h2, leadFailed, {
        seatName: 'reviewer',
        cwd: ws2,
        phase: 'failed',
        agentRoute: { provider: 'mock', model: 'mock' },
      })
      await h2.ctx.agentTeams.transactInstitutionCatalog(file => ({
        next: { ...file, leads: { ...file.leads, document: leadFailed.id } },
        result: true,
      }))
      await h2.ctx.sessions.flush(leadFailed.session)
      const teamsBeforeFailed = (await h2.assistants.listTeams(true)).length
      const inspFailed = (await h2.assistants.inspectInstitutionSquads()).find(s => s.squadId === 'document')!
      expect(inspFailed.classification).toBe('invalid')
      expect(inspFailed.reasons.some(r => r.includes('non-active phase'))).toBe(true)
      await expect(h2.assistants.remoteAdoptInstitutionSquad({
        squadId: 'document',
        expectedWorkspaceId: 'ws-2',
      })).rejects.toThrow(/non-active phase/)
      expect(await h2.assistants.listTeams(true)).toHaveLength(teamsBeforeFailed)

      // Seed 'case' with librarian missing descriptor/actual/selection routes -> no fabricated route, Stage 0 invalid, adopt rejected.
      const leadCase = await h2.ctx.agentLoop.create(SessionId('neg-noroute-lead'), { provider: 'mock', model: 'mock' }, { cwd: ws2 })
      for (const name of ['notetaker', 'redactor', 'case-writer'] as const) {
        await seedLegacySeat(h2, leadCase, { seatName: name, cwd: ws2, phase: 'active', agentRoute: { provider: 'mock', model: 'mock' } })
      }
      await seedLegacySeat(h2, leadCase, { seatName: 'librarian', cwd: ws2, phase: 'active' })
      await h2.ctx.agentTeams.transactInstitutionCatalog(file => ({
        next: { ...file, leads: { ...file.leads, case: leadCase.id } },
        result: true,
      }))
      await h2.ctx.sessions.flush(leadCase.session)
      const teamsBeforeNoRoute = (await h2.assistants.listTeams(true)).length
      await h2.dispose(true)

      const h3 = await setupAssistantHarness([], {}, { storageRoot: root2, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('sp3') })
      try {
        (h3.ctx.get('workspaceRegistry') as { list: () => unknown[] }).list = () => [
          { id: 'ws-2', path: ws2, title: 'Phase WS' },
        ]
        const inspNoRoute = (await h3.assistants.inspectInstitutionSquads()).find(s => s.squadId === 'case')!
        expect(inspNoRoute.classification).toBe('invalid')
        const librSeat = inspNoRoute.seats.find(s => s.name === 'librarian')!
        expect(librSeat.effectiveRoute).toBeUndefined()
        await expect(h3.assistants.remoteAdoptInstitutionSquad({
          squadId: 'case',
          expectedWorkspaceId: 'ws-2',
        })).rejects.toThrow(/no resolvable route source/)
        expect(await h3.assistants.listTeams(true)).toHaveLength(teamsBeforeNoRoute)
      } finally {
        await h3.dispose()
      }
    } finally {
      await h2.dispose()
    }
  })

  it('scopes institution squad activeRoster to the authorized workspace, preserves live order and custom appearance, and excludes retired seats', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-squad-roster-'))
    const wsOwner = mkdtempSync(join(tmpdir(), 'dsh-ws-owner-'))
    const wsOther = mkdtempSync(join(tmpdir(), 'dsh-ws-other-'))
    dirs.push(storageRoot, wsOwner, wsOther)

    const h = await setupAssistantHarness([], {}, { storageRoot, withCatalog: true, withAgentTeams: true, leadSessionId: SessionId('roster-scratch') })
    try {
      const registry = h.ctx.get('workspaceRegistry')
      if (registry === undefined) throw new Error('Missing workspace registry fixture')
      const workspaces = [
        { id: 'ws-owner', path: wsOwner, title: 'Owner WS' },
        { id: 'ws-other', path: wsOther, title: 'Other WS' },
      ]
      Object.assign(registry, {
        list: () => workspaces,
        get: (id: string) => workspaces.find(ws => ws.id === id),
      })

      // Seed live teammates in non-catalog order: reviewer -> drafter -> archivist -> metric-checker.
      const lead = await h.ctx.agentLoop.create(SessionId('roster-doc-lead'), { provider: 'mock', model: 'mock' }, { cwd: wsOwner })
      const seededIds: Record<string, SessionId> = {}
      for (const name of ['reviewer', 'drafter', 'archivist', 'metric-checker'] as const) {
        seededIds[name] = await seedLegacySeat(h, lead, {
          seatName: name,
          cwd: wsOwner,
          phase: 'active',
          agentRoute: { provider: 'mock', model: 'mock' },
        })
      }
      await h.ctx.agentTeams.transactInstitutionCatalog(file => ({
        next: { ...file, leads: { ...file.leads, document: lead.id } },
        result: true,
      }))
      await h.ctx.sessions.flush(lead.session)

      // Adopt the squad, customize reviewer's avatar to a non-default character, and retire metric-checker.
      const adopted = await h.assistants.remoteAdoptInstitutionSquad({
        squadId: 'document',
        expectedWorkspaceId: 'ws-owner',
      })
      const adoptedSeats = await h.assistants.listSeats(adopted.team.id)
      const reviewerSeat = adoptedSeats.find(seat => seat.name === 'reviewer')!
      const reviewerProfile = await h.assistants.getProfile(reviewerSeat.profileId)
      expect(reviewerProfile).toBeDefined()
      await h.assistants.updateProfile(reviewerProfile!.id, { avatar: 'character:hat' }, reviewerProfile!.revision)

      const metricSeat = adoptedSeats.find(seat => seat.name === 'metric-checker')!
      await h.assistants.retireSeat(metricSeat.id)

      // 1. Authorized workspace receives live order, real SessionIds, customized appearance, and excludes retired metric-checker.
      const ownerRows = await h.ctx.agentTeams.listInstitutionSquads('ws-owner')
      const ownerDoc = ownerRows.find(row => row.id === 'document')!
      expect(ownerDoc.workspaceAllowed).toBe(true)
      const activeTeammates = (ownerDoc.activeRoster ?? []).filter(member => member.role === 'teammate')
      expect(activeTeammates.map(member => ({
        id: member.id,
        name: member.name,
        avatar: member.appearance?.avatar,
      }))).toEqual([
        { id: seededIds['reviewer'], name: 'reviewer', avatar: 'character:hat' },
        { id: seededIds['drafter'], name: 'drafter', avatar: undefined },
        { id: seededIds['archivist'], name: 'archivist', avatar: undefined },
      ])
      expect(activeTeammates.some(member => member.name === 'metric-checker')).toBe(false)

      // 2. Unstarted squads omit activeRoster so Home keeps configured previews.
      expect(ownerRows.find(row => row.id === 'case')?.activeRoster).toBeUndefined()

      // 3. Unauthorized workspace and unbound calls must NOT leak activeRoster.
      const otherDoc = (await h.ctx.agentTeams.listInstitutionSquads('ws-other')).find(row => row.id === 'document')!
      expect(otherDoc.workspaceAllowed).toBe(false)
      expect(otherDoc.activeRoster).toBeUndefined()

      const unboundDoc = (await h.ctx.agentTeams.listInstitutionSquads()).find(row => row.id === 'document')!
      expect(unboundDoc.activeRoster).toBeUndefined()

      // 4. Non-retired adopted seat with no active runtime session must NOT appear or count as active.
      const observerProfile = await h.assistants.createProfile({
        name: '未启动观察员',
        responsibility: '仅在启动后加入',
        avatar: 'character:glasses',
      })
      await h.assistants.createSeat({
        teamId: adopted.team.id,
        profileId: observerProfile.id,
        name: 'observer',
        role: 'teammate',
        duty: '仅在启动后加入',
      })
      const withUnprovisioned = (await h.ctx.agentTeams.listInstitutionSquads('ws-owner')).find(row => row.id === 'document')!
      const withUnprovisionedTeammates = (withUnprovisioned.activeRoster ?? []).filter(member => member.role === 'teammate')
      expect(withUnprovisionedTeammates.map(member => member.name)).toEqual(['reviewer', 'drafter', 'archivist'])
      expect(withUnprovisionedTeammates.some(member => member.name === 'observer')).toBe(false)

      // 5. Replacing a seat's runtime instance must switch to the new real SessionId and never reintroduce the old ID.
      const drafterSeat = adoptedSeats.find(seat => seat.name === 'drafter')!
      const replacementDrafter = await h.ctx.agentLoop.create(
        SessionId('roster-drafter-replacement'),
        { provider: 'mock', model: 'mock' },
        { cwd: wsOwner },
      )
      await h.ctx.sessions.flush(replacementDrafter.session)
      await h.assistants.bindSeatSession(drafterSeat.id, replacementDrafter.id)

      const afterReplace = (await h.ctx.agentTeams.listInstitutionSquads('ws-owner')).find(row => row.id === 'document')!
      const afterReplaceTeammates = (afterReplace.activeRoster ?? []).filter(member => member.role === 'teammate')
      expect(afterReplaceTeammates.map(member => member.id)).toContain(replacementDrafter.id)
      expect(afterReplaceTeammates.map(member => member.id)).not.toContain(seededIds['drafter'])
      expect(afterReplaceTeammates).toHaveLength(3)

      // 6. Retiring every remaining active teammate preserves a defined, empty authoritative activeRoster
      //    so Home distinguishes an established zero-active squad from an unstarted configured preview.
      for (const seat of await h.assistants.listSeats(adopted.team.id)) {
        if (seat.role === 'teammate' && seat.retiredAt === undefined) {
          await h.assistants.retireSeat(seat.id)
        }
      }
      const allRetiredOwner = (await h.ctx.agentTeams.listInstitutionSquads('ws-owner')).find(row => row.id === 'document')!
      expect(allRetiredOwner.established).toBe(true)
      expect(allRetiredOwner.activeRoster).toBeDefined()
      expect(allRetiredOwner.activeRoster?.filter(member => member.role === 'teammate')).toEqual([])

      // Workspace isolation still holds when all seats are retired.
      const allRetiredOther = (await h.ctx.agentTeams.listInstitutionSquads('ws-other')).find(row => row.id === 'document')!
      expect(allRetiredOther.activeRoster).toBeUndefined()
    } finally {
      await h.dispose()
    }
  })

  it('defaults all three built-in squads to follow_coordinator, honors non-default Home route + reasoningEffort, follows live/cold Lead changes without breaking in-flight/explicit/fixed seats, and validates legacy routes before provisioning', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-squad-follow-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-ws-squad-follow-'))
    dirs.push(storageRoot, wsPath)

    let releaseInFlight!: () => void
    const inFlightGate = new Promise<void>((resolve) => { releaseInFlight = resolve })
    let holdDrafterTurn = false
    let drafterEnteredFlight!: () => void
    const drafterInFlightStarted = new Promise<void>((resolve) => { drafterEnteredFlight = resolve })

    class EffortRoutingAdapter extends MockAdapter {
      readonly observed: Array<{
        readonly provider: string
        readonly model: string
        readonly reasoningEffort?: string | undefined
      }> = []

      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (model === 'stale-403' || provider === 'removed-prov') {
          return Promise.reject(new LlmError(`Unavailable model ${provider}:${model}`, 'MODEL_NOT_FOUND'))
        }
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          reasoning: {
            efforts: [
              { id: ReasoningEffortId('low'), name: 'Low' },
              { id: ReasoningEffortId('high'), name: 'High' },
            ],
            defaultEffort: ReasoningEffortId('low'),
          },
        })
      }

      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        this.requests.push(options)
        this.observed.push({
          provider: options.provider,
          model: options.model,
          ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: String(options.reasoningEffort) }),
        })
        const lastUserText = JSON.stringify(options.messages.at(-1)?.content ?? [])
        if (holdDrafterTurn && lastUserText.includes('hold-in-flight-drafter')) {
          drafterEnteredFlight()
          await inFlightGate
        }
        for (const chunk of textResponse(`ok:${options.provider}:${options.model}:${options.reasoningEffort ?? 'none'}`)) {
          yield chunk
        }
      }
    }

    const adapter = new EffortRoutingAdapter([])
    const h = await setupAssistantHarness(adapter, {}, { storageRoot, withCatalog: true, withAgentTeams: true })
    try {
      h.ctx.llm.registerAdapter(['provB', 'provC', 'provFixed', 'provExplicit'], adapter)
      const workspaces = [
        { id: 'ws-home', path: wsPath, title: 'Home Project', attachSession: async () => {} },
      ]
      const registry = h.ctx.get('workspaceRegistry')!
      Object.assign(registry, {
        list: () => workspaces,
        get: (id: string) => workspaces.find(ws => ws.id === id),
      })

      // 1. All three built-in squads default to follow_coordinator for every seat without an explicit route.
      const defaults = await h.ctx.agentTeams.listInstitutionSquads('ws-home')
      expect(defaults.map(row => row.id)).toEqual(['document', 'case', 'comms'])
      for (const row of defaults) {
        for (const seat of row.seats) {
          expect(seat.mode).toBe('follow_coordinator')
          expect(seat.provider).toBeUndefined()
          expect(seat.model).toBeUndefined()
          expect(seat.legacyRouteOverride).toBeUndefined()
        }
      }

      // 2. Seed four ambiguous legacy routes (no `mode`, only provider+model) on 文书组 like the user's real catalog.
      //    Verify they are NOT silently erased, and pre-flight validation rejects `startInstitutionTask` BEFORE creating any Lead session.
      await h.ctx.agentTeams.transactInstitutionCatalog(async file => ({
        next: {
          ...file,
          seats: {
            ...file.seats,
            document: {
              archivist: { provider: 'removed-prov', model: 'legacy-1' },
              drafter: { provider: 'provB', model: 'stale-403' },
              'metric-checker': { provider: 'provFixed', model: 'fixed-ok' },
              reviewer: { provider: 'removed-prov', model: 'legacy-4' },
            },
          },
        },
        result: true,
      }))
      const withLegacy = (await h.ctx.agentTeams.listInstitutionSquads('ws-home')).find(r => r.id === 'document')!
      expect(withLegacy.seats.find(s => s.name === 'archivist')).toMatchObject({
        legacyRouteOverride: true,
        provider: 'removed-prov',
        model: 'legacy-1',
      })
      expect(withLegacy.seats.find(s => s.name === 'archivist')?.mode).toBeUndefined()

      const sessionsBeforeRejected = h.ctx.agents.list().length
      await expect(h.ctx.agentTeams.startInstitutionTask({
        squadId: 'document',
        workspaceId: 'ws-home',
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof Error
        && error.message.includes('archivist')
        && error.message.includes('drafter')
        && error.message.includes('reviewer')
        && !error.message.includes('metric-checker')
      ))
      // Pre-flight rejection created zero new sessions and performed zero partial provisioning.
      expect(h.ctx.agents.list().length).toBe(sessionsBeforeRejected)

      // 3. Explicit per-seat recovery to follow_coordinator (keep metric-checker as explicit fixed choice).
      for (const seatName of ['archivist', 'drafter', 'reviewer']) {
        await h.ctx.agentTeams.remoteUpdateInstitutionSeat({
          squadId: 'document',
          name: seatName,
          mode: 'follow_coordinator',
          workspaceId: 'ws-home',
        })
      }
      await h.ctx.agentTeams.remoteUpdateInstitutionSeat({
        squadId: 'document',
        name: 'metric-checker',
        mode: 'fixed',
        provider: 'provFixed',
        model: 'fixed-ok',
        workspaceId: 'ws-home',
      })

      // 4. Normal Home blank session selected on a non-default available route WITH explicit reasoningEffort: 'high'.
      const { sessionId: homeSessionId } = await h.controller.create({ workspaceId: 'ws-home' as never })
      const homeAgent = h.ctx.agents.get(homeSessionId)!
      homeAgent.model.select({
        provider: 'provB',
        model: 'model-b',
        reasoningEffort: ReasoningEffortId('high'),
      })

      // Dispatch `派新任务` from Home: Lead and following seats inherit provB/model-b (high); fixed seat uses provFixed/fixed-ok.
      const task = await h.ctx.agentTeams.startInstitutionTask({
        squadId: 'document',
        workspaceId: 'ws-home',
        sourceSessionId: homeSessionId,
      })
      const taskLead = h.ctx.agents.get(task.sessionId)!
      expect(taskLead.model.current()).toEqual({
        provider: 'provB',
        model: 'model-b',
        reasoningEffort: ReasoningEffortId('high'),
      })

      // Wait for all 4 initial standby spawns to settle on their expected initial routes.
      await vi.waitFor(() => {
        const rows = h.ctx.agentTeams.listMembers(taskLead).filter(m => m.role === 'teammate')
        expect(rows).toHaveLength(4)
        expect(rows.every(r => r.execution?.phase === 'completed')).toBe(true)
      })
      const afterInitial = h.ctx.agentTeams.listMembers(taskLead)
      expect(afterInitial.find(m => m.name === 'archivist')?.lastActualRoute).toMatchObject({
        provider: 'provB',
        model: 'model-b',
        reasoningEffort: 'high',
      })
      expect(afterInitial.find(m => m.name === 'drafter')?.lastActualRoute).toMatchObject({
        provider: 'provB',
        model: 'model-b',
        reasoningEffort: 'high',
      })
      expect(afterInitial.find(m => m.name === 'metric-checker')?.lastActualRoute).toMatchObject({
        provider: 'provFixed',
        model: 'fixed-ok',
      })

      // Give `reviewer` a genuine explicit per-conversation override (`provExplicit / exp-1`).
      const reviewerId = afterInitial.find(m => m.name === 'reviewer')!.id
      await appendModelSelectionColdOrLive(h, reviewerId, { provider: 'provExplicit', model: 'exp-1' })

      // Start an IN-FLIGHT turn on `drafter` (still on provB/model-b high), while `archivist` is cold/idle.
      holdDrafterTurn = true
      await h.ctx.agentTeams.sendMessage(taskLead, {
        target: 'drafter',
        content: [{ type: 'text', text: 'hold-in-flight-drafter' }],
        signal: new AbortController().signal,
      })
      await drafterInFlightStarted

      // Ensure `archivist` is cold/unloaded before Lead switches model!
      const archivistId = afterInitial.find(m => m.name === 'archivist')!.id
      await vi.waitFor(() => {
        expect(h.ctx.agents.get(archivistId)).toBeUndefined()
      })

      // 5. Switch Lead model to provC/model-c (reasoningEffort: low) while drafter is IN-FLIGHT and archivist is COLD!
      taskLead.model.select({
        provider: 'provC',
        model: 'model-c',
        reasoningEffort: ReasoningEffortId('low'),
      })
      // UI / listMembers nextRoute immediately reflects Lead's new route for following seats while preserving fixed & explicit seats.
      const midSwitchRows = h.ctx.agentTeams.listMembers(taskLead)
      expect(midSwitchRows.find(m => m.name === 'archivist')?.nextRoute).toMatchObject({
        provider: 'provC',
        model: 'model-c',
        reasoningEffort: 'low',
        source: 'follow_coordinator',
      })
      expect(midSwitchRows.find(m => m.name === 'metric-checker')?.nextRoute).toMatchObject({
        provider: 'provFixed',
        model: 'fixed-ok',
      })

      // Release in-flight drafter turn -> MUST have completed pinned on provB/model-b (high), NOT provC!
      holdDrafterTurn = false
      releaseInFlight()
      await vi.waitFor(() => {
        const row = h.ctx.agentTeams.listMembers(taskLead).find(m => m.name === 'drafter')!
        expect(row.execution?.phase).toBe('completed')
        expect(row.result?.summary).toContain('ok:provB:model-b:high')
      })

      // 6. Send next turns to:
      //    - cold-resumed `archivist` -> MUST run on provC/model-c (low)
      //    - post-turn `drafter` -> MUST now run on provC/model-c (low)
      //    - explicit-override `reviewer` -> MUST stay on provExplicit/exp-1
      //    - explicit-fixed `metric-checker` -> MUST stay on provFixed/fixed-ok
      await Promise.all(['archivist', 'drafter', 'reviewer', 'metric-checker'].map(target =>
        h.ctx.agentTeams.sendMessage(taskLead, {
          target,
          content: [{ type: 'text', text: `next-turn-${target}` }],
          signal: new AbortController().signal,
        }),
      ))
      await vi.waitFor(() => {
        const rows = h.ctx.agentTeams.listMembers(taskLead)
        expect(rows.find(m => m.name === 'archivist')?.result?.summary).toContain('ok:provC:model-c:low')
        expect(rows.find(m => m.name === 'drafter')?.result?.summary).toContain('ok:provC:model-c:low')
        expect(rows.find(m => m.name === 'reviewer')?.result?.summary).toContain('ok:provExplicit:exp-1')
        expect(rows.find(m => m.name === 'metric-checker')?.result?.summary).toContain('ok:provFixed:fixed-ok')
      })

      // 7. Adopted squad whose profiles have a defaultModel (without explicit seat modelOverride)
      //    MUST NOT manufacture fixed bindings on startInstitutionTask.
      const histLead = await h.ctx.agentLoop.create(SessionId('hist-comms-lead'), { provider: 'provB', model: 'model-b' }, { cwd: wsPath })
      await h.ctx.agentTeams.ensureInstitutionSquad(histLead, { squadId: 'comms', workspaceId: 'ws-home' })
      const adoptedComms = await h.assistants.adoptInstitutionSquad({ squadId: 'comms', expectedWorkspaceId: 'ws-home' })
      const commsSeats = await h.assistants.listSeats(adoptedComms.team.id)
      // Attach a distinct valid profile defaultModel on sourcer's profile while the seat itself has no modelOverride.
      await h.assistants.updateProfile(commsSeats[0]!.profileId, {
        defaultModel: { provider: 'provFixed', model: 'profile-only-model' },
      })
      const commsTask = await h.ctx.agentTeams.startInstitutionTask({
        squadId: 'comms',
        workspaceId: 'ws-home',
        sourceSessionId: homeSessionId,
      })
      const commsLead = h.ctx.agents.get(commsTask.sessionId)!
      await vi.waitFor(() => {
        const rows = h.ctx.agentTeams.listMembers(commsLead).filter(m => m.role === 'teammate')
        expect(rows).toHaveLength(4)
        expect(rows.every(r => r.execution?.phase === 'completed')).toBe(true)
      })
      const commsSourcer = h.ctx.agentTeams.listMembers(commsLead).find(m => m.name === commsSeats[0]!.name)!
      expect(commsSourcer.lastActualRoute).toMatchObject({
        provider: 'provB',
        model: 'model-b',
        reasoningEffort: 'high',
      })
      expect(commsSourcer.lastActualRoute?.model).not.toBe('profile-only-model')
    } finally {
      await h.dispose()
    }
  })

  it('persists per-task seat routing across full Host dispose/recreate with conflicting template edits, validates source route before Lead creation, and keeps pre-change tasks conservative', async () => {
    const sharedStorageRoot = mkdtempSync(join(tmpdir(), 'dsh-inst-restart-'))
    const wsPath = mkdtempSync(join(tmpdir(), 'dsh-inst-restart-ws-'))
    const advertised: Record<string, string[]> = {
      mock: ['mock'],
      provB: ['model-b'],
      provC: ['model-c'],
      provFixed: ['fixed-ok'],
      provOther: ['other-model'],
    }
    class RestartRoutingAdapter extends MockAdapter {
      override listModels(provider: string) {
        return Promise.resolve((advertised[provider] ?? []).map(id => ({ provider, id, name: id })))
      }

      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        const models = advertised[provider]
        if (models === undefined || !models.includes(model)) {
          return Promise.reject(new LlmError(`Unavailable model ${provider}/${model}`, 'MODEL_NOT_FOUND'))
        }
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          reasoning: {
            efforts: [
              { id: ReasoningEffortId('low'), name: 'Low' },
              { id: ReasoningEffortId('high'), name: 'High' },
            ],
            defaultEffort: ReasoningEffortId('low'),
          },
        })
      }

      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        this.requests.push(options)
        const effort = options.reasoningEffort ?? 'none'
        for (const chunk of textResponse(`hdr:${options.provider}:${options.model}:${effort}`)) {
          yield chunk
        }
      }
    }

    const registerProviders = (
      harness: Awaited<ReturnType<typeof setupAssistantHarness>>,
      adapter: RestartRoutingAdapter,
      attachSpy: (sessionId: string) => void,
      saveDefaultSpy: () => Promise<void>,
    ): void => {
      harness.ctx.llm.registerAdapter(['provB', 'provC', 'provFixed', 'provOther'], adapter)
      const ws = {
        id: 'ws-restart',
        title: 'Restart Workspace',
        path: wsPath,
        sessionIds: [] as string[],
        attachSession: async (sessionId: string) => {
          attachSpy(sessionId)
          ws.sessionIds.push(sessionId)
        },
      }
      const registry = harness.ctx.get('workspaceRegistry')!
      Object.assign(registry, {
        list: () => [ws],
        get: (id: string) => (id === 'ws-restart' ? ws : undefined),
      })
      const defaultModel = harness.ctx.get('agentDefaultModel')!
      Object.assign(defaultModel, {
        currentSelection: () => ({ provider: 'mock', model: 'mock' }),
        saveSelection: saveDefaultSpy,
      })
    }

    const latestRequestHeaderConfig = async (
      harness: Awaited<ReturnType<typeof setupAssistantHarness>>,
      sessionId: SessionId,
    ) => {
      const live = harness.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        return live.requestHeader()?.config
      }
      const persisted = await readPersistedSession(
        harness.ctx.sessionPersistence,
        sessionId,
        new AbortController().signal,
      )
      for (let i = persisted.events.length - 1; i >= 0; i--) {
        const event = persisted.events[i]
        if (event?.type === 'request/header') return event.data.header.config
      }
      return undefined
    }

    try {
      const attachSpy1 = vi.fn()
      const saveDefaultSpy1 = vi.fn(async () => {})
      const adapter1 = new RestartRoutingAdapter([])
      const h1 = await setupAssistantHarness(adapter1, {}, {
        storageRoot: sharedStorageRoot,
        withAgentTeams: true,
      })
      let taskLeadId!: SessionId
      let archivistId!: SessionId
      let drafterId!: SessionId
      let legacyLeadId!: SessionId
      let legacyNotetakerId!: SessionId
      try {
        registerProviders(h1, adapter1, attachSpy1, saveDefaultSpy1)

        // 1. Adopt `document` squad and configure an adopted fixed override on `drafter`
        //    while keeping `archivist` on `follow_coordinator`.
        const standingLead = await h1.ctx.agentLoop.create(
          SessionId('standing-doc-restart'),
          { provider: 'provB', model: 'model-b' },
          { cwd: wsPath },
        )
        await h1.ctx.agentTeams.ensureInstitutionSquad(standingLead, { squadId: 'document', workspaceId: 'ws-restart' })
        const adopted = await h1.assistants.adoptInstitutionSquad({
          squadId: 'document',
          expectedWorkspaceId: 'ws-restart',
        })
        const adoptedSeats = await h1.assistants.listSeats(adopted.team.id)
        const drafterSeat = adoptedSeats.find(seat => seat.name === 'drafter')!
        await h1.assistants.updateSeat(drafterSeat.id, {
          routeMode: 'fixed',
          modelOverride: { provider: 'provFixed', model: 'fixed-ok' },
        })

        // 2. Reject invalid Home source selections BEFORE creating or attaching any Lead session.
        const { sessionId: badProviderHomeId } = await h1.controller.create({ workspaceId: 'ws-restart' as never })
        h1.ctx.agents.get(badProviderHomeId)!.model.select({ provider: 'gone-prov', model: 'gone-model' })
        const { sessionId: badModelHomeId } = await h1.controller.create({ workspaceId: 'ws-restart' as never })
        h1.ctx.agents.get(badModelHomeId)!.model.select({ provider: 'provB', model: 'unlisted-model' })

        const attachCountBefore = attachSpy1.mock.calls.length
        const agentCountBefore = h1.ctx.agents.list().length
        const catalogBefore = await h1.ctx.agentTeams.readInstitutionCatalog()

        await expect(h1.ctx.agentTeams.startInstitutionTask({
          squadId: 'document',
          workspaceId: 'ws-restart',
          sourceSessionId: badProviderHomeId,
        })).rejects.toSatisfy((error: unknown) => error instanceof TeamError && error.code === 'TEAM_ROUTE_UNAVAILABLE')

        await expect(h1.ctx.agentTeams.startInstitutionTask({
          squadId: 'document',
          workspaceId: 'ws-restart',
          sourceSessionId: badModelHomeId,
        })).rejects.toSatisfy((error: unknown) => error instanceof TeamError && error.code === 'TEAM_ROUTE_UNAVAILABLE')

        expect(attachSpy1.mock.calls.length).toBe(attachCountBefore)
        expect(h1.ctx.agents.list().length).toBe(agentCountBefore)
        expect(await h1.ctx.agentTeams.readInstitutionCatalog()).toEqual(catalogBefore)

        // 3. Start a real task from a valid non-default Home route (provB/model-b high)
        //    while global default remains mock/mock; verify Lead's ACTUAL first request header.
        const { sessionId: goodHomeId } = await h1.controller.create({ workspaceId: 'ws-restart' as never })
        h1.ctx.agents.get(goodHomeId)!.model.select({
          provider: 'provB',
          model: 'model-b',
          reasoningEffort: ReasoningEffortId('high'),
        })
        const task = await h1.ctx.agentTeams.startInstitutionTask({
          squadId: 'document',
          workspaceId: 'ws-restart',
          sourceSessionId: goodHomeId,
        })
        taskLeadId = task.sessionId
        const taskLead = h1.ctx.agents.get(taskLeadId)!

        // Application default must remain untouched (no selectModel global default mutation).
        expect(h1.ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'mock', model: 'mock' })
        expect(saveDefaultSpy1).not.toHaveBeenCalled()

        // Send an actual first user prompt through SessionController and verify the Lead's request header.
        await h1.controller.prompt({
          sessionId: taskLeadId,
          requestId: 'req-lead-first' as never,
          mode: 'queue',
          content: [{ type: 'text', text: 'Run first Lead turn on inherited Home route' }],
        }, new AbortController().signal)
        await vi.waitFor(() => {
          expect(taskLead.status).toBe('idle')
          expect(taskLead.session.requestHeader()?.config).toMatchObject({
            provider: 'provB',
            model: 'model-b',
            reasoningEffort: 'high',
          })
        })
        expect(saveDefaultSpy1).not.toHaveBeenCalled()

        // Wait for all 4 initial seat spawns to settle and record IDs.
        await vi.waitFor(() => {
          const rows = h1.ctx.agentTeams.listMembers(taskLead).filter(m => m.role === 'teammate')
          expect(rows).toHaveLength(4)
          expect(rows.every(r => r.execution?.phase === 'completed')).toBe(true)
        })
        const initialRows = h1.ctx.agentTeams.listMembers(taskLead)
        archivistId = initialRows.find(m => m.name === 'archivist')!.id
        drafterId = initialRows.find(m => m.name === 'drafter')!.id

        // Verify durable v1 catalog persisted exact per-task seat bindings (including adopted drafter override).
        const persistedCatalog = await h1.ctx.agentTeams.readInstitutionCatalog()
        expect(persistedCatalog.version).toBe(1)
        expect(persistedCatalog.taskSeats?.[taskLeadId]?.archivist).toEqual({ mode: 'follow_coordinator' })
        expect(persistedCatalog.taskSeats?.[taskLeadId]?.drafter).toEqual({
          mode: 'fixed',
          provider: 'provFixed',
          model: 'fixed-ok',
        })

        // 4. Create a second task for `case`, then strip its `taskSeats` entry to simulate a
        //    pre-change v1 catalog task persisted before per-task `taskSeats` existed.
        const legacyTask = await h1.ctx.agentTeams.startInstitutionTask({
          squadId: 'case',
          workspaceId: 'ws-restart',
          sourceSessionId: goodHomeId,
        })
        legacyLeadId = legacyTask.sessionId
        const legacyLead = h1.ctx.agents.get(legacyLeadId)!
        await vi.waitFor(() => {
          const rows = h1.ctx.agentTeams.listMembers(legacyLead).filter(m => m.role === 'teammate')
          expect(rows).toHaveLength(4)
          expect(rows.every(r => r.execution?.phase === 'completed')).toBe(true)
        })
        legacyNotetakerId = h1.ctx.agentTeams.listMembers(legacyLead).find(m => m.name === 'notetaker')!.id

        // 5. Apply CONFLICTING future template edits:
        //    - Flip `drafter` to `follow_coordinator` in both adopted governance and catalog template.
        //    - Flip `archivist` to `fixed` (provOther/other-model) in both adopted governance and catalog template.
        //    - Remove `taskSeats[legacyLeadId]` so `legacyLeadId` simulates a pre-change v1 task.
        const archivistSeat = adoptedSeats.find(seat => seat.name === 'archivist')!
        await h1.assistants.updateSeat(drafterSeat.id, { routeMode: 'follow_coordinator' })
        await h1.assistants.updateSeat(archivistSeat.id, {
          routeMode: 'fixed',
          modelOverride: { provider: 'provOther', model: 'other-model' },
        })
        await h1.ctx.agentTeams.transactInstitutionCatalog(current => ({
          next: {
            ...current,
            seats: {
              ...current.seats,
              document: {
                ...current.seats.document,
                drafter: { mode: 'follow_coordinator' },
                archivist: { mode: 'fixed', provider: 'provOther', model: 'other-model' },
              },
              case: {
                ...current.seats.case,
                notetaker: { mode: 'follow_coordinator' },
              },
            },
            taskSeats: Object.fromEntries(
              Object.entries(current.taskSeats ?? {}).filter(([id]) => id !== legacyLeadId),
            ),
          },
          result: undefined,
        }))
      } finally {
        // Dispose the ENTIRE Host 1 while preserving on-disk storage.
        await h1.dispose(true)
      }

      // 6. Boot a brand-new Host 2 on the same storageRoot after full process disposal.
      const attachSpy2 = vi.fn()
      const saveDefaultSpy2 = vi.fn(async () => {})
      const adapter2 = new RestartRoutingAdapter([])
      const h2 = await setupAssistantHarness(adapter2, {}, {
        storageRoot: sharedStorageRoot,
        withAgentTeams: true,
      })
      try {
        registerProviders(h2, adapter2, attachSpy2, saveDefaultSpy2)

        // Resume original task Lead on Host 2 and switch Lead model to provC/model-c (low).
        const resolvedLead = await h2.controller.resolveAgent(taskLeadId)
        expect('agent' in resolvedLead).toBe(true)
        const resumedLead = ('agent' in resolvedLead ? resolvedLead.agent : undefined)!
        resumedLead.model.select({
          provider: 'provC',
          model: 'model-c',
          reasoningEffort: ReasoningEffortId('low'),
        })

        // Dispatch new turns to cold `archivist` (originally follow_coordinator, template now fixed)
        // and cold `drafter` (originally fixed on provFixed/fixed-ok, template now follow_coordinator).
        await Promise.all([
          h2.ctx.agentTeams.sendMessage(resumedLead, {
            target: 'archivist',
            content: [{ type: 'text', text: 'post-restart-archivist' }],
            signal: new AbortController().signal,
          }),
          h2.ctx.agentTeams.sendMessage(resumedLead, {
            target: 'drafter',
            content: [{ type: 'text', text: 'post-restart-drafter' }],
            signal: new AbortController().signal,
          }),
        ])
        await vi.waitFor(() => {
          const rows = h2.ctx.agentTeams.listMembers(resumedLead)
          expect(rows.find(m => m.name === 'archivist')?.result?.summary).toContain('hdr:provC:model-c:low')
          expect(rows.find(m => m.name === 'drafter')?.result?.summary).toContain('hdr:provFixed:fixed-ok')
        })

        // Verify ACTUAL persisted/live request headers on both seats after restart.
        expect(await latestRequestHeaderConfig(h2, archivistId)).toMatchObject({
          provider: 'provC',
          model: 'model-c',
          reasoningEffort: 'low',
        })
        expect(await latestRequestHeaderConfig(h2, drafterId)).toMatchObject({
          provider: 'provFixed',
          model: 'fixed-ok',
        })

        // Verify pre-change legacy task (no `taskSeats` entry) behaves conservatively after restart:
        // switching its Lead does NOT silently rewrite `notetaker` from the mutable template.
        const resolvedLegacy = await h2.controller.resolveAgent(legacyLeadId)
        expect('agent' in resolvedLegacy).toBe(true)
        const resumedLegacyLead = ('agent' in resolvedLegacy ? resolvedLegacy.agent : undefined)!
        resumedLegacyLead.model.select({
          provider: 'provC',
          model: 'model-c',
          reasoningEffort: ReasoningEffortId('low'),
        })
        await h2.ctx.agentTeams.sendMessage(resumedLegacyLead, {
          target: 'notetaker',
          content: [{ type: 'text', text: 'post-restart-legacy-notetaker' }],
          signal: new AbortController().signal,
        })
        await vi.waitFor(() => {
          const row = h2.ctx.agentTeams.listMembers(resumedLegacyLead).find(m => m.name === 'notetaker')
          expect(row?.result?.summary).toContain('hdr:provB:model-b:high')
        })
        expect(await latestRequestHeaderConfig(h2, legacyNotetakerId)).toMatchObject({
          provider: 'provB',
          model: 'model-b',
          reasoningEffort: 'high',
        })
      } finally {
        await h2.dispose()
      }
    } finally {
      rmSync(sharedStorageRoot, { recursive: true, force: true })
      rmSync(wsPath, { recursive: true, force: true })
    }
  })
})
