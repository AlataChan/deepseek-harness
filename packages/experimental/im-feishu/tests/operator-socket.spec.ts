import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyOutboxError,
  formatRedactedOutbox,
  operatorSocketConfigSchema,
  OperatorSocketServer,
} from '../src/operator-socket.ts'
import type { IngressDeliveryRecord } from '../src/storage.ts'

function httpUnix(socketPath: string, method: string, path: string): Promise<{ status: number; body: string; allow?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body,
          ...(typeof res.headers.allow === 'string' ? { allow: res.headers.allow } : {}),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

function rawUnixHttp(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath)
    let response = ''
    sock.setEncoding('utf8')
    sock.on('connect', () => { sock.write(payload) })
    sock.on('data', (chunk) => { response += chunk })
    sock.on('end', () => { resolve(response) })
    sock.on('error', reject)
  })
}

describe('operator-socket', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  async function canonicalTempDir(): Promise<string> {
    const raw = await mkdtemp(join(tmpdir(), 'dsh-opsock-test-'))
    const dir = await realpath(raw)
    await chmod(dir, 0o700)
    dirs.push(dir)
    return dir
  }

  it('rejects world, execute, write-only-group, or special socket mode bits in schema validation', () => {
    for (const valid of [0o600, 0o640, 0o660]) {
      expect(operatorSocketConfigSchema.parse({ socketPath: '/run/dsh-im-single/operator.sock', socketMode: valid }).socketMode).toBe(valid)
    }
    for (const invalid of [0o607, 0o620, 0o664, 0o666, 0o700, 0o777, 0o4660, 0o2660, 0o500]) {
      expect(() => operatorSocketConfigSchema.parse({ socketPath: '/run/dsh-im-single/operator.sock', socketMode: invalid })).toThrow()
    }
  })

  it('projects outbox summaries to closed error codes with zero arbitrary text, message bodies, tool args, or secrets', () => {
    const record: IngressDeliveryRecord = {
      deliveryKey: JSON.stringify(['feishu', 'cli_secretapp123', 'tenant_secret999', 'oc_chatsecret456', 'ou_usersecret789', 'evt_1']),
      operatorId: 'operator-feishu-a',
      targetTenantId: 'tenant-a',
      sessionId: '11111111-1111-4111-8111-111111111111',
      requestId: '22222222-2222-4222-8222-222222222222',
      prompt: 'CANARY_PRIVATE_USER_BODY tool_arg={"secret":"CANARY_TOOL_ARG"}',
      replyRoute: null,
      status: 'completed',
      receivedAt: '2026-11-29T10:00:00.000Z',
      updatedAt: '2026-11-29T10:00:05.000Z',
      retryCount: 0,
      outboxStatus: 'unknown',
      outboxReplyText: 'CANARY_PRIVATE_ASSISTANT_REPLY',
      outboxVersion: 1,
      outboxAttempts: 1,
      outboxDeadline: null,
      outboxLastAttemptAt: '2026-11-29T10:00:05.000Z',
      outboxMessageId: null,
      outboxError: 'Timeout calling cli_secretapp123 for ou_usersecret789 with sk-live12345 CANARY_ARBITRARY_ERROR_PAYLOAD tool_arg={"token":"CANARY_ERR_ARG"} at /var/lib/dsh-im-single/secret.txt',
      intakeAck: { text: 'CANARY_INTAKE_BODY', state: 'sent', messageId: 'om_intake_1' },
      correlate: false,
      correlationStatus: 'none',
      correlationAttempts: 0,
      dmSettleStatus: 'none',
    }
    const summary = formatRedactedOutbox([record], 50)
    const serialized = JSON.stringify(summary)

    expect(summary.counts.total).toBe(1)
    expect(summary.counts.uncertainCount).toBe(1)
    expect(summary.counts.byOutboxStatus.unknown).toBe(1)
    expect(summary.entries[0]?.hasIntakeAckMessageId).toBe(true)
    expect(summary.entries[0]?.hasOutboxMessageId).toBe(false)
    expect(summary.entries[0]?.hasOutboxError).toBe(true)
    expect(summary.entries[0]?.outboxErrorCode).toBe('timeout')
    expect('outboxError' in (summary.entries[0] ?? {})).toBe(false)

    expect(classifyOutboxError(null)).toBe('none')
    expect(classifyOutboxError('Operator binding revoked')).toBe('revoked')
    expect(classifyOutboxError('Synthetic ambiguous platform timeout')).toBe('timeout')
    expect(classifyOutboxError('Upstream 500 internal error with CANARY_SECRET')).toBe('delivery_failed')

    for (const canary of [
      'CANARY_PRIVATE_USER_BODY',
      'CANARY_TOOL_ARG',
      'CANARY_PRIVATE_ASSISTANT_REPLY',
      'CANARY_INTAKE_BODY',
      'CANARY_ARBITRARY_ERROR_PAYLOAD',
      'CANARY_ERR_ARG',
      'cli_secretapp123',
      'tenant_secret999',
      'oc_chatsecret456',
      'ou_usersecret789',
      'sk-live12345',
      '/var/lib/dsh-im-single/secret.txt',
    ]) {
      expect(serialized).not.toContain(canary)
    }
  })

  it('serves GET /health, /ledger, /outbox, enforces 405, handles malformed URLs as 400, hides 503 exception details, and validates parent directories', async () => {
    const dir = await canonicalTempDir()
    const socketPath = join(dir, 'operator.sock')
    let throwOnLedger = false
    const server = new OperatorSocketServer({ socketPath, socketMode: 0o660 }, {
      getHealth: () => ({
        status: 'ready',
        ready: true,
        pid: 1234,
        bootId: 'boot-1',
        startedAt: '2026-11-29T10:00:00.000Z',
        uptimeMs: 1200,
        deploymentMode: 'single-daemon',
        credentialBoundary: 'co-located-process',
        watchdogEnabled: true,
        watchdogIntervalMs: 15000,
        uncleanExitDetected: false,
        uncleanExitCount: 0,
        ingressConnected: true,
        runtimeReady: true,
        activeBindings: 1,
        resources: {
          sampledAt: '2026-11-29T10:00:01.000Z',
          processRssBytes: 1024,
          cgroupMemoryBytes: null,
          cgroupMemoryMaxBytes: null,
          cgroupMemoryRatio: null,
          cgroupOomKills: null,
          diskFreeBytes: 1024,
          diskTotalBytes: 2048,
          diskUsedRatio: 0.5,
          memoryPressure: false,
          diskPressure: false,
        },
      }),
      getLedger: () => {
        if (throwOnLedger) throw new Error('CANARY_THROWN_SECRET sk-secret999 tool_arg={"key":"CANARY_LEAK"}')
        return {
          schemaVersion: 1,
          currentBoot: {
            bootId: 'boot-1',
            pid: 1234,
            startedAt: '2026-11-29T10:00:00.000Z',
            lastHeartbeatAt: '2026-11-29T10:00:01.000Z',
            state: 'ready',
            exitCode: null,
            cleanShutdown: false,
            resources: {
              sampledAt: '2026-11-29T10:00:01.000Z',
              processRssBytes: 1024,
              cgroupMemoryBytes: null,
              cgroupMemoryMaxBytes: null,
              cgroupMemoryRatio: null,
              cgroupOomKills: null,
              diskFreeBytes: 1024,
              diskTotalBytes: 2048,
              diskUsedRatio: 0.5,
              memoryPressure: false,
              diskPressure: false,
            },
          },
          uncleanExitDetected: false,
          uncleanExitCount: 0,
          lastUncleanExit: null,
          recentBoots: [],
        }
      },
      getOutbox: () => formatRedactedOutbox([], 50),
    })

    await server.listen()
    const info = await stat(socketPath)
    expect(info.mode & 0o777).toBe(0o660)

    const health = await httpUnix(socketPath, 'GET', '/health')
    expect(health.status).toBe(200)
    expect(JSON.parse(health.body)).toMatchObject({ deploymentMode: 'single-daemon', credentialBoundary: 'co-located-process', ready: true })

    const ledger = await httpUnix(socketPath, 'GET', '/ledger')
    expect(ledger.status).toBe(200)
    expect(JSON.parse(ledger.body)).toMatchObject({ schemaVersion: 1, uncleanExitDetected: false })

    const outbox = await httpUnix(socketPath, 'GET', '/outbox')
    expect(outbox.status).toBe(200)
    expect(JSON.parse(outbox.body)).toMatchObject({ counts: { total: 0, uncertainCount: 0 } })

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const denied = await httpUnix(socketPath, method, '/outbox')
      expect(denied.status).toBe(405)
      expect(denied.allow).toBe('GET')
      expect(JSON.parse(denied.body)).toMatchObject({ error: 'ERR_READ_ONLY' })
    }

    const notFound = await httpUnix(socketPath, 'GET', '/unknown')
    expect(notFound.status).toBe(404)

    // Malformed HTTP request target returns 400 and never crashes the server.
    const malformed = await rawUnixHttp(socketPath, 'GET http://[bad HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    expect(malformed).toContain('400 Bad Request')
    expect(malformed).toContain('ERR_BAD_REQUEST')
    const afterMalformed = await httpUnix(socketPath, 'GET', '/health')
    expect(afterMalformed.status).toBe(200)

    // Throwing snapshot provider returns static 503 without forwarding arbitrary error text.
    throwOnLedger = true
    const unavailable = await httpUnix(socketPath, 'GET', '/ledger')
    expect(unavailable.status).toBe(503)
    expect(JSON.parse(unavailable.body)).toEqual({ error: 'ERR_UNAVAILABLE', message: 'Operator snapshot unavailable' })
    expect(unavailable.body).not.toContain('CANARY_THROWN_SECRET')
    expect(unavailable.body).not.toContain('CANARY_LEAK')
    expect(unavailable.body).not.toContain('sk-secret999')

    await server.close()

    const unusedProvider = {
      getHealth: () => { throw new Error('unused') },
      getLedger: () => { throw new Error('unused') },
      getOutbox: () => { throw new Error('unused') },
    }

    // Refuse overwriting a non-socket regular file.
    const regularFile = join(dir, 'not-a-socket')
    await writeFile(regularFile, 'keep\n')
    await expect(
      new OperatorSocketServer({ socketPath: regularFile }, unusedProvider).listen(),
    ).rejects.toThrow(/Refusing to replace non-socket/)

    // Refuse world-accessible parent directory.
    const worldDir = join(dir, 'world-dir')
    await mkdir(worldDir, { mode: 0o755 })
    await chmod(worldDir, 0o755)
    await expect(new OperatorSocketServer({ socketPath: join(worldDir, 'operator.sock') }, unusedProvider).listen())
      .rejects.toThrow(/must not grant world permissions/)

    // Refuse symlink parent directory.
    const targetDir = join(dir, 'real-target')
    await mkdir(targetDir, { mode: 0o700 })
    await chmod(targetDir, 0o700)
    const linkDir = join(dir, 'symlink-parent')
    await symlink(targetDir, linkDir)
    await expect(new OperatorSocketServer({ socketPath: join(linkDir, 'operator.sock') }, unusedProvider).listen())
      .rejects.toThrow(/not a symlink/)

    // Refuse missing parent directory.
    await expect(new OperatorSocketServer({ socketPath: join(dir, 'missing-dir', 'operator.sock') }, unusedProvider).listen())
      .rejects.toThrow(/parent directory is unavailable/)
  })
})
