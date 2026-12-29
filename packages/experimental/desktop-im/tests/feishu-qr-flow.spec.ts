import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { Remote, TypertRemoteService, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import type { IncomingImMessage } from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { ImConnectionController, type ImControllerOwner } from '../src/controller.ts'
import {
  buildFeishuQrAddons,
  createDefaultFeishuQrProbe,
  evaluateFeishuGrantedScopes,
  readFeishuPending,
  removeFeishuPending,
  validateStoredConfig,
  writeFeishuPending,
  type FeishuPendingRecord,
  type FeishuQrProbeFn,
} from '../src/feishu-qr.ts'
import {
  FEISHU_B1_REQUIRED_TENANT_SCOPES,
  FEISHU_QR_REQUESTED_TENANT_SCOPES,
  normalizePersistedConnectionConfig,
  type ConnectionConfig,
  type FeishuDomain,
  type ImSnapshot,
} from '../src/schema.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function qrFixture(options: {
  readonly probeFeishuQr?: FeishuQrProbeFn
  readonly startImpl?: () => Promise<void>
  readonly closeImpl?: () => Promise<void>
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'desktop-im-feishu-qr-'))
  const recordSecrets = new Map<string, string>()
  const createdDomains: Array<FeishuDomain | undefined> = []
  const pairingDomains: Array<FeishuDomain | undefined> = []
  let pairingHandler: ((event: IncomingImMessage) => void) | undefined
  let verifiedInbound = false
  let nowMs = Date.parse('2026-12-28T10:00:00.000Z')

  const start = vi.fn(options.startImpl ?? (async () => {}))
  const close = vi.fn(options.closeImpl ?? (async () => {}))
  const pairingStart = vi.fn(async () => {})
  const pairingClose = vi.fn(async () => {})

  const owner: ImControllerOwner = {
    hasSecret: async (_channel, ref) => (ref === null ? false : recordSecrets.has(ref)),
    getSecret: async (_channel, ref) => (ref === null ? undefined : recordSecrets.get(ref)),
    setSecret: async (_channel, value, ref) => {
      if (ref !== null) recordSecrets.set(ref, value)
    },
    deleteSecret: async (_channel, ref) => { recordSecrets.delete(ref) },
    validate: async value => value,
    create: vi.fn(async (_channel: 'feishu' | 'dingtalk', cfg: ConnectionConfig) => {
      createdDomains.push(cfg.domain)
      return {
        start,
        close,
        isConnected: () => true,
        hasVerifiedInbound: () => verifiedInbound,
        hasDeliveryFailure: () => false,
      }
    }),
    createPairing: vi.fn(async (
      _channel: 'feishu' | 'dingtalk',
      _appId: string,
      _secret: string,
      onMessage: (event: IncomingImMessage) => void,
      domain?: FeishuDomain,
    ) => {
      pairingDomains.push(domain)
      pairingHandler = onMessage
      return {
        start: pairingStart,
        close: pairingClose,
        isConnected: () => true,
        hasDeliveryFailure: () => false,
      }
    }),
    probeFeishuQr: options.probeFeishuQr,
  }

  const controller = new ImConnectionController('feishu', directory, owner, { now: () => nowMs })
  return {
    directory,
    owner,
    controller,
    recordSecrets,
    createdDomains,
    pairingDomains,
    start,
    close,
    pairingStart,
    pairingClose,
    setVerifiedInbound: (value: boolean) => { verifiedInbound = value },
    advanceClock: (ms: number) => { nowMs += ms },
    emitDm: (event: IncomingImMessage) => { pairingHandler?.(event) },
    readRawFeishuJson: async () => JSON.parse(await readFile(join(directory, 'feishu.json'), 'utf8')) as Record<string, unknown>,
    dispose: async () => {
      await controller.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

describe('Feishu QR helpers, Orca 12-scope alignment, and crash-safe 5-step promotion', () => {
  it('builds exact Orca-aligned 12 tenant scopes with preset: false and separates core vs optional scopes', () => {
    const addons = buildFeishuQrAddons()
    expect(addons).toEqual({
      preset: false,
      scopes: { tenant: [...FEISHU_QR_REQUESTED_TENANT_SCOPES] },
      events: { items: { tenant: ['im.message.receive_v1'] } },
      callbacks: { items: ['card.action.trigger'] },
    })
    expect(FEISHU_QR_REQUESTED_TENANT_SCOPES).toHaveLength(12)
    expect(FEISHU_B1_REQUIRED_TENANT_SCOPES).toHaveLength(4)

    const partial = evaluateFeishuGrantedScopes([
      'im:message:send_as_bot',
      'im:message:update',
      'im:message.p2p_msg:readonly',
      'im:resource',
    ])
    expect(partial.missingRequired).toEqual([])
    expect(partial.ungrantedRequested).toHaveLength(8)
    expect(partial.ungrantedRequested).toContain('im:message.group_msg')

    const missingCore = evaluateFeishuGrantedScopes(['im:message:update'])
    expect(missingCore.missingRequired).toEqual([
      'im:message:send_as_bot',
      'im:message.p2p_msg:readonly',
      'im:resource',
    ])
  })

  it('omits domain for Feishu configs and writes domain: lark only for Lark configs', () => {
    const base: ConnectionConfig = {
      appId: 'cli_1', tenantId: 't_1', chatId: 'oc_1', senderId: 'ou_1',
      cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
    }
    expect(normalizePersistedConnectionConfig({ ...base, domain: 'feishu' })).toEqual(base)
    expect('domain' in normalizePersistedConnectionConfig({ ...base, domain: 'feishu' })).toBe(false)
    expect(normalizePersistedConnectionConfig({ ...base, domain: 'lark' })).toEqual({ ...base, domain: 'lark' })
    expect(validateStoredConfig(base)).toEqual(base)
  })

  it('runs default probe against Lark HTTPS origin and handles read/write/remove pending file errors', async () => {
    const seenUrls: string[] = []
    const probe = createDefaultFeishuQrProbe(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      seenUrls.push(url)
      if (url.endsWith('/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 })
      }
      if (url.endsWith('/open-apis/bot/v3/info')) {
        return jsonResponse({ code: 0, bot: { app_name: 'Lark Assistant' } })
      }
      if (url.endsWith('/open-apis/application/v6/scopes')) {
        return jsonResponse({
          code: 0,
          data: { scopes: FEISHU_QR_REQUESTED_TENANT_SCOPES.map(s => ({ scope_name: s, grant_status: 1 })) },
        })
      }
      return jsonResponse({
        code: 0,
        msg: 'ok',
        data: { message_id: 'om_1', chat_id: 'oc_lark', sender: { tenant_key: 'tenant_lark' } },
      })
    })
    const res = await probe({
      appId: 'cli_lark',
      appSecret: 'sec_lark',
      domain: 'lark',
      ownerOpenId: 'ou_owner',
      existingChatId: null,
      existingTenantId: null,
      welcomeUuid: 'qr-u1',
    })
    expect(res).toEqual({
      botName: 'Lark Assistant',
      missingScopes: [],
      ungrantedRequestedScopes: [],
      chatId: 'oc_lark',
      tenantId: 'tenant_lark',
    })
    expect(seenUrls.every(u => u.startsWith('https://open.larksuite.com/'))).toBe(true)

    // Probe skipping welcome when existing chatId & tenantId are present, and omitting appName + default fetchFn branch
    let skippedWelcomeFetchCalls = 0
    const probeSkip = createDefaultFeishuQrProbe(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 })
      }
      if (url.endsWith('/open-apis/bot/v3/info')) {
        return jsonResponse({ code: 0 })
      }
      if (url.endsWith('/open-apis/application/v6/scopes')) {
        return jsonResponse({
          code: 0,
          data: { scopes: FEISHU_QR_REQUESTED_TENANT_SCOPES.map(s => ({ scope_name: s, grant_status: 1 })) },
        })
      }
      skippedWelcomeFetchCalls += 1
      return jsonResponse({ code: 0, data: { message_id: 'om_none' } })
    })
    const skipRes = await probeSkip({
      appId: 'cli_lark',
      appSecret: 'sec_lark',
      domain: 'feishu',
      ownerOpenId: 'ou_owner',
      existingChatId: 'oc_existing',
      existingTenantId: 't_existing',
      welcomeUuid: 'qr-u2',
    })
    expect(skipRes.botName).toBeNull()
    expect(skipRes.chatId).toBe('oc_existing')
    expect(skipRes.tenantId).toBe('t_existing')
    expect(skippedWelcomeFetchCalls).toBe(0)

    // Probe where welcome returns neither chat_id nor tenant_key
    const probeNoIds = createDefaultFeishuQrProbe(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 })
      }
      if (url.endsWith('/open-apis/bot/v3/info')) {
        return jsonResponse({ code: 0 })
      }
      if (url.endsWith('/open-apis/application/v6/scopes')) {
        return jsonResponse({
          code: 0,
          data: { scopes: FEISHU_QR_REQUESTED_TENANT_SCOPES.map(s => ({ scope_name: s, grant_status: 1 })) },
        })
      }
      return jsonResponse({ code: 0, msg: 'ok', data: { message_id: 'om_plain' } })
    })
    const noIdsRes = await probeNoIds({
      appId: 'cli_lark',
      appSecret: 'sec_lark',
      domain: 'feishu',
      ownerOpenId: 'ou_owner',
      existingChatId: null,
      existingTenantId: null,
      welcomeUuid: 'qr-u3',
    })
    expect(noIdsRes.chatId).toBeNull()
    expect(noIdsRes.tenantId).toBeNull()

    // Default fetchFn constructor path (omitted fetchFn -> falls back to global fetch)
    const stubFetch = vi.fn(async () => jsonResponse({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }))
    vi.stubGlobal('fetch', stubFetch)
    try {
      const defaultProbe = createDefaultFeishuQrProbe()
      await expect(defaultProbe({
        appId: 'cli_default',
        appSecret: 'sec_default',
        domain: 'feishu',
        ownerOpenId: null,
        existingChatId: null,
        existingTenantId: null,
        welcomeUuid: 'qr-u4',
      })).resolves.toMatchObject({ botName: null, chatId: null, tenantId: null })
      expect(stubFetch).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }

    const dir = await mkdtemp(join(tmpdir(), 'feishu-pending-io-'))
    try {
      expect(await readFeishuPending(dir)).toBeNull()
      await removeFeishuPending(dir)
      await writeFile(join(dir, 'feishu-pending.json'), 'not-json', 'utf8')
      await expect(readFeishuPending(dir)).rejects.toThrow()
      // Non-ENOENT errors (EISDIR / EPERM on directory) are rethrown by readFeishuPending & removeFeishuPending.
      await removeFeishuPending(dir)
      await mkdir(join(dir, 'feishu-pending.json'))
      await expect(readFeishuPending(dir)).rejects.toThrow()
      await expect(removeFeishuPending(dir)).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('promotes a Feishu scan directly (omitting domain on disk), keeps polling lock-free, and tracks inboundVerified', async () => {
    const f = await qrFixture({
      probeFeishuQr: async () => ({
        botName: 'Octopus Feishu Bot',
        missingScopes: [],
        ungrantedRequestedScopes: ['im:message.group_msg'],
        chatId: 'oc_new',
        tenantId: 'tenant_new',
      }),
    })
    try {
      const prepared = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })
      f.controller.updateFeishuQrPrompt(prepared.attemptId, {
        qrUrl: 'https://open.feishu.cn/page/launcher?user_code=TEST',
        expireInSeconds: 600,
      })

      // Lock-free: list & save/disable work while QR poll is active without blocking!
      const pollingSnap = await f.controller.snapshot()
      expect(pollingSnap.feishuQr?.status).toBe('polling')
      expect(pollingSnap.feishuQr?.qrUrl).toBe('https://open.feishu.cn/page/launcher?user_code=TEST')

      const promoted = await f.controller.commitFeishuQrRegistration(prepared.attemptId, {
        client_id: 'cli_new_feishu',
        client_secret: 'sec_new_feishu',
        user_info: { open_id: 'ou_owner', tenant_brand: 'feishu' },
      })
      expect(promoted.enabled).toBe(true)
      expect(promoted.phase).toBe('connected')
      expect(promoted.inboundVerified).toBeUndefined()
      expect(promoted.feishuQr).toBeUndefined()
      expect(promoted.config?.appId).toBe('cli_new_feishu')

      // Backward-compatible feishu.json omits domain for Feishu!
      const raw = await f.readRawFeishuJson()
      expect(raw['enabled']).toBe(true)
      expect('domain' in (raw['config'] as Record<string, unknown>)).toBe(false)
      expect(await readFeishuPending(f.directory)).toBeNull()

      // Flip inboundVerified when owner DM arrives
      f.setVerifiedInbound(true)
      const verifiedSnap = await f.controller.snapshot()
      expect(verifiedSnap.inboundVerified).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('persists domain: lark for Lark scans and passes lark into transport creation', async () => {
    const f = await qrFixture({
      probeFeishuQr: async (input) => {
        expect(input.domain).toBe('lark')
        return {
          botName: 'Octopus Lark Bot',
          missingScopes: [],
          ungrantedRequestedScopes: [],
          chatId: 'oc_lark',
          tenantId: 'tenant_lark',
        }
      },
    })
    try {
      const prepared = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })
      f.controller.updateFeishuQrPrompt(prepared.attemptId, { domain: 'lark' })
      const promoted = await f.controller.commitFeishuQrRegistration(prepared.attemptId, {
        client_id: 'cli_lark_1',
        client_secret: 'sec_lark_1',
        user_info: { open_id: 'ou_lark_owner', tenant_brand: 'lark' },
      })
      expect(promoted.config?.domain).toBe('lark')
      expect(f.createdDomains).toEqual(['lark'])
      const raw = await f.readRawFeishuJson()
      expect((raw['config'] as Record<string, unknown>)['domain']).toBe('lark')
    } finally {
      await f.dispose()
    }
  })

  it('falls back to owner-filtered p2p WS listener when welcome omits chat_id/tenant_key, rejecting groups and non-owners', async () => {
    let capturedAttemptId = ''
    const f = await qrFixture({
      probeFeishuQr: async input => ({
        botName: 'Fallback Bot',
        missingScopes: [],
        ungrantedRequestedScopes: [],
        chatId: input.existingChatId,
        tenantId: input.existingTenantId,
      }),
    })
    try {
      const prepared = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })
      const awaiting = await f.controller.commitFeishuQrRegistration(prepared.attemptId, {
        client_id: 'cli_fb',
        client_secret: 'sec_fb',
        user_info: { open_id: 'ou_owner', tenant_brand: 'feishu' },
      }, {
        onAwaitingFirstDmCaptured: (id) => { capturedAttemptId = id },
      })
      expect(awaiting.feishuQr?.status).toBe('awaiting_first_dm')
      expect(awaiting.feishuQr?.pairingCode).toBeNull()

      // Group message and non-owner p2p message must be ignored.
      f.emitDm({
        provider: 'feishu', appId: 'cli_fb', tenantId: 't_fb', chatId: 'oc_grp',
        senderId: 'ou_owner', chatType: 'group', eventId: 'e1', messageId: 'm1',
        text: 'hi', createTime: Date.now(),
      })
      f.emitDm({
        provider: 'feishu', appId: 'cli_fb', tenantId: 't_fb', chatId: 'oc_stranger',
        senderId: 'ou_stranger', chatType: 'p2p', eventId: 'e2', messageId: 'm2',
        text: 'hi', createTime: Date.now(),
      })
      expect(capturedAttemptId).toBe('')

      // Matching owner p2p DM resolves chatId + tenantId and completes promotion!
      f.emitDm({
        provider: 'feishu', appId: 'cli_fb', tenantId: 't_fb', chatId: 'oc_owner_dm',
        senderId: 'ou_owner', senderIds: { open_id: 'ou_owner' }, chatType: 'p2p',
        eventId: 'e3', messageId: 'm3', text: 'hello', createTime: Date.now(),
      })
      expect(capturedAttemptId).toBe(prepared.attemptId)
      const done = await f.controller.completeFeishuPendingFirstDm(prepared.attemptId)
      expect(done.enabled).toBe(true)
      expect(done.config?.chatId).toBe('oc_owner_dm')
      expect(done.config?.tenantId).toBe('t_fb')
    } finally {
      await f.dispose()
    }
  })

  it('handles missing core scopes, blocks second new-app scan, enforces repair appId match, and rotates secret', async () => {
    let scopesGranted = false
    const f = await qrFixture({
      probeFeishuQr: async () => ({
        botName: 'Scoped Bot',
        missingScopes: scopesGranted ? [] : ['im:message:send_as_bot'],
        ungrantedRequestedScopes: scopesGranted ? [] : ['im:message:send_as_bot'],
        chatId: scopesGranted ? 'oc_repaired' : null,
        tenantId: scopesGranted ? 't_repaired' : null,
      }),
    })
    try {
      const p1 = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      const missingSnap = await f.controller.commitFeishuQrRegistration(p1.attemptId, {
        client_id: 'cli_scoped', client_secret: 'sec_v1', user_info: { open_id: 'ou_1' },
      })
      expect(missingSnap.feishuQr?.status).toBe('scope_missing')
      expect(missingSnap.feishuQr?.missingScopes).toEqual(['im:message:send_as_bot'])

      // Second new-app scan must be blocked while pending app exists.
      await expect(f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })).rejects.toThrow(/pending Feishu app/i)

      // Repair scan with mismatched appId must be rejected without clobbering pending app.
      const repairBad = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat', repairPendingApp: true,
      })
      expect(repairBad.repairAppId).toBe('cli_scoped')
      const badSnap = await f.controller.commitFeishuQrRegistration(repairBad.attemptId, {
        client_id: 'cli_different', client_secret: 'sec_bad', user_info: { open_id: 'ou_1' },
      })
      expect(badSnap.feishuQr?.status).toBe('failed')
      expect(badSnap.feishuQr?.error).toBe('rejected')

      // Repair scan with matching appId rotates secret, cleans old pending secret, and promotes!
      scopesGranted = true
      const repairGood = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat', repairPendingApp: true,
      })
      const oldPendingRef = (await readFeishuPending(f.directory))?.secretRef
      const promoted = await f.controller.commitFeishuQrRegistration(repairGood.attemptId, {
        client_id: 'cli_scoped', client_secret: 'sec_v2', user_info: { open_id: 'ou_1' },
      })
      expect(promoted.enabled).toBe(true)
      expect(promoted.config?.appId).toBe('cli_scoped')
      expect(oldPendingRef && f.recordSecrets.has(oldPendingRef)).toBe(false)
      expect([...f.recordSecrets.values()]).toEqual(['sec_v2'])
    } finally {
      await f.dispose()
    }
  })

  it('rolls back to the prior running bot on Step 4 startup failure and retries cleanly later', async () => {
    let failNewStart = true
    const f = await qrFixture({
      probeFeishuQr: async () => ({
        botName: 'Replacement Bot',
        missingScopes: [],
        ungrantedRequestedScopes: [],
        chatId: 'oc_new',
        tenantId: 't_new',
      }),
      startImpl: async () => {
        if (failNewStart && f.createdDomains.length === 2) {
          throw new Error('simulated new runtime failure')
        }
      },
    })
    try {
      // Save and enable working old bot first.
      await f.controller.save({
        appId: 'cli_old', tenantId: 't_old', chatId: 'oc_old', senderId: 'ou_old',
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      }, 'sec_old')
      await f.controller.setEnabled(true)
      const oldSecretRef = (await f.readRawFeishuJson())['secretRef'] as string

      // Scan replacement bot whose Step 4 start fails -> must restore old running bot & keep pending!
      const p = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      const failedSnap = await f.controller.commitFeishuQrRegistration(p.attemptId, {
        client_id: 'cli_new', client_secret: 'sec_new', user_info: { open_id: 'ou_new' },
      })
      expect(failedSnap.enabled).toBe(true)
      expect(failedSnap.phase).toBe('connected')
      expect(failedSnap.config?.appId).toBe('cli_old')
      expect(failedSnap.feishuQr?.status).toBe('failed')
      expect(f.recordSecrets.has(oldSecretRef)).toBe(true)
      const pending = await readFeishuPending(f.directory)
      expect(pending?.promotionStage).toBe('staged')
      expect(pending?.previousStoredRecord).toBeNull()

      // Retry activation once new bot can start -> promotes and deletes old distinct secretRef!
      failNewStart = false
      const retried = await f.controller.retryFeishuPendingActivation()
      expect(retried.enabled).toBe(true)
      expect(retried.config?.appId).toBe('cli_new')
      expect(retried.feishuQr).toBeUndefined()
      expect(f.recordSecrets.has(oldSecretRef)).toBe(false)
      expect(await readFeishuPending(f.directory)).toBeNull()
    } finally {
      await f.dispose()
    }
  })

  it('recovers deterministically from crashes before and after Step 4 enabled: true and protects shared secrets on discard', async () => {
    const f = await qrFixture()
    try {
      const oldRef = 'desktop-im/feishu-11111111-1111-4111-8111-111111111111'
      const newRef = 'desktop-im/feishu-22222222-2222-4222-8222-222222222222'
      f.recordSecrets.set(oldRef, 'sec_old')
      f.recordSecrets.set(newRef, 'sec_new')

      // Case 1: Crash between Step 3 (enabled: false) and Step 4 -> load() restores previousStoredRecord and auto-connects old bot!
      await writeFile(join(f.directory, 'feishu.json'), JSON.stringify({
        schemaVersion: 1,
        config: {
          appId: 'cli_new', tenantId: 't_new', chatId: 'oc_new', senderId: 'ou_new',
          cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
        },
        enabled: false,
        generation: '33333333-3333-4333-8333-333333333333',
        secretRef: newRef,
      }))
      const switchingRecord: FeishuPendingRecord = {
        schemaVersion: 1,
        attemptId: '44444444-4444-4444-8444-444444444444',
        promotionStage: 'switching',
        appId: 'cli_new',
        secretRef: newRef,
        domain: 'feishu',
        cwd: '/ws',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        ownerOpenId: 'ou_new',
        chatId: 'oc_new',
        tenantId: 't_new',
        botName: 'New Bot',
        welcomeUuid: 'qr-crash-1',
        missingScopes: [],
        ungrantedRequestedScopes: [],
        previousStoredRecord: {
          config: {
            appId: 'cli_old', tenantId: 't_old', chatId: 'oc_old', senderId: 'ou_old',
            cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
          },
          enabled: true,
          generation: '55555555-5555-4555-8555-555555555555',
          secretRef: oldRef,
        },
        updatedAt: '2026-12-28T10:00:00.000Z',
      }
      await writeFeishuPending(f.directory, switchingRecord)

      await f.controller.load()
      const recovered = await f.controller.snapshot()
      expect(recovered.config?.appId).toBe('cli_old')
      expect(recovered.enabled).toBe(true)
      expect(recovered.phase).toBe('connected')
      expect(recovered.feishuQr?.appId).toBe('cli_new')
      expect((await readFeishuPending(f.directory))?.promotionStage).toBe('staged')
      expect(f.recordSecrets.has(oldRef)).toBe(true)
      expect(f.recordSecrets.has(newRef)).toBe(true)

      // Discard removes pending and deletes distinct newRef without touching oldRef!
      await f.controller.discardFeishuPending()
      expect(f.recordSecrets.has(newRef)).toBe(false)
      expect(f.recordSecrets.has(oldRef)).toBe(true)

      // Case 2: Crash AFTER Step 4 wrote enabled: true with newRef -> fresh load() completes Step 5!
      f.recordSecrets.set(newRef, 'sec_new')
      await writeFile(join(f.directory, 'feishu.json'), JSON.stringify({
        schemaVersion: 1,
        config: {
          appId: 'cli_new', tenantId: 't_new', chatId: 'oc_new', senderId: 'ou_new',
          cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
        },
        enabled: true,
        generation: '66666666-6666-4666-8666-666666666666',
        secretRef: newRef,
      }))
      await writeFeishuPending(f.directory, switchingRecord)

      const ctrl2 = new ImConnectionController('feishu', f.directory, f.owner)
      try {
        await ctrl2.load()
        const snap2 = await ctrl2.snapshot()
        expect(snap2.config?.appId).toBe('cli_new')
        expect(snap2.enabled).toBe(true)
        expect(snap2.feishuQr).toBeUndefined()
        expect(await readFeishuPending(f.directory)).toBeNull()
        expect(f.recordSecrets.has(oldRef)).toBe(false)
        expect(f.recordSecrets.has(newRef)).toBe(true)
      } finally {
        await ctrl2.close()
      }

      // Case 3: Shared-secret safety on load() when pending shares active secretRef -> never deletes active secret!
      await writeFeishuPending(f.directory, { ...switchingRecord, promotionStage: 'staged', previousStoredRecord: null })
      const ctrl3 = new ImConnectionController('feishu', f.directory, f.owner)
      try {
        await ctrl3.load()
        expect(await readFeishuPending(f.directory)).toBeNull()
        expect(f.recordSecrets.has(newRef)).toBe(true)
      } finally {
        await ctrl3.close()
      }
    } finally {
      await f.dispose()
    }
  })

  it('aborts active poll immediately on cancelFeishuQr and marks cancelledMayHaveCreatedApp when QR was shown', async () => {
    const f = await qrFixture()
    try {
      const p = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      f.controller.updateFeishuQrPrompt(p.attemptId, {
        qrUrl: 'https://open.feishu.cn/page/launcher?user_code=CANCEL',
        expireInSeconds: 600,
      })
      const cancelled = await f.controller.cancelFeishuQr(p.attemptId)
      expect(p.signal.aborted).toBe(true)
      expect(cancelled.feishuQr?.status).toBe('cancelled')
      expect(cancelled.feishuQr?.cancelledMayHaveCreatedApp).toBe(true)
    } finally {
      await f.dispose()
    }
  })
})

