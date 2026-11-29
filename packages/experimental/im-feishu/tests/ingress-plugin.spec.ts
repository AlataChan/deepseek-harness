import { describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { apply as applyIngressPlugin, runIngressDispatchPass } from '../src/ingress-plugin.ts'
import { emitFatalDiagnostic, formatRedactedDiagnosticError, redactDiagnosticText } from '../src/fatal-diagnostics.ts'
import { IpcNotAdmittedError, IpcSecondWriterRefusedError } from '../src/ipc.ts'
import type { ImReplySender } from '../src/ingress.ts'
import type { IncomingImMessage } from '../src/types.ts'
import { TenantIpcClient } from '../src/ipc.ts'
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
