/**
 * Built-artifact composed-service probe executed inside the isolated Linux container.
 * Exercises real composed packages under `/opt/dsh/node_modules/.../lib/`:
 * 1. Real `im-gateway` + SQLite `IngressStorage` + `SessionDecisions` decoupling:
 *    persisted revoke vs stale active config, two users sharing a profile, and live `revokeBinding`.
 * 2. Real `AssistantRegistry` + `AssistantCatalog` + `JsonlSessionPersistence` + `SessionQuery`:
 *    same-profile multi-person `allowedSessionIds` ceiling isolation (assistant-registry session-query recall path).
 * 3. Real `InteractionIngress` + `IngressService`:
 *    same-delivery tool/summary collision negative control, legacy card compatibility, and exact callId reissue.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.env.DSH_TEST_ARTIFACT_ROOT || '/opt/dsh'
const mod = p => import(`${ROOT}/node_modules/${p}`)

const { Context } = await mod('@deepseek-ai/cordis/lib/index.js')
const Storage = (await mod('@deepseek-ai/dsh-storage/lib/index.js')).default
const StorageJson = await mod('@deepseek-ai/dsh-storage-json/lib/index.js')
const StorageDomainMod = await mod('@deepseek-ai/dsh-storage-domain/lib/index.js')
const { DomainFacility } = StorageDomainMod
const { SqliteStorageBackend } = await mod('@deepseek-ai/dsh-storage-sqlite/lib/index.js')
const SessionsPlugin = (await mod('@deepseek-ai/dsh-session/lib/index.js')).default
const JsonlPersistence = (await mod('@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')).default
const SqliteSessionQueryEngine = (await mod('@deepseek-ai/dsh-session-query-sqlite/lib/index.js')).default
const AssistantService = (await mod('@deepseek-ai/dsh-experimental-assistant-registry/lib/index.js')).default
const { ScopeAccessError } = await mod('@deepseek-ai/dsh-experimental-assistant-registry/lib/index.js')
const gatewayPlugin = await mod('@deepseek-ai/dsh-experimental-im-feishu/lib/gateway-plugin.js')
const imFeishu = await mod('@deepseek-ai/dsh-experimental-im-feishu/lib/index.js')
const cardChannelMod = await mod('@deepseek-ai/dsh-experimental-im-feishu/lib/card-channel.js')

const {
  IngressStorage,
  ingressDomainSpec,
  encodeOperatorBindingKey,
  encodeIngressDeliveryKey,
} = imFeishu
const { CardPublishRefusal } = cardChannelMod

const workRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-m2-composed-')))

async function seedBinding(dir, binding) {
  const ctx = new Context()
  const sqlite = new SqliteStorageBackend({ path: join(dir, 'ingress.sqlite'), journalMode: 'wal' })
  try {
    await ctx.plugin(Storage)
    const unreg = ctx.storage.backend.register('seed', sqlite)
    try {
      const facility = new DomainFacility(ctx, { backend: 'seed', routes: {} })
      const storage = new IngressStorage(await facility.open(ingressDomainSpec))
      await storage.putBinding(binding)
    } finally {
      unreg()
    }
  } finally {
    await sqlite.close()
    await ctx.fiber.dispose()
  }
}

function makeFakeFeishu(onSend) {
  let cardCb
  return {
    getCardCb: () => cardCb,
    feishu: {
      clientFactory: {
        createWSClient: () => ({
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' }),
        }),
        createEventDispatcher: () => {
          const handlers = {}
          return {
            register(map) { Object.assign(handlers, map); cardCb = handlers['card.action.trigger']; return this },
            invoke: async data => handlers['card.action.trigger']?.(data),
          }
        },
      },
      fetchFn: async (url, init) => {
        const href = typeof url === 'string' ? url : url.toString()
        if (href.includes('/auth/')) {
          return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), { status: 200 })
        }
        onSend(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_probe_${randomUUID().slice(0, 8)}` } }), { status: 200 })
      },
    },
  }
}

const dummyRuntime = {
  config: { tenantId: 'tenant-probe' },
  close: async () => {},
  handleSubmitDelivery: async () => { throw new Error('unused') },
  handleGetDelivery: async () => { throw new Error('unused') },
  handleCancelDelivery: async () => { throw new Error('unused') },
  handleAuthorizeResult: async () => { throw new Error('unused') },
  handleSyncGroupAudience: async () => { throw new Error('unused') },
  handleSettleResult: async () => { throw new Error('unused') },
  handlePublicationAction: async () => { throw new Error('unused') },
}

try {
  // 1. Verify session-decisions is decoupled from desktop-im in the installed package manifest
  const sdPkg = JSON.parse(readFileSync(`${ROOT}/node_modules/@deepseek-ai/dsh-experimental-session-decisions/package.json`, 'utf8'))
  assert.equal(Boolean(sdPkg.dependencies?.['@deepseek-ai/dsh-experimental-desktop-im']), false, 'session-decisions must not depend on desktop-im')

  // 2A. Composed gateway-plugin: persisted revoke vs stale active config MUST fail closed
  {
    const dir = join(workRoot, 'gw-revoked')
    await mkdir(dir, { mode: 0o700 })
    const key = encodeOperatorBindingKey('feishu', 'app-1', 'org-1', 'chat-1', 'ou_alice')
    await seedBinding(dir, {
      bindingKey: key, operatorId: 'op-alice', targetTenantId: 'tenant-probe',
      provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId: 'chat-1', senderId: 'ou_alice', senderFamily: 'open_id',
      authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: '2026-11-29T00:01:00.000Z',
    })
    const ctx = new Context()
    let sends = 0
    const mock = makeFakeFeishu(() => { sends += 1 })
    try {
      await ctx.plugin(Storage)
      ctx.provide('imRuntime', dummyRuntime)
      ctx.provide('appExit', () => {})
      ctx.provide('appReady', { onReady: () => () => {} })
      await gatewayPlugin.apply(ctx, {
        gatewayId: 'probe-revoked', ingressStateDirectory: dir, targetTenantId: 'tenant-probe',
        operatorBindings: [{
          bindingKey: key, operatorId: 'op-alice', targetTenantId: 'tenant-probe',
          provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId: 'chat-1', senderId: 'ou_alice', senderFamily: 'open_id',
          authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
        }],
        channel: { kind: 'feishu', appId: 'app-1', appSecret: 'sec' },
        cardChannelWorkspace: workRoot, dispatchIntervalMs: 500,
      }, { feishu: mock.feishu })

      let consumerHits = 0
      const unreg = ctx.get('cardChannel').registerCardConsumer('session-question', async () => { consumerHits += 1; return { success: true } })
      try {
        assert.equal(ctx.get('cardChannel').cardChannel(), undefined, 'Persisted revoke must survive stale active config')
        const cb = await mock.getCardCb()({
          header: { app_id: 'app-1', tenant_key: 'org-1' },
          event: {
            operator: { open_id: 'ou_alice' }, token: 't1',
            action: { tag: 'button', value: { kind: 'session-question', decisionId: randomUUID() } },
            context: { open_message_id: 'om_1', open_chat_id: 'chat-1' },
          },
        })
        assert.equal(consumerHits, 0, 'Revoked binding must refuse callback')
        assert.ok(String(cb?.toast?.content ?? '').includes('失效'))
        assert.equal(sends, 0)
      } finally {
        unreg()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  // 2B. Composed gateway-plugin: two active users sharing profile MUST fail closed (ambiguous recipient)
  {
    const dir = join(workRoot, 'gw-two-users')
    await mkdir(dir, { mode: 0o700 })
    const aliceKey = encodeOperatorBindingKey('feishu', 'app-2', 'org-2', 'chat-a', 'ou_alice')
    const bobKey = encodeOperatorBindingKey('feishu', 'app-2', 'org-2', 'chat-b', 'ou_bob')
    const ctx = new Context()
    let sends = 0
    const mock = makeFakeFeishu(() => { sends += 1 })
    try {
      await ctx.plugin(Storage)
      ctx.provide('imRuntime', dummyRuntime)
      ctx.provide('appExit', () => {})
      ctx.provide('appReady', { onReady: () => () => {} })
      await gatewayPlugin.apply(ctx, {
        gatewayId: 'probe-two-users', ingressStateDirectory: dir, targetTenantId: 'tenant-probe',
        operatorBindings: [
          {
            bindingKey: aliceKey, operatorId: 'op-a', targetTenantId: 'tenant-probe',
            provider: 'feishu', appId: 'app-2', tenantId: 'org-2', chatId: 'chat-a', senderId: 'ou_alice', senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
          },
          {
            bindingKey: bobKey, operatorId: 'op-b', targetTenantId: 'tenant-probe',
            provider: 'feishu', appId: 'app-2', tenantId: 'org-2', chatId: 'chat-b', senderId: 'ou_bob', senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
          },
        ],
        channel: { kind: 'feishu', appId: 'app-2', appSecret: 'sec' },
        cardChannelWorkspace: workRoot, dispatchIntervalMs: 500,
      }, { feishu: mock.feishu })

      let consumerHits = 0
      const unreg = ctx.get('cardChannel').registerCardConsumer('session-question', async () => { consumerHits += 1; return { success: true } })
      try {
        assert.equal(ctx.get('cardChannel').cardChannel(), undefined, 'Two active users without explicit recipient must fail closed')
        for (const [chat, uid] of [['chat-a', 'ou_alice'], ['chat-b', 'ou_bob']]) {
          await mock.getCardCb()({
            header: { app_id: 'app-2', tenant_key: 'org-2' },
            event: {
              operator: { open_id: uid }, token: `t-${uid}`,
              action: { tag: 'button', value: { kind: 'session-question', decisionId: randomUUID() } },
              context: { open_message_id: 'om_2', open_chat_id: chat },
            },
          })
        }
        assert.equal(consumerHits, 0)
        assert.equal(sends, 0)
      } finally {
        unreg()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  // 2C. Composed gateway-plugin: sole active user publishes, then live revokeBinding cuts off send & callback
  {
    const dir = join(workRoot, 'gw-live-revoke')
    await mkdir(dir, { mode: 0o700 })
    const aliceKey = encodeOperatorBindingKey('feishu', 'app-3', 'org-3', 'chat-a', 'ou_alice')
    const ctx = new Context()
    let sends = 0
    const mock = makeFakeFeishu(() => { sends += 1 })
    try {
      await ctx.plugin(Storage)
      ctx.provide('imRuntime', dummyRuntime)
      ctx.provide('appExit', () => {})
      ctx.provide('appReady', { onReady: () => () => {} })
      await gatewayPlugin.apply(ctx, {
        gatewayId: 'probe-live-revoke', ingressStateDirectory: dir, targetTenantId: 'tenant-probe',
        operatorBindings: [{
          bindingKey: aliceKey, operatorId: 'op-a', targetTenantId: 'tenant-probe',
          provider: 'feishu', appId: 'app-3', tenantId: 'org-3', chatId: 'chat-a', senderId: 'ou_alice', senderFamily: 'open_id',
          authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
        }],
        channel: { kind: 'feishu', appId: 'app-3', appSecret: 'sec' },
        cardChannelWorkspace: workRoot, dispatchIntervalMs: 500,
      }, { feishu: mock.feishu })

      let consumerHits = 0
      const unreg = ctx.get('cardChannel').registerCardConsumer('session-question', async () => { consumerHits += 1; return { success: true } })
      try {
        const ch = ctx.get('cardChannel').cardChannel()
        assert.ok(ch, 'Sole active durable binding should expose live CardChannel')
        await ch.publish({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'Q1' } } })
        assert.equal(sends, 1)

        await ctx.imGateway.ingress.revokeBinding(aliceKey)
        assert.equal(ctx.get('cardChannel').cardChannel(), undefined, 'Revoked binding must drop live CardChannel')
        await assert.rejects(() => ch.publish({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'Q2' } } }), CardPublishRefusal)
        assert.equal(sends, 1, 'Revoked binding must not send outbound HTTP')
        await mock.getCardCb()({
          header: { app_id: 'app-3', tenant_key: 'org-3' },
          event: {
            operator: { open_id: 'ou_alice' }, token: 't3',
            action: { tag: 'button', value: { kind: 'session-question', decisionId: randomUUID() } },
            context: { open_message_id: 'om_3', open_chat_id: 'chat-a' },
          },
        })
        assert.equal(consumerHits, 0, 'Revoked binding must refuse callback')
      } finally {
        unreg()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }

  // 3. Real composed AssistantService + AssistantCatalog + JsonlSessionPersistence + SqliteSessionQueryEngine
  //    (explicitly exercising the assistant-registry session-query recall path with two users sharing one profileId)
  {
    const arDir = join(workRoot, 'ar-composed')
    const storagesDir = join(arDir, 'storages')
    const sessionsDir = join(arDir, 'sessions')
    await mkdir(storagesDir, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })
    const ctx = new Context()
    try {
      await ctx.plugin(Storage)
      await ctx.plugin(StorageJson, { root: storagesDir })
      await ctx.plugin(StorageDomainMod, { backend: 'json' })
      await ctx.plugin(SessionsPlugin)
      await ctx.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(SqliteSessionQueryEngine, { path: join(arDir, 'session-query.sqlite') })
      const assistants = new AssistantService(ctx, {
        lockPath: join(storagesDir, 'assistants.lock'),
        autoOpen: false,
        enableMemoryInjection: false,
      })
      const catalog = await assistants.initCatalog({ lockPath: join(storagesDir, 'assistants.lock') })
      assert.ok(catalog, 'Real AssistantCatalog must open on StorageJson + StorageDomain')
      const sharedProfile = await assistants.createProfile({
        name: 'Shared M2 Resident Assistant',
        responsibility: 'Multi-person checklist assistant',
      })

      const sesAlice = `ses-alice-${randomUUID().slice(0, 8)}`
      const sesBob = `ses-bob-${randomUUID().slice(0, 8)}`
      await assistants.createConversation(sharedProfile.id, { rootSessionId: sesAlice, title: 'Alice private DM' })
      await assistants.createConversation(sharedProfile.id, { rootSessionId: sesBob, title: 'Bob private DM' })

      for (const [sid, msgId, text] of [
        [sesAlice, 'm-alice-1', 'Project deadline marker ALPHA-APRIL-30'],
        [sesBob, 'm-bob-1', 'Project deadline marker BETA-MAY-15'],
      ]) {
        const live = ctx.sessions.create(sid)
        const msgData = { id: msgId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
        const handle = await ctx.sessionPersistence.create(live.header)
        try {
          await handle.append([{
            type: 'user/message', seq: 0, time: Date.now(), surfaceOp: 'append',
            data: msgData,
          }])
        } finally {
          await handle.close()
        }
      }

      const aliceHits = await assistants.searchEventsScoped(
        { query: 'deadline' },
        { profileId: sharedProfile.id, allowedSessionIds: [sesAlice] },
      )
      assert.equal(aliceHits.length, 1, `Alice recall leaked extra sessions: ${JSON.stringify(aliceHits)}`)
      assert.equal(aliceHits[0].sessionId, sesAlice)

      const bobHits = await assistants.searchEventsScoped(
        { query: 'deadline' },
        { profileId: sharedProfile.id, allowedSessionIds: [sesBob] },
      )
      assert.equal(bobHits.length, 1)
      assert.equal(bobHits[0].sessionId, sesBob)

      const emptyHits = await assistants.searchEventsScoped(
        { query: 'deadline' },
        { profileId: sharedProfile.id, allowedSessionIds: [] },
      )
      assert.equal(emptyHits.length, 0, 'Empty allowedSessionIds must yield 0 recall hits')

      await assert.rejects(
        () => assistants.observeSessionScoped(sesBob, { profileId: sharedProfile.id, allowedSessionIds: [sesAlice] }),
        ScopeAccessError,
      )
    } finally {
      await ctx.fiber.dispose()
    }
  }

  // 4. Real composed `gateway-plugin` + `InteractionIngress` + `FeishuTransport` on installed artifact:
  //    same-delivery callId collision negative control, legacy card compatibility, and exact callId reissue
  {
    const dir = join(workRoot, 'interaction-collision')
    await mkdir(dir, { mode: 0o700 })
    const bindingKey = encodeOperatorBindingKey('feishu', 'app-i', 'org-i', 'chat-i', 'ou_i')
    const dk = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'app-i', tenantId: 'org-i', chatId: 'chat-i', senderId: 'ou_i',
      eventId: 'evt-collision', senderFamily: 'open_id', chatType: 'p2p',
    })
    const receiptRequestId = randomUUID()
    const legacyActionId = randomUUID()

    // Pre-seed ingress.sqlite with an active delivery + an already-published legacy card (lacking callId/sessionId/receiptRequestId)
    const { DatabaseSync } = await import('node:sqlite')
    const seedCtx = new Context()
    const seedSqlite = new SqliteStorageBackend({ path: join(dir, 'ingress.sqlite'), journalMode: 'wal' })
    try {
      await seedCtx.plugin(Storage)
      const unreg = seedCtx.storage.backend.register('seed-int', seedSqlite)
      try {
        const facility = new DomainFacility(seedCtx, { backend: 'seed-int', routes: {} })
        const storage = new IngressStorage(await facility.open(ingressDomainSpec))
        await storage.putBinding({
          bindingKey, operatorId: 'op-i', targetTenantId: 'tenant-i',
          provider: 'feishu', appId: 'app-i', tenantId: 'org-i', chatId: 'chat-i', senderId: 'ou_i', senderFamily: 'open_id',
          authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
        })
        await storage.recordDeliveryReceived({
          deliveryKey: dk, operatorId: 'op-i', targetTenantId: 'tenant-i', prompt: 'run writes',
        })
        await storage.updateDeliveryStatus(dk, 'in_flight', 'ses-collision')
      } finally {
        unreg()
      }
    } finally {
      await seedSqlite.close()
      await seedCtx.fiber.dispose()
    }

    const published = []
    let liveApprovals = []
    let acceptedActionId = null
    let grants = 0
    let onReadyCb = null

    const ctx = new Context()
    const mock = makeFakeFeishu((payload) => {
      if (payload.msg_type === 'interactive') {
        published.push(JSON.parse(payload.content))
      }
    })
    const fakeRuntime = {
      ...dummyRuntime,
      config: { tenantId: 'tenant-i' },
      handleGetDelivery: async () => ({
        id: randomUUID(),
        type: 'get_delivery_ack',
        deliveryKey: dk,
        reconciliation: { state: 'admitted', sessionId: 'ses-collision' },
      }),
    }
    const fakeHandler = {
      handleListInteractions: async () => ({
        id: randomUUID(), type: 'list_interactions_ack', deliveryKey: dk,
        approvals: liveApprovals, questions: [],
      }),
      handleAnswerInteraction: async (params) => {
        if (params.actionId === acceptedActionId) {
          grants += 1
          return { id: randomUUID(), type: 'answer_interaction_ack', accepted: true }
        }
        return { id: randomUUID(), type: 'answer_interaction_ack', accepted: false }
      },
    }

    try {
      await ctx.plugin(Storage)
      ctx.provide('imRuntimeHandler', fakeHandler)
      ctx.provide('imRuntime', fakeRuntime)
      ctx.provide('appExit', () => {})
      ctx.provide('appReady', { onReady: (cb) => { onReadyCb = cb; return () => {} } })

      await gatewayPlugin.apply(ctx, {
        gatewayId: 'probe-collision', ingressStateDirectory: dir, targetTenantId: 'tenant-i',
        operatorBindings: [{
          bindingKey, operatorId: 'op-i', targetTenantId: 'tenant-i',
          provider: 'feishu', appId: 'app-i', tenantId: 'org-i', chatId: 'chat-i', senderId: 'ou_i', senderFamily: 'open_id',
          authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
        }],
        channel: { kind: 'feishu', appId: 'app-i', appSecret: 'sec' },
        interactions: { maxRecords: 40, maxPendingCallbacks: 8, maxCardBytes: 16384, locale: 'zh' },
        dispatchIntervalMs: 60,
      }, { feishu: mock.feishu })

      // Start the real dispatch/interaction poll loop with a volatile absolute-path canary in the summary
      const volatileCanary = `canary-host-${randomUUID().slice(0, 8)}`
      const action1 = randomUUID()
      liveApprovals = [{
        actionId: action1, deliveryKey: dk, toolName: 'write',
        summary: `Write /tmp/${volatileCanary}/publish/drafts/task-volatile/draft.md`,
        expiresAt: Date.now() + 60000, canAllow: true,
        callId: 'call-A', sessionId: 'ses-collision', receiptRequestId,
      }]
      onReadyCb?.()

      const waitCards = async (n) => {
        for (let i = 0; i < 60 && published.length < n; i += 1) {
          await new Promise(r => setTimeout(r, 40))
        }
        assert.equal(published.length, n, `Expected ${n} published cards, got ${published.length}`)
      }
      await waitCards(1)
      const pub0Json = JSON.stringify(published[0])
      assert.ok(pub0Json.includes('Write draft.md'), `Active card must preserve useful filename: ${pub0Json}`)
      assert.ok(!pub0Json.includes(volatileCanary) && !pub0Json.includes('/tmp/') && !pub0Json.includes('task-volatile'),
        `Active card leaked host path canary: ${pub0Json}`)
      assert.ok(!pub0Json.includes('call-A'), 'Feishu card must not expose callId')
      assert.ok(!pub0Json.includes(receiptRequestId), 'Feishu card must not expose receiptRequestId')

      // Read published messageId for action1 from ingress.sqlite
      const readCardMsgId = (aid) => {
        const db = new DatabaseSync(join(dir, 'ingress.sqlite'), { readOnly: true })
        try {
          const row = db.prepare('SELECT value FROM u_im_published_interactions_cards WHERE key = ?').get(aid)
          return row ? JSON.parse(row.value).messageId : null
        } finally {
          db.close()
        }
      }
      const msg1 = readCardMsgId(action1)
      assert.ok(msg1, 'action1 messageId must be persisted')

      // Pause liveApprovals auto-poll collision by putting call-B right before tapping stale action1:
      // NOTE: clear liveApprovals briefly only for poll, OR set actionCollision with a fresh actionId while testing handleCardAction directly.
      // Actually we want call-B live when action1 is tapped! Set liveApprovals = [call-B] and immediately tap stale action1:
      const actionCollision = randomUUID()
      liveApprovals = [{
        actionId: actionCollision, deliveryKey: dk, toolName: 'write', summary: 'Write draft.md',
        expiresAt: Date.now() + 60000, canAllow: true,
        callId: 'call-B', sessionId: 'ses-collision', receiptRequestId,
      }]
      const colResp = await mock.getCardCb()({
        header: { app_id: 'app-i', tenant_key: 'org-i' },
        event: {
          operator: { open_id: 'ou_i' }, token: 'tok-col',
          action: { tag: 'button', value: { actionId: action1, kind: 'approval', decision: 'allow' } },
          context: { open_message_id: msg1, open_chat_id: 'chat-i' },
        },
      })
      assert.ok(String(colResp?.toast?.content ?? '').includes('失效') && !String(colResp?.toast?.content ?? '').includes('重新发送'),
        `Collision across distinct callId must fail closed as expired (not reissued): ${JSON.stringify(colResp)}`)
      const colCardJson = JSON.stringify(colResp?.card ?? {})
      assert.ok(!colCardJson.includes('"tag":"button"'))
      assert.ok(colCardJson.includes('Write draft.md') && !colCardJson.includes(volatileCanary) && !colCardJson.includes('/tmp/'),
        `Settled collision card leaked host path canary: ${colCardJson}`)
      assert.equal(grants, 0)

      // Exact positive control: publish exactOld (call-exact), then replace with exactFresh (same call-exact)
      const exactOld = randomUUID()
      liveApprovals = [{
        actionId: exactOld, deliveryKey: dk, toolName: 'write', summary: 'Write draft.md',
        expiresAt: Date.now() + 60000, canAllow: true,
        callId: 'call-exact', sessionId: 'ses-collision', receiptRequestId,
      }]
      let msgExactOld = null
      for (let i = 0; i < 60 && !msgExactOld; i += 1) {
        msgExactOld = readCardMsgId(exactOld)
        if (!msgExactOld) await new Promise(r => setTimeout(r, 40))
      }
      assert.ok(msgExactOld, 'exactOld must be published by real gateway poll')

      const exactFresh = randomUUID()
      acceptedActionId = exactFresh
      liveApprovals = [{
        actionId: exactFresh, deliveryKey: dk, toolName: 'write', summary: 'Write draft.md',
        expiresAt: Date.now() + 60000, canAllow: true,
        callId: 'call-exact', sessionId: 'ses-collision', receiptRequestId,
      }]
      const reissueResp = await mock.getCardCb()({
        header: { app_id: 'app-i', tenant_key: 'org-i' },
        event: {
          operator: { open_id: 'ou_i' }, token: 'tok-reissue',
          action: { tag: 'button', value: { actionId: exactOld, kind: 'approval', decision: 'allow' } },
          context: { open_message_id: msgExactOld, open_chat_id: 'chat-i' },
        },
      })
      assert.ok(String(reissueResp?.toast?.content ?? '').includes('重新发送'),
        `Exact same-callId stale tap should reissue: ${JSON.stringify(reissueResp)}`)
      assert.ok(!JSON.stringify(reissueResp?.card ?? {}).includes('"tag":"button"'))
      assert.equal(grants, 0, 'Stale tap must never auto-execute')

      const msgExactFresh = readCardMsgId(exactFresh)
      assert.ok(msgExactFresh, 'Reissued exactFresh card must be persisted')
      const freshResp = await mock.getCardCb()({
        header: { app_id: 'app-i', tenant_key: 'org-i' },
        event: {
          operator: { open_id: 'ou_i' }, token: 'tok-fresh',
          action: { tag: 'button', value: { actionId: exactFresh, kind: 'approval', decision: 'allow' } },
          context: { open_message_id: msgExactFresh, open_chat_id: 'chat-i' },
        },
      })
      assert.ok(String(freshResp?.toast?.content ?? '').includes('已批准'))
      assert.equal(grants, 1)
    } finally {
      await ctx.fiber.dispose()
    }

    // Legacy compatibility negative control: pre-seed an already-published card lacking callId/sessionId/receiptRequestId
    // directly in u_im_published_interactions_cards, boot gateway, and verify stale tap fails closed as expired!
    {
      const legacyDir = join(workRoot, 'interaction-legacy')
      await mkdir(legacyDir, { mode: 0o700 })
      const seed2Ctx = new Context()
      const seed2Sqlite = new SqliteStorageBackend({ path: join(legacyDir, 'ingress.sqlite'), journalMode: 'wal' })
      try {
        await seed2Ctx.plugin(Storage)
        const unreg = seed2Ctx.storage.backend.register('seed-leg', seed2Sqlite)
        try {
          const facility = new DomainFacility(seed2Ctx, { backend: 'seed-leg', routes: {} })
          const storage = new IngressStorage(await facility.open(ingressDomainSpec))
          await storage.putBinding({
            bindingKey, operatorId: 'op-i', targetTenantId: 'tenant-i',
            provider: 'feishu', appId: 'app-i', tenantId: 'org-i', chatId: 'chat-i', senderId: 'ou_i', senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
          })
          await storage.recordDeliveryReceived({
            deliveryKey: dk, operatorId: 'op-i', targetTenantId: 'tenant-i', prompt: 'legacy write',
          })
          await storage.updateDeliveryStatus(dk, 'in_flight', 'ses-collision')
        } finally {
          unreg()
        }
      } finally {
        await seed2Sqlite.close()
        await seed2Ctx.fiber.dispose()
      }

      // Legacy compatibility negative control: pre-seed an already-published pre-fix card lacking callId/sessionId/receiptRequestId
      // AND storing a raw absolute host path; verify stale tap fails closed as expired AND settled card strips host path!
      const legacyCanaryPath = `/var/lib/dsh-im-single/publish/drafts/task-legacy-${randomUUID().slice(0, 8)}/m2-legacy-draft.md`
      const db = new DatabaseSync(join(legacyDir, 'ingress.sqlite'))
      try {
        db.exec('CREATE TABLE IF NOT EXISTS u_im_published_interactions_cards (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
        db.prepare('INSERT INTO u_im_published_interactions_cards (key, value) VALUES (?, ?)').run(
          legacyActionId,
          JSON.stringify({
            actionId: legacyActionId,
            deliveryKey: dk,
            operatorId: 'op-i',
            targetTenantId: 'tenant-i',
            card: {
              kind: 'approval',
              actionId: legacyActionId,
              deliveryKey: dk,
              toolName: 'write',
              summary: `Write ${legacyCanaryPath}`,
              expiresAt: Date.now() + 60000,
              canAllow: true,
            },
            expiresAt: Date.now() + 60000,
            publication: 'sent',
            messageId: 'om_legacy_installed',
            decision: 'pending',
          }),
        )
      } finally {
        db.close()
      }

      const legacyCtx = new Context()
      const legacyMock = makeFakeFeishu(() => {})
      let legacySends = 0
      const legacyFeishu = {
        ...legacyMock.feishu,
        fetchFn: async (url) => {
          const href = typeof url === 'string' ? url : url.toString()
          if (href.includes('/auth/')) {
            return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), { status: 200 })
          }
          legacySends += 1
          return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: 'om_should_not_reissue' } }), { status: 200 })
        },
      }
      liveApprovals = [{
        actionId: randomUUID(), deliveryKey: dk, toolName: 'write', summary: 'Write draft.md',
        expiresAt: Date.now() + 60000, canAllow: true,
        callId: 'call-after-legacy', sessionId: 'ses-collision', receiptRequestId,
      }]
      try {
        await legacyCtx.plugin(Storage)
        legacyCtx.provide('imRuntimeHandler', fakeHandler)
        legacyCtx.provide('imRuntime', fakeRuntime)
        legacyCtx.provide('appExit', () => {})
        legacyCtx.provide('appReady', { onReady: () => () => {} })
        await gatewayPlugin.apply(legacyCtx, {
          gatewayId: 'probe-legacy', ingressStateDirectory: legacyDir, targetTenantId: 'tenant-i',
          operatorBindings: [{
            bindingKey, operatorId: 'op-i', targetTenantId: 'tenant-i',
            provider: 'feishu', appId: 'app-i', tenantId: 'org-i', chatId: 'chat-i', senderId: 'ou_i', senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z', revokedAt: null,
          }],
          channel: { kind: 'feishu', appId: 'app-i', appSecret: 'sec' },
          interactions: { maxRecords: 40, maxPendingCallbacks: 8, maxCardBytes: 16384, locale: 'zh' },
          dispatchIntervalMs: 500,
        }, { feishu: legacyFeishu })

        const legacyResp = await legacyMock.getCardCb()({
          header: { app_id: 'app-i', tenant_key: 'org-i' },
          event: {
            operator: { open_id: 'ou_i' }, token: 'tok-legacy',
            action: { tag: 'button', value: { actionId: legacyActionId, kind: 'approval', decision: 'allow' } },
            context: { open_message_id: 'om_legacy_installed', open_chat_id: 'chat-i' },
          },
        })
        assert.ok(String(legacyResp?.toast?.content ?? '').includes('失效') && !String(legacyResp?.toast?.content ?? '').includes('重新发送'),
          `Legacy card must fail closed as expired without speculative reissue: ${JSON.stringify(legacyResp)}`)
        const legacySettledJson = JSON.stringify(legacyResp?.card ?? {})
        assert.ok(legacySettledJson.includes('Write m2-legacy-draft.md')
          && !legacySettledJson.includes('/var/lib/dsh-im-single')
          && !legacySettledJson.includes('task-legacy-'),
        `Legacy settled card leaked host path: ${legacySettledJson}`)
        assert.equal(legacySends, 0, 'Legacy card tap must trigger 0 speculative reissues')
      } finally {
        await legacyCtx.fiber.dispose()
      }
    }
  }

  console.log(JSON.stringify({
    composedCheck: 'passed',
    sessionDecisionsDecoupledFromDesktopIm: true,
    headlessCardChannelGuards: ['persisted-revoke-vs-stale-config', 'two-users-sharing-profile', 'live-revoke-cutoff'],
    recallPathExercised: 'assistant-registry ScopedSessionQueryAdapter -> real AssistantCatalog + JsonlSessionPersistence + SessionQueryEngine',
    approvalIdentityGuards: ['same-delivery-callId-collision-refused', 'legacy-card-refused-reissue', 'exact-callId-reissue-and-single-grant'],
  }))
} finally {
  await rm(workRoot, { recursive: true, force: true })
}