describe('DesktopIm Host 0700 workspace preflight and lock-free QR RPCs', () => {
  it('refuses 0755 workspace before calling registerFeishuApp and repairs to 0700 on explicit confirmation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-im-host-qr-'))
    const settingsDir = join(root, 'im')
    const wsDir = join(root, 'ws')
    await mkdir(wsDir, { recursive: true })
    await chmod(wsDir, 0o755)

    const registerFeishuApp = vi.fn(async (opts: {
      readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
      readonly signal?: AbortSignal
    }) => {
      opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=HOST', expireIn: 600 })
      await new Promise<void>((_, reject) => {
        opts.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('cancelled'), { code: 'abort', description: 'cancelled' }))
        }, { once: true })
      })
      return { client_id: 'cli_unused', client_secret: 'sec_unused' }
    })

    const { Context } = await import('@deepseek-ai/cordis')
    const { default: DesktopIm } = await import('../src/index.ts')
    const ctx = new Context()
    const secrets = new Map<string, { kind: 'api-key'; key: string }>()
    ctx.provide('credentials', {
      resolve: async () => undefined,
      describe: async () => ({ configured: false }),
      set: async () => {},
      unset: async () => {},
      readRecord: async (k: string) => secrets.get(k),
      modifyRecord: async (k: string, fn: () => Promise<{ kind: 'api-key'; key: string }>) => {
        secrets.set(k, await fn())
      },
      deleteRecord: async (k: string) => { secrets.delete(k) },
    } as never)
    ctx.provide('agents', {} as never)
    ctx.provide('sessions', { get: () => undefined } as never)
    ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
    ctx.provide('storage', { backend: { register: () => () => {} } } as never)
    ctx.provide('llm', { listProviders: () => [{ id: 'deepseek-official' }] } as never)

    const service = new DesktopIm(ctx, {
      settingsDirectory: settingsDir,
      dispatchIntervalMs: 1000,
      shutdownTimeoutMs: 5000,
      pairingTimeoutMs: 60_000,
      maxReconciliationEvents: 100,
      ingress: {
        maxStoredDeliveries: 100,
        maxPendingAdmissions: 10,
        maxPromptBytes: 4096,
        maxReplyBytes: 4096,
        maxEventAgeMs: 300_000,
        maxFutureSkewMs: 30_000,
        maxOutboxAttempts: 1,
      },
      participantRoom: {
        endpointUrl: '', caCertPath: '', serverCertSha256: '', clientCertPath: '', clientKeyPath: '', timeoutMs: 5000,
      },
    }, {
      registerFeishuApp,
    })

    try {
      // Relative path and non-directory file fail preflight before registerFeishuApp.
      await expect(service.beginFeishuQr({
        cwd: 'relative/path',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })).rejects.toThrow(/absolute workspace/i)
      const notDir = join(root, 'a-file.txt')
      await writeFile(notDir, 'x', 'utf8')
      await expect(service.beginFeishuQr({
        cwd: notDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })).rejects.toThrow(/owned by this desktop user/i)

      // 0755 folder MUST fail BEFORE registerFeishuApp is ever invoked!
      await expect(service.beginFeishuQr({
        cwd: wsDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })).rejects.toMatchObject({ code: 'desktopIm/workspace-permissions-insecure' })
      expect(registerFeishuApp).not.toHaveBeenCalled()

      // Zero-config call ({}) auto-provisions a private 0700 standalone workspace and resolves default provider/model!
      const zeroSnap = await service.beginFeishuQr({})
      expect(registerFeishuApp).toHaveBeenCalledTimes(1)
      expect(zeroSnap.feishuQr?.status).toBe('polling')
      const standaloneDir = join(settingsDir, 'workspaces', 'feishu')
      const standaloneInfo = await (await import('node:fs/promises')).stat(standaloneDir)
      expect(standaloneInfo.mode & 0o077).toBe(0)
      await service.cancelFeishuQr(zeroSnap.feishuQr!.attemptId)

      // Zero-config respects agentDefaultModel when present and falls back to llm.listModels() when absent.
      ctx.provide('agentDefaultModel' as never, {
        currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-reasoner' }),
      } as never)
      const defSnap = await service.beginFeishuQr({})
      expect(defSnap.feishuQr?.status).toBe('polling')
      await service.cancelFeishuQr(defSnap.feishuQr!.attemptId)

      // Explicit confirmation repairs to 0700 and starts lock-free polling!
      const snap = await service.beginFeishuQr({
        cwd: wsDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        fixWorkspacePermissions: true,
      })
      expect(registerFeishuApp).toHaveBeenCalledTimes(3)
      expect(snap.feishuQr?.status).toBe('polling')
      expect(snap.feishuQr?.qrUrl).toBe('https://open.feishu.cn/page/launcher?user_code=HOST')

      // While polling in the background, list() and cancelFeishuQr() return immediately without blocking.
      const cancelled = await service.cancelFeishuQr(snap.feishuQr!.attemptId)
      expect(cancelled.feishuQr?.status).toBe('cancelled')
      expect(cancelled.feishuQr?.cancelledMayHaveCreatedApp).toBe(true)

      // Exercise abort, expired_token, access_denied, unknown code, and generic network failures through beginFeishuQr.
      for (const failure of [
        { err: { code: 'abort', description: 'aborted' }, expectedStatus: 'cancelled', expectedErr: null },
        { err: { code: 'expired_token', description: 'expired' }, expectedStatus: 'expired', expectedErr: null },
        { err: { code: 'access_denied', description: 'denied' }, expectedStatus: 'failed', expectedErr: 'rejected' },
        { err: { code: 'some_other_code', description: 'other' }, expectedStatus: 'failed', expectedErr: 'network' },
        { err: new Error('network down'), expectedStatus: 'failed', expectedErr: 'network' },
      ] as const) {
        registerFeishuApp.mockImplementationOnce(async () => { throw failure.err })
        await expect(service.beginFeishuQr({
          cwd: wsDir,
          provider: 'deepseek-official',
          model: 'deepseek-chat',
        })).rejects.toBeDefined()
        const rows = await service.list()
        const feishuRow = rows.find(r => r.channel === 'feishu')
        expect(feishuRow?.feishuQr?.status).toBe(failure.expectedStatus)
        expect(feishuRow?.feishuQr?.error).toBe(failure.expectedErr)
      }

      // Error AFTER onQRCodeReady resolves settles asynchronously into failed state.
      registerFeishuApp.mockImplementationOnce(async (opts: {
        readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
        readonly onStatusChange?: (info: { readonly status: string }) => void
      }) => {
        opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=LATE', expireIn: 300 })
        opts.onStatusChange?.({ status: 'polling' })
        await new Promise(resolve => setTimeout(resolve, 10))
        throw new Error('post-qr failure')
      })
      const lateSnap = await service.beginFeishuQr({
        cwd: wsDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })
      expect(lateSnap.feishuQr?.status).toBe('polling')
      await new Promise(resolve => setTimeout(resolve, 40))
      const afterLate = (await service.list()).find(r => r.channel === 'feishu')
      expect(afterLate?.feishuQr?.status).toBe('failed')
      expect(afterLate?.feishuQr?.cancelledMayHaveCreatedApp).toBe(true)

      // retryFeishuPendingActivation with no pending app fails cleanly.
      await expect(service.retryFeishuPendingActivation()).rejects.toThrow(/No pending Feishu app/i)

      // Exercise successful scan -> domain_switched -> probe -> discardPending & retryPendingActivation.
      let failProbe = true
      registerFeishuApp.mockImplementationOnce(async (opts: {
        readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
        readonly onStatusChange?: (info: { readonly status: string }) => void
      }) => {
        opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=LARK', expireIn: 600 })
        opts.onStatusChange?.({ status: 'domain_switched' })
        return {
          client_id: 'cli_host_lark',
          client_secret: 'sec_host_lark',
          user_info: { open_id: 'ou_host_owner', tenant_brand: 'lark' },
        }
      })
      const ctx2 = new Context()
      ctx2.provide('credentials', {
        resolve: async () => undefined,
        describe: async () => ({ configured: false }),
        set: async () => {},
        unset: async () => {},
        readRecord: async (k: string) => secrets.get(k),
        modifyRecord: async (k: string, fn: () => Promise<{ kind: 'api-key'; key: string }>) => {
          secrets.set(k, await fn())
        },
        deleteRecord: async (k: string) => { secrets.delete(k) },
      } as never)
      ctx2.provide('agents', {} as never)
      ctx2.provide('sessions', { get: () => undefined } as never)
      ctx2.provide('sessionPersistence', { stat: async () => undefined } as never)
      ctx2.provide('storage', { backend: { register: () => () => {} } } as never)
      ctx2.provide('llm', { listProviders: () => [{ id: 'deepseek-official' }] } as never)
      const service2 = new DesktopIm(ctx2, {
        settingsDirectory: join(root, 'im2'),
        dispatchIntervalMs: 1000,
        shutdownTimeoutMs: 5000,
        pairingTimeoutMs: 60_000,
        maxReconciliationEvents: 100,
        ingress: {
          maxStoredDeliveries: 100,
          maxPendingAdmissions: 10,
          maxPromptBytes: 4096,
          maxReplyBytes: 4096,
          maxEventAgeMs: 300_000,
          maxFutureSkewMs: 30_000,
          maxOutboxAttempts: 1,
        },
        participantRoom: {
          endpointUrl: '', caCertPath: '', serverCertSha256: '', clientCertPath: '', clientKeyPath: '', timeoutMs: 5000,
        },
      }, {
        registerFeishuApp,
        probeFeishuQr: async () => {
          if (failProbe) throw new Error('temporary probe error')
          return {
            botName: 'Host Lark Bot',
            missingScopes: ['im:message:send_as_bot'],
            ungrantedRequestedScopes: ['im:message:send_as_bot'],
            chatId: null,
            tenantId: null,
          }
        },
      })
      try {
        await service2.beginFeishuQr({
          cwd: wsDir,
          provider: 'deepseek-official',
          model: 'deepseek-chat',
        })
        await new Promise(resolve => setTimeout(resolve, 40))
        failProbe = false
        const retried = await service2.retryFeishuPendingActivation({ cwd: wsDir })
        expect(retried.feishuQr?.status).toBe('scope_missing')

        // Exercise repairPendingApp: true forwarding appId to registerFeishuApp.
        registerFeishuApp.mockImplementationOnce(async (opts: {
          readonly appId?: string
          readonly createOnly?: boolean
          readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
        }) => {
          expect(opts.createOnly).toBe(false)
          expect(opts.appId).toBe('cli_host_lark')
          opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=REPAIR', expireIn: 300 })
          return { client_id: 'cli_host_lark', client_secret: 'sec_host_lark_2', user_info: { open_id: 'ou_host_owner' } }
        })
        const repairSnap = await service2.beginFeishuQr({
          cwd: wsDir,
          provider: 'deepseek-official',
          model: 'deepseek-chat',
          repairPendingApp: true,
        })
        expect(repairSnap.feishuQr?.status).toBe('polling')
        await new Promise(resolve => setTimeout(resolve, 40))

        const discarded = await service2.discardFeishuPending()
        expect(discarded.feishuQr).toBeUndefined()
      } finally {
        await ctx2.fiber.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('covers pairing-code fallback when ownerOpenId is omitted, rollback with no prior bot, and edge guards', async () => {
    let capturedAttemptId = ''
    let failConnect = false
    const f = await qrFixture({
      probeFeishuQr: async input => ({
        botName: 'Code Fallback Bot',
        missingScopes: [],
        ungrantedRequestedScopes: [],
        chatId: input.existingChatId,
        tenantId: input.existingTenantId,
      }),
      startImpl: async () => {
        if (failConnect) throw new Error('boom start')
      },
    })
    try {
      // Edge guards: settleFeishuQrFailure outcomes, stale attemptId, cancel mismatch, empty credentials
      const p1 = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      await expect(f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })).rejects.toThrow(/already in progress/i)
      await expect(f.controller.cancelFeishuQr('99999999-9999-4999-8999-999999999999')).rejects.toThrow(/no longer active/i)
      const expSnap = await f.controller.settleFeishuQrFailure(p1.attemptId, 'expired')
      expect(expSnap.feishuQr?.status).toBe('expired')

      const p2 = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      const badCredSnap = await f.controller.commitFeishuQrRegistration(p2.attemptId, {
        client_id: '   ', client_secret: '',
      })
      expect(badCredSnap.feishuQr?.error).toBe('rejected')

      // Fallback pairing code when ownerOpenId is absent
      const p3 = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      const awaiting = await f.controller.commitFeishuQrRegistration(p3.attemptId, {
        client_id: 'cli_no_oid', client_secret: 'sec_no_oid',
      }, {
        onAwaitingFirstDmCaptured: (id) => { capturedAttemptId = id },
      })
      expect(awaiting.feishuQr?.status).toBe('awaiting_first_dm')
      const code = awaiting.feishuQr?.pairingCode
      expect(code).toMatch(/^OCTOPUS-/)

      // Wrong code is ignored; exact code promotes (and tests fresh-install rollback when start fails!)
      f.emitDm({
        provider: 'feishu', appId: 'cli_no_oid', tenantId: 't_code', chatId: 'oc_code',
        senderId: 'ou_code_owner', chatType: 'p2p', eventId: 'e_wrong', messageId: 'm_wrong',
        text: 'wrong-code', createTime: Date.now(),
      })
      expect(capturedAttemptId).toBe('')

      failConnect = true
      f.emitDm({
        provider: 'feishu', appId: 'cli_no_oid', tenantId: 't_code', chatId: 'oc_code',
        senderId: 'ou_code_owner', chatType: 'p2p', eventId: 'e_ok', messageId: 'm_ok',
        text: code!, createTime: Date.now(),
      })
      expect(capturedAttemptId).toBe(p3.attemptId)
      const rolledBack = await f.controller.completeFeishuPendingFirstDm(p3.attemptId)
      expect(rolledBack.config).toBeNull()
      expect(rolledBack.feishuQr?.status).toBe('failed')

      // Crash recovery when previousStoredRecord is null and promotionStage is 'switching'
      const staged = await readFeishuPending(f.directory)
      expect(staged).not.toBeNull()
      await writeFeishuPending(f.directory, { ...staged!, promotionStage: 'switching', previousStoredRecord: null })
      const ctrlFresh = new ImConnectionController('feishu', f.directory, f.owner)
      try {
        await ctrlFresh.load()
        expect((await ctrlFresh.snapshot()).config).toBeNull()
        expect((await readFeishuPending(f.directory))?.promotionStage).toBe('staged')
      } finally {
        await ctrlFresh.close()
      }

      // Retry with overrides succeeds once start works
      failConnect = false
      const retried = await f.controller.retryFeishuPendingActivation({
        cwd: '/ws2', provider: 'deepseek-official', model: 'deepseek-reasoner',
      })
      expect(retried.enabled).toBe(true)
      expect(retried.config?.cwd).toBe('/ws2')
      expect(retried.config?.model).toBe('deepseek-reasoner')
    } finally {
      await f.dispose()
    }
  })

  it('delegates invokeDefaultFeishuRegisterApp to @larksuiteoapi/node-sdk registerApp', async () => {
    const sdkRegister = vi.fn(async (opts: {
      readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
      readonly onStatusChange?: (info: { readonly status: string }) => void
    }) => {
      opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=SDK', expireIn: 300 })
      opts.onStatusChange?.({ status: 'polling' })
      return { client_id: 'cli_sdk', client_secret: 'sec_sdk' }
    })
    vi.doMock('@larksuiteoapi/node-sdk', () => ({ registerApp: sdkRegister }))
    try {
      const { invokeDefaultFeishuRegisterApp } = await import('../src/feishu-qr.ts')
      const onQr = vi.fn()
      const onStatus = vi.fn()
      const res = await invokeDefaultFeishuRegisterApp({
        signal: new AbortController().signal,
        onQRCodeReady: onQr,
        onStatusChange: onStatus,
        appPreset: { name: 'Test' },
        addons: buildFeishuQrAddons(),
        createOnly: true,
        appId: 'cli_prev',
      })
      expect(res.client_id).toBe('cli_sdk')
      expect(onQr).toHaveBeenCalledTimes(1)
      expect(onStatus).toHaveBeenCalledWith({ status: 'polling' })

      // Also exercise minimal options (all optional fields omitted)
      const resMinimal = await invokeDefaultFeishuRegisterApp({ onQRCodeReady: onQr })
      expect(resMinimal.client_id).toBe('cli_sdk')
    } finally {
      vi.doUnmock('@larksuiteoapi/node-sdk')
    }
  })

  it('exercises controller QR error guards, storage failures, stop/persist/reconnect rollbacks, and fallback DM filters', async () => {
    const f = await qrFixture({
      probeFeishuQr: async input => ({
        botName: null,
        missingScopes: [],
        ungrantedRequestedScopes: [],
        chatId: input.existingChatId ?? 'oc_ok',
        tenantId: input.existingTenantId ?? 't_ok',
      }),
    })
    try {
      // Non-feishu controller refuses QR prepare and retry.
      const dingCtrl = new ImConnectionController('dingtalk', f.directory, f.owner)
      try {
        await expect(dingCtrl.prepareFeishuQrAttempt({
          cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
        })).rejects.toThrow(/only supported for Feishu/i)
        await expect(dingCtrl.retryFeishuPendingActivation()).rejects.toThrow(/only supported for Feishu/i)
      } finally {
        await dingCtrl.close()
      }

      // Repair with no pending fails; retry with no pending fails.
      await expect(f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat', repairPendingApp: true,
      })).rejects.toThrow(/No pending Feishu app/i)
      await expect(f.controller.retryFeishuPendingActivation()).rejects.toThrow(/No pending Feishu app/i)

      // Active legacy pairing blocks prepareFeishuQrAttempt.
      const legacyPair = await f.controller.beginPairing({ appId: 'cli_leg', secret: 'sec_leg' })
      await expect(f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })).rejects.toThrow(/Cancel active IM pairing/i)
      await f.controller.cancelPairing(legacyPair.pairing!.attemptId)

      // Stale attemptId calls are no-ops across update/settle/commit/completeFirstDm.
      f.controller.updateFeishuQrPrompt('00000000-0000-4000-8000-000000000000', { domain: 'lark' })
      await f.controller.settleFeishuQrFailure('00000000-0000-4000-8000-000000000000', 'cancelled')
      await f.controller.commitFeishuQrRegistration('00000000-0000-4000-8000-000000000000', { client_id: 'a', client_secret: 'b' })
      await f.controller.completeFeishuPendingFirstDm('00000000-0000-4000-8000-000000000000')

      // settleFeishuQrFailure('cancelled') while polling without showing QR sets cancelledMayHaveCreatedApp=false.
      const pCancel = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      await expect(f.controller.retryFeishuPendingActivation()).rejects.toThrow()
      const cancelledSnap = await f.controller.settleFeishuQrFailure(pCancel.attemptId, 'cancelled')
      expect(cancelledSnap.feishuQr?.status).toBe('cancelled')
      expect(cancelledSnap.feishuQr?.cancelledMayHaveCreatedApp).toBe(false)

      // setSecret throwing marks storage error.
      const pSecErr = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      vi.spyOn(f.owner, 'setSecret').mockRejectedValueOnce(new Error('keychain locked'))
      const secErrSnap = await f.controller.commitFeishuQrRegistration(pSecErr.attemptId, {
        client_id: 'cli_sec_err', client_secret: 'sec_err',
      })
      expect(secErrSnap.feishuQr?.status).toBe('failed')
      expect(secErrSnap.feishuQr?.error).toBe('storage')

      // Missing secret during activation marks storage error; fallback listener start failure marks startup error.
      const pMissingSec = await f.controller.prepareFeishuQrAttempt({
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      })
      vi.spyOn(f.owner, 'getSecret').mockResolvedValueOnce(undefined)
      const missingSecSnap = await f.controller.commitFeishuQrRegistration(pMissingSec.attemptId, {
        client_id: 'cli_nosec', client_secret: 'sec_ok', user_info: { open_id: 'ou_1' },
      })
      expect(missingSecSnap.feishuQr?.status).toBe('failed')
      expect(missingSecSnap.feishuQr?.error).toBe('storage')

      // Retry while polling fails; reload projects pending state when activeQr is absent.
      const ctrlReload = new ImConnectionController('feishu', f.directory, f.owner)
      try {
        await ctrlReload.load()
        expect((await ctrlReload.snapshot()).feishuQr?.status).toBe('failed')
        expect((await ctrlReload.snapshot()).feishuQr?.error).toBe('startup')
      } finally {
        await ctrlReload.close()
      }
      await f.controller.discardFeishuPending()

      // Fallback DM listener startup failure + empty/wrong event filters
      const fDm = await qrFixture({
        probeFeishuQr: async () => ({
          botName: 'Fallback', missingScopes: [], ungrantedRequestedScopes: [], chatId: null, tenantId: null,
        }),
      })
      try {
        vi.mocked(fDm.owner.createPairing).mockRejectedValueOnce(new Error('ws fail'))
        const pFailDm = await fDm.controller.prepareFeishuQrAttempt({
          cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
        })
        const failDmSnap = await fDm.controller.commitFeishuQrRegistration(pFailDm.attemptId, {
          client_id: 'cli_dmfail', client_secret: 'sec_dmfail', user_info: { open_id: 'ou_1' },
        })
        expect(failDmSnap.feishuQr?.status).toBe('failed')
        expect(failDmSnap.feishuQr?.error).toBe('startup')

        // Retry opens fallback DM listener; non-feishu and blank tenant/chat events are ignored.
        const awaiting = await fDm.controller.retryFeishuPendingActivation()
        expect(awaiting.feishuQr?.status).toBe('awaiting_first_dm')
        fDm.emitDm({
          provider: 'dingtalk', appId: 'cli_dmfail', tenantId: 't', chatId: 'c', senderId: 'ou_1',
          chatType: 'p2p', eventId: 'e1', messageId: 'm1', text: 'hi', createTime: Date.now(),
        })
        fDm.emitDm({
          provider: 'feishu', appId: 'cli_dmfail', tenantId: '  ', chatId: 'c', senderId: 'ou_1',
          chatType: 'p2p', eventId: 'e2', messageId: 'm2', text: 'hi', createTime: Date.now(),
        })
      } finally {
        await fDm.dispose()
      }

      // Step 2 stop failure & Step 4 rollback reconnect failure when prior bot was running
      let failCloseOnce = true
      let failStartCount = 0
      const fRb = await qrFixture({
        probeFeishuQr: async () => ({
          botName: 'SwapBot', missingScopes: [], ungrantedRequestedScopes: [], chatId: 'oc_new', tenantId: 't_new',
        }),
        startImpl: async () => {
          if (failStartCount > 0) {
            failStartCount -= 1
            throw new Error('start boom')
          }
        },
        closeImpl: async () => {
          if (failCloseOnce) {
            failCloseOnce = false
            throw new Error('stop boom')
          }
        },
      })
      try {
        await fRb.controller.save({
          appId: 'cli_prior', tenantId: 't_p', chatId: 'oc_p', senderId: 'ou_p',
          cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
        }, 'sec_p')
        await fRb.controller.setEnabled(true)

        // Step 2 stop() failure reverts pending to staged without losing prior bot.
        const pStopFail = await fRb.controller.prepareFeishuQrAttempt({
          cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
        })
        const stopFailSnap = await fRb.controller.commitFeishuQrRegistration(pStopFail.attemptId, {
          client_id: 'cli_new', client_secret: 'sec_new', user_info: { open_id: 'ou_new' },
        })
        expect(stopFailSnap.feishuQr?.status).toBe('failed')
        expect(stopFailSnap.config?.appId).toBe('cli_prior')

        // Step 4 start fails AND prior bot reconnect also fails -> phase='error', error='startup'.
        failStartCount = 2
        const rbBothFail = await fRb.controller.retryFeishuPendingActivation()
        expect(rbBothFail.config?.appId).toBe('cli_prior')
        expect(rbBothFail.phase).toBe('error')
        expect(rbBothFail.error).toBe('startup')
      } finally {
        await fRb.dispose()
      }
    } finally {
      await f.dispose()
    }
  })
})

