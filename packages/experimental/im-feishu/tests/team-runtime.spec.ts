/** Keyless group and private roster admission through the real Agent runtime. */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import { IpcAdmissionRejectedError } from '../src/ipc.ts'
import type { SubmitDeliveryRequest } from '../src/ipc.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'
import { TaskAuthority, taskDomainSpec } from '../src/task-authority.ts'
import { ClarificationStore, clarificationDomainSpec } from '../src/clarification-store.ts'
import { TeamExecution, teamDomainSpec } from '../src/team-execution.ts'
import type { GroupAudienceSnapshot } from '../src/group-audience.ts'
import { createServiceFixture } from './service-fixture.ts'

const owner: VerifiedPerson = { provider: 'feishu', appId: 'app', tenantId: 'tenant-a', family: 'open_id', value: 'ou_owner' }
const reader: VerifiedPerson = { ...owner, value: 'ou_reader' }
const route = { provider: 'mock', model: 'seat' }
const observedAt = new Date().toISOString()

function delivery(chatId: string, sender: string, event: string, chatType: 'p2p' | 'group'): string {
  return encodeIngressDeliveryKey({
    provider: 'feishu', appId: 'app', tenantId: 'tenant-a', chatId, senderId: sender, eventId: event,
    chatType, senderIds: { open_id: sender },
  })
}

function request(deliveryKey: string, prompt: string): SubmitDeliveryRequest {
  return {
    id: randomUUID(), type: 'submit_delivery', deliveryKey, requestId: randomUUID(), operatorId: 'operator-a',
    prompt, sessionId: null,
  }
}

async function openRuntime(block: boolean, includeReaderDm = true) {
  let audience: GroupAudienceSnapshot | undefined = {
    complete: true, sourceReadable: true, observedAt, members: [personKey(owner), personKey(reader)],
  }
  let teams: TeamExecution | undefined
  const fixture = await createServiceFixture(block, 'native', async ({ facility, directory }) => {
    const source = join(directory, 'source')
    const publish = join(directory, 'publish')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'guidelines.md'), 'synthetic guidelines\n', 'utf8')
    const share = {
      projectCode: 'project-a', sourcePath: source, publishRoot: publish,
      owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
    }
    const assistant = { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner }
    const authority = await TaskAuthority.open(await facility.open(taskDomainSpec), assistant, share)
    await authority.execute({
      operation: 'refresh', deliveryKey: 'refresh-1', requestId: 'refresh-1', prompt: 'im-op:refresh',
      person: owner, assistantId: assistant.assistantId, projectCode: share.projectCode, audienceChatId: assistant.chatId,
    })
    teams = new TeamExecution(await facility.open(teamDomainSpec), share, {
      workspaceId: 'ws-document', groupChatId: 'oc_group', leadRoute: { provider: 'fixture', model: 'fixture' },
      seatRoutes: { archivist: route, drafter: route, 'metric-checker': route, reviewer: route },
      boundDm: { personKey: personKey(owner), chatId: 'oc_dm' },
      participantChats: includeReaderDm ? [{ personKey: personKey(reader), chatId: 'oc_reader' }] : [],
    }, async () => audience, () => authority.grantKeys(), () => authority.currentSnapshot(), 60_000)
    return {
      tasks: authority,
      routes: {
        clarifications: new ClarificationStore(await facility.open(clarificationDomainSpec)),
        conversationDirectory: directory, clarificationTtlMs: 60_000, recall: async () => undefined,
      },
      teams,
      teamHooks: { async spawnSeats(_lead, seats) { return seats.map(seat => ({ name: seat.name, sessionId: `seat-${seat.name}` })) } },
    }
  })
  if (!teams) throw new Error('team execution was not attached')
  return { ...fixture, teams, setAudience: (next: GroupAudienceSnapshot | undefined) => { audience = next } }
}

