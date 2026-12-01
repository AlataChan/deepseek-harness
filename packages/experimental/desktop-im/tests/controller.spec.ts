import { z } from 'zod'
import { describe, it, expect, vi } from 'vitest'
import { chmod, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingImMessage } from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { ImConnectionController, type ImControllerOptions, type ImControllerOwner } from '../src/controller.ts'
import type { ConnectionConfig } from '../src/schema.ts'

const storedMetaSchema = z.object({ generation: z.string(), enabled: z.boolean() })

const config: ConnectionConfig = { appId: 'app', tenantId: 'org', chatId: 'private-chat', senderId: 'operator', cwd: '/workspace', provider: 'fixture', model: 'fixture-model' }

async function fixture(options: ImControllerOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'desktop-im-controller-'))
  let secret = ''
  const close = vi.fn(async () => {})
  const start = vi.fn(async () => {})
  const pairingStart = vi.fn(async () => {})
  const pairingClose = vi.fn(async () => {})
  let pairingHandler: ((event: IncomingImMessage) => void) | undefined
  const owner: ImControllerOwner = {
    hasSecret: async () => Boolean(secret),
    getSecret: async () => secret || undefined,
    setSecret: async (_channel, value) => { secret = value },
    validate: async value => value,
    create: vi.fn(async () => ({ start, close, isConnected: () => true, hasDeliveryFailure: () => false })),
    createPairing: vi.fn(async (
      _channel: 'feishu' | 'dingtalk',
      _appId: string,
      _secret: string,
      onMessage: (event: IncomingImMessage) => void,
    ) => {
      pairingHandler = onMessage
      return { start: pairingStart, close: pairingClose, isConnected: () => true, hasDeliveryFailure: () => false }
    }),
  }
  const controller = new ImConnectionController('feishu', directory, owner, options)
  return {
    directory,
    owner,
    start,
    close,
    pairingStart,
    pairingClose,
    emitPairing: (event: IncomingImMessage) => { pairingHandler?.(event) },
    getSecret: () => secret,
    controller,
    async dispose() {
      await controller.close(); await rm(directory, { recursive: true, force: true })
    },
  }
}

