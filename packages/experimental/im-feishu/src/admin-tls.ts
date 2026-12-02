/**
 * Separate authenticated TLS 1.3 HTTPS administration server for the Linux tenant runtime.
 *
 * Strictly isolated from the read-only `ParticipantRoomTlsServer`:
 * - ignores host browser cookies and participant room credentials
 * - negotiates protocol version and advertised Linux capabilities before enrollment
 * - exchanges an expiring single-use bootstrap secret for a revocable tenant-scoped admin token
 * - authorizes every write against tenant and project grants
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/admin-tls
 */

import { createServer, type Server as HttpsServer } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import {
  cloudAudiencePersonSchema,
  cloudReleaseManifestSchema,
  detectForbiddenManifestFields,
  negotiateCloudPublishProtocol,
} from './cloud-release.ts'
import {
  CloudDeploymentError,
  feishuGroupRecipientPolicySchema,
  type AuthenticatedAdmin,
  type CloudDeploymentStore,
} from './cloud-deployment-store.ts'
import { identifierFamilies } from './person-identity.ts'

/** Validated deployment configuration for the separate Linux tenant admin TLS 1.3 listener. */
export const residentAdminTlsConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535),
  certPath: z.string().min(1),
  keyPath: z.string().min(1),
  caPath: z.string().min(1).optional(),
  requireClientCert: z.boolean().default(false),
  requestTimeoutMs: z.number().int().positive().max(120_000).default(15_000),
  maxControlBodyBytes: z.number().int().positive().max(2 * 1024 * 1024).default(256 * 1024),
  maxStageBodyBytes: z.number().int().positive().max(64 * 1024 * 1024).default(12 * 1024 * 1024),
  maxConcurrentRequests: z.number().int().positive().max(128).default(16),
  enrollRateLimitWindowMs: z.number().int().positive().default(60_000),
  maxEnrollsPerWindow: z.number().int().positive().default(10),
  mutationRateLimitWindowMs: z.number().int().positive().default(60_000),
  maxMutationsPerWindow: z.number().int().positive().default(120),
}).strict().refine(
  config => !config.requireClientCert || config.caPath !== undefined,
  'Admin TLS client certificate authentication requires caPath',
)

/** Raw configuration input for `ResidentAdminTlsServer`. */
export type ResidentAdminTlsRawConfig = z.input<typeof residentAdminTlsConfigSchema>

/** Validated configuration for `ResidentAdminTlsServer`. */
export type ResidentAdminTlsConfig = z.output<typeof residentAdminTlsConfigSchema>

const emptyBodySchema = z.object({}).strict()

const enrollBodySchema = z.object({
  bootstrapSecret: z.string().min(1).max(512),
  clientProtocolVersions: z.array(z.number().int().positive()).min(1).max(16),
  label: z.string().trim().min(1).max(128).default('Octopus Desktop Admin'),
}).strict()

const rotateTokenBodySchema = z.object({
  label: z.string().trim().min(1).max(128).optional(),
}).strict()

const validateBodySchema = z.object({
  manifest: z.unknown(),
}).strict()

const stageFileSchema = z.object({
  relativePath: z.string().min(1).max(512),
  contentBase64: z.string(),
}).strict()

const stageBodySchema = z.object({
  uploadRequestId: z.string().trim().min(1).max(128),
  manifest: z.unknown(),
  files: z.array(stageFileSchema).max(256),
}).strict()

const activateBodySchema = z.object({
  activationRequestId: z.string().trim().min(1).max(128),
  revisionId: z.string().trim().min(1).max(128),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  enableIngress: z.boolean().optional(),
}).strict()

const rollbackBodySchema = z.object({
  rollbackRequestId: z.string().trim().min(1).max(128),
  targetRevisionId: z.string().trim().min(1).max(128),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  enableIngress: z.boolean().optional(),
}).strict()

const feishuReleaseBodySchema = z.object({
  releaseRequestId: z.string().trim().min(1).max(128),
  appId: z.string().trim().min(1).max(256),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  expectedGeneration: z.number().int().nonnegative().optional(),
}).strict()

const verifiedPersonBodySchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().trim().min(1).max(256),
  tenantId: z.string().trim().min(1).max(256),
  family: z.enum(identifierFamilies),
  value: z.string().trim().min(1).max(256),
}).strict()

const groupBindingBeginBodySchema = z.object({
  appId: z.string().trim().min(1).max(256),
  projectCode: z.string().trim().min(1).max(128),
  targetRevisionId: z.string().trim().min(1).max(128),
  authorizedSender: verifiedPersonBodySchema,
  ttlMs: z.number().int().positive().max(900_000).optional(),
}).strict()

const groupBindingIdBodySchema = z.object({
  challengeId: z.uuid(),
}).strict()

const groupBindingConfirmBodySchema = z.object({
  challengeId: z.uuid(),
  botOpenId: z.string().trim().min(1).max(256),
  recipientPolicy: feishuGroupRecipientPolicySchema,
  groupReadable: z.boolean(),
  approvers: z.array(cloudAudiencePersonSchema).max(64),
}).strict()

