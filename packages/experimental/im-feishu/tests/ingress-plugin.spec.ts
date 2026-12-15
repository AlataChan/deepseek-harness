import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import type { ApprovalActionId } from '../src/approval-actions.ts'
import { apply as applyIngressPlugin, runIngressDispatchPass } from '../src/ingress-plugin.ts'
import { emitFatalDiagnostic, formatRedactedDiagnosticError, redactDiagnosticText } from '../src/fatal-diagnostics.ts'
import { IpcNotAdmittedError, IpcSecondWriterRefusedError, TenantIpcClient } from '../src/ipc.ts'
import { IngressService, type ImReplySender } from '../src/ingress.ts'
import { InteractionIngress, publishedInteractionDomain } from '../src/interaction-ingress.ts'
import { PUBLICATION_APPROVAL_CARD_KIND } from '../src/publication-card.ts'
import { ingressPublicationConfigSchema, PublicationIngressBridge } from '../src/publication-ingress.ts'
import { ImWriterLease } from '../src/writer-lease.ts'
import type { IncomingImMessage } from '../src/types.ts'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import { encodeOperatorBindingKey, IngressStorage, ingressDomainSpec, type OperatorBindingRecord } from '../src/storage.ts'

describe('IngressPlugin (Tool-free ingress service)', () => {
  it('initializes with writer lease, authorizes bindings, and admits inbound messages', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ingress-plugin-state-')))
    await chmod(stateDir, 0o700)

    const ctx = new Context()
    try {
      await ctx.plugin(Storage)

      let replySent = false
      const mockReplySender: ImReplySender = {
        sendReply: () => {
          replySent = true
          return Promise.resolve({ messageId: 'om_12345' })
        },
      }

      const operatorBinding = {
        bindingKey: encodeOperatorBindingKey('feishu', 'app_1', 'tenant_1', 'chat_1', 'user_1'),
        operatorId: 'operator_alice',
        targetTenantId: 'tenant_alpha',
        provider: 'feishu' as const,
        appId: 'app_1',
        tenantId: 'tenant_1',
        chatId: 'chat_1',
        senderId: 'user_1',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }

      await applyIngressPlugin(
        ctx,
        {
          stateDirectory: stateDir,
          tenants: {
            tenant_alpha: {
              socketPath: join(stateDir, 'tenant.sock'),
            },
          },
          operatorBindings: [operatorBinding],
          maxStoredDeliveries: 100,
          maxPendingAdmissions: 10,
          maxPromptBytes: 4096,
          maxReplyBytes: 4096,
          maxEventAgeMs: 60000,
          maxFutureSkewMs: 5000,
          maxOutboxAttempts: 3,
          dispatchIntervalMs: 0, // Manual pumping in test
        },
        {
          replySender: mockReplySender,
          clientFactory: (targetTenantId, endpoint) =>
            new TenantIpcClient({
              socketPath: endpoint.socketPath,
              ingressId: 'ingress-main',
              targetTenantId,
            }),
        },
      )

      const ingress = ctx.imIngress
      expect(Boolean(ingress)).toBe(true)

      // 1. Valid incoming message
      const validMsg: IncomingImMessage = {
        provider: 'feishu',
        appId: 'app_1',
        tenantId: 'tenant_1',
        chatId: 'chat_1',
        senderId: 'user_1',
        eventId: 'evt_1',
        messageId: 'msg_1',
        createTime: Date.now(),
        chatType: 'p2p',
        text: 'Hello coordinator',
      }

      const result1 = await ingress.handleIncomingMessage(validMsg)
      expect(result1.duplicate).toBe(false)
      expect(typeof result1.requestId).toBe('string')

      // 2. Duplicate incoming message
      const result2 = await ingress.handleIncomingMessage(validMsg)
      expect(result2.duplicate).toBe(true)
      expect(result2.requestId).toBe(result1.requestId)

      // 3. Unauthorized sender message is rejected
      const unauthorizedMsg: IncomingImMessage = {
        provider: 'feishu',
        appId: 'app_1',
        tenantId: 'tenant_1',
        chatId: 'chat_1',
        senderId: 'user_unauthorized',
        eventId: 'evt_2',
        messageId: 'msg_2',
        createTime: Date.now(),
        chatType: 'p2p',
        text: 'Unwanted message',
      }
      await expect(ingress.handleIncomingMessage(unauthorizedMsg)).rejects.toThrow(
        /No active operator binding/,
      )

      // Teardown
      await ctx.fiber.dispose()
      expect(replySent).toBe(false) // No reply was pumped in this unit test
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('revokes a stored binding on restart without sending, reactivating, or retargeting', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ingress-revoke-')))
    await chmod(stateDir, 0o700)
    const primary = binding({ chatId: 'chat_primary', senderId: 'ou_primary', operatorId: 'operator_primary' })
    const unrelated = binding({ chatId: 'chat_unrelated', senderId: 'ou_unrelated', operatorId: 'operator_unrelated' })
    const mismatch = binding({ chatId: 'chat_mismatch', senderId: 'ou_mismatch', operatorId: 'operator_kept' })
    const alreadyRevoked = binding({
      chatId: 'chat_revoked', senderId: 'ou_revoked', operatorId: 'operator_revoked', revokedAt: '2020-01-01T00:00:00.000Z',
    })
    let sends = 0
    const replySender: ImReplySender = { sendReply: () => { sends += 1; return Promise.resolve({ messageId: 'om_held' }) } }
    const endpoint = { socketPath: join(stateDir, 'tenant.sock') }
    const deps = {
      replySender,
      clientFactory: (targetTenantId: string, config: { socketPath: string }) => new TenantIpcClient({
        socketPath: config.socketPath, ingressId: 'ingress-revoke', targetTenantId,
      }),
    }
    const ctx = new Context()
    try {
      await ctx.plugin(Storage)
      await applyIngressPlugin(ctx, {
        ingressId: 'ingress-revoke', stateDirectory: stateDir, dispatchIntervalMs: 0,
        tenants: { tenant_alpha: endpoint },
        operatorBindings: [primary, unrelated, mismatch],
      }, deps)
      await ctx.fiber.dispose()
      const stored = await openStoredIngress(stateDir)
      const deliveryKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: 'app_1', tenantId: 'tenant_1', chatId: 'chat_primary', senderId: 'ou_primary', eventId: 'evt_held',
      })
      await stored.storage.recordDeliveryReceived({
        deliveryKey, operatorId: primary.operatorId, targetTenantId: primary.targetTenantId, prompt: 'held checklist',
      })
      await stored.storage.completeWithReply(deliveryKey, 'session-held', 'held reply')
      await stored.storage.putBinding(alreadyRevoked)
      await stored.close()
      const restarted = new Context()
      await restarted.plugin(Storage)
      await applyIngressPlugin(restarted, {
        ingressId: 'ingress-revoke', stateDirectory: stateDir, dispatchIntervalMs: 0,
        tenants: { tenant_alpha: endpoint, tenant_other: endpoint },
        operatorBindings: [
          { ...primary, revokedAt: '2026-11-28T00:00:00.000Z' },
          { ...alreadyRevoked, revokedAt: null },
          { ...mismatch, operatorId: 'operator_other', targetTenantId: 'tenant_other', revokedAt: '2026-11-28T00:00:00.000Z' },
          binding({ chatId: 'chat_fresh', senderId: 'ou_fresh', operatorId: 'operator_fresh', revokedAt: '2026-11-28T00:00:00.000Z' }),
        ],
      }, deps)
      const ingress = restarted.imIngress
      await ingress.dispatchPending()
      expect(sends).toBe(0)
      await expect(ingress.handleIncomingMessage(message('ou_primary', 'chat_primary', 'evt_new'))).rejects.toThrow(/No active operator binding/)
      const admitted = await ingress.handleIncomingMessage(message('ou_unrelated', 'chat_unrelated', 'evt_unrelated'))
      expect(admitted.duplicate).toBe(false)
      await restarted.fiber.dispose()
      const viewed = await openStoredIngress(stateDir)
      expect(viewed.storage.getDelivery(deliveryKey)?.outboxStatus).toBe('failed')
      expect(viewed.storage.getDelivery(deliveryKey)?.outboxError).toBe('Operator binding revoked')
      expect(viewed.storage.getBinding(primary.bindingKey)?.revokedAt).not.toBeNull()
      expect(viewed.storage.getBinding(primary.bindingKey)?.operatorId).toBe('operator_primary')
      expect(viewed.storage.getBinding(unrelated.bindingKey)?.revokedAt).toBeNull()
      expect(viewed.storage.getBinding(alreadyRevoked.bindingKey)?.revokedAt).toBe('2020-01-01T00:00:00.000Z')
      expect(viewed.storage.getBinding(mismatch.bindingKey)).toMatchObject({
        operatorId: 'operator_kept', targetTenantId: 'tenant_alpha',
      })
      expect(viewed.storage.getBinding(mismatch.bindingKey)?.revokedAt).not.toBeNull()
      const fresh = binding({ chatId: 'chat_fresh', senderId: 'ou_fresh', operatorId: 'operator_fresh', revokedAt: '2026-11-28T00:00:00.000Z' })
      expect(viewed.storage.getBinding(fresh.bindingKey)?.revokedAt).toBe('2026-11-28T00:00:00.000Z')
      await viewed.close()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('polls established interactions when one tenant writer or admission is busy', async () => {
    let polls = 0
    const deferredErrors: unknown[] = []
    const deferredWriter = await runIngressDispatchPass(
      () => Promise.reject(new IpcSecondWriterRefusedError('tenant writer is still draining')),
      async () => { polls += 1 },
      (error) => { deferredErrors.push(error) },
    )
    expect(deferredWriter).toBe(true)
    expect(polls).toBe(1)

    const deferredNotAdmitted = await runIngressDispatchPass(
      () => Promise.reject(new IpcNotAdmittedError('Team roster is still initializing')),
      async () => { polls += 1 },
      (error) => { deferredErrors.push(error) },
    )
    expect(deferredNotAdmitted).toBe(true)
    expect(polls).toBe(2)
    expect(deferredErrors).toHaveLength(2)

    await expect(runIngressDispatchPass(() => Promise.reject(new Error('[ERR_OPERATION_FAILED] tenant offline')), async () => { polls += 1 }))
      .rejects.toThrow('tenant offline')
    expect(polls).toBe(2)
  })

  it('defers a tenant IPC reset during dispatch or publication polling without restarting ingress', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const deferred: unknown[] = []
    const poll = vi.fn(async () => undefined)
    const recordDeferral = (error: unknown) => deferred.push(error)
    const disconnect = async () => { throw reset }
    await expect(runIngressDispatchPass(disconnect, poll, recordDeferral)).resolves.toBe(true)
    expect(poll).toHaveBeenCalledOnce()
    await expect(runIngressDispatchPass(async () => undefined, disconnect, recordDeferral)).resolves.toBe(true)
    expect(deferred).toEqual([reset, reset])
  })

  it('emits actionable redacted fatal diagnostics to stderr before appExit(1) on unrecoverable dispatch failure', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ingress-fatal-')))
    await chmod(stateDir, 0o700)
    const stderrLines: string[] = []
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    })
    const exitCodes: number[] = []
    const exitReached = Promise.withResolvers<number>()
    let onReadyCallback: (() => void) | undefined
    const ctx = new Context()
    try {
      await ctx.plugin(Storage)
      ctx.provide('appExit' as never, ((code: number) => {
        exitCodes.push(code)
        exitReached.resolve(code)
      }) as never)
      ctx.provide('appReady' as never, {
        onReady(cb: () => void) {
          onReadyCallback = cb
          return () => { onReadyCallback = undefined }
        },
      } as never)

      const opBinding = binding({ chatId: 'chat_fatal', senderId: 'ou_fatal', operatorId: 'operator_fatal' })
      await applyIngressPlugin(ctx, {
        ingressId: 'ingress-fatal', stateDirectory: stateDir, dispatchIntervalMs: 10,
        tenants: { tenant_alpha: { socketPath: join(stateDir, 'tenant.sock') } },
        operatorBindings: [opBinding],
      }, {
        replySender: { sendReply: () => Promise.resolve({ messageId: 'om' }) },
        clientFactory: () => {
          throw new Error(
            '[ERR_OPERATION_FAILED] connect failed Bearer topsecret123 sk-1234567890abcdef app_secret=mysecret /etc/dsh-im/ingress.env /Users/alice/private.txt',
          )
        },
      })

      await ctx.imIngress.handleIncomingMessage(message('ou_fatal', 'chat_fatal', 'evt-fatal-1'))
      onReadyCallback?.()
      const code = await exitReached.promise
      expect(code).toBe(1)
      expect(exitCodes).toEqual([1])
      const output = stderrLines.join('')
      expect(output).toContain('[im-ingress] IM ingress dispatch failed:')
      expect(output).toContain('[ERR_OPERATION_FAILED]')
      expect(output).not.toContain('topsecret123')
      expect(output).not.toContain('sk-1234567890abcdef')
      expect(output).not.toContain('mysecret')
      expect(output).not.toContain('/etc/dsh-im/ingress.env')
      expect(output).not.toContain('/Users/alice/private.txt')
      expect(output).toContain('[REDACTED]')
      expect(output).toContain('[PATH]')
    } finally {
      stderrSpy.mockRestore()
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('redacts secrets, paths, aggregate chains, circular causes, and handles broken stderr sinks', () => {
    const cleaned = redactDiagnosticText(
      'line1\nBearer abc.def_123 cli_abcdef12345678 t-1234567890abcdef https://x.test?token=tok1&key=k2 password="pw" /home/u/file',
    )
    expect(cleaned).not.toContain('\n')
    expect(cleaned).not.toContain('abc.def_123')
    expect(cleaned).not.toContain('cli_abcdef12345678')
    expect(cleaned).not.toContain('t-1234567890abcdef')
    expect(cleaned).not.toContain('tok1')
    expect(cleaned).not.toContain('k2')
    expect(cleaned).not.toContain('pw')
    expect(cleaned).not.toContain('/home/u/file')

    const rootCause = Object.assign(new Error('socket refused at /root/secret.sock'), { code: 'ECONNREFUSED' })
    const agg = new AggregateError([
      new Error('first failure', { cause: rootCause }),
      'raw secret=abc string',
      { rawObj: 'must not dump' },
    ], 'dispatch aggregate')
    const formatted = formatRedactedDiagnosticError(agg)
    expect(formatted).toContain('AggregateError:')
    expect(formatted).toContain('[ECONNREFUSED]')
    expect(formatted).toContain('[PATH]')
    expect(formatted).not.toContain('/root/secret.sock')
    expect(formatted).not.toContain('must not dump')
    expect(formatted).toContain('non-Error failure')

    const cycle = new Error('loop')
    Object.defineProperty(cycle, 'cause', { value: cycle })
    expect(formatRedactedDiagnosticError(cycle)).toContain('[circular cause]')

    // Broken stderr sink must not throw.
    expect(() => {
      emitFatalDiagnostic('im-runtime', 'fatal', new Error('boom'), () => { throw new Error('EPIPE') })
    }).not.toThrow()
  })

  it('releases SQLite and ImWriterLease cleanly on healthy shutdown and on mid-connect shutdown when dispatchPending rejects', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ingress-midconnect-')))
    await chmod(stateDir, 0o700)
    const opBinding = binding({ chatId: 'chat_mc', senderId: 'ou_mc', operatorId: 'operator_mc' })
    const makeGatedClientFactory = (
      onConnectEntered: () => void,
      connectGate: Promise<void>,
      onClose: () => void,
    ) => (targetTenantId: string, endpoint: { readonly socketPath: string }) => {
      const client = new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'ingress-midconnect',
        targetTenantId,
      })
      let connected = false
      vi.spyOn(client, 'isConnected').mockImplementation(() => connected)
      vi.spyOn(client, 'connect').mockImplementation(async () => {
        onConnectEntered()
        await connectGate
        connected = true
        return {
          id: 'init-mc',
          type: 'init_ack' as const,
          protocolVersion: 1,
          tenantId: targetTenantId,
          status: 'ready' as const,
        }
      })
      vi.spyOn(client, 'close').mockImplementation(() => {
        connected = false
        onClose()
        return Promise.resolve()
      })
      return client
    }

    try {
      // 1. Healthy shutdown control: mount, admit a message, dispose cleanly, reacquire lease & verify SQLite quiescence.
      const healthyCtx = new Context()
      const healthyErrors: unknown[] = []
      await healthyCtx.plugin(Storage)
      vi.spyOn(healthyCtx.logger, 'error').mockImplementation((...args: unknown[]) => {
        healthyErrors.push(args)
      })
      await applyIngressPlugin(healthyCtx, {
        ingressId: 'ingress-midconnect',
        stateDirectory: stateDir,
        dispatchIntervalMs: 0,
        tenants: { tenant_alpha: { socketPath: join(stateDir, 'tenant.sock') } },
        operatorBindings: [opBinding],
      }, {
        replySender: { sendReply: () => Promise.resolve({ messageId: 'om_healthy' }) },
        clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
          socketPath: endpoint.socketPath,
          ingressId: 'ingress-midconnect',
          targetTenantId,
        }),
      })
      const admittedControl = await healthyCtx.imIngress.handleIncomingMessage(message('ou_mc', 'chat_mc', 'evt-mc-control'))
      await healthyCtx.fiber.dispose()
      expect(healthyErrors).toHaveLength(0)
      const controlLease = await ImWriterLease.acquire(stateDir)
      await controlLease.release()
      const controlView = await openStoredIngress(stateDir)
      expect(controlView.storage.getDelivery(admittedControl.deliveryKey)?.status).toBe('received')
      await controlView.close()

      // 2. Mid-connect shutdown (both connect resolving cleanly -> assertAccepting() throws 'IM ingress is closed',
      //    and connect rejecting with ECONNREFUSED -> client.close() succeeds): SQLite closes & lease releases cleanly.
      for (const mode of ['resolve_after_close', 'reject_econnrefused'] as const) {
        const connectEntered = Promise.withResolvers<undefined>()
        const releaseConnect = Promise.withResolvers<undefined>()
        const loggedErrors: unknown[] = []
        const stderrLines: string[] = []
        const exitCodes: number[] = []
        let clientCloseCalls = 0
        let onReadyCallback: (() => void) | undefined
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
          stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
          return true
        })
        const ctx = new Context()
        try {
          await ctx.plugin(Storage)
          vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
            loggedErrors.push(args)
          })
          ctx.provide('appExit' as never, ((code: number) => {
            exitCodes.push(code)
          }) as never)
          ctx.provide('appReady' as never, {
            onReady(cb: () => void) {
              onReadyCallback = cb
              return () => { onReadyCallback = undefined }
            },
          } as never)

          await applyIngressPlugin(ctx, {
            ingressId: 'ingress-midconnect',
            stateDirectory: stateDir,
            dispatchIntervalMs: 10,
            shutdownTimeoutMs: 5_000,
            tenants: { tenant_alpha: { socketPath: join(stateDir, 'tenant.sock') } },
            operatorBindings: [opBinding],
          }, {
            replySender: { sendReply: () => Promise.resolve({ messageId: 'om_mc' }) },
            clientFactory: makeGatedClientFactory(
              () => { connectEntered.resolve(undefined) },
              releaseConnect.promise,
              () => { clientCloseCalls += 1 },
            ),
          })

          const admitted = await ctx.imIngress.handleIncomingMessage(message('ou_mc', 'chat_mc', `evt-mc-${mode}`))
          onReadyCallback?.()
          await connectEntered.promise

          const disposePromise = ctx.fiber.dispose()
          // While connect() is genuinely still pending, ImWriterLease MUST stay held.
          await expect(ImWriterLease.acquire(stateDir)).rejects.toThrow(/(EAGAIN|flock failed|Exclusive lease)/)

          if (mode === 'resolve_after_close') {
            releaseConnect.resolve(undefined)
          } else {
            releaseConnect.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
          }
          await disposePromise

          expect(clientCloseCalls).toBeGreaterThanOrEqual(1)
          expect(exitCodes).toEqual([])
          expect(loggedErrors).toHaveLength(0)
          expect(stderrLines.join('')).toBe('')

          const reacquired = await ImWriterLease.acquire(stateDir)
          await reacquired.release()

          const reopened = await openStoredIngress(stateDir)
          expect(reopened.storage.getDelivery(admitted.deliveryKey)?.status).toBe('received')
          await reopened.close()
        } finally {
          stderrSpy.mockRestore()
          releaseConnect.resolve(undefined)
          await ctx.fiber.dispose().catch(() => undefined)
        }
      }

      // 3. Re-mounting ingress on the same state directory after mid-connect shutdown succeeds cleanly.
      const restarted = new Context()
      await restarted.plugin(Storage)
      await applyIngressPlugin(restarted, {
        ingressId: 'ingress-midconnect',
        stateDirectory: stateDir,
        dispatchIntervalMs: 0,
        tenants: { tenant_alpha: { socketPath: join(stateDir, 'tenant.sock') } },
        operatorBindings: [opBinding],
      }, {
        replySender: { sendReply: () => Promise.resolve({ messageId: 'om_restart' }) },
        clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
          socketPath: endpoint.socketPath,
          ingressId: 'ingress-midconnect',
          targetTenantId,
        }),
      })
      await restarted.fiber.dispose()
      const finalLease = await ImWriterLease.acquire(stateDir)
      await finalLease.release()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('releases SQLite and ImWriterLease when interactions and publication poll passes reject during shutdown, and holds resources past deadline when work hangs', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ingress-poll-close-')))
    await chmod(stateDir, 0o700)
    const opBinding = binding({ chatId: 'chat_poll', senderId: 'ou_poll', operatorId: 'operator_poll' })
    const deliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: 'app_1',
      tenantId: 'tenant_1',
      chatId: 'chat_poll',
      senderId: 'ou_poll',
      eventId: 'evt_poll_inflight',
    })
    const interactionCfg = { locale: 'en' as const, maxRecords: 32, maxPendingCallbacks: 8, maxCardBytes: 16_384 }
    const fakeFeishuDeps = {
      fetchFn: () => Promise.resolve(Response.json({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 })),
      clientFactory: {
        createEventDispatcher: () => ({
          register() { return this },
          invoke: () => Promise.resolve({ code: 0 }),
        }),
        createWSClient: () => ({
          start: () => Promise.resolve(),
          close: () => {},
          getConnectionStatus: () => ({ state: 'connected' as const }),
        }),
      },
    }

    try {
      // Part A1: Shipped PublicationIngressBridge.pollPending() mid-connect shutdown (0 deliveries so dispatchPending
      // does not connect; pollPending enters provider.getClient directly and rejects when dispose triggers assertAccepting).
      const pubConnectEntered = Promise.withResolvers<undefined>()
      const pubReleaseConnect = Promise.withResolvers<undefined>()
      const pubLoggedErrors: unknown[] = []
      const pubStderrLines: string[] = []
      let pubOnReady: (() => void) | undefined
      const pubStderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
        pubStderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      })
      const pubCtx = new Context()
      try {
        await pubCtx.plugin(Storage)
        vi.spyOn(pubCtx.logger, 'error').mockImplementation((...args: unknown[]) => {
          pubLoggedErrors.push(args)
        })
        pubCtx.provide('appExit' as never, (() => {}) as never)
        pubCtx.provide('appReady' as never, {
          onReady(cb: () => void) {
            pubOnReady = cb
            return () => { pubOnReady = undefined }
          },
        } as never)

        await applyIngressPlugin(pubCtx, {
          ingressId: 'ingress-poll-close',
          stateDirectory: stateDir,
          dispatchIntervalMs: 10,
          shutdownTimeoutMs: 5_000,
          tenants: { tenant_alpha: { socketPath: join(stateDir, 'tenant.sock') } },
          operatorBindings: [opBinding],
          channel: { kind: 'feishu', appId: 'app_1', appSecret: 'sec_poll' },
          interactions: interactionCfg,
          publication: { targetTenantId: 'tenant_alpha', expectedAppId: 'app_1', expectedTenantId: 'tenant_1', locale: 'en' },
        }, {
          feishu: fakeFeishuDeps,
          clientFactory: (targetTenantId, endpoint) => {
            const client = new TenantIpcClient({
              socketPath: endpoint.socketPath,
              ingressId: 'ingress-poll-close',
              targetTenantId,
            })
            let connected = false
            vi.spyOn(client, 'isConnected').mockImplementation(() => connected)
            vi.spyOn(client, 'connect').mockImplementation(async () => {
              pubConnectEntered.resolve(undefined)
              await pubReleaseConnect.promise
              connected = true
              return {
                id: 'init-pub-close',
                type: 'init_ack' as const,
                protocolVersion: 1,
                tenantId: targetTenantId,
                status: 'ready' as const,
              }
            })
            vi.spyOn(client, 'close').mockImplementation(() => {
              connected = false
              return Promise.resolve()
            })
            return client
          },
        })

        pubOnReady?.()
        await pubConnectEntered.promise
        const disposePromise = pubCtx.fiber.dispose()
        pubReleaseConnect.resolve(undefined)
        await disposePromise

        expect(pubLoggedErrors).toHaveLength(0)
        expect(pubStderrLines.join('')).toBe('')
        const pubLease = await ImWriterLease.acquire(stateDir)
        await pubLease.release()
      } finally {
        pubStderrSpy.mockRestore()
        pubReleaseConnect.resolve(undefined)
        await pubCtx.fiber.dispose().catch(() => undefined)
      }

      // Seed one in_flight Feishu delivery so InteractionIngress.pollPending() actively invokes client.listInteractions().
      const stored = await openStoredIngress(stateDir)
      await stored.storage.recordDeliveryReceived({
        deliveryKey,
        operatorId: opBinding.operatorId,
        targetTenantId: opBinding.targetTenantId,
        prompt: 'in flight interaction delivery',
      })
      await stored.storage.updateDeliveryStatus(deliveryKey, 'in_flight', 'session-poll-1')
      await stored.close()

      // Part A2: Shipped InteractionIngress.pollPending() mid-listInteractions rejection during shutdown.
      const listEntered = Promise.withResolvers<undefined>()
      const releaseList = Promise.withResolvers<never>()
      const loggedErrors: unknown[] = []
      const stderrLines: string[] = []
      let onReadyCallback: (() => void) | undefined
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
        stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      })
      const ctx = new Context()
      try {
        await ctx.plugin(Storage)
        vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
          loggedErrors.push(args)
        })
        ctx.provide('appExit' as never, (() => {}) as never)
        ctx.provide('appReady' as never, {
          onReady(cb: () => void) {
            onReadyCallback = cb
            return () => { onReadyCallback = undefined }
          },
        } as never)

        await applyIngressPlugin(ctx, {
          ingressId: 'ingress-poll-close',
          stateDirectory: stateDir,
          dispatchIntervalMs: 10,
          shutdownTimeoutMs: 5_000,
          tenants: { tenant_alpha: { socketPath: join(stateDir, 'tenant.sock') } },
          operatorBindings: [opBinding],
          channel: { kind: 'feishu', appId: 'app_1', appSecret: 'sec_poll' },
          interactions: interactionCfg,
          publication: { targetTenantId: 'tenant_alpha', expectedAppId: 'app_1', expectedTenantId: 'tenant_1', locale: 'en' },
        }, {
          feishu: fakeFeishuDeps,
          clientFactory: (targetTenantId, endpoint) => {
            const client = new TenantIpcClient({
              socketPath: endpoint.socketPath,
              ingressId: 'ingress-poll-close',
              targetTenantId,
            })
            let connected = false
            vi.spyOn(client, 'isConnected').mockImplementation(() => connected)
            vi.spyOn(client, 'connect').mockImplementation(() => {
              connected = true
              return Promise.resolve({
                id: 'init-int-close',
                type: 'init_ack' as const,
                protocolVersion: 1,
                tenantId: targetTenantId,
                status: 'ready' as const,
              })
            })
            vi.spyOn(client, 'getDelivery').mockResolvedValue({
              id: 'get-poll-1',
              type: 'get_delivery_ack',
              deliveryKey,
              reconciliation: { state: 'admitted', requestId: 'req-poll-1', sessionId: 'session-poll-1' },
            })
            vi.spyOn(client, 'listInteractions').mockImplementation(() => {
              listEntered.resolve(undefined)
              return releaseList.promise
            })
            vi.spyOn(client, 'close').mockImplementation(() => {
              connected = false
              return Promise.resolve()
            })
            return client
          },
        })

        onReadyCallback?.()
        await listEntered.promise
        const disposePromise = ctx.fiber.dispose()
        // While InteractionIngress.pollPending() is still awaiting listInteractions(), ImWriterLease MUST stay held.
        await expect(ImWriterLease.acquire(stateDir)).rejects.toThrow(/(EAGAIN|flock failed|Exclusive lease)/)
        releaseList.reject(new Error('IPC closed while listing interactions'))
        await disposePromise

        expect(loggedErrors).toHaveLength(0)
        expect(stderrLines.join('')).toBe('')
        const lease = await ImWriterLease.acquire(stateDir)
        await lease.release()
        const reopened = await openStoredIngress(stateDir)
        expect(reopened.storage.getDelivery(deliveryKey)?.status).toBe('in_flight')
        await reopened.close()
      } finally {
        stderrSpy.mockRestore()
        releaseList.reject(new Error('cleanup'))
        void releaseList.promise.catch(() => undefined)
        await ctx.fiber.dispose().catch(() => undefined)
      }

      // Part B: Genuinely hung connect exceeding shutdownTimeoutMs MUST report failure and keep ImWriterLease held.
      const hungDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ingress-hung-deadline-')))
      await chmod(hungDir, 0o700)
      const hungEntered = Promise.withResolvers<undefined>()
      const releaseHung = Promise.withResolvers<undefined>()
      const hungLogs: string[] = []
      const hungStderr: string[] = []
      let hungReady: (() => void) | undefined
      const hungStderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
        hungStderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      })
      const hungCtx = new Context()
      try {
        await hungCtx.plugin(Storage)
        vi.spyOn(hungCtx.logger, 'error').mockImplementation((...args: unknown[]) => {
          hungLogs.push(args.map(arg => formatRedactedDiagnosticError(arg)).join(' '))
        })
        hungCtx.provide('appExit' as never, (() => {}) as never)
        hungCtx.provide('appReady' as never, {
          onReady(cb: () => void) {
            hungReady = cb
            return () => { hungReady = undefined }
          },
        } as never)

        await applyIngressPlugin(hungCtx, {
          ingressId: 'ingress-hung',
          stateDirectory: hungDir,
          dispatchIntervalMs: 10,
          shutdownTimeoutMs: 80,
          tenants: { tenant_alpha: { socketPath: join(hungDir, 'tenant.sock') } },
          operatorBindings: [opBinding],
        }, {
          replySender: { sendReply: () => Promise.resolve({ messageId: 'om_hung' }) },
          clientFactory: (targetTenantId, endpoint) => {
            const client = new TenantIpcClient({
              socketPath: endpoint.socketPath,
              ingressId: 'ingress-hung',
              targetTenantId,
            })
            vi.spyOn(client, 'isConnected').mockReturnValue(false)
            vi.spyOn(client, 'connect').mockImplementation(async () => {
              hungEntered.resolve(undefined)
              await releaseHung.promise
              return {
                id: 'init-hung',
                type: 'init_ack' as const,
                protocolVersion: 1,
                tenantId: targetTenantId,
                status: 'ready' as const,
              }
            })
            vi.spyOn(client, 'close').mockResolvedValue(undefined)
            return client
          },
        })

        await hungCtx.imIngress.handleIncomingMessage(message('ou_poll', 'chat_poll', 'evt-hung-1'))
        hungReady?.()
        await hungEntered.promise
        await hungCtx.fiber.dispose()

        expect(hungLogs.join('\n')).toContain('IM ingress shutdown deadline exceeded')
        await expect(ImWriterLease.acquire(hungDir)).rejects.toThrow(/(EAGAIN|flock failed|Exclusive lease)/)
      } finally {
        releaseHung.resolve(undefined)
        hungStderrSpy.mockRestore()
        await rm(hungDir, { recursive: true, force: true })
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('keeps concurrent and repeated close() idempotent across IngressService, InteractionIngress, and PublicationIngressBridge while awaiting settled poll and callback rejections', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ingress-close-invariants-')))
    await chmod(stateDir, 0o700)
    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'unit-close.sqlite'), journalMode: 'wal' })
    const unreg = ctx.storage.backend.register('sqlite:unit-close', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite:unit-close', routes: {} })
    const ingressDomain = await facility.open(ingressDomainSpec)
    const interactionDomain = await facility.open(publishedInteractionDomain)

    const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
      const marker = Symbol('pending')
      const raced = await Promise.race([promise, Promise.resolve(marker)])
      return raced === marker
    }

    try {
      const storage = new IngressStorage(ingressDomain)
      const opBinding = binding({ chatId: 'chat_close', senderId: 'ou_close', operatorId: 'operator_close' })
      await storage.putBinding(opBinding)
      const deliveryKey = encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: 'app_1',
        tenantId: 'tenant_1',
        chatId: 'chat_close',
        senderId: 'ou_close',
        eventId: 'evt_close_1',
      })
      await storage.recordDeliveryReceived({
        deliveryKey,
        operatorId: opBinding.operatorId,
        targetTenantId: opBinding.targetTenantId,
        prompt: 'close invariant check',
      })

      const unitIngressCfg = {
        maxStoredDeliveries: 50,
        maxPendingAdmissions: 10,
        maxPromptBytes: 4096,
        maxReplyBytes: 4096,
        maxEventAgeMs: 60_000,
        maxFutureSkewMs: 5_000,
        maxOutboxAttempts: 3,
      }

      // 1. IngressService: concurrent/repeated close() waits for rejecting dispatchPending() and preserves caller rejection.
      const ingressGate = Promise.withResolvers<never>()
      const ingressClientEntered = Promise.withResolvers<undefined>()
      const ingressSvc = new IngressService(
        unitIngressCfg,
        storage,
        {
          getClient: () => {
            ingressClientEntered.resolve(undefined)
            return ingressGate.promise
          },
        },
        { sendReply: () => Promise.resolve({ messageId: 'om_close' }) },
      )
      const dispatchPromise = ingressSvc.dispatchPending()
      await ingressClientEntered.promise
      const ingClose1 = ingressSvc.close()
      const ingClose2 = ingressSvc.close()
      expect(await isPending(ingClose1)).toBe(true)
      expect(await isPending(ingClose2)).toBe(true)
      ingressGate.reject(new Error('tenant unreachable during close'))
      await expect(dispatchPromise).rejects.toThrow(/One or more tenant deliveries could not be dispatched|tenant unreachable/)
      await Promise.all([ingClose1, ingClose2])
      await expect(ingressSvc.close()).resolves.toBeUndefined()

      // 2. InteractionIngress: concurrent/repeated close() waits for rejecting pollPending() AND rejecting callback.
      const interactionIngressSvc = new IngressService(
        unitIngressCfg,
        storage,
        { getClient: () => Promise.reject(new Error('unused')) },
        { sendReply: () => Promise.resolve({ messageId: 'om_close_2' }) },
      )
      await storage.updateDeliveryStatus(deliveryKey, 'in_flight', 'sess-int-close')
      const actionId = brandString<ApprovalActionId>(randomUUID())
      await interactionDomain.table('cards').put(actionId, {
        actionId,
        deliveryKey,
        operatorId: opBinding.operatorId,
        targetTenantId: opBinding.targetTenantId,
        card: {
          kind: 'approval',
          actionId,
          deliveryKey,
          toolName: 'read',
          summary: 'Read guidelines',
          canAllow: true,
          expiresAt: Date.now() + 60_000,
        },
        expiresAt: Date.now() + 60_000,
        publication: 'sent',
        messageId: 'om_card_close',
        decision: 'pending',
      })
      const pollGate = Promise.withResolvers<never>()
      const pollEntered = Promise.withResolvers<undefined>()
      const cbGate = Promise.withResolvers<never>()
      const cbEntered = Promise.withResolvers<undefined>()
      let clientCallIndex = 0
      const interactions = new InteractionIngress(
        interactionDomain,
        { locale: 'en', maxRecords: 32, maxPendingCallbacks: 8, maxCardBytes: 16_384 },
        storage,
        interactionIngressSvc,
        () => {
          clientCallIndex += 1
          if (clientCallIndex === 1) {
            pollEntered.resolve(undefined)
            return pollGate.promise
          }
          return Promise.reject(new Error('unexpected'))
        },
        () => Promise.resolve({ messageId: 'om_pub' }),
      )
      // Inject a rejecting callback through handleCardAction by failing cards.update after entering the callback gate.
      const origUpdate = interactionDomain.table('cards').update.bind(interactionDomain.table('cards'))
      vi.spyOn(interactionDomain.table('cards'), 'update').mockImplementation(async (key, updater) => {
        cbEntered.resolve(undefined)
        await cbGate.promise
        return origUpdate(key, updater)
      })

      const intPollPromise = interactions.pollPending()
      await pollEntered.promise
      const intCallbackPromise = interactions.handleCardAction({
        provider: 'feishu',
        appId: 'app_1',
        tenantKey: 'tenant_1',
        chatId: 'chat_close',
        openMessageId: 'om_card_close',
        operatorId: 'ou_close',
        actionTag: 'button',
        actionValue: { actionId, kind: 'approval', decision: 'allow' },
      })
      // Allow callback to enter cards.update after pollPending releases bindingOperation.
      pollGate.reject(new Error('interaction poll failed during close'))
      await expect(intPollPromise).rejects.toThrow('interaction poll failed during close')
      await cbEntered.promise

      const intClose1 = interactions.close()
      const intClose2 = interactions.close()
      expect(await isPending(intClose1)).toBe(true)
      expect(await isPending(intClose2)).toBe(true)
      cbGate.reject(new Error('callback storage failure during close'))
      await expect(intCallbackPromise).rejects.toThrow('callback storage failure during close')
      await Promise.all([intClose1, intClose2])
      await expect(interactions.close()).resolves.toBeUndefined()
      await interactionIngressSvc.close()

      // 3. PublicationIngressBridge: concurrent/repeated close() waits for BOTH rejecting pollPending() AND in-flight card callback.
      const pubPollGate = Promise.withResolvers<never>()
      const pubPollEntered = Promise.withResolvers<undefined>()
      const pubCbGate = Promise.withResolvers<never>()
      const pubCbEntered = Promise.withResolvers<undefined>()
      let pubClientCalls = 0
      const pubBridge = new PublicationIngressBridge({
        config: ingressPublicationConfigSchema.parse({
          targetTenantId: 'tenant_alpha',
          expectedAppId: 'app_1',
          expectedTenantId: 'tenant_1',
          locale: 'en',
        }),
        storage,
        getClient: () => {
          pubClientCalls += 1
          if (pubClientCalls === 1) {
            pubPollEntered.resolve(undefined)
            return pubPollGate.promise
          }
          pubCbEntered.resolve(undefined)
          return pubCbGate.promise
        },
        sendInteractiveCard: () => Promise.resolve({ messageId: 'om_pub_card' }),
        sendTextMessage: () => Promise.resolve({ messageId: 'om_pub_text' }),
        listChatMembers: () => Promise.resolve({ complete: true, members: [], observedAt: new Date().toISOString() }),
      })

      const pubPollPromise = pubBridge.pollPending()
      await pubPollEntered.promise
      const pubCbPromise = pubBridge.handleRawCardAction({
        schema: '2.0',
        header: { event_id: 'pub-cb-close-1', event_type: 'card.action.trigger', app_id: 'app_1', tenant_key: 'tenant_1' },
        event: {
          operator: { open_id: 'ou_close' },
          context: { open_message_id: 'om_pub_msg', open_chat_id: 'chat_close' },
          action: {
            tag: 'button',
            value: {
              kind: PUBLICATION_APPROVAL_CARD_KIND,
              approvalId: 'pub-apr-1',
              decision: 'reject',
              taskId: 'task-pub-1',
              resultVersion: 'v1',
              destinationChatId: 'oc_group_1',
              destinationChatKind: 'group',
              summarySha256: 'a'.repeat(64),
              approvalBindingDigest: 'b'.repeat(64),
            },
          },
        },
      })
      await pubCbEntered.promise

      const pubClose1 = pubBridge.close()
      const pubClose2 = pubBridge.close()
      expect(await isPending(pubClose1)).toBe(true)
      expect(await isPending(pubClose2)).toBe(true)
      pubPollGate.reject(new Error('publication poll failed during close'))
      pubCbGate.reject(new Error('publication callback client failed during close'))
      await expect(pubPollPromise).rejects.toThrow('publication poll failed during close')
      await expect(pubCbPromise).resolves.toMatchObject({ success: false })
      await Promise.all([pubClose1, pubClose2])
      await expect(pubBridge.close()).resolves.toBeUndefined()
    } finally {
      await facility.closeAll().catch(() => undefined)
      await sqlite.close().catch(() => undefined)
      unreg()
      await ctx.fiber.dispose().catch(() => undefined)
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})