describe('desktop IM connection settings', () => {
  it('starts OFF and saves a credential without serializing or returning it', async () => {
    const f = await fixture()
    try {
      await f.controller.load()
      expect((await f.controller.snapshot()).enabled).toBe(false)
      const saved = await f.controller.save(config, 'private-secret')
      expect(saved.secretConfigured).toBe(true)
      expect(JSON.stringify(saved)).not.toContain('private-secret')
      expect(await readFile(join(f.directory, 'feishu.json'), 'utf8')).not.toContain('private-secret')
      expect(f.owner.create).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  })
  it('retains its authorization generation across cold restore and revokes it before credential replacement', async () => {
    const f = await fixture()
    let second: ImConnectionController | undefined
    try {
      await f.controller.save(config, 'secret')
      await f.controller.setEnabled(true)
      const original = storedMetaSchema.parse(JSON.parse(await readFile(join(f.directory, 'feishu.json'), 'utf8')))
      expect(original.generation).toEqual(expect.any(String))
      await f.controller.close()
      second = new ImConnectionController('feishu', f.directory, f.owner)
      await second.load()
      const restored = storedMetaSchema.parse(JSON.parse(await readFile(join(f.directory, 'feishu.json'), 'utf8')))
      expect(restored.generation).toBe(original.generation)
      f.owner.setSecret = async () => {
        const revoked = storedMetaSchema.parse(JSON.parse(await readFile(join(f.directory, 'feishu.json'), 'utf8')))
        expect(revoked.enabled).toBe(false)
        expect(revoked.generation).not.toBe(original.generation)
        throw new Error('credential write failed')
      }
      await expect(second.save(config, 'replacement')).rejects.toThrow('credential write failed')
      expect((await second.snapshot()).enabled).toBe(false)
    } finally { await second?.close(); await f.dispose() }
  })
  it('connection testing closes its probe and never enables the saved channel', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret')
      expect((await f.controller.test()).phase).toBe('off')
      expect(f.owner.create).toHaveBeenCalledWith('feishu', config, expect.any(Function), true, expect.any(String))
      expect(f.close).toHaveBeenCalledTimes(1)
      expect((await f.controller.snapshot()).enabled).toBe(false)
    } finally { await f.dispose() }
  })
  it('persists ON only after successful start and restores it on load', async () => {
    const f = await fixture()
    let second: ImConnectionController | undefined
    try {
      await f.controller.save(config, 'secret')
      expect((await f.controller.setEnabled(true)).phase).toBe('connected')
      await f.controller.close()
      second = new ImConnectionController('feishu', f.directory, f.owner)
      await second.load()
      expect((await second.snapshot()).enabled).toBe(true)
      expect(f.start).toHaveBeenCalledTimes(2)
    } finally { await second?.close(); await f.dispose() }
  })
  it('closes failed startup and redacts SDK diagnostics containing secrets', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret')
      f.start.mockRejectedValueOnce(new Error('Authorization: secret'))
      await expect(f.controller.setEnabled(true)).rejects.toThrow('IM connection failed')
      expect(f.close).toHaveBeenCalledTimes(1)
      expect((await f.controller.snapshot()).phase).toBe('error')
      expect(JSON.stringify(await f.controller.snapshot())).not.toContain('Authorization')
      expect(z.object({ enabled: z.boolean() }).parse(JSON.parse(await readFile(join(f.directory, 'feishu.json'), 'utf8'))).enabled).toBe(false)
    } finally { await f.dispose() }
  })
  it('turns OFF durably before a failed shutdown, preventing auto-start after restart', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret'); await f.controller.setEnabled(true)
      f.close.mockRejectedValueOnce(new Error('cannot drain'))
      await expect(f.controller.setEnabled(false)).rejects.toThrow('IM shutdown failed')
      expect(z.object({ enabled: z.boolean() }).parse(JSON.parse(await readFile(join(f.directory, 'feishu.json'), 'utf8'))).enabled).toBe(false)
    } finally { await f.dispose() }
  })
  it('saving a new operator stops the old runtime and requires an explicit new enable', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret'); await f.controller.setEnabled(true)
      const saved = await f.controller.save({ ...config, senderId: 'new-user' }, '')
      expect(f.close).toHaveBeenCalledTimes(1)
      expect(saved.enabled).toBe(false)
      expect(saved.config?.senderId).toBe('new-user')
      expect(saved.secretConfigured).toBe(true)
    } finally { await f.dispose() }
  })
  it('serializes an enable followed by disable and rejects work after disposal', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret')
      await Promise.all([f.controller.setEnabled(true), f.controller.setEnabled(false)])
      expect((await f.controller.snapshot()).phase).toBe('off')
      await f.controller.close()
      await expect(f.controller.setEnabled(true)).rejects.toThrow('closed')
    } finally { await f.dispose() }
  })
  it('rejects corrupted persisted settings instead of replacing them with defaults', async () => {
    const f = await fixture()
    try {
      await writeFile(join(f.directory, 'feishu.json'), '{"schemaVersion":99}')
      await expect(f.controller.load()).rejects.toThrow()
    } finally { await f.dispose() }
  })
  it('disposal during runtime creation closes the candidate without opening its transport', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    f.owner.create = async () => {
      entered.resolve(undefined)
      await release.promise
      return { start: f.start, close: f.close, isConnected: () => true, hasDeliveryFailure: () => false }
    }
    try {
      await f.controller.save(config, 'secret')
      const activation = f.controller.setEnabled(true).catch((error: unknown) => error)
      await entered.promise
      const closing = f.controller.close()
      release.resolve(undefined)
      expect(await activation).toBeInstanceOf(Error)
      await closing
      expect(f.start).not.toHaveBeenCalled()
      expect(f.close).toHaveBeenCalledTimes(1)
    } finally { await f.dispose() }
  })
  it('reports SDK disconnection and retained delivery failures instead of stale connected status', async () => {
    const f = await fixture()
    let connected = true
    let failed = false
    f.owner.create = async () => ({ start: f.start, close: f.close,
      isConnected: () => connected, hasDeliveryFailure: () => failed })
    try {
      await f.controller.save(config, 'secret'); await f.controller.setEnabled(true)
      connected = false
      expect((await f.controller.snapshot()).phase).toBe('connecting')
      failed = true
      expect(await f.controller.snapshot()).toMatchObject({ phase: 'error', error: 'delivery', enabled: true })
    } finally { await f.dispose() }
  })

  it('stops live admission even when the OFF choice cannot be written', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret'); await f.controller.setEnabled(true)
      await rm(join(f.directory, 'feishu.json')); await mkdir(join(f.directory, 'feishu.json'))
      await expect(f.controller.setEnabled(false)).rejects.toThrow('disabled choice')
      expect(f.close).toHaveBeenCalledTimes(1)
      expect(await f.controller.snapshot()).toMatchObject({ enabled: false, phase: 'error', error: 'storage' })
    } finally { await f.dispose() }
  })
  it('does not publish settings whose replacement could not be persisted', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret')
      const validate = f.owner.validate
      f.owner.setSecret = async () => {
        await rm(join(f.directory, 'feishu.json')); await mkdir(join(f.directory, 'feishu.json'))
      }
      await expect(f.controller.save(await validate({ ...config, senderId: 'replacement' }), 'new-secret')).rejects.toThrow('could not be saved')
      expect((await f.controller.snapshot()).config?.senderId).toBe(config.senderId)
    } finally { await f.dispose() }
  })
  it('closes a newly connected channel when saving its enabled choice fails', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'secret')
      f.start.mockImplementationOnce(async () => {
        await rm(join(f.directory, 'feishu.json')); await mkdir(join(f.directory, 'feishu.json'))
      })
      await expect(f.controller.setEnabled(true)).rejects.toThrow('enabled choice')
      expect(f.close).toHaveBeenCalledTimes(1)
      expect(await f.controller.snapshot()).toMatchObject({ enabled: false, phase: 'error', error: 'storage' })
    } finally { await f.dispose() }
  })

  it('enforces per-channel listener exclusivity, same-app blank secret reuse, single-use pairing match, and server-derived confirmation', async () => {
    const f = await fixture()
    try {
      await f.controller.save(config, 'saved-secret')
      await f.controller.setEnabled(true)
      // Must never silently stop an active running channel to re-pair.
      await expect(f.controller.beginPairing({ appId: 'app', secret: '' })).rejects.toThrow('Turn off IM')
      expect(f.close).not.toHaveBeenCalled()

      await f.controller.setEnabled(false)
      // Blank secret is refused when changing to a different app ID.
      await expect(f.controller.beginPairing({ appId: 'different-app', secret: '' })).rejects.toThrow('app secret')
      // Blank secret IS allowed for the same saved app ID.
      const first = await f.controller.beginPairing({ appId: 'app', secret: '', expectedChatId: 'expected-chat' })
      expect(first.pairing?.status).toBe('listening')
      expect(first.pairing?.code).toMatch(/^OCTOPUS-[A-Z2-9]{6}-[A-Z2-9]{6}-[A-Z2-9]{6}-[A-Z2-9]{6}$/)
      expect(JSON.stringify(first)).not.toContain('saved-secret')

      // Probes and enables are refused while pairing is listening (no concurrent listeners).
      await expect(f.controller.test()).rejects.toThrow('Cancel active IM pairing')
      await expect(f.controller.setEnabled(true)).rejects.toThrow('Cancel active IM pairing')

      // Replacing with a second attempt closes the first pairing socket cleanly.
      const second = await f.controller.beginPairing({ appId: 'new-app', secret: 'new-secret' })
      expect(f.pairingClose).toHaveBeenCalledTimes(1)
      expect(second.pairing?.attemptId).not.toBe(first.pairing?.attemptId)
      expect(f.getSecret()).toBe('saved-secret')

      // Stale attempt ID cannot cancel or confirm.
      await expect(f.controller.cancelPairing(first.pairing?.attemptId)).rejects.toThrow('no longer active')
      await expect(f.controller.confirmPairing({
        attemptId: first.pairing!.attemptId,
        cwd: '/workspace',
        provider: 'fixture',
        model: 'fixture-model',
      })).rejects.toThrow('stale')

      // Emit matching private DM; consumes single-use challenge and closes transient socket.
      const code = second.pairing!.code!
      f.emitPairing({
        provider: 'feishu',
        appId: 'new-app',
        tenantId: 'detected-tenant',
        chatId: 'detected-chat',
        senderId: 'ou_detected',
        eventId: 'evt-1',
        messageId: 'msg-1',
        createTime: Date.now(),
        chatType: 'p2p',
        text: `  ${code}  `,
      })
      const matched = await f.controller.snapshot()
      expect(matched.pairing).toMatchObject({
        attemptId: second.pairing?.attemptId,
        status: 'matched',
        code: null,
        detected: { appId: 'new-app', tenantId: 'detected-tenant', chatId: 'detected-chat', senderId: 'ou_detected' },
      })
      expect(f.pairingClose).toHaveBeenCalledTimes(2)

      // Duplicate / replay frame after match cannot overwrite detected identity.
      f.emitPairing({
        provider: 'feishu',
        appId: 'new-app',
        tenantId: 'attacker-tenant',
        chatId: 'attacker-chat',
        senderId: 'ou_attacker',
        eventId: 'evt-2',
        messageId: 'msg-2',
        createTime: Date.now(),
        chatType: 'p2p',
        text: code,
      })
      expect((await f.controller.snapshot()).pairing?.detected?.senderId).toBe('ou_detected')

      // Explicit confirmation saves server-derived identity in OFF state and persists the new secret.
      const confirmed = await f.controller.confirmPairing({
        attemptId: second.pairing!.attemptId,
        cwd: '/workspace/new',
        provider: 'fixture',
        model: 'fixture-model',
      })
      expect(confirmed.enabled).toBe(false)
      expect(confirmed.pairing).toBeUndefined()
      expect(confirmed.config).toEqual({
        appId: 'new-app',
        tenantId: 'detected-tenant',
        chatId: 'detected-chat',
        senderId: 'ou_detected',
        cwd: '/workspace/new',
        provider: 'fixture',
        model: 'fixture-model',
      })
      expect(f.getSecret()).toBe('new-secret')

      // Re-confirming the consumed attempt ID fails closed.
      await expect(f.controller.confirmPairing({
        attemptId: second.pairing!.attemptId,
        cwd: '/workspace/new',
        provider: 'fixture',
        model: 'fixture-model',
      })).rejects.toThrow('stale')
    } finally { await f.dispose() }
  })

  it('preserves existing config on pairing expiry, cancel, startup failure, and disposal', async () => {
    let nowMs = 1_000_000
    const f = await fixture({ pairingTimeoutMs: 50, now: () => nowMs })
    try {
      await f.controller.save(config, 'orig-secret')

      // Startup failure preserves existing saved config & secret and redacts SDK error.
      f.pairingStart.mockRejectedValueOnce(new Error('Authorization: secret-leak'))
      await expect(f.controller.beginPairing({ appId: 'app', secret: 'temp-secret' })).rejects.toThrow('IM pairing connection failed')
      expect(f.pairingClose).toHaveBeenCalledTimes(1)
      const afterFailure = await f.controller.snapshot()
      expect(afterFailure.config).toEqual(config)
      expect(afterFailure.pairing?.status).toBe('failed')
      expect(JSON.stringify(afterFailure)).not.toContain('temp-secret')
      expect(JSON.stringify(afterFailure)).not.toContain('Authorization')
      expect(f.getSecret()).toBe('orig-secret')

      // Expiry closes transport, wipes challenge code, and preserves saved config.
      const started = await f.controller.beginPairing({ appId: 'app', secret: 'temp-secret-2' })
      const expiredCode = started.pairing!.code!
      nowMs += 60
      const expired = await f.controller.snapshot()
      expect(expired.pairing?.status).toBe('expired')
      expect(expired.pairing?.code).toBeNull()
      expect(expired.config).toEqual(config)
      // Late DM after expiry does not match.
      f.emitPairing({
        provider: 'feishu',
        appId: 'app',
        tenantId: 'org',
        chatId: 'chat',
        senderId: 'ou_late',
        eventId: 'evt-late',
        messageId: 'msg-late',
        createTime: Date.now(),
        chatType: 'p2p',
        text: expiredCode,
      })
      expect((await f.controller.snapshot()).pairing?.status).toBe('expired')

      // Explicit cancel closes transport and preserves existing config.
      const cancelling = await f.controller.beginPairing({ appId: 'app', secret: '' })
      const cancelled = await f.controller.cancelPairing(cancelling.pairing?.attemptId)
      expect(cancelled.pairing?.status).toBe('cancelled')
      expect(cancelled.pairing?.code).toBeNull()
      expect(cancelled.config).toEqual(config)
      expect(f.getSecret()).toBe('orig-secret')
    } finally { await f.dispose() }
  })

  it('expires matched pairing identity and transient secret when clock passes timeout, and cleans up close-during-start', async () => {
    let nowMs = 2_000_000
    const f = await fixture({ pairingTimeoutMs: 100, now: () => nowMs })
    try {
      const started = await f.controller.beginPairing({ appId: 'app-new', secret: 'transient-secret' })
      f.emitPairing({
        provider: 'feishu',
        appId: 'app-new',
        tenantId: 'org-1',
        chatId: 'chat-1',
        senderId: 'ou_1',
        eventId: 'evt-match-expire',
        messageId: 'msg-match-expire',
        createTime: nowMs,
        chatType: 'p2p',
        text: started.pairing!.code!,
      })
      const matched = await f.controller.snapshot()
      expect(matched.pairing?.status).toBe('matched')
      expect(matched.pairing?.detected?.senderId).toBe('ou_1')

      // Advance fake clock past timeout while matched and unconfirmed.
      nowMs += 101
      const expired = await f.controller.snapshot()
      expect(expired.pairing?.status).toBe('expired')
      expect(expired.pairing?.detected).toBeNull()
      expect(expired.pairing?.code).toBeNull()

      // confirmPairing must also enforce expiry and write neither config nor secret.
      await expect(f.controller.confirmPairing({
        attemptId: started.pairing!.attemptId,
        cwd: '/workspace',
        provider: 'fixture',
        model: 'fixture-model',
      })).rejects.toThrow('expired')
      expect(f.getSecret()).toBe('')
      expect(await f.owner.hasSecret('feishu')).toBe(false)
      expect((await f.controller.snapshot()).config).toBeNull()

      // Close while pairing start() is still in flight must close the created transport and reject cleanly.
      let releaseStart!: () => void
      const startBlocked = new Promise<void>((resolve) => { releaseStart = resolve })
      f.pairingStart.mockImplementationOnce(() => startBlocked)
      const inFlight = f.controller.beginPairing({ appId: 'app-closing', secret: 'closing-secret' })
      await vi.waitFor(() => { expect(f.pairingStart).toHaveBeenCalledTimes(2) })
      const closing = f.controller.close()
      releaseStart()
      await expect(inFlight).rejects.toThrow('IM settings are closed')
      await closing
      expect(f.pairingClose).toHaveBeenCalledTimes(2)
    } finally { await f.dispose() }
  })

  it('retains pairing transport ownership on close() rejection and blocks concurrent pairing, probe, enable, and confirm until retry closes', async () => {
    const nowMs = 3_000_000
    const f = await fixture({ pairingTimeoutMs: 5_000, now: () => nowMs })
    try {
      await f.controller.save(config, 'orig-secret')

      // Case 1: Explicit cancelPairing with transport.close() rejecting.
      const started = await f.controller.beginPairing({ appId: 'app', secret: '' })
      f.pairingClose.mockRejectedValueOnce(new Error('raw socket stuck secret-token'))
      await expect(f.controller.cancelPairing(started.pairing?.attemptId)).rejects.toThrow('IM pairing shutdown failed')

      const stuck = await f.controller.snapshot()
      expect(stuck.pairing?.error).toBe('shutdown')
      expect(JSON.stringify(stuck)).not.toContain('secret-token')

      // While stuck, beginPairing, test, and setEnabled(true) MUST refuse without opening a second transport.
      const createPairingCallsBefore = vi.mocked(f.owner.createPairing).mock.calls.length
      const createCallsBefore = vi.mocked(f.owner.create).mock.calls.length
      await expect(f.controller.beginPairing({ appId: 'app', secret: '' })).rejects.toThrow('retry cancelling pairing')
      await expect(f.controller.test()).rejects.toThrow('retry cancelling pairing')
      await expect(f.controller.setEnabled(true)).rejects.toThrow('retry cancelling pairing')
      expect(vi.mocked(f.owner.createPairing).mock.calls.length).toBe(createPairingCallsBefore)
      expect(vi.mocked(f.owner.create).mock.calls.length).toBe(createCallsBefore)

      // Retry cancelPairing once close() resolves -> clears ownership and unblocks operations.
      const cleared = await f.controller.cancelPairing(started.pairing?.attemptId)
      expect(cleared.pairing?.status).toBe('cancelled')
      expect(cleared.pairing?.error).toBeNull()

      // Case 2: Background teardown rejection on match keeps ownership, avoids unhandled rejection, blocks new ops, and recovers on retry.
      const second = await f.controller.beginPairing({ appId: 'app', secret: '' })
      f.pairingClose.mockRejectedValueOnce(new Error('bg close failed'))
      f.emitPairing({
        provider: 'feishu',
        appId: 'app',
        tenantId: 'org',
        chatId: 'private-chat',
        senderId: 'operator',
        eventId: 'evt-bg-close',
        messageId: 'msg-bg-close',
        createTime: nowMs,
        chatType: 'p2p',
        text: second.pairing!.code!,
      })
      await vi.waitFor(async () => {
        expect((await f.controller.snapshot()).pairing?.error).toBe('shutdown')
      })
      await expect(f.controller.beginPairing({ appId: 'app', secret: '' })).rejects.toThrow('retry cancelling pairing')
      await expect(f.controller.test()).rejects.toThrow('retry cancelling pairing')
      await expect(f.controller.setEnabled(true)).rejects.toThrow('retry cancelling pairing')

      // Retrying cancelPairing closes definitively and restores normal operation.
      const recovered = await f.controller.cancelPairing(second.pairing?.attemptId)
      expect(recovered.pairing?.error).toBeNull()
      const third = await f.controller.beginPairing({ appId: 'app', secret: '' })
      expect(third.pairing?.status).toBe('listening')
    } finally { await f.dispose() }
  })

  it('preserves prior usable binding and credentials (including no-secret state) on confirmPairing write or credential failures and retries deterministically', async () => {
    const f = await fixture({ pairingTimeoutMs: 60_000 })
    try {
      // Sub-case A: Fresh channel with NO prior secret; forced config-write failure leaves no secret and no file, and retry succeeds.
      const fresh = await f.controller.beginPairing({ appId: 'app-a', secret: 'secret-a' })
      f.emitPairing({
        provider: 'feishu',
        appId: 'app-a',
        tenantId: 'org-a',
        chatId: 'chat-a',
        senderId: 'ou_a',
        eventId: 'evt-a',
        messageId: 'msg-a',
        createTime: Date.now(),
        chatType: 'p2p',
        text: fresh.pairing!.code!,
      })
      await chmod(f.directory, 0o500)
      try {
        await expect(f.controller.confirmPairing({
          attemptId: fresh.pairing!.attemptId,
          cwd: '/workspace/a',
          provider: 'fixture',
          model: 'fixture-model',
        })).rejects.toThrow('IM settings could not be saved')
      } finally {
        await chmod(f.directory, 0o700)
      }
      expect(await f.owner.hasSecret('feishu')).toBe(false)
      expect(f.getSecret()).toBe('')
      expect((await f.controller.snapshot()).pairing?.status).toBe('matched')

      // Deterministic retry succeeds after directory becomes writable again.
      const committedA = await f.controller.confirmPairing({
        attemptId: fresh.pairing!.attemptId,
        cwd: '/workspace/a',
        provider: 'fixture',
        model: 'fixture-model',
      })
      expect(committedA.config?.appId).toBe('app-a')
      expect(f.getSecret()).toBe('secret-a')

      // Sub-case B: Re-pair to App B; forced config-write failure preserves App A config AND secret-a intact.
      const rePair = await f.controller.beginPairing({ appId: 'app-b', secret: 'secret-b' })
      f.emitPairing({
        provider: 'feishu',
        appId: 'app-b',
        tenantId: 'org-b',
        chatId: 'chat-b',
        senderId: 'ou_b',
        eventId: 'evt-b',
        messageId: 'msg-b',
        createTime: Date.now(),
        chatType: 'p2p',
        text: rePair.pairing!.code!,
      })
      await chmod(f.directory, 0o500)
      try {
        await expect(f.controller.confirmPairing({
          attemptId: rePair.pairing!.attemptId,
          cwd: '/workspace/b',
          provider: 'fixture',
          model: 'fixture-model',
        })).rejects.toThrow('IM settings could not be saved')
      } finally {
        await chmod(f.directory, 0o700)
      }
      expect(f.getSecret()).toBe('secret-a')
      const diskAfterConfigFail = storedMetaSchema.parse(JSON.parse(await readFile(join(f.directory, 'feishu.json'), 'utf8')))
      expect(diskAfterConfigFail.enabled).toBe(false)
      expect((await f.controller.snapshot()).config?.appId).toBe('app-a')

      // Sub-case C: Forced credential-write failure rolls back feishu.json to App A and preserves secret-a, then retry succeeds.
      const originalSetSecret = f.owner.setSecret
      f.owner.setSecret = async () => { throw new Error('credential store unavailable') }
      await expect(f.controller.confirmPairing({
        attemptId: rePair.pairing!.attemptId,
        cwd: '/workspace/b',
        provider: 'fixture',
        model: 'fixture-model',
      })).rejects.toThrow('IM credentials could not be saved')
      f.owner.setSecret = originalSetSecret
      expect(f.getSecret()).toBe('secret-a')
      expect((await f.controller.snapshot()).config?.appId).toBe('app-a')
      const rolledBack = JSON.parse(await readFile(join(f.directory, 'feishu.json'), 'utf8')) as { config: ConnectionConfig }
      expect(rolledBack.config.appId).toBe('app-a')

      // Deterministic retry commits App B and secret-b cleanly.
      const committedB = await f.controller.confirmPairing({
        attemptId: rePair.pairing!.attemptId,
        cwd: '/workspace/b',
        provider: 'fixture',
        model: 'fixture-model',
      })
      expect(committedB.config?.appId).toBe('app-b')
      expect(committedB.pairing).toBeUndefined()
      expect(f.getSecret()).toBe('secret-b')
    } finally {
      await chmod(f.directory, 0o700).catch(() => undefined)
      await f.dispose()
    }
  })

})
