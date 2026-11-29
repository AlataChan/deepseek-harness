/**
 * Permissioned read-only Unix operator socket exposing health, lifecycle ledger,
 * and redacted outbox summaries with message bodies, tool arguments, and secrets excluded.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/operator-socket
 */

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { chmod, lstat, realpath, unlink } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import { z } from 'zod'
import type { LifecycleLedgerSnapshot, ResourceSnapshot } from './lifecycle-ledger.ts'
import type { IngressDeliveryRecord } from './storage.ts'

const ALLOWED_OPERATOR_SOCKET_MODES = new Set([0o600, 0o640, 0o660])

/** Validated configuration for the read-only Unix operator socket. */
export const operatorSocketConfigSchema = z.object({
  /** Absolute Unix domain socket path (must live under a pre-created canonical directory with zero world permissions). */
  socketPath: z.string().min(1).refine(isAbsolute, 'Operator socket path must be absolute'),
  /** POSIX file mode applied immediately after listening (0600, 0640, or 0660; zero world/execute/special bits). */
  socketMode: z.number().int()
    .refine(
      mode => (mode & ~0o660) === 0 && (mode & 0o600) === 0o600 && ALLOWED_OPERATOR_SOCKET_MODES.has(mode),
      'Operator socket mode must be 0600, 0640, or 0660 with zero world, execute, or special bits',
    )
    .default(0o660),
  /** Maximum number of recent redacted delivery summaries returned by `GET /outbox`. */
  maxOutboxEntries: z.number().int().positive().max(500).default(50),
  /** Maximum time allowed per operator HTTP request. */
  requestTimeoutMs: z.number().int().positive().max(60_000).default(5_000),
}).strict()

/** Raw operator socket configuration before default resolution. */
export type OperatorSocketRawConfig = z.input<typeof operatorSocketConfigSchema>
/** Resolved operator socket configuration. */
export type OperatorSocketConfig = z.output<typeof operatorSocketConfigSchema>

/** Redacted daemon health payload served by `GET /health`. */
export interface RedactedHealthSnapshot {
  readonly status: 'starting' | 'ready' | 'stopping'
  readonly ready: boolean
  readonly pid: number
  readonly bootId: string
  readonly startedAt: string
  readonly uptimeMs: number
  readonly deploymentMode: 'single-daemon'
  readonly credentialBoundary: 'co-located-process'
  readonly watchdogEnabled: boolean
  readonly watchdogIntervalMs: number | null
  readonly uncleanExitDetected: boolean
  readonly uncleanExitCount: number
  readonly ingressConnected: boolean
  readonly runtimeReady: boolean
  readonly activeBindings: number
  readonly resources: ResourceSnapshot
}

/** Closed error classification for redacted outbox entries (never forwards arbitrary error strings). */
export type RedactedOutboxErrorCode = 'none' | 'revoked' | 'timeout' | 'delivery_failed'

/** Allowlist-projected delivery/outbox entry with zero message text, tool arguments, or raw IDs. */
export interface RedactedOutboxEntry {
  readonly deliveryId: string
  readonly targetTenantId: string
  readonly status: IngressDeliveryRecord['status']
  readonly outboxStatus: IngressDeliveryRecord['outboxStatus']
  readonly outboxAttempts: number
  readonly hasOutboxMessageId: boolean
  readonly intakeAckState: NonNullable<IngressDeliveryRecord['intakeAck']>['state'] | null
  readonly hasIntakeAckMessageId: boolean
  readonly requestId: string
  readonly sessionId: string | null
  readonly retryCount: number
  readonly receivedAt: string
  readonly updatedAt: string
  readonly outboxLastAttemptAt: string | null
  readonly hasOutboxError: boolean
  readonly outboxErrorCode: RedactedOutboxErrorCode
}

/** Aggregate counts and bounded redacted delivery records served by `GET /outbox`. */
export interface RedactedOutboxSnapshot {
  readonly counts: {
    readonly total: number
    readonly byDeliveryStatus: Readonly<Record<IngressDeliveryRecord['status'], number>>
    readonly byOutboxStatus: Readonly<Record<IngressDeliveryRecord['outboxStatus'], number>>
    readonly uncertainCount: number
  }
  readonly truncated: boolean
  readonly entries: readonly RedactedOutboxEntry[]
}

