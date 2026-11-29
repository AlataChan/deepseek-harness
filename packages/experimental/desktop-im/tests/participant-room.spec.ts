/** End-to-end DesktopIm participant-room persistence over real TLS 1.3 across desktop close and reopen. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import {
  ParticipantRoomTlsServer,
  ProjectPublisher,
  TeamExecution,
  teamDomainSpec,
  personKey,
  type VerifiedPerson as PersonIdentity,
  type TeamRoomProjection,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { afterEach, describe, expect, it } from 'vitest'
import DesktopIm from '../src/index.ts'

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

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

async function bootDesktop(settingsDirectory: string, credentialsPath: string, sessionsRoot: string) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  await ctx.plugin(CredentialsLocal, { path: credentialsPath })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService, {})
  await ctx.plugin(DesktopIm, { settingsDirectory })
  return ctx
}

describe('DesktopIm participant room over TLS 1.3', () => {
  it('pairs via DM, switches tasks, persists across DesktopIm close/reopen, denies unrelated tasks, and enforces revocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-im-room-'))
    const settingsDir = join(root, 'settings')
    const credentialsPath = join(root, 'credentials.yaml')
    const sessionsRoot = join(root, 'sessions')
    const sourceDir = join(root, 'source')
    const publishRoot = join(root, 'publish')
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, 'guidelines.md'), 'Project guidelines\n')
    await writeFile(join(sourceDir, 'brief.md'), 'Project facts\n')
    const share = {
      projectCode: 'proj-a', sourcePath: sourceDir, publishRoot, guidelinesFile: 'guidelines.md',
      owners: [OWNER], readers: [READER], groupReadable: true,
    }
    const snapshot = await new ProjectPublisher(share).refresh(OWNER, [personKey(OWNER)])
    const cert = await generateCert(root)

    // Boot Linux runtime side (TeamExecution + ParticipantRoomTlsServer).
    const runtimeCtx = new Context()
    await runtimeCtx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(root, 'team.sqlite'), journalMode: 'wal' })
    const unregister = runtimeCtx.storage.backend.register('sqlite:desktop-room-test', sqlite)
    const facility = new DomainFacility(runtimeCtx, { backend: 'sqlite:desktop-room-test', routes: {} })
    let grants: string[] = [personKey(OWNER), personKey(READER)]
    const projections = new Map<string, TeamRoomProjection>()
    const teams = new TeamExecution(
      await facility.open(teamDomainSpec),
      share,
      {
        workspaceId: 'ws-a', groupChatId: 'oc_group', leadRoute: ROUTE, seatRoutes: SEAT_ROUTES,
        boundDm: { personKey: personKey(OWNER), chatId: 'dm-owner' },
        participantChats: [{ personKey: personKey(READER), chatId: 'dm-reader' }],
        audienceMode: 'ingress',
      },
      () => Promise.resolve(undefined),
      () => grants,
      () => Promise.resolve(snapshot),
      60_000,
      Date.now,
      leadSessionId => Promise.resolve(projections.get(leadSessionId)),
    )
    teams.recordIngressAudience('oc_group', { complete: true, observedAt: new Date().toISOString(), members: [personKey(OWNER), personKey(READER)] })

    const { task: t1 } = await teams.reserve({
      deliveryKey: 'd1', requestId: 'r1', person: OWNER, audience: 'group', audienceChatId: 'oc_group', prompt: '月报甲',
    })
    await teams.settle(t1.leadSessionId, 'completed', '月报甲结果', 'd1')
    projections.set(t1.leadSessionId, {
      members: [
        { id: t1.leadSessionId, name: 'lead', role: 'lead', status: 'inactive' },
        { id: 'seat-arch-1', name: 'archivist', role: 'teammate', status: 'inactive', description: '资料员', result: { outcome: 'completed', summary: '索引就绪' } },
      ],
      tasks: [{ id: 't1-board', subject: '核对指标', status: 'completed', ownerName: 'archivist' }],
      interactions: [{ id: 'e1', from: 'lead', to: 'archivist', kind: 'message' }],
    })
    const { task: t2 } = await teams.reserve({
      deliveryKey: 'd2', requestId: 'r2', person: OWNER, audience: 'group', audienceChatId: 'oc_group', prompt: '结项乙',
    })
    await teams.settle(t2.leadSessionId, 'completed', '结项乙结果', 'd2')

    const server = new ParticipantRoomTlsServer({
      host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath,
    }, teams)
    const listening = await server.listen()
    const endpointUrl = `https://${listening.host}:${listening.port}`

    let desktopCtx: Context | undefined
    cleanups.push(async () => {
      await desktopCtx?.fiber.dispose()
      await server.close()
      await facility.closeAll()
      await sqlite.close()
      unregister()
      await runtimeCtx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    // First Desktop launch: unconfigured returns { kind: 'unconfigured' }.
    desktopCtx = await bootDesktop(settingsDir, credentialsPath, sessionsRoot)
    const initial = await desktopCtx.typertGateway.invoke({ namespace: 'desktopIm', method: 'readParticipantRoom', args: {} })
    expect(initial).toEqual({ kind: 'unconfigured' })

    // Configure pinned TLS 1.3 endpoint.
    const status = await desktopCtx.typertGateway.invoke({
      namespace: 'desktopIm',
      method: 'configureParticipantRoom',
      args: { input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 } },
    })
    expect(status).toMatchObject({ configured: true, endpointUrl })

    // Reading before pairing mints a connection over TLS 1.3 and returns a pairing prompt without leaking the token.
    const pairing = await desktopCtx.typertGateway.invoke({ namespace: 'desktopIm', method: 'readParticipantRoom', args: {} })
    expect(pairing).toMatchObject({ kind: 'pairing' })
    const pairingObj = pairing as { kind: 'pairing'; connectionId: string; code: string; expiresAt: string }
    expect(JSON.stringify(pairingObj)).not.toContain('connectionToken')

    // Verify secret isolation: token is in credentials.yaml and NEVER in participant-room.json.
    const credsText = await readFile(credentialsPath, 'utf8')
    const roomJsonText = await readFile(join(settingsDir, 'participant-room.json'), 'utf8')
    expect(credsText).toContain('OCTOPUS_IM_PARTICIPANT_ROOM_TOKEN')
    expect(roomJsonText).not.toContain('connectionToken')
    expect(roomJsonText).toContain(pairingObj.connectionId)

    // Repeat read before DM confirm returns the same active code without re-minting.
    const pairingAgain = await desktopCtx.typertGateway.invoke({ namespace: 'desktopIm', method: 'readParticipantRoom', args: {} })
    expect(pairingAgain).toEqual(pairingObj)

    // Confirm from the reader's authorized private DM on the Linux runtime.
    const confirmed = await teams.confirmPairing(READER, 'dm-reader', pairingObj.code)
    expect(confirmed.connectionId).toBe(pairingObj.connectionId)

    // Read room -> sees both tasks, select task 1, then switch to task 2.
    const read1 = await desktopCtx.typertGateway.invoke({
      namespace: 'desktopIm', method: 'readParticipantRoom', args: { taskId: t1.taskId },
    }) as { kind: string; view?: { taskId: string; resultText: string | null; boardTasks: unknown[] } }
    expect(read1.kind).toBe('ready')
    expect(read1.view?.taskId).toBe(t1.taskId)
    expect(read1.view?.resultText).toBe('月报甲结果')
    expect(read1.view?.boardTasks).toHaveLength(1)

    const read2 = await desktopCtx.typertGateway.invoke({
      namespace: 'desktopIm', method: 'readParticipantRoom', args: { taskId: t2.taskId },
    }) as { kind: string; view?: { taskId: string; resultText: string | null } }
    expect(read2.kind).toBe('ready')
    expect(read2.view?.taskId).toBe(t2.taskId)
    expect(read2.view?.resultText).toBe('结项乙结果')

    // Simulate closing and reopening the Desktop app!
    await desktopCtx.fiber.dispose()
    desktopCtx = await bootDesktop(settingsDir, credentialsPath, sessionsRoot)

    // Reopened Desktop restores the exact persisted connection AND selected task (t2) with zero re-pairing!
    const reopened = await desktopCtx.typertGateway.invoke({ namespace: 'desktopIm', method: 'readParticipantRoom', args: {} }) as {
      kind: string
      view?: { taskId: string; resultText: string | null }
    }
    expect(reopened.kind).toBe('ready')
    expect(reopened.view?.taskId).toBe(t2.taskId)
    expect(reopened.view?.resultText).toBe('结项乙结果')

    // Unrelated task returns denied and does not clobber selectedTaskId.
    const unrelated = await desktopCtx.typertGateway.invoke({
      namespace: 'desktopIm', method: 'readParticipantRoom', args: { taskId: randomUUID() },
    })
    expect(unrelated).toEqual({ kind: 'denied' })

    // Revoke reader grant on the Linux runtime; next read returns revoked and clears selectedTaskId.
    grants = [personKey(OWNER)]
    const revoked = await desktopCtx.typertGateway.invoke({ namespace: 'desktopIm', method: 'readParticipantRoom', args: {} })
    expect(revoked).toEqual({ kind: 'revoked' })
    const revokedAgain = await desktopCtx.typertGateway.invoke({ namespace: 'desktopIm', method: 'readParticipantRoom', args: {} })
    expect(revokedAgain).toEqual({ kind: 'revoked' })
  }, 20000)
})
