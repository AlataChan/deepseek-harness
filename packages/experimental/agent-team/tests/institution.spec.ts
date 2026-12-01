import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import TeamService, { TeamError } from '../src/index.ts'
import { INSTITUTION_SQUADS } from '../src/institution.ts'
import { TestSessionQuery } from './test-session-query.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(
  catalogPath: string,
  script: ConstructorParameters<typeof MockAdapter>[0] = [],
) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-institution-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  await ctx.plugin(TeamService, { institutionCatalogPath: catalogPath })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script))
  const lead = await ctx.agentLoop.create(SessionId('lead'), { provider: 'mock', model: 'mock' })
  return { ctx, lead, storageRoot }
}

describe('institution squads', () => {
  it('lists the three baked-in squads before any Lead is bound', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx } = await setup(catalogPath)
    const rows = await ctx.agentTeams.remoteListInstitutionSquads()
    expect(rows.map(row => [row.id, row.displayName, row.established, row.leadSessionId])).toEqual([
      ['document', '文书组', false, undefined],
      ['case', '案例组', false, undefined],
      ['comms', '传播部', false, undefined],
    ])
    expect(rows[0]?.seats.map(seat => seat.name)).toEqual([
      'archivist', 'drafter', 'metric-checker', 'reviewer',
    ])
  })

  it('persists a seat model in the catalog without spawning', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx } = await setup(catalogPath)
    const rows = await ctx.agentTeams.remoteUpdateInstitutionSeat({
      squadId: 'document',
      name: 'drafter',
      provider: 'mock',
      model: 'seat-model',
    })
    expect(rows.find(row => row.id === 'document')?.seats.find(seat => seat.name === 'drafter')).toMatchObject({
      provider: 'mock',
      model: 'seat-model',
    })
    await expect(ctx.agentTeams.remoteUpdateInstitutionSeat({
      squadId: 'document',
      name: 'nobody',
      model: 'x',
    })).rejects.toSatisfy((error: unknown) => error instanceof TeamError && error.code === 'TEAM_INSTITUTION_SEAT_UNKNOWN')
  })

  it('ensures a squad once and reuses the same Lead and names on the second call', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath)
    const first = await ctx.agentTeams.remoteEnsureInstitutionSquad(lead, {
      squadId: 'document',
      seats: [{ name: 'archivist', provider: 'mock', model: 'seat-a' }],
    })
    expect(first.sessionId).toBe(lead.id)
    expect(first.members.filter(member => member.role === 'teammate').map(member => member.name)).toEqual(
      INSTITUTION_SQUADS[0]!.seats.map(seat => seat.name),
    )
    const listed = await ctx.agentTeams.listInstitutionSquads()
    expect(listed.find(row => row.id === 'document')).toMatchObject({
      established: true,
      leadSessionId: lead.id,
    })
    expect(listed.find(row => row.id === 'document')?.seats.find(seat => seat.name === 'archivist')?.model)
      .toBeDefined()
    expect(ctx.agentTeams.standingSquadFor(lead)?.id).toBe('document')
    expect(ctx.agentTeams.remoteView(lead).members.map(member => [member.name, member.institutionSeat]))
      .toEqual(['lead', 'archivist', 'drafter', 'metric-checker', 'reviewer'].map(name => [name, name]))
    const second = await ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'document' })
    expect(second.members.filter(member => member.role === 'teammate').map(member => member.name)).toEqual(
      first.members.filter(member => member.role === 'teammate').map(member => member.name),
    )
  })

  it('clears a Lead binding when the Session is no longer persisted', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx } = await setup(catalogPath)
    writeFileSync(catalogPath, `${JSON.stringify({
      version: 1,
      leads: { document: 'missing-lead' },
      seats: {},
    }, null, 2)}\n`)
    const rows = await ctx.agentTeams.listInstitutionSquads()
    expect(rows.find(row => row.id === 'document')).toMatchObject({
      established: false,
    })
    expect(rows.find(row => row.id === 'document')?.leadSessionId).toBeUndefined()
  })

  it('refuses institution ensure from a teammate', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath, ['hang'])
    const spawned = await ctx.agentTeams.spawnTeammate(lead, {
      name: 'scratch',
      description: 'scratch',
      prompt: [{ type: 'text', text: 'wait' }],
      context: 'fresh',
      provider: 'spawn',
      signal: new AbortController().signal,
    })
    const child = await vi.waitFor(() => {
      const agent = ctx.agents.get(spawned.member.id)
      expect(agent?.status).toBe('running')
      return agent!
    })
    await expect(ctx.agentTeams.ensureInstitutionSquad(child, { squadId: 'case' })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_LEAD_REQUIRED',
    )
    ctx.agentTeams.interrupt(lead, 'scratch')
    await vi.waitFor(() => { expect(ctx.agents.get(spawned.member.id)).toBeUndefined() })
  })

  it('rejects incomplete provider-only and model-only seat routes and stores complete or follow_coordinator routes', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath)
    await expect(ctx.agentTeams.ensureInstitutionSquad(lead, {
      squadId: 'case',
      seats: [
        { name: 'notetaker', provider: 'mock' },
      ],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_INVALID_SEAT_ROUTE',
    )
    await expect(ctx.agentTeams.ensureInstitutionSquad(lead, {
      squadId: 'case',
      seats: [
        { name: 'redactor', model: 'only-model' },
      ],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_INVALID_SEAT_ROUTE',
    )
    await ctx.agentTeams.ensureInstitutionSquad(lead, {
      squadId: 'case',
      seats: [
        { name: 'notetaker', provider: 'mock', model: 'only-model' },
        { name: 'redactor', mode: 'follow_coordinator' },
      ],
    })
    const caseRow = (await ctx.agentTeams.listInstitutionSquads()).find(row => row.id === 'case')
    expect(caseRow?.established).toBe(true)
    expect(caseRow?.seats.find(seat => seat.name === 'notetaker')).toMatchObject({
      mode: 'fixed',
      provider: 'mock',
      model: 'only-model',
    })
    expect(caseRow?.seats.find(seat => seat.name === 'redactor')).toMatchObject({
      mode: 'follow_coordinator',
    })
  })

  it('spawns seats when the catalog stores an empty seat object', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath)
    writeFileSync(catalogPath, `${JSON.stringify({
      version: 1,
      leads: {},
      seats: { comms: { sourcer: {} } },
    }, null, 2)}\n`)
    const result = await ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'comms' })
    expect(result.members.filter(member => member.role === 'teammate').map(member => member.name)).toEqual(
      INSTITUTION_SQUADS[2]!.seats.map(seat => seat.name),
    )
  })

  it('ensures a squad with no stored seat map', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath)
    const result = await ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'document' })
    expect(result.members.filter(member => member.role === 'teammate')).toHaveLength(
      INSTITUTION_SQUADS[0]!.seats.length,
    )
  })

  it('provisions reserved seats without binding the catalog lead', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath, ['hang'])
    const spawned = await ctx.agentTeams.provisionReservedRoster(lead, {
      squadId: 'document',
      seats: [{ name: 'archivist', provider: 'mock', model: 'seat-model' }],
    })
    expect(spawned.map(seat => seat.name)).toEqual(['archivist'])
    expect(spawned[0]?.sessionId).not.toBe(lead.id)
    const file = await ctx.agentTeams.readInstitutionCatalog()
    expect(file.leads.document).toBeUndefined()
    const listed = await ctx.agentTeams.listInstitutionSquads()
    expect(listed.find(row => row.id === 'document')).toMatchObject({ established: false })
  })

  it('rejects a failed existing seat instead of adopting it during reserved roster provisioning', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath, ['hang'])
    const spy = vi.spyOn(ctx.subagents, 'startContinuable').mockRejectedValueOnce(new Error('simulated spawn crash'))
    await expect(ctx.agentTeams.provisionReservedRoster(lead, {
      squadId: 'document',
      seats: [{ name: 'archivist', provider: 'mock', model: 'seat-model' }],
    })).rejects.toThrow(/simulated spawn crash/)
    spy.mockRestore()
    expect(ctx.agentTeams.listMembers(lead).find(m => m.name === 'archivist')?.status).toBe('failed')
    await expect(ctx.agentTeams.provisionReservedRoster(lead, {
      squadId: 'document',
      seats: [{ name: 'archivist', provider: 'mock', model: 'seat-model' }],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_PROVISIONING_CONFLICT',
    )
  })

  it('suppresses initial standby seat notices on provisionReservedRoster while preserving post-admission seat settlement notices', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath, [
      textResponse('seat-1'),
      textResponse('seat-2'),
      textResponse('seat-3'),
      textResponse('seat-4'),
      textResponse('post-work'),
      textResponse('lead-after-work'),
    ])
    const spawned = await ctx.agentTeams.provisionReservedRoster(lead, {
      squadId: 'document',
      seats: [
        { name: 'archivist', provider: 'mock', model: 'seat-model' },
        { name: 'drafter', provider: 'mock', model: 'seat-model' },
        { name: 'metric-checker', provider: 'mock', model: 'seat-model' },
        { name: 'reviewer', provider: 'mock', model: 'seat-model' },
      ],
    })
    expect(spawned).toHaveLength(4)

    // Wait for all four initial standby seat activations to settle silently.
    await vi.waitFor(() => {
      for (const seat of spawned) {
        expect(ctx.agents.get(SessionId(seat.sessionId))).toBeUndefined()
      }
    })
    await lead.whenIdle()
    expect(lead.session.snapshotEvents().filter(event => event.type === 'user/message')).toHaveLength(0)

    // Normal post-admission team message wakes archivist and notifies Lead when archivist settles.
    await ctx.agentTeams.sendMessage(lead, {
      target: 'archivist',
      content: [{ type: 'text', text: '索引公开材料' }],
      signal: AbortSignal.timeout(5000),
    })
    await vi.waitFor(() => {
      const leadMessages = lead.session.snapshotEvents().filter(event => event.type === 'user/message')
      expect(leadMessages.length).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(leadMessages[0])).toContain('Background subagent')
    })
    await lead.whenIdle()
  })

  it('rejects an unknown squad slug', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath)
    await expect(ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'sales' as never })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_INSTITUTION_SQUAD_UNKNOWN',
    )
  })

  it('prevents rebinding an established squad to another Lead or binding one Lead to two squads', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath)
    await ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'document' })

    const otherLead = await ctx.agentLoop.create(SessionId('other-lead'), { provider: 'mock', model: 'mock' })
    await expect(ctx.agentTeams.ensureInstitutionSquad(otherLead, { squadId: 'document' })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_INSTITUTION_REBIND_FORBIDDEN',
    )
    await expect(ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'case' })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_INSTITUTION_REBIND_FORBIDDEN',
    )
  })

  it('propagates latest turn 429 failure instead of stale prior assistant text and tracks nextRoute vs lastActualRoute', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    let return429 = false
    const { ctx, lead } = await setup(catalogPath, [
      () => textResponse('Earlier turn completed summary'),
      () => (return429
        ? [{
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' } },
        }]
        : textResponse('Earlier turn completed summary')),
      () => [{
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' } },
      }],
    ])
    const spawned = await ctx.agentTeams.spawnTeammate(lead, {
      name: 'archivist',
      description: 'worker',
      prompt: [{ type: 'text', text: 'start' }],
      context: 'fresh',
      provider: 'spawn',
      agentOptions: { provider: 'mock', model: 'mock' },
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => {
      const m = ctx.agentTeams.listMembers(lead).find(row => row.name === 'archivist')
      expect(m?.execution).toMatchObject({ phase: 'completed' })
      expect(m?.result).toEqual({
        outcome: 'completed',
        summary: 'Earlier turn completed summary',
      })
    })
    void spawned

    // Turn 2 ends with a 429 rate-limit error; roster must propagate failure rather than turn 1's summary.
    return429 = true
    await ctx.agentTeams.sendMessage(lead, {
      target: 'archivist',
      content: [{ type: 'text', text: 'turn 2 rate limit' }],
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => {
      const row = ctx.agentTeams.listMembers(lead).find(m => m.name === 'archivist')
      expect(row?.execution).toMatchObject({
        phase: 'failed',
        turn: 2,
        error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' },
      })
      expect(row?.result).toMatchObject({
        outcome: 'failed',
        code: 'RATE_LIMIT',
        status: 429,
      })
      expect(row?.result?.summary).toContain('Too many requests')
      expect(row?.result?.summary).not.toContain('Earlier turn completed summary')
      expect(row?.nextRoute).toMatchObject({ provider: 'mock', model: 'mock' })
      expect(row?.lastActualRoute).toMatchObject({ provider: 'mock', model: 'mock' })
    })
  })

  it('rejects openInstitutionSquad when workspaceId is missing or governance is absent', async () => {
    const catalogPath = join(mkdtempSync(join(tmpdir(), 'dsh-inst-cat-')), 'institution-squads.json')
    roots.push(dirnameOf(catalogPath))
    const { ctx, lead } = await setup(catalogPath)
    await ctx.agentTeams.ensureInstitutionSquad(lead, { squadId: 'document' })

    await expect(ctx.agentTeams.remoteOpenInstitutionSquad({ squadId: 'document' })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_WORKSPACE_UNVERIFIED',
    )
    await expect(ctx.agentTeams.remoteOpenInstitutionSquad({ squadId: 'document', workspaceId: 'ws-a' })).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_WORKSPACE_UNVERIFIED',
    )
  })
})

function dirnameOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/'))
}
