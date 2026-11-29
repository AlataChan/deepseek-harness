/** Durable 文书组 reservation, one running task, and person-bound room reads. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { describe, expect, it } from 'vitest'
import { personKey, TaskAdmissionError, type VerifiedPerson } from '../src/person-identity.ts'
import type { GroupAudienceSnapshot } from '../src/group-audience.ts'
import { TeamExecution, teamDomainSpec, type TeamRosterConfig } from '../src/team-execution.ts'
import type { ProjectShare } from '../src/project-publication.ts'

const owner: VerifiedPerson = { provider: 'feishu', appId: 'app', tenantId: 'tenant-a', family: 'open_id', value: 'ou_owner' }
const reader: VerifiedPerson = { ...owner, value: 'ou_reader' }
const route = { provider: 'mock', model: 'seat' }
const observedAt = '2026-11-28T00:00:00.000Z'
const now = Date.parse(observedAt)

async function openTeam() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-team-'))
  const publish = join(root, 'publish')
  const snapshot = join(root, 'snapshot')
  await mkdir(publish, { recursive: true })
  await mkdir(snapshot, { recursive: true })
  await writeFile(join(snapshot, 'guidelines.md'), 'synthetic guidelines\n', 'utf8')
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(root, 'team.sqlite'), journalMode: 'wal' })
  const unregister = ctx.storage.backend.register('team', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'team', routes: {} })
  const domain = await facility.open(teamDomainSpec)
  let audience: GroupAudienceSnapshot | undefined = {
    complete: true, sourceReadable: true, observedAt,
    members: [personKey(owner), personKey(reader)],
  }
  let grants = [personKey(owner), personKey(reader)]
  const share: ProjectShare = {
    projectCode: 'project-a', sourcePath: snapshot, publishRoot: publish,
    owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
  }
  const roster: TeamRosterConfig = {
    workspaceId: 'ws-document', groupChatId: 'oc_group', leadRoute: { provider: 'mock', model: 'lead' },
    seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
    boundDm: { personKey: personKey(owner), chatId: 'oc_dm' },
    participantChats: [{ personKey: personKey(reader), chatId: 'oc_reader' }],
  }
  const teams = new TeamExecution(domain, share, roster, async () => audience, () => grants,
    async () => ({ version: 'v1', path: snapshot }), 60_000, () => now)
  return {
    root, teams, domain, sqlite, ctx, unregister,
    setAudience: (next: GroupAudienceSnapshot | undefined) => { audience = next },
    setGrants: (next: string[]) => { grants = next },
    close: async () => {
      await domain.close()
      await sqlite.close()
      unregister()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('team execution', () => {
  it('queues a second task, resumes the same sessions, and promotes after a known result', async () => {
    const fx = await openTeam()
    const first = await fx.teams.reserve({
      deliveryKey: 'group-1', requestId: 'req-1', prompt: '帮我看看材料甲', person: owner,
      audience: 'group', audienceChatId: 'oc_group',
    })
    const duplicate = await fx.teams.reserve({
      deliveryKey: 'group-1', requestId: 'req-1', prompt: '帮我看看材料甲', person: owner,
      audience: 'group', audienceChatId: 'oc_group',
    })
    expect(duplicate.task.taskId).toBe(first.task.taskId)
    expect(duplicate.created).toBe(false)
    const second = await fx.teams.reserve({
      deliveryKey: 'group-2', requestId: 'req-2', prompt: '帮我看看材料乙', person: reader,
      audience: 'group', audienceChatId: 'oc_group',
    })
    expect(second.task.queue).toBe('queued')
    expect(second.task.leadSessionId).not.toBe(first.task.leadSessionId)
    let created = 0
    await expect(fx.teams.provision(first.task.deliveryKey, {
      createLead: async () => { throw new Error('lead failed') },
      spawnSeats: async () => [],
    })).rejects.toThrow(/lead failed/)
    expect(fx.teams.byDelivery('group-1')?.provisionStep).toBe('reserved')
    const ready = await fx.teams.provision(first.task.deliveryKey, {
      createLead: async (sessionId) => {
        created += 1
        expect(sessionId).toBe(first.task.leadSessionId)
      },
      spawnSeats: async () => [
        { name: 'archivist', sessionId: 'seat-archivist' },
        { name: 'drafter', sessionId: 'seat-drafter' },
        { name: 'metric-checker', sessionId: 'seat-metric' },
        { name: 'reviewer', sessionId: 'seat-reviewer' },
      ],
    })
    expect(created).toBe(1)
    expect(ready.provisionStep).toBe('ready')
    expect(ready.seatSessions.archivist).toBe('seat-archivist')
    const again = await fx.teams.provision(first.task.deliveryKey, {
      createLead: async () => { created += 1 },
      spawnSeats: async () => { throw new Error('seats must not be spawned again') },
    })
    expect(again.provisionStep).toBe('ready')
    expect(created).toBe(1)
    const text = await fx.teams.modelInput(ready, '帮我看看材料甲')
    expect(text).toContain('roster:document')
    expect(text).toContain(ready.draftPath)
    expect(text).not.toContain('材料乙')
    await fx.teams.settle(ready.leadSessionId, 'completed', '清单已齐')
    expect(fx.teams.byDelivery('group-2')?.queue).toBe('running')
    expect(fx.teams.task(first.task.taskId)?.resultText).toBe('清单已齐')
    const restarted = await fx.teams.reserve({
      deliveryKey: 'group-3', requestId: 'req-3', prompt: '继续材料甲', person: owner,
      audience: 'group', audienceChatId: 'oc_group', taskId: first.task.taskId,
    })
    expect(restarted.task.taskId).toBe(first.task.taskId)
    expect(restarted.task.leadSessionId).toBe(first.task.leadSessionId)
    expect(restarted.task.queue).toBe('queued')
    await fx.close()
  })

  it('suppresses a mismatched or unresolved audience and keeps private tasks out of the group', async () => {
    const fx = await openTeam()
    const group = await fx.teams.reserve({
      deliveryKey: 'group-1', requestId: 'req-1', prompt: '群里的清单', person: owner,
      audience: 'group', audienceChatId: 'oc_group',
    })
    const personal = await fx.teams.reserve({
      deliveryKey: 'dm-1', requestId: 'req-dm', prompt: '文书组 我的清单', person: owner,
      audience: 'private', audienceChatId: 'oc_dm',
    })
    expect(personal.task.queue).toBe('queued')
    const wrongChat = await fx.teams.authorizeSend('dm-1', 'oc_group', 'pending')
    expect(wrongChat.status).toBe('suppressed')
    fx.setAudience({ complete: false, sourceReadable: true, observedAt, members: [personKey(owner)] })
    const groupBlocked = await fx.teams.authorizeSend('group-1', 'oc_group', 'pending')
    expect(groupBlocked.status).toBe('suppressed')
    expect(fx.teams.visible(reader, 'group', 'oc_group').map(task => task.taskId)).toEqual([group.task.taskId])
    expect(fx.teams.visible(reader, 'private', 'oc_dm')).toEqual([])
    expect(fx.teams.privateSessions(owner)).toEqual([personal.task.leadSessionId])
    expect(fx.teams.privateSessions(reader)).toEqual([])
    await expect(fx.teams.reserve({
      deliveryKey: 'group-x', requestId: 'req-x', prompt: '别人的', person: { ...owner, value: 'ou_stranger' },
      audience: 'group', audienceChatId: 'oc_group',
    })).rejects.toBeInstanceOf(TaskAdmissionError)
    await fx.close()
  })

  it('binds a room to the confirming person and denies another task after revocation', async () => {
    const fx = await openTeam()
    const first = await fx.teams.reserve({
      deliveryKey: 'group-1', requestId: 'req-1', prompt: '材料甲', person: owner,
      audience: 'group', audienceChatId: 'oc_group',
    })
    await fx.teams.settle(first.task.leadSessionId, 'completed', '甲完成')
    const second = await fx.teams.reserve({
      deliveryKey: 'group-2', requestId: 'req-2', prompt: '材料乙', person: reader,
      audience: 'group', audienceChatId: 'oc_group',
    })
    const personal = await fx.teams.reserve({
      deliveryKey: 'dm-1', requestId: 'req-dm', prompt: '私人草稿', person: owner,
      audience: 'private', audienceChatId: 'oc_dm',
    })
    const pairing = await fx.teams.beginPairing('6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a')
    await expect(fx.teams.confirmPairing(owner, 'oc_group', pairing.code)).rejects.toThrow(/not bound/)
    const confirmed = await fx.teams.confirmPairing(owner, 'oc_dm', pairing.code)
    const room = await fx.teams.readRoom(confirmed.connectionId)
    expect(room.kind).toBe('ready')
    if (room.kind !== 'ready') throw new Error('room was not ready')
    expect(room.tasks.map(task => task.taskId).sort()).toEqual([first.task.taskId, second.task.taskId, personal.task.taskId].sort())
    const readerPairing = await fx.teams.beginPairing('6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1c')
    await expect(fx.teams.confirmPairing(reader, 'oc_group', readerPairing.code)).rejects.toThrow(/not bound/)
    const readerRoom = await fx.teams.readRoom((await fx.teams.confirmPairing(reader, 'oc_reader', readerPairing.code)).connectionId)
    expect(readerRoom.kind).toBe('ready')
    if (readerRoom.kind !== 'ready') throw new Error('reader room was not ready')
    expect(readerRoom.tasks.some(task => task.taskId === personal.task.taskId)).toBe(false)
    const selected = await fx.teams.readRoom(confirmed.connectionId, second.task.taskId)
    expect(selected.kind).toBe('ready')
    if (selected.kind !== 'ready') throw new Error('selected room was not ready')
    expect(selected.view.taskId).toBe(second.task.taskId)
    expect(selected.view.lead.model).toBe('lead')
    const own = await fx.teams.readRoom(confirmed.connectionId, personal.task.taskId)
    expect(own.kind).toBe('ready')
    if (own.kind === 'ready') expect(own.view.taskId).toBe(personal.task.taskId)
    expect(await fx.teams.readRoom(confirmed.connectionId, '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1d')).toEqual({ kind: 'denied' })
    fx.setGrants([])
    expect(await fx.teams.readRoom(confirmed.connectionId)).toEqual({ kind: 'revoked' })
    expect(await fx.teams.readRoom('6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1b')).toEqual({ kind: 'unpaired' })
    await fx.close()
  })

  it('suppresses a group send when membership goes stale or gains an ungranted member', async () => {
    const fx = await openTeam()
    await fx.teams.reserve({
      deliveryKey: 'group-stale', requestId: 'req-stale', prompt: '材料甲', person: owner,
      audience: 'group', audienceChatId: 'oc_group',
    })
    fx.setAudience({
      complete: true, sourceReadable: true, observedAt: '2026-11-27T00:00:00.000Z',
      members: [personKey(owner), personKey(reader)],
    })
    const stale = await fx.teams.authorizeSend('group-stale', 'oc_group', 'pending')
    expect(stale).toMatchObject({ status: 'suppressed', reason: 'membership coverage is stale' })
    fx.setAudience({
      complete: true, sourceReadable: true, observedAt, members: [personKey(owner), personKey(reader)],
    })
    await fx.teams.reserve({
      deliveryKey: 'group-changed', requestId: 'req-changed', prompt: '材料乙', person: reader,
      audience: 'group', audienceChatId: 'oc_group',
    })
    fx.setAudience({
      complete: true, sourceReadable: true, observedAt,
      members: [personKey(owner), personKey(reader), 'person-outsider'],
    })
    const changed = await fx.teams.authorizeSend('group-changed', 'oc_group', 'pending')
    expect(changed).toMatchObject({ status: 'suppressed', reason: 'a group member has no current grant' })
    await fx.close()
  })
})