class SignatureProbeWithDefault extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'signatureProbeWithDefault')
  }

  @Remote
  async withDefault(input: { readonly value?: string } = {}): Promise<string> {
    return input.value ?? ''
  }
}

type QrRegisterStub = (opts: {
  readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
  readonly signal?: AbortSignal
}) => Promise<{ client_id: string; client_secret: string }>

const waitForAbort: QrRegisterStub = async (opts) => {
  opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=GATEWAY', expireIn: 600 })
  await new Promise<void>((_, reject) => {
    opts.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('cancelled'), { code: 'abort' }))
    }, { once: true })
  })
  return { client_id: 'cli_unused', client_secret: 'sec_unused' }
}

async function gatewayQrHost(options: { readonly providers?: readonly { readonly id: string }[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-im-qr-gateway-'))
  const ctx = new Context()
  const logs: string[] = []
  ctx.logger.exporter({ export: (message) => { logs.push(message.args.map(String).join(' ')) } })
  const secrets = new Map<string, { kind: 'api-key'; key: string }>()
  ctx.provide('credentials', {
    resolve: async () => undefined,
    describe: async () => ({ configured: false }),
    set: async () => {},
    unset: async () => {},
    readRecord: async (k: string) => secrets.get(k),
    modifyRecord: async (k: string, fn: () => Promise<{ kind: 'api-key'; key: string }>) => {
      secrets.set(k, await fn())
    },
    deleteRecord: async (k: string) => { secrets.delete(k) },
  } as never)
  ctx.provide('agents', {} as never)
  ctx.provide('sessions', { get: () => undefined } as never)
  ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
  ctx.provide('storage', { backend: { register: () => () => {} } } as never)
  ctx.provide('llm', {
    listProviders: () => options.providers ?? [{ id: 'deepseek-official' }],
    listModels: async () => [{ id: 'deepseek-chat' }],
  } as never)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService, {})
  const registerFeishuApp = vi.fn<QrRegisterStub>(waitForAbort)
  const { default: DesktopIm } = await import('../src/index.ts')
  const service = new DesktopIm(ctx, {
    settingsDirectory: join(root, 'im'),
    dispatchIntervalMs: 1000,
    shutdownTimeoutMs: 5000,
    pairingTimeoutMs: 60_000,
    maxReconciliationEvents: 100,
    ingress: {
      maxStoredDeliveries: 100,
      maxPendingAdmissions: 10,
      maxPromptBytes: 4096,
      maxReplyBytes: 4096,
      maxEventAgeMs: 300_000,
      maxFutureSkewMs: 30_000,
      maxOutboxAttempts: 1,
    },
    participantRoom: {
      endpointUrl: '', caCertPath: '', serverCertSha256: '', clientCertPath: '', clientKeyPath: '', timeoutMs: 5000,
    },
  }, {
    registerFeishuApp,
    // Missing core scopes keep a staged app in `scope_missing` without opening any platform socket.
    probeFeishuQr: async () => ({
      botName: 'Gateway Bot',
      missingScopes: ['im:message:send_as_bot'],
      ungrantedRequestedScopes: ['im:message:send_as_bot'],
      chatId: null,
      tenantId: null,
    }),
  })
  const rpc = async (method: string, args: Record<string, unknown> = {}): Promise<ImSnapshot> =>
    await ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as ImSnapshot
  return {
    ctx,
    root,
    logs,
    service,
    registerFeishuApp,
    rpc,
    dispose: async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('DesktopIm QR RPCs through the real TypertGatewayService', () => {
  it('registers every @Remote method with a Typert-valid SRC signature', async () => {
    const h = await gatewayQrHost()
    try {
      const markers = remoteMethods(h.service)
      expect(markers.length).toBeGreaterThan(80)
      const endpoints = markers.map(marker => marker.exportName ?? marker.method)
      for (const required of ['beginFeishuQr', 'cancelFeishuQr', 'retryFeishuPendingActivation', 'discardFeishuPending']) {
        expect(endpoints).toContain(required)
      }
      for (const endpoint of endpoints) {
        // An unknown wire field is rejected only after the SRC descriptor (parameter names) parsed successfully.
        const failure: unknown = await h.ctx.typertGateway.invoke({
          namespace: 'desktopIm', method: endpoint, args: { __signatureProbe: true },
        }).then(() => undefined, (error: unknown) => error)
        expect(failure, endpoint).toMatchObject({ code: 'gateway/arguments-invalid' })
      }

      // Negative control: a defaulted parameter is refused by the same Gateway check.
      void new SignatureProbeWithDefault(h.ctx)
      await expect(h.ctx.typertGateway.invoke({
        namespace: 'signatureProbeWithDefault', method: 'withDefault', args: { __signatureProbe: true },
      })).rejects.toMatchObject({ code: 'gateway/signature-invalid' })
    } finally {
      await h.dispose()
    }
  })

  it('begins with {} and { input: {} }, cancels, retries, and discards through Gateway arguments', async () => {
    const h = await gatewayQrHost()
    try {
      const zero = await h.rpc('beginFeishuQr', {})
      expect(zero.feishuQr?.status).toBe('polling')
      expect(zero.feishuQr?.qrUrl).toBe('https://open.feishu.cn/page/launcher?user_code=GATEWAY')
      const cancelledAny = await h.rpc('cancelFeishuQr', {})
      expect(cancelledAny.feishuQr?.status).toBe('cancelled')

      const wrapped = await h.rpc('beginFeishuQr', { input: {} })
      expect(wrapped.feishuQr?.status).toBe('polling')
      // A second scan while polling is a structured, user-actionable refusal.
      await expect(h.rpc('beginFeishuQr', { input: {} })).rejects.toMatchObject({ code: 'desktopIm/feishu-qr-pairing-active' })
      const cancelled = await h.rpc('cancelFeishuQr', { attemptId: wrapped.feishuQr!.attemptId })
      expect(cancelled.feishuQr?.status).toBe('cancelled')
      expect(h.registerFeishuApp).toHaveBeenCalledTimes(2)

      // Validation runs inside beginFeishuQr, not at the Gateway signature check.
      await expect(h.rpc('beginFeishuQr', { input: { cwd: 'relative/path' } })).rejects.toThrow(/absolute workspace/i)
      await expect(h.rpc('beginFeishuQr', { input: { unexpected: true } })).rejects.not.toMatchObject({
        code: 'gateway/signature-invalid',
      })

      for (const args of [{}, { input: {} }]) {
        const failure: unknown = await h.rpc('retryFeishuPendingActivation', args).then(() => undefined, (error: unknown) => error)
        expect(failure).toBeInstanceOf(Error)
        expect(String(failure)).toMatch(/No pending Feishu app/i)
        expect(failure).not.toMatchObject({ code: 'gateway/signature-invalid' })
      }

      const discarded = await h.rpc('discardFeishuPending', {})
      expect(discarded.feishuQr).toBeUndefined()
      expect(discarded.config).toBeNull()
    } finally {
      await h.dispose()
    }
  })

  it('maps network and provider failures to structured codes and logs redacted diagnostics', async () => {
    const h = await gatewayQrHost()
    try {
      h.registerFeishuApp.mockImplementationOnce(async () => {
        throw new Error('connect ECONNREFUSED client_secret=leaky-client-value appSecret: "leaky-app-value"')
      })
      await expect(h.rpc('beginFeishuQr', {})).rejects.toMatchObject({ code: 'desktopIm/feishu-qr-network' })
      const row = (await h.ctx.typertGateway.invoke({ namespace: 'desktopIm', method: 'list', args: {} }) as ImSnapshot[])
        .find(item => item.channel === 'feishu')
      expect(row?.feishuQr?.status).toBe('failed')
      expect(row?.feishuQr?.error).toBe('network')
      const joined = h.logs.join('\n')
      expect(joined).toMatch(/ECONNREFUSED/)
      expect(joined).toMatch(/desktopIm\/feishu-qr-network/)
      expect(joined).not.toMatch(/leaky-client-value|leaky-app-value/)
    } finally {
      await h.dispose()
    }

    const noProvider = await gatewayQrHost({ providers: [] })
    try {
      await expect(noProvider.rpc('beginFeishuQr', {})).rejects.toMatchObject({ code: 'desktopIm/provider-unconfigured' })
      expect(noProvider.registerFeishuApp).not.toHaveBeenCalled()
    } finally {
      await noProvider.dispose()
    }
  })

  it('reports a staged pending app as desktopIm/feishu-qr-pending-exists', async () => {
    const h = await gatewayQrHost()
    try {
      h.registerFeishuApp.mockImplementationOnce(async (opts) => {
        opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=PENDING', expireIn: 600 })
        return {
          client_id: 'cli_pending_gateway',
          client_secret: 'sec_pending_gateway',
          user_info: { open_id: 'ou_gateway_owner' },
        }
      })
      await h.rpc('beginFeishuQr', {})
      await vi.waitFor(async () => {
        const rows = await h.ctx.typertGateway.invoke({ namespace: 'desktopIm', method: 'list', args: {} }) as ImSnapshot[]
        expect(rows.find(item => item.channel === 'feishu')?.feishuQr?.status).toBe('scope_missing')
      })
      await expect(h.rpc('beginFeishuQr', {})).rejects.toMatchObject({ code: 'desktopIm/feishu-qr-pending-exists' })
      const discarded = await h.rpc('discardFeishuPending', {})
      expect(discarded.feishuQr).toBeUndefined()
      expect(JSON.stringify(h.logs)).not.toMatch(/sec_pending_gateway/)
    } finally {
      await h.dispose()
    }
  })
})

describe('Feishu SDK interop and diagnostic redaction', () => {
  it('resolves registerApp from a CommonJS default export and fails clearly when the SDK lacks it', async () => {
    const sdkRegister = vi.fn(async (opts: {
      readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
    }) => {
      opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=CJS', expireIn: 300 })
      return { client_id: 'cli_cjs', client_secret: 'sec_cjs' }
    })
    vi.resetModules()
    vi.doMock('@larksuiteoapi/node-sdk', () => ({ registerApp: undefined, default: { registerApp: sdkRegister } }))
    try {
      const { invokeDefaultFeishuRegisterApp } = await import('../src/feishu-qr.ts')
      const result = await invokeDefaultFeishuRegisterApp({ onQRCodeReady: vi.fn() })
      expect(result.client_id).toBe('cli_cjs')
      expect(sdkRegister).toHaveBeenCalledTimes(1)
    } finally {
      vi.doUnmock('@larksuiteoapi/node-sdk')
    }

    vi.resetModules()
    vi.doMock('@larksuiteoapi/node-sdk', () => ({ registerApp: undefined, default: {} }))
    try {
      const { invokeDefaultFeishuRegisterApp } = await import('../src/feishu-qr.ts')
      await expect(invokeDefaultFeishuRegisterApp({ onQRCodeReady: vi.fn() })).rejects.toThrow(/does not export registerApp/)
    } finally {
      vi.doUnmock('@larksuiteoapi/node-sdk')
      vi.resetModules()
    }
  })

  it('masks client_secret and appSecret values in QR diagnostics', async () => {
    const { redactFeishuQrDiagnostic } = await import('../src/feishu-qr.ts')
    expect(redactFeishuQrDiagnostic(Object.assign(new Error('bad {"client_secret":"s3cr3t", "appSecret": "x9"}\nnext'), { code: 'E_X' })))
      .toBe('Error [E_X]: bad {"client_secret":"[redacted]", "appSecret": "[redacted]"} next')
    expect(redactFeishuQrDiagnostic({ code: 'expired_token', description: 'app_secret=abc expired' }))
      .toBe('Error [expired_token]: app_secret=[redacted] expired')
    expect(redactFeishuQrDiagnostic({})).toBe('Error: non-Error rejection')
    expect(redactFeishuQrDiagnostic('plain')).toBe('Error: plain')
    expect(redactFeishuQrDiagnostic(new Error('x'.repeat(900))).length).toBeLessThan(520)
  })
})
