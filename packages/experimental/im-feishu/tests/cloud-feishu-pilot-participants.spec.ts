/**
 * Cloud Feishu live listener status, guided private-DM participant verification,
 * per-user access grants for pilot accounts, and revocation enforcement across
 * real ingress + resident Unix sockets and TLS 1.3 administration.
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { EventDispatcher } from '@larksuiteoapi/node-sdk'
import Storage from '@deepseek-ai/dsh-storage'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { afterEach, describe, expect, it } from 'vitest'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import * as ingressPlugin from '../src/ingress-plugin.ts'
import { TenantIpcClient } from '../src/ipc.ts'
import { deriveCloudReleaseFromLocalAuthoring } from '../src/cloud-release.ts'
import { initAdminRegister } from '../src/admin-register.ts'
import { generateDeviceKeyPair, signDeviceProof } from '../src/cloud-org-schema.ts'
import { RemoteResidentAdminClient } from '../src/admin-client.ts'
import type { CloudDeploymentStore } from '../src/cloud-deployment-store.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }
const APP_ID = 'cli_pilot_feishu_01'
const FEISHU_TENANT_ID = 'org_pilot_ngo'
const BOT_OPEN_ID = 'ou_bot_pilot_01'
const GROUP_CHAT_ID = 'oc_group_pilot_01'
const ADMIN_MEMBER_ID = 'mem-pilot-admin'
const ADMIN_SSH_PRINCIPAL = 'pilot-admin-ssh'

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

async function enrollAdmin(admin: RemoteResidentAdminClient, store: CloudDeploymentStore) {
  const keyPair = generateDeviceKeyPair()
  const begun = await admin.beginFirstAdminEnrollment({
    memberId: ADMIN_MEMBER_ID,
    deviceLabel: 'Pilot Admin Mac',
    publicKeyPem: keyPair.publicKeyPem,
  })
  const verified = await store.verifySshChallenge({
    tenantId: 'tenant-pilot',
    challengeId: begun.challengeId,
    nonce: begun.nonce,
    memberId: ADMIN_MEMBER_ID,
    deviceId: begun.deviceId,
    publicKeyFingerprint: begun.publicKeyFingerprint,
    verifiedSshPrincipal: ADMIN_SSH_PRINCIPAL,
    sshKeyKind: 'admin_personal',
  })
  expect(verified.verified).toBe(true)
  const signatureBase64 = signDeviceProof(keyPair.privateKeyPem, begun.proofChallenge)
  const completed = await admin.completeFirstAdminEnrollment({
    enrollmentId: begun.enrollmentId,
    challengeId: begun.challengeId,
    signatureBase64,
  })
  return {
    adminToken: completed.adminSession.sessionToken,
    capabilities: completed.capabilities,
  }
}

class PilotEchoAdapter extends LlmAdapter {
  readonly calls: string[] = []
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prompt = options.messages
      .flatMap(m => (m.role === 'user' ? m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])) : []))
      .join('\n')
    this.calls.push(prompt)
    const reply = `PILOT-REPLY: ${prompt.slice(-160)}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface SentFeishuMessage {
  readonly receiveId: string
  readonly receiveIdType: string
  readonly text: string
}

describe('cloud Feishu pilot participants, per-user grants, and live status', () => {
  it('verifies pilot users via 1:1 DM, isolates per-user group replies without implicit group grant, reports live ws/bot status, and enforces immediate revocation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-feishu-pilot-')))
    const cert = await generateCert(root)
    const stateDir = join(root, 'tenant-state')
    const ingressDir = join(root, 'ingress-state')
    const sessionsDir = join(root, 'sessions')
    const cwd = join(root, 'cwd')
    const wsDir = join(root, 'ws-pilot')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwd, { recursive: true }),
      mkdir(wsDir, { recursive: true }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(ingressDir, 0o700)
    await chmod(cwd, 0o700)
    await writeFile(join(wsDir, 'guidelines.md'), '# Pilot Guidelines\nAlways answer concisely.\n')

    const tenantSock = join(root, 'tenant-pilot.sock')
    const routeSock = join(root, 'ingress-route.sock')
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-pilot',
      organizationName: 'Pilot Eco NGO',
      hostActor: 'it:pilot-test',
      firstAdmin: {
        memberId: ADMIN_MEMBER_ID,
        displayName: 'Pilot Admin',
        sshPrincipal: ADMIN_SSH_PRINCIPAL,
        authorizedProjects: ['proj-pilot'],
      },
    })

    const sentMessages: SentFeishuMessage[] = []
    const dispatcher = new EventDispatcher({})

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-pilot-token', expire: 7200 }), { status: 200 })
      }
      if (url.includes('/bot/v3/info')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', bot: { open_id: BOT_OPEN_ID, app_name: 'Pilot Bot' } }), { status: 200 })
      }
      if (url.includes(`/im/v1/chats/${GROUP_CHAT_ID}/members`)) {
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: [
              { member_id_type: 'open_id', member_id: 'ou_alice' },
              { member_id_type: 'open_id', member_id: 'ou_bob' },
              { member_id_type: 'open_id', member_id: 'ou_charlie_ungranted' },
            ],
            has_more: false,
          },
        }), { status: 200 })
      }
      if (url.includes('/im/v1/chats/oc_dm_alice/members')) {
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { items: [{ member_id_type: 'open_id', member_id: 'ou_alice' }], has_more: false },
        }), { status: 200 })
      }
      if (url.includes('/im/v1/chats/oc_dm_bob/members')) {
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { items: [{ member_id_type: 'open_id', member_id: 'ou_bob' }], has_more: false },
        }), { status: 200 })
      }
      if (url.includes('/im/v1/chats/oc_dm_alice')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { chat_mode: 'p2p', tenant_key: FEISHU_TENANT_ID, user_count: '1' } }), { status: 200 })
      }
      if (url.includes('/im/v1/chats/oc_dm_bob')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { chat_mode: 'p2p', tenant_key: FEISHU_TENANT_ID, user_count: '1' } }), { status: 200 })
      }
      if (url.includes('/im/v1/chats/oc_dm_forged')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { chat_mode: 'group', tenant_key: FEISHU_TENANT_ID, user_count: '5' } }), { status: 200 })
      }
      if (url.includes('/im/v1/messages')) {
        const parsedUrl = new URL(url)
        const receiveIdType = parsedUrl.searchParams.get('receive_id_type') ?? ''
        const rawBody = typeof init?.body === 'string' ? init.body : ''
        const body = rawBody ? JSON.parse(rawBody) as { receive_id?: string; content?: string } : {}
        const content = body.content ? JSON.parse(body.content) as { text?: string } : {}
        sentMessages.push({
          receiveId: body.receive_id ?? '',
          receiveIdType,
          text: content.text ?? '',
        })
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_${sentMessages.length}` } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }), { status: 200 })
    }

    const ingressCtx = new Context()
    provideCmdline(ingressCtx, { args: [], exit: () => undefined, ready: { onReady: () => () => undefined } })
    await ingressCtx.plugin(Storage)
    await ingressPlugin.apply(ingressCtx, {
      ingressId: 'ing-pilot',
      stateDirectory: ingressDir,
      dispatchIntervalMs: 60_000,
      tenants: {
        'tenant-pilot': { socketPath: tenantSock, routeIpcSocketPath: routeSock, defaultOperatorId: 'op-pilot' },
      },
      operatorBindings: [],
      channel: {
        kind: 'feishu',
        appId: APP_ID,
        appSecret: 'pilot-secret-value-never-leaked',
        botOpenId: BOT_OPEN_ID,
      },
    }, {
      clientFactory: (tid, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'ing-pilot',
        targetTenantId: tid,
        workspaceId: cwd,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => ({
            start: () => Promise.resolve(),
            close: () => undefined,
            getConnectionStatus: () => ({ state: 'connected' }),
          }),
          createEventDispatcher: () => dispatcher,
        },
        fetchFn: fakeFetch,
      },
    })

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    rtCtx.tools.register(defineTool({
      name: 'read',
      description: 'Read a file',
      parameters: { file_path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
      execute: () => Promise.resolve('READ_OK'),
    }))
    const adapter = new PilotEchoAdapter()
    rtCtx.llm.registerAdapter(['deepseek-official'], adapter)
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-pilot',
      operatorIds: ['op-pilot'],
      stateDirectory: stateDir,
      cwd,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: registerPath,
        authorizedProjects: ['proj-pilot'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-pilot'],
        ingressRouteSocketPath: routeSock,
      },
    })

    cleanups.push(async () => {
      await ingressCtx.fiber.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const addr = rtCtx.get('imAdminTlsAddress')!
    const admin = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const store = rtCtx.get('imCloudDeployment')!
    const enrolled = await enrollAdmin(admin, store)

    // 1. Live inspect reports verified botOpenId and websocketState === 'connected'.
    const initialInspect = await admin.inspect(enrolled.adminToken)
    expect(initialInspect.feishuListener.verification).toBe('verified')
    expect(initialInspect.feishuListener.configuredAppId).toBe(APP_ID)
    expect(initialInspect.feishuListener.listenerState).toBe('active')
    expect(initialInspect.feishuListener.botOpenId).toBe(BOT_OPEN_ID)
    expect(initialInspect.feishuListener.websocketState).toBe('connected')

    // 2. Stage and activate an employee with empty readers list (only explicitly granted pilot users may access).
    const rel = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-pilot',
          name: '试点项目助理',
          responsibility: '处理试点成员在飞书群里发起的任务',
          instructions: '读取 guidelines.md 后简洁回复。',
          revision: 1,
          defaultModel: ROUTE,
          capabilities: { allowedTools: ['read'] },
        },
      },
      tenantId: 'tenant-pilot',
      projectCode: 'proj-pilot',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-pilot',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        approvers: [],
        readers: [],
      },
    })
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'pilot-s1', manifest: rel.manifest, files: rel.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'pilot-a1',
      revisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })

    const emitFeishuEvent = async (input: {
      eventId: string
      messageId: string
      chatId: string
      chatType: 'p2p' | 'group'
      senderOpenId: string
      text: string
      mentionsBot?: boolean
    }): Promise<unknown> => await dispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: input.eventId,
        event_type: 'im.message.receive_v1',
        create_time: String(Date.now()),
        tenant_key: FEISHU_TENANT_ID,
        app_id: APP_ID,
      },
      event: {
        sender: { sender_id: { open_id: input.senderOpenId }, sender_type: 'user', tenant_key: FEISHU_TENANT_ID },
        message: {
          message_id: input.messageId,
          chat_id: input.chatId,
          chat_type: input.chatType,
          message_type: 'text',
          content: JSON.stringify({ text: input.text }),
          ...(input.mentionsBot ? { mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'Pilot Bot' }] } : {}),
        },
      },
    })

    // 3. Guided participant DM verification for Pilot User A (Alice) and Pilot User B (Bob).
    const aliceBegin = await admin.beginParticipantVerification(enrolled.adminToken, {
      appId: APP_ID,
      projectCode: 'proj-pilot',
      label: 'Alice Pilot',
      ttlMs: 60_000,
    })
    expect(aliceBegin.code).toMatch(/^OCTOPUS-DM-/)

    // Posting the DM verification code in a GROUP chat MUST NOT capture.
    await expect(emitFeishuEvent({
      eventId: 'evt-p-grp-reject',
      messageId: 'om-p-grp-reject',
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      senderOpenId: 'ou_alice',
      text: `@_user_1 ${aliceBegin.code}`,
      mentionsBot: true,
    })).resolves.toMatchObject({ code: 0 })
    expect((await admin.getParticipantVerificationStatus(enrolled.adminToken, aliceBegin.challenge.challengeId)).challenge.status).toBe('pending')

    // Forged p2p chat failing privateDmVerifier MUST NOT capture and MUST be rejected.
    await expect(emitFeishuEvent({
      eventId: 'evt-p-forged-reject',
      messageId: 'om-p-forged-reject',
      chatId: 'oc_dm_forged',
      chatType: 'p2p',
      senderOpenId: 'ou_alice',
      text: aliceBegin.code,
    })).rejects.toThrow(/No active operator binding/i)
    expect((await admin.getParticipantVerificationStatus(enrolled.adminToken, aliceBegin.challenge.challengeId)).challenge.status).toBe('pending')

    // Real 1:1 DM from Alice captures cleanly and sends non-LLM ack.
    await emitFeishuEvent({
      eventId: 'evt-p-alice-dm',
      messageId: 'om-p-alice-dm',
      chatId: 'oc_dm_alice',
      chatType: 'p2p',
      senderOpenId: 'ou_alice',
      text: aliceBegin.code,
    })
    const aliceCaptured = await admin.getParticipantVerificationStatus(enrolled.adminToken, aliceBegin.challenge.challengeId)
    expect(aliceCaptured.challenge.status).toBe('captured')
    expect(aliceCaptured.challenge.capturedPerson?.value).toBe('ou_alice')
    expect(aliceCaptured.challenge.capturedChatId).toBe('oc_dm_alice')
    expect(adapter.calls.length).toBe(0)

    const aliceGrant = await admin.confirmParticipantGrant(enrolled.adminToken, {
      challengeId: aliceBegin.challenge.challengeId,
    })
    expect(aliceGrant.participant.status).toBe('active')
    expect(aliceGrant.participant.dmChatId).toBe('oc_dm_alice')

    // Repeat for Pilot User B (Bob).
    const bobBegin = await admin.beginParticipantVerification(enrolled.adminToken, {
      appId: APP_ID,
      projectCode: 'proj-pilot',
      label: 'Bob Pilot',
      ttlMs: 60_000,
    })
    await emitFeishuEvent({
      eventId: 'evt-p-bob-dm',
      messageId: 'om-p-bob-dm',
      chatId: 'oc_dm_bob',
      chatType: 'p2p',
      senderOpenId: 'ou_bob',
      text: bobBegin.code,
    })
    const bobGrant = await admin.confirmParticipantGrant(enrolled.adminToken, {
      challengeId: bobBegin.challenge.challengeId,
    })
    expect(bobGrant.participant.status).toBe('active')
    expect(bobGrant.participant.dmChatId).toBe('oc_dm_bob')

    // 4. Bind the pilot group using Alice's verified person identity and resolved botOpenId.
    const grpBegin = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: APP_ID,
      projectCode: 'proj-pilot',
      targetRevisionId: 'rev-1',
      authorizedSender: aliceGrant.participant.person,
      ttlMs: 60_000,
    })
    await emitFeishuEvent({
      eventId: 'evt-grp-bind-1',
      messageId: 'om-grp-bind-1',
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      senderOpenId: 'ou_alice',
      text: `@_user_1 ${grpBegin.code}`,
      mentionsBot: true,
    })
    const grpConfirmed = await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: grpBegin.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'dm_only',
      groupReadable: false,
      approvers: [],
    })
    expect(grpConfirmed.route.chatId).toBe(GROUP_CHAT_ID)
    await ingressCtx.imIngress.syncGroupAudience()

    // Clear verification acks before checking task deliveries.
    sentMessages.length = 0

    // 5. Same group, THREE users:
    //    - Alice (verified & granted) -> receives reply ONLY in oc_dm_alice
    //    - Bob (verified & granted) -> receives reply ONLY in oc_dm_bob
    //    - Charlie (in the same group, NOT granted) -> NO execution, NO DM/group delivery!
    await emitFeishuEvent({
      eventId: 'evt-task-alice',
      messageId: 'om-task-alice',
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      senderOpenId: 'ou_alice',
      text: '@_user_1 Alice asks for watershed report',
      mentionsBot: true,
    })
    await emitFeishuEvent({
      eventId: 'evt-task-bob',
      messageId: 'om-task-bob',
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      senderOpenId: 'ou_bob',
      text: '@_user_1 Bob asks for volunteer schedule',
      mentionsBot: true,
    })
    await emitFeishuEvent({
      eventId: 'evt-task-charlie',
      messageId: 'om-task-charlie',
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      senderOpenId: 'ou_charlie_ungranted',
      text: '@_user_1 Charlie tries without a grant',
      mentionsBot: true,
    })

    for (let i = 0; i < 80; i++) {
      await ingressCtx.imIngress.dispatchPending()
      if (sentMessages.some(m => m.receiveId === 'oc_dm_alice') && sentMessages.some(m => m.receiveId === 'oc_dm_bob')) break
      await delay(25)
    }

    const aliceDeliveries = sentMessages.filter(m => m.receiveId === 'oc_dm_alice')
    const bobDeliveries = sentMessages.filter(m => m.receiveId === 'oc_dm_bob')
    const groupDeliveries = sentMessages.filter(m => m.receiveId === GROUP_CHAT_ID)
    expect(aliceDeliveries.some(m => m.text.includes('Alice asks for watershed report'))).toBe(true)
    expect(aliceDeliveries.some(m => m.text.includes('Bob asks'))).toBe(false)
    expect(bobDeliveries.some(m => m.text.includes('Bob asks for volunteer schedule'))).toBe(true)
    expect(bobDeliveries.some(m => m.text.includes('Alice asks'))).toBe(false)
    expect(groupDeliveries).toHaveLength(0)
    expect(adapter.calls.some(c => c.includes('Charlie'))).toBe(false)
    expect(adapter.calls).toHaveLength(2)

    // 6. Revoke Bob's participant grant -> Bob immediately loses access in BOTH group and DM!
    const revoked = await admin.revokeParticipantGrant(enrolled.adminToken, {
      grantId: bobGrant.participant.grantId,
      reason: 'pilot_ended',
    })
    expect(revoked.participant.status).toBe('revoked')

    sentMessages.length = 0
    await emitFeishuEvent({
      eventId: 'evt-task-bob-after-revoke',
      messageId: 'om-task-bob-after-revoke',
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      senderOpenId: 'ou_bob',
      text: '@_user_1 Bob after revoke in group',
      mentionsBot: true,
    })
    await expect(emitFeishuEvent({
      eventId: 'evt-dm-bob-after-revoke',
      messageId: 'om-dm-bob-after-revoke',
      chatId: 'oc_dm_bob',
      chatType: 'p2p',
      senderOpenId: 'ou_bob',
      text: 'Bob after revoke in DM',
    })).rejects.toThrow(/No active operator binding/i)
    for (let i = 0; i < 10; i++) {
      await ingressCtx.imIngress.dispatchPending()
      await delay(25)
    }
    expect(adapter.calls).toHaveLength(2)
    expect(sentMessages.filter(m => m.receiveId === 'oc_dm_bob')).toHaveLength(0)

    const finalInspect = await admin.inspect(enrolled.adminToken)
    expect(finalInspect.participants?.find(p => p.grantId === aliceGrant.participant.grantId)?.status).toBe('active')
    expect(finalInspect.participants?.find(p => p.grantId === bobGrant.participant.grantId)?.status).toBe('revoked')
  }, 30_000)
})