/** Read-only providers wired into `OperatorSocketServer`. */
export interface OperatorSocketSnapshotProvider {
  readonly getHealth: () => RedactedHealthSnapshot
  readonly getLedger: () => LifecycleLedgerSnapshot
  readonly getOutbox: (maxEntries: number) => RedactedOutboxSnapshot
}

/**
 * Map a persisted outbox error onto a closed diagnostic code without exposing free-form text.
 *
 * @param error - Raw persisted outbox error or null.
 * @returns Closed enum error code.
 */
export function classifyOutboxError(error: string | null): RedactedOutboxErrorCode {
  if (error === null || error.trim().length === 0) return 'none'
  if (/revok/i.test(error)) return 'revoked'
  if (/timeout|timed out|abort|ambiguous/i.test(error)) return 'timeout'
  return 'delivery_failed'
}

/**
 * Project raw durable ingress delivery records onto a strictly redacted allowlist view.
 * Message prompts, assistant replies, intake notice text, tool arguments, arbitrary error strings,
 * and raw sender/chat IDs are never included.
 *
 * @param records - Durable delivery records from `IngressStorage.listDeliveries()`.
 * @param maxEntries - Maximum number of newest entries included in `entries`.
 * @returns Redacted outbox counts and bounded entries.
 */
export function formatRedactedOutbox(
  records: readonly IngressDeliveryRecord[],
  maxEntries: number,
): RedactedOutboxSnapshot {
  const byDeliveryStatus: Record<IngressDeliveryRecord['status'], number> = {
    received: 0, in_flight: 0, completed: 0, failed: 0, unknown: 0,
  }
  const byOutboxStatus: Record<IngressDeliveryRecord['outboxStatus'], number> = {
    pending: 0, in_flight: 0, sent: 0, failed: 0, unknown: 0, not_applicable: 0,
  }
  for (const record of records) {
    byDeliveryStatus[record.status] += 1
    byOutboxStatus[record.outboxStatus] += 1
  }
  const slice = records.length > maxEntries ? records.slice(records.length - maxEntries) : records
  const entries: RedactedOutboxEntry[] = slice.map((record) => {
    const outboxErrorCode = classifyOutboxError(record.outboxError)
    return {
      deliveryId: createHash('sha256').update(record.deliveryKey).digest('hex').slice(0, 16),
      targetTenantId: record.targetTenantId,
      status: record.status,
      outboxStatus: record.outboxStatus,
      outboxAttempts: record.outboxAttempts,
      hasOutboxMessageId: record.outboxMessageId !== null,
      intakeAckState: record.intakeAck?.state ?? null,
      hasIntakeAckMessageId: record.intakeAck?.messageId !== null && record.intakeAck?.messageId !== undefined,
      requestId: record.requestId,
      sessionId: record.sessionId,
      retryCount: record.retryCount,
      receivedAt: record.receivedAt,
      updatedAt: record.updatedAt,
      outboxLastAttemptAt: record.outboxLastAttemptAt,
      hasOutboxError: outboxErrorCode !== 'none',
      outboxErrorCode,
    }
  })
  return {
    counts: {
      total: records.length,
      byDeliveryStatus,
      byOutboxStatus,
      uncertainCount: byOutboxStatus.unknown,
    },
    truncated: records.length > maxEntries,
    entries,
  }
}

/**
 * Strictly read-only HTTP-over-Unix-socket diagnostics server (`GET /health`, `GET /ledger`, `GET /outbox`).
 */
export class OperatorSocketServer {
  private readonly config: OperatorSocketConfig
  private server: Server | undefined
  private readonly connections = new Set<Socket>()
  private closed = false

  /**
   * @param rawConfig - Validated socket path, POSIX mode, and bounds.
   * @param provider - Read-only health, ledger, and outbox snapshot callbacks.
   */
  constructor(
    rawConfig: OperatorSocketRawConfig,
    private readonly provider: OperatorSocketSnapshotProvider,
  ) {
    this.config = operatorSocketConfigSchema.parse(rawConfig)
  }

  /** Bound Unix domain socket path. */
  get socketPath(): string {
    return this.config.socketPath
  }