function binding(fields: Pick<OperatorBindingRecord, 'chatId' | 'senderId' | 'operatorId'> & { revokedAt?: string | null }): OperatorBindingRecord {
  const row = {
    provider: 'feishu' as const, appId: 'app_1', tenantId: 'tenant_1', targetTenantId: 'tenant_alpha',
    authorizedAt: '2026-11-28T00:00:00.000Z', revokedAt: null, ...fields,
  }
  return { ...row, bindingKey: encodeOperatorBindingKey(row.provider, row.appId, row.tenantId, row.chatId, row.senderId) }
}

function message(senderId: string, chatId: string, eventId: string): IncomingImMessage {
  return {
    provider: 'feishu', appId: 'app_1', tenantId: 'tenant_1', chatId, senderId, eventId,
    messageId: eventId, createTime: Date.now(), chatType: 'p2p', text: 'hello',
  }
}

async function openStoredIngress(stateDir: string): Promise<{ storage: IngressStorage; close: () => Promise<void> }> {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'ingress.sqlite'), journalMode: 'wal' })
  ctx.storage.backend.register('sqlite:ingress-inspect', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:ingress-inspect', routes: {} })
  return { storage: new IngressStorage(await facility.open(ingressDomainSpec)), close: () => ctx.fiber.dispose() }
}