/**
 * Sole-writer TLS 1.3 administration server running inside the Linux tenant runtime.
 */
export class ResidentAdminTlsServer {
  private readonly config: ResidentAdminTlsConfig
  private server: HttpsServer | undefined
  private readonly activeRequests = new Set<Promise<void>>()
  private readonly enrollTimestamps: number[] = []
  private readonly mutationTimestamps: number[] = []
  private closing: Promise<void> | undefined
  private closed = false

  /**
   * @param rawConfig - Validated TLS certificate paths, listen address, body limits, and rate limits.
   * @param store - Sole-writer tenant deployment store.
   * @param now - Optional deterministic clock for rate limits and tests.
   */
  constructor(
    rawConfig: ResidentAdminTlsRawConfig,
    private readonly store: CloudDeploymentStore,
    private readonly now: () => number = Date.now,
  ) {
    this.config = residentAdminTlsConfigSchema.parse(rawConfig)
  }

  /**
   * Load TLS credentials and start listening for TLS 1.3 administration requests.
   *
   * @returns Resolved listening host and port.
   */
  async listen(): Promise<{ readonly host: string; readonly port: number }> {
    if (this.closed) throw new Error('Resident admin TLS server is closed')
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
      ...(ca !== undefined
        ? {
          ca,
          requestCert: this.config.requireClientCert,
          rejectUnauthorized: this.config.requireClientCert,
        }
        : {}),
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
   * Return the bound listening address.
   *
   * @returns Resolved TCP host and port.
   */
  address(): { readonly host: string; readonly port: number } {
    const info = this.server?.address()
    if (!info || typeof info === 'string') throw new Error('Resident admin TLS server is not listening')
    const addr: AddressInfo = info
    return { host: addr.address, port: addr.port }
  }

  /**
   * Stop accepting new connections and await active requests before returning.
   *
   * @returns Completion once all active admin handlers have settled.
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
      sendJson(res, 503, { code: 'SERVER_CLOSING', message: 'Resident admin service is shutting down' })
      return
    }
    if (this.activeRequests.size > this.config.maxConcurrentRequests) {
      sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many concurrent administration requests' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Use POST for administration operations' })
      return
    }
    const pathname = new URL(req.url ?? '/', 'https://resident-admin.invalid').pathname
    const maxBytes = pathname === '/v1/admin/deployments/stage'
      ? this.config.maxStageBodyBytes
      : this.config.maxControlBodyBytes

    let rawBody: string
    try {
      rawBody = await readBoundedBody(req, maxBytes)
    } catch {
      sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', message: 'Administration request body exceeds size limit' })
      return
    }

    let parsedJson: unknown = {}
    if (rawBody.trim() !== '') {
      try {
        parsedJson = JSON.parse(rawBody)
      } catch {
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' })
        return
      }
    }

    // Cookies confer zero authority on admin endpoints.
    try {
      if (pathname === '/v1/admin/capabilities') {
        if (!emptyBodySchema.safeParse(parsedJson).success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Capabilities endpoint accepts an empty object' })
          return
        }
        sendJson(res, 200, { capabilities: this.store.capabilities() })
        return
      }

      if (pathname === '/v1/admin/enroll') {
        if (!this.consumeQuota(this.enrollTimestamps, this.config.enrollRateLimitWindowMs, this.config.maxEnrollsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many enrollment attempts; retry later' })
          return
        }
        const parsed = enrollBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid enrollment request fields' })
          return
        }
        const capabilities = this.store.capabilities()
        const negotiated = negotiateCloudPublishProtocol(parsed.data.clientProtocolVersions, capabilities.protocolVersions)
        if (!negotiated.ok) {
          sendJson(res, 426, {
            code: negotiated.code,
            message: negotiated.message,
            remediation: negotiated.remediation,
          })
          return
        }
        const enrolled = await this.store.enrollAdmin({
          bootstrapSecret: parsed.data.bootstrapSecret,
          label: parsed.data.label,
        })
        sendJson(res, 200, {
          protocolVersion: negotiated.protocolVersion,
          tenantId: enrolled.tenantId,
          tokenId: enrolled.tokenId,
          adminToken: enrolled.adminToken,
          authorizedProjects: enrolled.authorizedProjects,
          capabilities,
        })
        return
      }

      // Every other endpoint requires an active revocable tenant admin bearer token.
      const actor = this.authenticateRequest(req)
      if (!this.consumeQuota(this.mutationTimestamps, this.config.mutationRateLimitWindowMs, this.config.maxMutationsPerWindow)) {
        sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Administration rate limit exceeded' })
        return
      }

      switch (pathname) {
        case '/v1/admin/tokens/rotate': {
          const parsed = rotateTokenBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid token rotation fields' })
            return
          }
          const rotated = await this.store.rotateAdminToken(actor, parsed.data.label)
          sendJson(res, 200, rotated)
          return
        }
        case '/v1/admin/validate': {
          const parsed = validateBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Validation request requires a manifest object' })
            return
          }
          const manifest = parseManifestOrRespond(parsed.data.manifest, res)
          if (!manifest) return
          const validation = await this.store.validateManifest(actor, manifest)
          sendJson(res, 200, { validation })
          return
        }
        case '/v1/admin/deployments/stage': {
          const parsed = stageBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Stage request requires uploadRequestId, manifest, and files' })
            return
          }
          const manifest = parseManifestOrRespond(parsed.data.manifest, res)
          if (!manifest) return
          const decodedFiles = parsed.data.files.map(file => ({
            relativePath: file.relativePath,
            content: Buffer.from(file.contentBase64, 'base64'),
          }))
          const staged = await this.store.stageRevision(actor, {
            uploadRequestId: parsed.data.uploadRequestId,
            manifest,
            files: decodedFiles,
          })
          sendJson(res, 200, staged)
          return
        }
        case '/v1/admin/deployments/activate': {
          const parsed = activateBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Activate request requires activationRequestId, revisionId, and expectedActiveRevisionId' })
            return
          }
          const activated = await this.store.activateRevision(actor, parsed.data)
          sendJson(res, 200, activated)
          return
        }
        case '/v1/admin/deployments/rollback': {
          const parsed = rollbackBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Rollback request requires rollbackRequestId, targetRevisionId, and expectedActiveRevisionId' })
            return
          }
          const rolled = await this.store.rollbackRevision(actor, parsed.data)
          sendJson(res, 200, rolled)
          return
        }
        case '/v1/admin/deployments/inspect': {
          if (!emptyBodySchema.safeParse(parsedJson).success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Inspect endpoint accepts an empty object' })
            return
          }
          const snapshot = await this.store.inspect(actor)
          sendJson(res, 200, snapshot)
          return
        }
        case '/v1/admin/feishu/group-binding/begin': {
          const parsed = groupBindingBeginBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid group binding challenge request' })
            return
          }
          const started = await this.store.beginGroupBinding(actor, parsed.data)
          sendJson(res, 200, started)
          return
        }
        case '/v1/admin/feishu/group-binding/status': {
          const parsed = groupBindingIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          const challenge = await this.store.getGroupBindingStatus(actor, parsed.data.challengeId)
          sendJson(res, 200, { challenge })
          return
        }
        case '/v1/admin/feishu/group-binding/confirm': {
          const parsed = groupBindingConfirmBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid group binding confirmation request' })
            return
          }
          const confirmed = await this.store.confirmGroupBinding(actor, parsed.data)
          sendJson(res, 200, confirmed)
          return
        }
        case '/v1/admin/feishu/group-binding/cancel': {
          const parsed = groupBindingIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          const challenge = await this.store.cancelGroupBinding(actor, parsed.data.challengeId)
          sendJson(res, 200, { challenge })
          return
        }
        case '/v1/admin/feishu/release': {
          const parsed = feishuReleaseBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, {
              code: 'INVALID_REQUEST',
              message: 'Release request requires releaseRequestId, appId, and expectedActiveRevisionId',
            })
            return
          }
          const released = await this.store.releaseFeishuApp(actor, parsed.data)
          sendJson(res, 200, released)
          return
        }
        default:
          sendJson(res, 404, { code: 'NOT_FOUND', message: 'Unknown administration operation' })
      }
    } catch (error) {
      if (error instanceof CloudDeploymentError) {
        sendJson(res, error.statusCode, {
          code: error.code,
          message: error.message,
          ...(error.details?.validation !== undefined ? { validation: error.details.validation } : {}),
          ...(error.details?.currentActiveRevisionId !== undefined
            ? { currentActiveRevisionId: error.details.currentActiveRevisionId }
            : {}),
          ...(error.details?.currentGeneration !== undefined
            ? { currentGeneration: error.details.currentGeneration }
            : {}),
        })
        return
      }
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Administration operation failed' })
    }
  }

  private authenticateRequest(req: IncomingMessage): AuthenticatedAdmin {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
    if (!match?.[1]) {
      throw new CloudDeploymentError('INVALID_ADMIN_CREDENTIAL', 401, 'Bearer tenant admin credential is required')
    }
    return this.store.authenticateAdminToken(match[1])
  }

  private consumeQuota(timestamps: number[], windowMs: number, limit: number): boolean {
    const now = this.now()
    const cutoff = now - windowMs
    while ((timestamps[0] ?? Infinity) <= cutoff) {
      timestamps.shift()
    }
    if (timestamps.length >= limit) return false
    timestamps.push(now)
    return true
  }
}

function parseManifestOrRespond(raw: unknown, res: ServerResponse) {
  const forbidden = detectForbiddenManifestFields(raw)
  if (forbidden.length > 0) {
    sendJson(res, 422, {
      code: 'EMBEDDED_SECRET_REJECTED',
      message: `Manifest contains forbidden field(s): ${forbidden.map(f => f.field).join(', ')}`,
      forbiddenFields: forbidden.map(f => f.field),
    })
    return undefined
  }
  const parsed = cloudReleaseManifestSchema.safeParse(raw)
  if (!parsed.success) {
    sendJson(res, 422, {
      code: 'MANIFEST_SCHEMA_INVALID',
      message: `Manifest failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid manifest'}`,
      issues: parsed.error.issues.slice(0, 10).map(issue => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    })
    return undefined
  }
  return parsed.data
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
