/** Stage 2 hardening checks: source readability, incremental seat recovery, follow-up send auth, tool roles, and reader DM auth. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectPublisher } from '../src/project-publication.ts'
import { personKey, type VerifiedPerson as PersonIdentity } from '../src/person-identity.ts'
import { decideTaskTool } from '../src/task-tool-gate.ts'
import { TeamExecution, teamDomainSpec, type TeamRosterConfig } from '../src/team-execution.ts'

const OWNER: PersonIdentity = {
  provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou-owner',
}
const READER: PersonIdentity = {
  provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou-reader',
}
const ROUTE = { provider: 'mock', model: 'mock-flash' }
const SEAT_ROUTES = { archivist: ROUTE, drafter: ROUTE, 'metric-checker': ROUTE, reviewer: ROUTE }

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function setupTeam(options: {
  readonly groupReadable: boolean
  readonly groupReadableFiles?: readonly string[]
}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-team-hardening-'))
  const sourceDir = join(root, 'source')
  const publishRoot = join(root, 'publish')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, 'guidelines.md'), 'Project guidelines\n')
  await writeFile(join(sourceDir, 'public.md'), 'Public project summary\n')
  await writeFile(join(sourceDir, 'private-notes.md'), 'Owner-only internal memo\n')
  const share = {
    projectCode: 'proj-a',
    sourcePath: sourceDir,
    publishRoot,
    guidelinesFile: 'guidelines.md',
    owners: [OWNER],
    readers: [READER],
    groupReadable: options.groupReadable,
    ...(options.groupReadableFiles !== undefined ? { groupReadableFiles: options.groupReadableFiles } : {}),
  }
  const snapshot = await new ProjectPublisher(share).refresh(OWNER, [personKey(OWNER)])
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(root, 'team.sqlite'), journalMode: 'wal' })
  const unregister = ctx.storage.backend.register('sqlite:team-hardening', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:team-hardening', routes: {} })
  const grants = [personKey(OWNER), personKey(READER)]
  const roster: TeamRosterConfig = {
    workspaceId: 'ws-a', groupChatId: 'oc_group', leadRoute: ROUTE, seatRoutes: SEAT_ROUTES,
    boundDm: { personKey: personKey(OWNER), chatId: 'dm-owner' },
    participantChats: [{ personKey: personKey(READER), chatId: 'dm-reader' }],
    audienceMode: 'ingress',
  }
  const teams = new TeamExecution(
    await facility.open(teamDomainSpec),
    share,
    roster,
    () => Promise.resolve(undefined),
    () => grants,
    () => Promise.resolve(snapshot),
    60_000,
    Date.now,
  )
  cleanups.push(async () => {
    await facility.closeAll()
    await sqlite.close()
    unregister()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  return { root, snapshot, teams, grants }
}

describe('Stage 2 team hardening', () => {
  it('fails closed when project sources are not marked group-readable, and enforces groupReadableFiles on tool reads', async () => {
    const blocked = await setupTeam({ groupReadable: false })
    const now = new Date().toISOString()
    await expect(blocked.teams.reserve({
      deliveryKey: 'd-blocked', requestId: 'r-blocked', person: OWNER,
      audience: 'group', audienceChatId: 'oc_group', prompt: '起草立项',
      groupAudience: { complete: true, observedAt: now, members: [personKey(OWNER), personKey(READER)] },
    })).rejects.toThrow(/group-readable/i)

    const partial = await setupTeam({ groupReadable: true, groupReadableFiles: ['guidelines.md', 'public.md'] })
    const { task } = await partial.teams.reserve({
      deliveryKey: 'd-ok', requestId: 'r-ok', person: OWNER,
      audience: 'group', audienceChatId: 'oc_group', prompt: '起草立项',
      groupAudience: { complete: true, observedAt: now, members: [personKey(OWNER), personKey(READER)] },
    })
    expect(task.readableSnapshotFiles).toEqual(['guidelines.md', 'public.md'])

    const scope = {
      snapshotPath: task.snapshotPath,
      draftPath: task.draftPath,
      cwd: task.draftPath,
      readableSnapshotFiles: task.readableSnapshotFiles,
    }
    expect(await decideTaskTool(scope, 'read', { file_path: join(task.snapshotPath, 'public.md') }, 'team-lead')).toEqual({ kind: 'allow' })
    const deniedPrivate = await decideTaskTool(scope, 'read', { file_path: join(task.snapshotPath, 'private-notes.md') }, 'team-lead')
    expect(deniedPrivate.kind).toBe('deny')
  })

  it('persists seats incrementally during partial provisioning and completes only missing seats on recovery', async () => {
    const { teams } = await setupTeam({ groupReadable: true })
    const now = new Date().toISOString()
    const { task } = await teams.reserve({
      deliveryKey: 'd-recover', requestId: 'r-recover', person: OWNER,
      audience: 'group', audienceChatId: 'oc_group', prompt: '整理项目材料',
      groupAudience: { complete: true, observedAt: now, members: [personKey(OWNER), personKey(READER)] },
    })
    const spawnedCalls: string[][] = []
    await expect(teams.provision(task.deliveryKey, {
      createLead: async () => undefined,
      spawnSeats: async (_lead, seats, onSeatSpawned) => {
        spawnedCalls.push(seats.map(s => s.name))
        await onSeatSpawned?.({ name: 'archivist', sessionId: 'seat-1' })
        await onSeatSpawned?.({ name: 'drafter', sessionId: 'seat-2' })
        throw new Error('simulated mid-provision crash')
      },
    })).rejects.toThrow(/mid-provision crash/)

    const partial = teams.byDelivery(task.deliveryKey)
    expect(partial?.provisionStep).toBe('lead')
    expect(partial?.seatSessions).toEqual({ archivist: 'seat-1', drafter: 'seat-2' })

    const ensuredLeads: string[] = []
    const recovered = await teams.provision(task.deliveryKey, {
      createLead: async (leadSessionId) => { ensuredLeads.push(leadSessionId) },
      spawnSeats: async (_lead, seats, onSeatSpawned) => {
        spawnedCalls.push(seats.map(s => s.name))
        const results = seats.map((s, idx) => ({ name: s.name, sessionId: `seat-${idx + 3}` }))
        for (const r of results) await onSeatSpawned?.(r)
        return results
      },
    })
    expect(ensuredLeads).toEqual([task.leadSessionId])
    expect(spawnedCalls).toEqual([
      ['archivist', 'drafter', 'metric-checker', 'reviewer'],
      ['metric-checker', 'reviewer'],
    ])
    expect(recovered.provisionStep).toBe('ready')
    expect(recovered.seatSessions).toEqual({
      archivist: 'seat-1', drafter: 'seat-2', 'metric-checker': 'seat-3', reviewer: 'seat-4',
    })
  })

  it('tracks per-delivery send authorization for follow-ups and suppresses room result when send was withheld', async () => {
    const { teams } = await setupTeam({ groupReadable: true })
    const now = new Date().toISOString()
    const goodAudience = { complete: true, observedAt: now, members: [personKey(OWNER), personKey(READER)] }
    const { task } = await teams.reserve({
      deliveryKey: 'd-main', requestId: 'r-main', person: OWNER,
      audience: 'group', audienceChatId: 'oc_group', prompt: '初稿', groupAudience: goodAudience,
    })
    await teams.settle(task.leadSessionId, 'completed', '第一版交付', 'd-main')
    expect(await teams.authorizeSend('d-main', 'oc_group', 'pending', goodAudience)).toEqual({ status: 'pending', reason: null })
    expect(await teams.authorizeSend('d-main', 'oc_group', 'confirmed', goodAudience, 'om-1')).toEqual({ status: 'sent', reason: null })
    // Replay of the already-sent main delivery stays terminal.
    expect((await teams.authorizeSend('d-main', 'oc_group', 'pending', goodAudience)).status).toBe('sent')

    // Non-requester cannot hijack follow-up on another person's task.
    await expect(teams.reserve({
      deliveryKey: 'd-hijack', requestId: 'r-hijack', person: READER,
      audience: 'group', audienceChatId: 'oc_group', prompt: '越权续写', taskId: task.taskId, groupAudience: goodAudience,
    })).rejects.toThrow(/requester/i)

    // Link a follow-up delivery from the requester on the same task; its send must be authorized independently.
    const followUp = await teams.reserve({
      deliveryKey: 'd-follow', requestId: 'r-follow', person: OWNER,
      audience: 'group', audienceChatId: 'oc_group', prompt: '请补充风险段', taskId: task.taskId, groupAudience: goodAudience,
    })
    expect(followUp.task.taskId).toBe(task.taskId)
    await teams.settle(task.leadSessionId, 'completed', '第二版补充', 'd-follow')
    expect(await teams.authorizeSend('d-follow', 'oc_group', 'pending', goodAudience)).toEqual({ status: 'pending', reason: null })

    // If an outsider joins before the follow-up sends, delivery is suppressed AND room fails closed while outsider remains.
    const outsider: PersonIdentity = { ...OWNER, value: 'ou-outsider' }
    const badAudience = {
      complete: true, observedAt: new Date().toISOString(),
      members: [personKey(OWNER), personKey(READER), personKey(outsider)],
    }
    expect((await teams.authorizeSend('d-follow', 'oc_group', 'pending', badAudience)).status).toBe('suppressed')

    const connectionId = '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a'
    const challenge = await teams.beginPairing(connectionId)
    await teams.confirmPairing(OWNER, 'dm-owner', challenge.code)
    expect(await teams.readRoom(connectionId, task.taskId)).toEqual({ kind: 'revoked' })

    // Once the outsider leaves, the room opens again but still hides the suppressed resultText.
    teams.recordIngressAudience('oc_group', { complete: true, observedAt: new Date().toISOString(), members: [personKey(OWNER), personKey(READER)] })
    const room = await teams.readRoom(connectionId, task.taskId)
    expect(room.kind).toBe('ready')
    if (room.kind !== 'ready') throw new Error('expected ready')
    expect(room.view.sendStatus).toBe('suppressed')
    expect(room.view.resultText).toBeNull()
  })

  it('enforces least-privilege tool ceilings separately for private, team-lead, and team-seat roles', async () => {
    const { teams } = await setupTeam({ groupReadable: true })
    const now = new Date().toISOString()
    const { task } = await teams.reserve({
      deliveryKey: 'd-tools', requestId: 'r-tools', person: OWNER,
      audience: 'group', audienceChatId: 'oc_group', prompt: '分工',
      groupAudience: { complete: true, observedAt: now, members: [personKey(OWNER), personKey(READER)] },
    })
    const scope = { snapshotPath: task.snapshotPath, draftPath: task.draftPath, cwd: task.draftPath }

    // Team lead can coordinate seats and create tasks, but never shell or spawn arbitrary teammates.
    expect(await decideTaskTool(scope, 'send_message', { to: 'archivist', content: 'hi' }, 'team-lead')).toEqual({ kind: 'allow' })
    expect(await decideTaskTool(scope, 'team_task_create', { subject: '索引' }, 'team-lead')).toEqual({ kind: 'allow' })
    expect((await decideTaskTool(scope, 'spawn_teammate', { name: 'rogue' }, 'team-lead')).kind).toBe('deny')
    expect((await decideTaskTool(scope, 'bash', { command: 'id' }, 'team-lead')).kind).toBe('deny')

    // Child seats can read snapshot, write draft, message lead, and update tasks, but cannot ask user, create tasks, interrupt, or spawn.
    expect(await decideTaskTool(scope, 'read', { file_path: join(task.snapshotPath, 'public.md') }, 'team-seat')).toEqual({ kind: 'allow' })
    expect(await decideTaskTool(scope, 'write', { file_path: join(task.draftPath, 'archivist.md') }, 'team-seat')).toEqual({ kind: 'allow' })
    expect(await decideTaskTool(scope, 'send_message', { to: 'lead', content: 'done' }, 'team-seat')).toEqual({ kind: 'allow' })
    expect(await decideTaskTool(scope, 'team_task_update', { taskId: '1', action: 'complete' }, 'team-seat')).toEqual({ kind: 'allow' })
    expect((await decideTaskTool(scope, 'ask_user_question', { question: 'secret?' }, 'team-seat')).kind).toBe('deny')
    expect((await decideTaskTool(scope, 'team_task_create', { subject: 'extra' }, 'team-seat')).kind).toBe('deny')
    expect((await decideTaskTool(scope, 'interrupt_agent', { target: 'lead' }, 'team-seat')).kind).toBe('deny')
    expect((await decideTaskTool(scope, 'spawn_teammate', { name: 'rogue' }, 'team-seat')).kind).toBe('deny')
    expect((await decideTaskTool(scope, 'bash', { command: 'id' }, 'team-seat')).kind).toBe('deny')

    // Private assistant cannot call team tools.
    expect((await decideTaskTool(scope, 'send_message', { to: 'archivist' }, 'private')).kind).toBe('deny')
    expect(await decideTaskTool(scope, 'ask_user_question', { question: 'deadline?' }, 'private')).toEqual({ kind: 'allow' })
  })
})
