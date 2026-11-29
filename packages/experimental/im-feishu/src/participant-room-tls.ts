/**
 * Authenticated, read-only TLS 1.3 HTTPS server for participant Desktop Team Room reads.
 * Runs inside the sole-writer Linux `im-runtime` process.
 * Host browser cookies confer zero identity; every read authenticates by per-connection bearer secret
 * bound to a verified DM confirmation and rechecks person, project, and group audience grants.
 * @module @deepseek-ai/dsh-experimental-im-feishu/participant-room-tls
 */
import { createServer, type Server as HttpsServer } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { TaskAdmissionError } from './person-identity.ts'
import type { TeamExecution } from './team-execution.ts'

/** Validated deployment configuration for the opt-in TLS 1.3 participant room listener. */
export const participantRoomTlsConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535),
  certPath: z.string().min(1),
  keyPath: z.string().min(1),
  caPath: z.string().min(1).optional(),
  requireClientCert: z.boolean().default(false),
  requestTimeoutMs: z.number().int().positive().max(120_000).default(10_000),
  maxBodyBytes: z.number().int().positive().max(65_536).default(4096),
  maxConcurrentRequests: z.number().int().positive().max(256).default(32),
  beginRateLimitWindowMs: z.number().int().positive().default(60_000),
  maxBeginsPerWindow: z.number().int().positive().default(20),
}).strict().refine(config => !config.requireClientCert || config.caPath !== undefined,
  'Client certificate authentication requires caPath')

/** Input configuration before validated default resolution. */
export type ParticipantRoomTlsRawConfig = z.input<typeof participantRoomTlsConfigSchema>
/** Resolved TLS listener configuration. */
export type ParticipantRoomTlsConfig = z.output<typeof participantRoomTlsConfigSchema>

const beginBodySchema = z.object({}).strict()
const readBodySchema = z.object({
  taskId: z.string().uuid().optional(),
}).strict()

function parseBearerCredential(headerValue: string | undefined): { readonly connectionId: string; readonly token: string } | undefined {
  if (headerValue === undefined) return undefined
  const match = /^Bearer\s+([0-9a-f-]{36})\.([a-z0-9_-]{16,256})$/i.exec(headerValue.trim())
  if (!match?.[1] || !match[2]) return undefined
  if (!z.string().uuid().safeParse(match[1]).success) return undefined
  return { connectionId: match[1], token: match[2] }
}

/**
 * Sole-writer read-only HTTPS server serving participant Team Room pairing and reads.
 */
export class ParticipantRoomTlsServer {
  private readonly config: ParticipantRoomTlsConfig
  private server: HttpsServer | undefined
  private readonly activeRequests = new Set<Promise<void>>()
  private readonly beginTimestamps: number[] = []
  private closing: Promise<void> | undefined
  private closed = false

  /**
   * @param rawConfig - Validated TLS certificate paths, listen address, and rate limits.
   * @param teams - Owning team execution store inside `im-runtime`.
   * @param now - Clock for rate-limit windows; tests may pass a fixed clock.
   */
  constructor(
    rawConfig: ParticipantRoomTlsRawConfig,
    private readonly teams: TeamExecution,
    private readonly now: () => number = Date.now,
  ) {
    this.config = participantRoomTlsConfigSchema.parse(rawConfig)
  }

