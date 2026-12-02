import { chmod, mkdir, readFile, realpath } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as gatewayPlugin from '../src/gateway-plugin.ts'
import { EX_CONFIG } from '../src/systemd-notify.ts'
import { createServiceFixture } from './service-fixture.ts'

function httpGet(socketPath: string, path: string): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: 'GET', path }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, json: JSON.parse(body) }) })
    })
    req.on('error', reject)
    req.end()
  })
}

describe('gateway-plugin (M1 single-daemon)', () => {
  it('requests EX_CONFIG (78) exit on permanent configuration errors without opening operator socket', async () => {
    const f = await createServiceFixture()
    try {
      const dir = await realpath(f.directory)
      const ingressDir = join(dir, 'ingress-bad')
      await mkdir(ingressDir, { mode: 0o700 })
      await chmod(ingressDir, 0o700)
      const socketPath = join(dir, 'operator.sock')
      const exitCalls: number[] = []
      const readyListeners: (() => void)[] = []
      const notifyCalls: (readonly string[])[] = []
      f.ctx.provide('appExit', (code: number) => { exitCalls.push(code) })
      f.ctx.provide('appReady', {
        onReady(listener: () => void) {
          readyListeners.push(listener)
          return () => {}
        },
      })
      f.ctx.provide('imRuntime', f.runtime)

      await gatewayPlugin.apply(f.ctx, {
        ingressStateDirectory: ingressDir,
        targetTenantId: f.runtime.config.tenantId,
        operatorBindingsJson: '{bad-json',
        operatorSocket: { socketPath },
        dispatchIntervalMs: 0,
      }, {
        replySender: { sendReply: async () => ({ messageId: 'om_1' }) },
        systemdEnv: { NOTIFY_SOCKET: '/run/systemd/notify' },
        systemdTransport: async (args) => { notifyCalls.push(args) },
      })

      for (const fn of readyListeners) fn()
      expect(exitCalls).toEqual([EX_CONFIG])
      expect(notifyCalls.some(args => args.some(arg => arg.includes('EX_CONFIG=78')))).toBe(true)
      await expect(readFile(socketPath)).rejects.toThrow()
    } finally {
      await f.close()
    }
  })

  it('co-locates ingress and runtime in-process over a real AgentLoop, serves redacted operator views, holds uncertain sends, and records clean stop', async () => {
    const f = await createServiceFixture()
    const dir = await realpath(f.directory)
    const ingressDir = join(dir, 'ingress-live')
    await mkdir(ingressDir, { mode: 0o700 })
    await chmod(ingressDir, 0o700)
    const socketPath = join(dir, 'operator.sock')
    const notifyCalls: (readonly string[])[] = []
    let failSend = false
    const sentReplies: string[] = []
    const binding = {
      provider: 'feishu' as const,
      appId: 'cli_testapp001',
      tenantId: 'tenant_test001',
      chatId: 'oc_testchat001',
      senderId: 'ou_testuser001',
      senderFamily: 'open_id' as const,
      bindingKey: JSON.stringify(['feishu', 'cli_testapp001', 'tenant_test001', 'oc_testchat001', 'ou_testuser001']),
      operatorId: f.operatorId,
      targetTenantId: f.runtime.config.tenantId,
      authorizedAt: '2026-11-29T00:00:00.000Z',
      revokedAt: null,
    }

    try {
      f.ctx.provide('imRuntime', f.runtime)
      await f.ctx.plugin({
        name: 'im-gateway',
        inject: ['storage', 'imRuntime'],
        apply: subCtx => gatewayPlugin.apply(subCtx, {
          ingressStateDirectory: ingressDir,
          targetTenantId: f.runtime.config.tenantId,
          operatorBindingsJson: JSON.stringify([binding]),
          operatorSocket: { socketPath, socketMode: 0o660 },
          dispatchIntervalMs: 0,
        }, {
          replySender: {
            sendReply: vi.fn(async (record) => {
              if (failSend) throw new Error('Ambiguous platform timeout for cli_testapp001')
              sentReplies.push(record.outboxReplyText ?? '')
              return { messageId: `om_reply_${sentReplies.length}` }
            }),
          },
          systemdEnv: { NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: '20000000' },
          systemdTransport: async (args) => { notifyCalls.push(args) },
        }),
      })

      // 1. Confirmed delivery through real AgentLoop
      const accepted1 = await f.ctx.imIngress.handleIncomingMessage({
        provider: 'feishu',
        appId: binding.appId,
        tenantId: binding.tenantId,
        chatId: binding.chatId,
        senderId: binding.senderId,
        senderIds: { open_id: binding.senderId },
        chatType: 'p2p',
        eventId: 'evt-ok-1',
        messageId: 'om-in-1',
        text: 'CANARY_SECRET_PROMPT_BODY',
        createTime: Date.now(),
      })
      expect(accepted1.duplicate).toBe(false)
      await f.ctx.imIngress.dispatchPending()
      await f.waitRuntimeTurnSettled()
      await f.ctx.imIngress.dispatchPending()
      expect(sentReplies).toEqual(['public final reply'])

      // 2. Unconfirmed send stays held in unknown (uncertain)
      failSend = true
      const accepted2 = await f.ctx.imIngress.handleIncomingMessage({
        provider: 'feishu',
        appId: binding.appId,
        tenantId: binding.tenantId,
        chatId: binding.chatId,
        senderId: binding.senderId,
        senderIds: { open_id: binding.senderId },
        chatType: 'p2p',
        eventId: 'evt-uncertain-2',
        messageId: 'om-in-2',
        text: 'CANARY_UNCERTAIN_PROMPT',
        createTime: Date.now(),
      })
      expect(accepted2.duplicate).toBe(false)
      await f.ctx.imIngress.dispatchPending()
      await f.waitRuntimeTurnSettled()
      await f.ctx.imIngress.dispatchPending()
      const outboxAfterUncertain = await httpGet(socketPath, '/outbox')
      expect(outboxAfterUncertain.json).toMatchObject({ counts: { total: 2, uncertainCount: 1 } })
      failSend = false
      await f.ctx.imIngress.dispatchPending()
      expect(sentReplies).toHaveLength(1)

      // 3. Operator socket endpoints are redacted and accurate
      const health = await httpGet(socketPath, '/health')
      expect(health.status).toBe(200)
      expect(health.json).toMatchObject({
        status: 'ready',
        ready: true,
        deploymentMode: 'single-daemon',
        credentialBoundary: 'co-located-process',
        watchdogEnabled: true,
        uncleanExitDetected: false,
        activeBindings: 1,
      })

      const outbox = await httpGet(socketPath, '/outbox')
      expect(outbox.status).toBe(200)
      const outboxText = JSON.stringify(outbox.json)
      expect(outbox.json).toMatchObject({
        counts: { total: 2, uncertainCount: 1, byOutboxStatus: { sent: 1, unknown: 1 } },
      })
      for (const canary of [
        'CANARY_SECRET_PROMPT_BODY',
        'public final reply',
        'CANARY_UNCERTAIN_PROMPT',
        'cli_testapp001',
        'ou_testuser001',
        'oc_testchat001',
      ]) {
        expect(outboxText).not.toContain(canary)
      }

      // 4. Clean teardown marks stopped and emits STOPPING=1
      await f.ctx.fiber.dispose()
      expect(notifyCalls.some(args => args.includes('--ready'))).toBe(true)
      expect(notifyCalls.some(args => args.includes('STOPPING=1'))).toBe(true)

      const persistedLedger = JSON.parse(await readFile(join(ingressDir, 'lifecycle-ledger.json'), 'utf8'))
      expect(persistedLedger.currentBoot.state).toBe('stopped')
      expect(persistedLedger.currentBoot.cleanShutdown).toBe(true)
      expect(persistedLedger.currentBoot.exitCode).toBe(0)
    } finally {
      await f.close()
    }
  })

  it('registers aligned CLI shutdown grace with failOnIncomplete=true and keeps ledger unclean if runtime drain fails', async () => {
    const f = await createServiceFixture()
    const dir = await realpath(f.directory)
    const ingressDir = join(dir, 'ingress-drain-fail')
    await mkdir(ingressDir, { mode: 0o700 })
    await chmod(ingressDir, 0o700)
    const registered: Array<{ readonly timeoutMs: number; readonly failOnIncomplete?: boolean | undefined }> = []
    const reportedFailures: unknown[] = []
    let released = false
    const binding = {
      provider: 'feishu' as const,
      appId: 'cli_testapp001',
      tenantId: 'tenant_test001',
      chatId: 'oc_testchat001',
      senderId: 'ou_testuser001',
      senderFamily: 'open_id' as const,
      bindingKey: JSON.stringify(['feishu', 'cli_testapp001', 'tenant_test001', 'oc_testchat001', 'ou_testuser001']),
      operatorId: f.operatorId,
      targetTenantId: f.runtime.config.tenantId,
      authorizedAt: '2026-11-29T00:00:00.000Z',
      revokedAt: null,
    }
    try {
      f.ctx.provide('appShutdown', {
        registerGrace(options) {
          registered.push(options)
          return () => { released = true }
        },
        reportFailure(reason) {
          reportedFailures.push(reason)
        },
      })
      f.ctx.provide('imRuntime', f.runtime)
      await gatewayPlugin.apply(f.ctx, {
        ingressStateDirectory: ingressDir,
        targetTenantId: f.runtime.config.tenantId,
        operatorBindingsJson: JSON.stringify([binding]),
        shutdownTimeoutMs: 10000,
        dispatchIntervalMs: 0,
      }, {
        replySender: { sendReply: async () => ({ messageId: 'om_1' }) },
      })

      expect(registered).toEqual([{ timeoutMs: 16000, failOnIncomplete: true }])
      vi.spyOn(f.runtime, 'handleClientDisconnected').mockRejectedValueOnce(new Error('Runtime did not become quiescent before deadline'))

      await f.ctx.fiber.dispose()
      expect(released).toBe(true)
      expect(reportedFailures.length).toBeGreaterThanOrEqual(1)
      expect(String(reportedFailures[0])).toContain('Runtime did not become quiescent')

      const persistedLedger = JSON.parse(await readFile(join(ingressDir, 'lifecycle-ledger.json'), 'utf8'))
      expect(persistedLedger.currentBoot.state).toBe('stopping')
      expect(persistedLedger.currentBoot.cleanShutdown).toBe(false)
    } finally {
      await f.close()
    }
  })
})