  /**
   * Verify the parent directory is canonical and non-world-accessible, then bind and chmod the Unix socket.
   *
   * @returns Resolution once listening and permissions are applied.
   */
  async listen(): Promise<void> {
    if (this.closed) throw new Error('OperatorSocketServer is closed')
    if (this.server) return
    await this.assertSafeParentDirectory()
    await this.removeStaleSocketIfPresent()

    const server = createServer((req, res) => { this.handleRequest(req, res) })
    server.requestTimeout = this.config.requestTimeoutMs
    server.headersTimeout = this.config.requestTimeoutMs
    server.on('connection', (socket) => {
      this.connections.add(socket)
      socket.once('close', () => { this.connections.delete(socket) })
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.config.socketPath)
    })

    try {
      await chmod(this.config.socketPath, this.config.socketMode)
    } catch (error) {
      server.close()
      throw error
    }
    this.server = server
  }

  /**
   * Close all connections, stop listening, and unlink the owned socket file.
   *
   * @returns Resolution once the server reaches quiescence.
   */
  async close(): Promise<void> {
    this.closed = true
    const server = this.server
    this.server = undefined
    if (server) {
      for (const socket of this.connections) socket.destroy()
      this.connections.clear()
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    }
    await this.removeStaleSocketIfPresent()
  }

  private async assertSafeParentDirectory(): Promise<void> {
    const resolvedParent = resolvePath(dirname(this.config.socketPath))
    let parentStat: Stats
    try {
      parentStat = await lstat(resolvedParent)
    } catch (error) {
      throw new Error(`Operator socket parent directory is unavailable: ${resolvedParent}`, { cause: error })
    }
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new Error(`Operator socket parent must be a real directory, not a symlink: ${resolvedParent}`)
    }
    const canonicalParent = await realpath(resolvedParent)
    if (canonicalParent !== resolvedParent) {
      throw new Error(`Operator socket parent path must be canonical without symlink components: ${resolvedParent}`)
    }
    if ((parentStat.mode & 0o007) !== 0) {
      throw new Error(`Operator socket parent directory must not grant world permissions: ${resolvedParent}`)
    }
  }

  private async removeStaleSocketIfPresent(): Promise<void> {
    try {
      const stat = await lstat(this.config.socketPath)
      if (!stat.isSocket()) {
        throw new Error(`Refusing to replace non-socket path at ${this.config.socketPath}`)
      }
      await unlink(this.config.socketPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'GET') {
      res.statusCode = 405
      res.setHeader('Allow', 'GET')
      res.end(`${JSON.stringify({ error: 'ERR_READ_ONLY', message: 'Operator socket is read-only' })}\n`)
      return
    }
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch (error) {
      // Malformed HTTP request targets return 400 without terminating the daemon.
      if (error instanceof Error) {
        res.statusCode = 400
        res.end(`${JSON.stringify({ error: 'ERR_BAD_REQUEST', message: 'Invalid request target' })}\n`)
        return
      }
      res.statusCode = 400
      res.end(`${JSON.stringify({ error: 'ERR_BAD_REQUEST', message: 'Invalid request target' })}\n`)
      return
    }
    try {
      let body: unknown
      if (pathname === '/health') body = this.provider.getHealth()
      else if (pathname === '/ledger') body = this.provider.getLedger()
      else if (pathname === '/outbox') body = this.provider.getOutbox(this.config.maxOutboxEntries)
      else {
        res.statusCode = 404
        res.end(`${JSON.stringify({ error: 'ERR_NOT_FOUND', message: 'Unknown operator endpoint' })}\n`)
        return
      }
      res.statusCode = 200
      res.end(`${JSON.stringify(body)}\n`)
    } catch (error) {
      // Never forward arbitrary exception text over the operator socket.
      if (error instanceof Error) {
        res.statusCode = 503
        res.end(`${JSON.stringify({ error: 'ERR_UNAVAILABLE', message: 'Operator snapshot unavailable' })}\n`)
        return
      }
      res.statusCode = 503
      res.end(`${JSON.stringify({ error: 'ERR_UNAVAILABLE', message: 'Operator snapshot unavailable' })}\n`)
    }
  }
}