  /**
   * Load TLS material and start accepting TLS 1.3 connections.
   * @returns Bound host and port after listen succeeds.
   */
  async listen(): Promise<{ readonly host: string; readonly port: number }> {
    if (this.closed) throw new Error('Participant room TLS server is closed')
    if (this.server) return this.address()
    const [cert, key, ca] = await Promise.all([
      readFile(this.config.certPath),
      readFile(this.config.keyPath),
      this.config.caPath !== undefined ? readFile(this.config.caPath) : Promise.resolve(undefined),
    ])
    const server = createServer({
      cert,
      key,
      minVersion: 'TLSv1.3',
      ...(ca !== undefined ? {
        ca,
        requestCert: this.config.requireClientCert,
        rejectUnauthorized: this.config.requireClientCert,
      } : {}),
    }, (req, res) => {
      const work = this.handleRequest(req, res).finally(() => { this.activeRequests.delete(work) })
      this.activeRequests.add(work)
    })
    server.requestTimeout = this.config.requestTimeoutMs
    server.headersTimeout = Math.min(this.config.requestTimeoutMs, 10_000)
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.config.port, this.config.host)
    })
    this.server = server
    return this.address()
  }

  /**
   * Bound TCP address after `listen()`.
   * @returns Resolved host and port.
   */
  address(): { readonly host: string; readonly port: number } {
    const info = this.server?.address()
    if (!info || typeof info === 'string') throw new Error('Participant room TLS server is not listening')
    const addr: AddressInfo = info
    return { host: addr.address, port: addr.port }
  }

  /**
   * Stop accepting new connections and await active read handlers before returning.
   * @returns Quiescent teardown completion.
   */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    const server = this.server
    this.server = undefined
    this.closing = (async () => {
      if (server) {
        await new Promise<void>((resolve) => {
          server.close(() => { resolve() })
          server.closeIdleConnections()
        })
      }
      await Promise.allSettled([...this.activeRequests])
    })()
    return this.closing
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.closed) {
      sendJson(res, 503, { kind: 'denied' })
      return
    }
    if (this.activeRequests.size > this.config.maxConcurrentRequests) {
      sendJson(res, 429, { kind: 'denied' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { kind: 'denied' })
      return
    }
    const pathname = new URL(req.url ?? '/', 'https://participant-room.invalid').pathname
    if (pathname !== '/v1/participant-room/begin' && pathname !== '/v1/participant-room/read') {
      sendJson(res, 404, { kind: 'denied' })
      return
    }
    let rawBody: string
    try {
      rawBody = await readBoundedBody(req, this.config.maxBodyBytes)
    } catch {
      sendJson(res, 413, { kind: 'denied' })
      return
    }
    let parsedJson: unknown = {}
    if (rawBody.trim() !== '') {
      try {
        parsedJson = JSON.parse(rawBody)
      } catch {
        sendJson(res, 400, { kind: 'denied' })
        return
      }
    }
    // Host browser cookies confer no participant identity and are explicitly ignored.
    if (pathname === '/v1/participant-room/begin') {
      if (!beginBodySchema.safeParse(parsedJson).success) {
        sendJson(res, 400, { kind: 'denied' })
        return
      }
      if (!this.consumeBeginQuota()) {
        sendJson(res, 429, { kind: 'denied' })
        return
      }
      try {
        const connectionId = randomUUID()
        const started = await this.teams.beginPairing(connectionId)
        sendJson(res, 200, {
          connectionId,
          connectionToken: started.connectionToken,
          code: started.code,
          expiresAt: started.expiresAt,
        })
      } catch (error) {
        if (error instanceof TaskAdmissionError) {
          sendJson(res, 429, { kind: 'denied' })
          return
        }
        sendJson(res, 500, { kind: 'denied' })
      }
      return
    }

    // Read endpoint: requires valid Bearer <connectionId>.<connectionToken>; ignores cookies and rejects extra body keys.
    const body = readBodySchema.safeParse(parsedJson)
    if (!body.success) {
      sendJson(res, 400, { kind: 'denied' })
      return
    }
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
    const credential = parseBearerCredential(authHeader)
    if (!credential) {
      sendJson(res, 401, { kind: 'unpaired' })
      return
    }
    try {
      const result = await this.teams.readRoom(credential.connectionId, body.data.taskId, {
        connectionToken: credential.token,
        requireToken: true,
      })
      sendJson(res, 200, result)
    } catch {
      sendJson(res, 500, { kind: 'denied' })
    }
  }

  private consumeBeginQuota(): boolean {
    const now = this.now()
    const cutoff = now - this.config.beginRateLimitWindowMs
    while ((this.beginTimestamps[0] ?? Infinity) <= cutoff) {
      this.beginTimestamps.shift()
    }
    if (this.beginTimestamps.length >= this.config.maxBeginsPerWindow) return false
    this.beginTimestamps.push(now)
    return true
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
  })
  res.end(payload)
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      bytes += buf.byteLength
      if (bytes > maxBytes) {
        req.destroy()
        reject(new Error('Request body exceeds limit'))
        return
      }
      chunks.push(buf)
    })
    req.once('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    req.once('error', reject)
  })
}