describe('team runtime admission', () => {
  it('queues a second group task while the first turn holds the only model slot', async () => {
    const fx = await openRuntime(true)
    try {
      const firstKey = delivery('oc_group', 'ou_owner', 'event-1', 'group')
      const first = request(firstKey, '帮我看看这份材料还缺什么')
      await fx.runtime.handleSubmitDelivery(first)
      await vi.waitFor(() => { expect(fx.adapter.calls).toBe(1) })
      const running = fx.teams.byDelivery(firstKey)
      expect(running?.queue).toBe('running')
      expect(running?.audience).toBe('group')
      const lead = [...fx.handles.values()].find(handle => handle.agent.session.id === running?.leadSessionId)
      expect(JSON.stringify(lead?.agent.session.snapshotEvents())).toContain('roster:document')
      const secondKey = delivery('oc_group', 'ou_owner', 'event-2', 'group')
      const second = request(secondKey, '帮我看看下一份材料')
      const queued = await fx.runtime.handleSubmitDelivery(second)
      expect(queued).toMatchObject({ status: 'admitted', requestId: second.requestId })
      expect(fx.adapter.calls).toBe(1)
      expect(fx.teams.byDelivery(secondKey)?.queue).toBe('queued')
      expect(await fx.runtime.handleGetDelivery({ id: 'queued', type: 'get_delivery', deliveryKey: secondKey }))
        .toMatchObject({ reconciliation: { state: 'reserved', requestId: second.requestId } })
      const replay = await fx.runtime.handleSubmitDelivery({ ...second, id: randomUUID() })
      expect(replay.sessionId).toBe(queued.sessionId)
      expect(fx.adapter.calls).toBe(1)
      await fx.runtime.handleCancelDelivery({ id: 'cancel-1', type: 'cancel_delivery', deliveryKey: firstKey })
      expect(fx.teams.byDelivery(secondKey)?.queue).toBe('running')
      await fx.runtime.handleSubmitDelivery({ ...second, id: randomUUID() })
      await vi.waitFor(() => { expect(fx.adapter.calls).toBe(2) })
      await fx.runtime.handleCancelDelivery({ id: 'cancel-2', type: 'cancel_delivery', deliveryKey: secondKey })
    } finally { await fx.close() }
  })

  it('keeps a private roster off the group and withholds a private deadline', async () => {
    const fx = await openRuntime(false)
    try {
      const privateKey = delivery('oc_dm', 'ou_owner', 'event-dm', 'p2p')
      const admitted = await fx.runtime.handleSubmitDelivery(request(privateKey, '文书组 帮我看看清单'))
      await vi.waitFor(async () => {
        const result = await fx.runtime.handleGetDelivery({ id: 'private', type: 'get_delivery', deliveryKey: privateKey })
        expect(result.reconciliation).toMatchObject({ state: 'completed', sessionId: admitted.sessionId })
      })
      expect(fx.teams.byDelivery(privateKey)).toMatchObject({ audience: 'private', audienceChatId: 'oc_dm' })
      expect(await fx.runtime.handleAuthorizeResult({
        id: 'auth-private', type: 'authorize_result', deliveryKey: privateKey, sessionId: admitted.sessionId,
      })).toMatchObject({ decision: 'allow' })
      const groupKey = delivery('oc_group', 'ou_owner', 'event-deadline', 'group')
      const withheld = await fx.runtime.handleSubmitDelivery(request(groupKey, '还记得上次说的截止日期吗'))
      await vi.waitFor(async () => {
        const result = await fx.runtime.handleGetDelivery({ id: 'withhold', type: 'get_delivery', deliveryKey: groupKey })
        expect(result.reconciliation).toMatchObject({ state: 'completed', sessionId: withheld.sessionId })
      })
      expect(fx.teams.byDelivery(groupKey)).toBeUndefined()
      const talk = [...fx.handles.values()].find(handle => handle.agent.session.id === withheld.sessionId)
      expect(JSON.stringify(talk?.agent.session.snapshotEvents())).toContain('群里不能引用私人对话')
      await expect(fx.runtime.handleSubmitDelivery(request(
        delivery('oc_group', 'ou_outsider', 'event-out', 'group'), '帮我看看',
      ))).rejects.toBeInstanceOf(IpcAdmissionRejectedError)
      await expect(fx.runtime.handleSubmitDelivery(request(
        delivery('oc_group', 'ou_owner', 'event-room', 'group'), 'im-op:room secret-code',
      ))).rejects.toThrow(/private message/)
      const groupTaskKey = delivery('oc_group', 'ou_reader', 'event-group', 'group')
      const groupTask = await fx.runtime.handleSubmitDelivery(request(groupTaskKey, '帮我看看这份材料还缺什么'))
      await vi.waitFor(async () => {
        const result = await fx.runtime.handleGetDelivery({ id: 'group-task', type: 'get_delivery', deliveryKey: groupTaskKey })
        expect(result.reconciliation).toMatchObject({ state: 'completed', sessionId: groupTask.sessionId })
      })
      fx.setAudience({
        complete: true, sourceReadable: true, observedAt: '2026-11-27T00:00:00.000Z',
        members: [personKey(owner), personKey(reader)],
      })
      expect(await fx.runtime.handleAuthorizeResult({
        id: 'auth-group', type: 'authorize_result', deliveryKey: groupTaskKey, sessionId: groupTask.sessionId,
      })).toMatchObject({ decision: 'deny', reason: 'membership coverage is stale' })
    } finally { await fx.close() }
  })

  it('withholds sensitive group follow-up without a DM binding and authorizes non-owner reader DM pairing replies', async () => {
    const noDm = await openRuntime(false, false)
    try {
      const sensitiveKey = delivery('oc_group', 'ou_reader', 'event-nodm-sensitive', 'group')
      const withheld = await noDm.runtime.handleSubmitDelivery(request(sensitiveKey, '还记得上次说的截止日期吗'))
      await vi.waitFor(async () => {
        const result = await noDm.runtime.handleGetDelivery({ id: 'nodm', type: 'get_delivery', deliveryKey: sensitiveKey })
        expect(result.reconciliation).toMatchObject({ state: 'completed', sessionId: withheld.sessionId })
      })
      const talk = [...noDm.handles.values()].find(handle => handle.agent.session.id === withheld.sessionId)
      expect(JSON.stringify(talk?.agent.session.snapshotEvents())).toContain('没有可用的已绑定私聊')
      // Group withhold notice is authorized while audience is verified, and denied if audience turns stale.
      expect(await noDm.runtime.handleAuthorizeResult({
        id: 'auth-withhold-ok', type: 'authorize_result', deliveryKey: sensitiveKey, sessionId: withheld.sessionId,
      })).toMatchObject({ decision: 'allow' })
      noDm.setAudience({
        complete: true, sourceReadable: true, observedAt: '2026-11-27T00:00:00.000Z',
        members: [personKey(owner), personKey(reader)],
      })
      expect(await noDm.runtime.handleAuthorizeResult({
        id: 'auth-withhold-stale', type: 'authorize_result', deliveryKey: sensitiveKey, sessionId: withheld.sessionId,
      })).toMatchObject({ decision: 'deny' })
    } finally { await noDm.close() }

    const withDm = await openRuntime(false, true)
    try {
      const connectionId = randomUUID()
      const challenge = await withDm.teams.beginPairing(connectionId)
      const pairKey = delivery('oc_reader', 'ou_reader', 'event-reader-pair', 'p2p')
      const paired = await withDm.runtime.handleSubmitDelivery(request(pairKey, `im-op:room ${challenge.code}`))
      await vi.waitFor(async () => {
        const result = await withDm.runtime.handleGetDelivery({ id: 'pair-done', type: 'get_delivery', deliveryKey: pairKey })
        expect(result.reconciliation).toMatchObject({ state: 'completed', sessionId: paired.sessionId })
      })
      expect(await withDm.runtime.handleAuthorizeResult({
        id: 'auth-reader-dm', type: 'authorize_result', deliveryKey: pairKey, sessionId: paired.sessionId,
      })).toMatchObject({ decision: 'allow' })
    } finally { await withDm.close() }
  })
})
