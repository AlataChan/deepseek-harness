/** Authenticated TLS 1.3 participant room server and desktop HTTPS client checks. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectPublisher } from '../src/project-publication.ts'
import { personKey, type VerifiedPerson as PersonIdentity } from '../src/person-identity.ts'
import { TeamExecution, teamDomainSpec, type TeamRoomProjection, type TeamRosterConfig } from '../src/team-execution.ts'
import { ParticipantRoomTlsServer } from '../src/participant-room-tls.ts'
import { RemoteParticipantRoomClient } from '../src/participant-room-client.ts'

const OWNER: PersonIdentity = {
  provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou-owner',
}
const READER: PersonIdentity = {
  provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou-reader',
}
const ROUTE = { provider: 'mock', model: 'mock-flash' }
const SEAT_ROUTES = { archivist: ROUTE, drafter: ROUTE, 'metric-checker': ROUTE, reviewer: ROUTE }

async function generateEphemeralCert(dir: string): Promise<{
  readonly certPath: string
  readonly keyPath: string
  readonly certPem: string
  readonly sha256: string
}> {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const x509 = new X509Certificate(certPem)
  const sha256 = createHash('sha256').update(x509.raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

function rawHttpsPost(
  url: string,
  caCertPem: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const req = httpsRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname,
      method: 'POST',
      ca: caCertPem,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.once('end', () => { resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }) })
      res.once('error', reject)
    })
    req.once('error', reject)
    req.end(body)
  })
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe('authenticated TLS 1.3 participant room server and client', () => {
  it('enforces TLS pinning, ignores cookies, rejects extra identity fields, switches tasks, denies unrelated tasks, and enforces revocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-room-tls-'))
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
    const cert = await generateEphemeralCert(root)
    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(root, 'team.sqlite'), journalMode: 'wal' })
    const unregister = ctx.storage.backend.register('sqlite:room-tls', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite:room-tls', routes: {} })
    let grants: string[] = [personKey(OWNER), personKey(READER)]
    const liveProjections = new Map<string, TeamRoomProjection>()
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
      leadSessionId => Promise.resolve(liveProjections.get(leadSessionId)),
    )
    const now = new Date().toISOString()
    teams.recordIngressAudience('oc_group', { complete: true, observedAt: now, members: [personKey(OWNER), personKey(READER)] })

    const server = new ParticipantRoomTlsServer({
      host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath,
    }, teams)
    cleanups.push(async () => {
      await server.close()
      await facility.closeAll()
      await sqlite.close()
      unregister()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    const listening = await server.listen()
    const endpointUrl = `https://${listening.host}:${listening.port}`

    // Create two group tasks from the same standing roster with real live projections.
    const { task: t1 } = await teams.reserve({
      deliveryKey: 'del-1', requestId: 'req-1', person: OWNER, audience: 'group',
      audienceChatId: 'oc_group', prompt: '请起草月报甲',
    })
    await teams.provision(t1.deliveryKey, {
      createLead: async () => undefined,
      spawnSeats: async () => [
        { name: 'archivist', sessionId: 's1-arch' },
        { name: 'drafter', sessionId: 's1-draft' },
        { name: 'metric-checker', sessionId: 's1-metric' },
        { name: 'reviewer', sessionId: 's1-rev' },
      ],
    })
    await teams.settle(t1.leadSessionId, 'completed', '月报甲已定稿', 'del-1')
    liveProjections.set(t1.leadSessionId, {
      members: [
        { id: t1.leadSessionId, name: 'lead', role: 'lead', status: 'inactive' },
        { id: 's1-arch', name: 'archivist', role: 'teammate', status: 'inactive', description: '资料员', result: { outcome: 'completed', summary: '已建索引' } },
        { id: 's1-draft', name: 'drafter', role: 'teammate', status: 'inactive', description: '文书员', result: { outcome: 'completed', summary: '初稿完成' } },
      ],
      tasks: [
        { id: 'bt-1', subject: '归档材料', status: 'completed', ownerName: 'archivist' },
        { id: 'bt-2', subject: '起草初稿', status: 'completed', ownerName: 'drafter' },
      ],
      interactions: [{ id: 'edge-1', from: 'lead', to: 'archivist', kind: 'message' }],
    })

    const { task: t2 } = await teams.reserve({
      deliveryKey: 'del-2', requestId: 'req-2', person: OWNER, audience: 'group',
      audienceChatId: 'oc_group', prompt: '请整理结项乙',
    })
    await teams.provision(t2.deliveryKey, {
      createLead: async () => undefined,
      spawnSeats: async () => [
        { name: 'archivist', sessionId: 's2-arch' },
        { name: 'drafter', sessionId: 's2-draft' },
        { name: 'metric-checker', sessionId: 's2-metric' },
        { name: 'reviewer', sessionId: 's2-rev' },
      ],
    })
    await teams.settle(t2.leadSessionId, 'completed', '结项乙已定稿', 'del-2')

    // Wrong leaf certificate SHA-256 fingerprint must fail TLS handshake before sending anything.
    const badPinClient = new RemoteParticipantRoomClient({
      endpointUrl, caCertPem: cert.certPem, serverCertSha256: '0'.repeat(64),
    })
    await expect(badPinClient.begin()).rejects.toThrow(/fingerprint/i)

    // Untrusted CA must fail TLS verification.
    const untrustedClient = new RemoteParticipantRoomClient({ endpointUrl })
    await expect(untrustedClient.begin()).rejects.toThrow()

    // Valid pinned TLS 1.3 client.
    const client = new RemoteParticipantRoomClient({
      endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })
    const challenge = await client.begin()
    expect(challenge.connectionId).toBeTruthy()
    expect(challenge.connectionToken).toBeTruthy()

    // Browser Cookie header is ignored; missing bearer returns 401.
    const cookieAttempt = await rawHttpsPost(`${endpointUrl}/v1/participant-room/read`, cert.certPem, {
      Cookie: 'dsh_operator=fake-session',
    }, '{}')
    expect(cookieAttempt.statusCode).toBe(401)

    // Unpaired connection with valid bearer returns unpaired.
    expect(await client.read(challenge.connectionId, challenge.connectionToken)).toEqual({ kind: 'unpaired' })

    // Confirm from the reader's authorized private DM (non-owner participant!).
    const confirmed = await teams.confirmPairing(READER, 'dm-reader', challenge.code)
    expect(confirmed.connectionId).toBe(challenge.connectionId)

    // Extra client-supplied identity fields must be rejected with HTTP 400.
    const forgedBody = await rawHttpsPost(`${endpointUrl}/v1/participant-room/read`, cert.certPem, {
      Authorization: `Bearer ${challenge.connectionId}.${challenge.connectionToken}`,
    }, JSON.stringify({ person: personKey(OWNER), taskId: t1.taskId }))
    expect(forgedBody.statusCode).toBe(400)

    // Wrong bearer token for a valid connectionId must fail with 401 -> unpaired.
    expect(await client.read(challenge.connectionId, 'wrong-token')).toEqual({ kind: 'unpaired' })

    // Authorized read lists both tasks and switches cleanly between them with real projections.
    const firstRead = await client.read(challenge.connectionId, challenge.connectionToken, t1.taskId)
    expect(firstRead.kind).toBe('ready')
    if (firstRead.kind !== 'ready') throw new Error('expected ready')
    expect(firstRead.tasks.map(t => t.taskId).sort()).toEqual([t1.taskId, t2.taskId].sort())
    expect(firstRead.view.resultText).toBe('月报甲已定稿')
    expect(firstRead.view.boardTasks).toHaveLength(2)
    expect(firstRead.view.interactions).toHaveLength(1)
    expect(firstRead.view.seats.find(s => s.name === 'archivist')?.result?.summary).toBe('已建索引')

    const secondRead = await client.read(challenge.connectionId, challenge.connectionToken, t2.taskId)
    expect(secondRead.kind).toBe('ready')
    if (secondRead.kind !== 'ready') throw new Error('expected ready')
    expect(secondRead.view.taskId).toBe(t2.taskId)
    expect(secondRead.view.resultText).toBe('结项乙已定稿')

    // Unrelated task returns denied with zero body.
    expect(await client.read(challenge.connectionId, challenge.connectionToken, randomUUID())).toEqual({ kind: 'denied' })

    // Revoking the reader's project grant immediately revokes subsequent room reads.
    grants = [personKey(OWNER)]
    expect(await client.read(challenge.connectionId, challenge.connectionToken, t1.taskId)).toEqual({ kind: 'revoked' })
    expect(await client.read(challenge.connectionId, challenge.connectionToken)).toEqual({ kind: 'revoked' })
  })
})
