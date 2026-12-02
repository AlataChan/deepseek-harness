/**
 * Authenticated TLS 1.3 HTTPS client for the Desktop Host to enroll with and
 * administer a Linux resident service.
 *
 * Enforces TLS 1.3, verified CA PEM and/or pinned leaf certificate SHA-256 fingerprint,
 * and protocol negotiation BEFORE transmitting any bootstrap secret.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/admin-client
 */

import { request as httpsRequest, type RequestOptions } from 'node:https'
import { createHash, timingSafeEqual } from 'node:crypto'
import { checkServerIdentity } from 'node:tls'
import { z } from 'zod'
import {
  cloudReleaseValidationReportSchema,
  linuxCapabilityInventorySchema,
  negotiateCloudPublishProtocol,
  SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS,
  type CloudAudiencePerson,
  type CloudReleaseManifest,
  type CloudReleaseValidationReport,
  type LinuxCapabilityInventory,
} from './cloud-release.ts'
import {
  activeDeploymentStateSchema,
  boundFeishuGroupRouteSchema,
  cloudAuditLogEntrySchema,
  cloudFeishuListenerSnapshotSchema,
  deploymentRevisionRecordSchema,
  redactedGroupBindingChallengeSchema,
  type ActiveDeploymentState,
  type BoundFeishuGroupRoute,
  type CloudAuditLogEntry,
  type CloudFeishuListenerSnapshot,
  type DeploymentRevisionRecord,
  type RedactedGroupBindingChallenge,
} from './cloud-deployment-store.ts'
import type { VerifiedPerson } from './person-identity.ts'
import {
  participantRoomEndpointUrlSchema,
  sha256FingerprintSchema,
} from './participant-room-client.ts'

const MAX_ADMIN_RESPONSE_BYTES = 4 * 1024 * 1024

/** Validated TLS 1.3 client configuration targeting the Linux resident administration listener. */
export const residentAdminRemoteConfigSchema = z.object({
  endpointUrl: participantRoomEndpointUrlSchema,
  /** Explicit PEM CA or self-signed server certificate trusted for this Linux admin endpoint. */
  caCertPem: z.string().min(1).optional(),
  /** Exact 64-char SHA-256 hex fingerprint pinned against the admin server leaf certificate. */
  serverCertSha256: sha256FingerprintSchema.optional(),
  /** Optional mTLS client certificate PEM. */
  clientCertPem: z.string().min(1).optional(),
  /** Optional mTLS client private key PEM. */
  clientKeyPem: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().max(60_000).default(15_000),
}).strict().refine(
  config => (config.clientCertPem === undefined) === (config.clientKeyPem === undefined),
  'clientCertPem and clientKeyPem must be supplied together',
)

/** Raw configuration input for `RemoteResidentAdminClient`. */
export type ResidentAdminRemoteRawConfig = z.input<typeof residentAdminRemoteConfigSchema>

/** Resolved configuration for `RemoteResidentAdminClient`. */
export type ResidentAdminRemoteConfig = z.output<typeof residentAdminRemoteConfigSchema>

/** Typed error returned when the Linux admin TLS endpoint rejects a request or fails verification. */
export class ResidentAdminClientError extends Error {
  /**
   * @param statusCode - HTTP status code (0 for TLS/network/pinning failures before HTTP response).
   * @param code - Closed server or transport error code.
   * @param message - Safe diagnostic message.
   * @param body - Optional parsed server error payload (e.g. validation report or current active revision).
   */
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly body?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'ResidentAdminClientError'
  }
}

/** Result of inspecting Linux resident service status over the admin API. */
export interface ResidentAdminInspectSnapshot {
  readonly tenantId: string
  readonly capabilities: LinuxCapabilityInventory
  readonly active: ActiveDeploymentState
  readonly revisions: readonly DeploymentRevisionRecord[]
  readonly routes: readonly BoundFeishuGroupRoute[]
  readonly activeChallenges: readonly RedactedGroupBindingChallenge[]
  readonly feishuListener: CloudFeishuListenerSnapshot
  readonly auditLog: readonly CloudAuditLogEntry[]
}

/**
 * Authenticated TLS 1.3 client targeting the Linux tenant's `ResidentAdminTlsServer`.
 */
export class RemoteResidentAdminClient {
  private readonly config: ResidentAdminRemoteConfig
  private readonly baseUrl: URL

  /**
   * @param rawConfig - Pinned HTTPS endpoint and TLS verification settings.
   */
  constructor(rawConfig: ResidentAdminRemoteRawConfig) {
    this.config = residentAdminRemoteConfigSchema.parse(rawConfig)
    this.baseUrl = new URL(this.config.endpointUrl)
  }

  /**
   * Probe the server over pinned TLS 1.3 and negotiate protocol versions and capabilities
   * BEFORE transmitting any bootstrap secret.
   *
   * @param clientProtocolVersions - Supported client protocol versions; defaults to this build's versions.
   * @returns Negotiated protocol version and validated Linux capability inventory.
   */
  async probeCapabilities(
    clientProtocolVersions: readonly number[] = SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS,
  ): Promise<{ readonly protocolVersion: number; readonly capabilities: LinuxCapabilityInventory }> {
    const response = await this.postJson('/v1/admin/capabilities', {}, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Capability probe rejected')
    }
    const rawCapabilities = isRecord(response.body) ? response.body.capabilities : undefined
    const capabilities = linuxCapabilityInventorySchema.parse(rawCapabilities)
    const negotiated = negotiateCloudPublishProtocol(clientProtocolVersions, capabilities.protocolVersions)
    if (!negotiated.ok) {
      throw new ResidentAdminClientError(426, negotiated.code, negotiated.message, {
        remediation: negotiated.remediation,
      })
    }
    return { protocolVersion: negotiated.protocolVersion, capabilities }
  }

  /**
   * Verify server certificate pin, negotiate protocol and capabilities, and only then exchange
   * the single-use bootstrap secret for a revocable tenant-scoped admin token.
   *
   * @param input - Bootstrap secret, optional device label, and optional supported protocol versions.
   * @returns Enrolled admin credential, negotiated protocol version, tenant ID, projects, and capabilities.
   */
  async enroll(input: {
    readonly bootstrapSecret: string
    readonly label?: string | undefined
    readonly clientProtocolVersions?: readonly number[] | undefined
  }): Promise<{
    readonly protocolVersion: number
    readonly tenantId: string
    readonly tokenId: string
    readonly adminToken: string
    readonly authorizedProjects: readonly string[]
    readonly capabilities: LinuxCapabilityInventory
  }> {
    const clientVersions = input.clientProtocolVersions ?? SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS
    // Always verify server pin and negotiate protocol BEFORE transmitting the bootstrap secret.
    await this.probeCapabilities(clientVersions)

    const response = await this.postJson('/v1/admin/enroll', {
      bootstrapSecret: input.bootstrapSecret,
      clientProtocolVersions: [...clientVersions],
      label: input.label ?? 'Octopus Desktop Admin',
    }, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Admin enrollment rejected')
    }
    const schema = z.object({
      protocolVersion: z.number().int().positive(),
      tenantId: z.string().min(1),
      tokenId: z.uuid(),
      adminToken: z.string().min(1),
      authorizedProjects: z.array(z.string().min(1)),
      capabilities: linuxCapabilityInventorySchema,
    }).strict()
    return schema.parse(response.body)
  }

  /**
   * Rotate the active admin bearer token.
   *
   * @param adminToken - Current active admin bearer token.
   * @param label - Optional replacement label.
   * @returns New token ID, new one-time bearer token, and superseded token ID.
   */
  async rotateToken(adminToken: string, label?: string): Promise<{
    readonly tokenId: string
    readonly adminToken: string
    readonly rotatedFromTokenId: string
  }> {
    const response = await this.postJson(
      '/v1/admin/tokens/rotate',
      label === undefined ? {} : { label },
      `Bearer ${adminToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Admin token rotation rejected')
    }
    return z.object({
      tokenId: z.uuid(),
      adminToken: z.string().min(1),
      rotatedFromTokenId: z.uuid(),
    }).strict().parse(response.body)
  }

  /**
   * Request independent Linux validation of a portable release manifest without staging or activating.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param manifest - Portable release manifest derived on Desktop.
   * @returns Independent Linux validation report.
   */
  async validateManifest(adminToken: string, manifest: CloudReleaseManifest): Promise<CloudReleaseValidationReport> {
    const response = await this.postJson('/v1/admin/validate', { manifest }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Linux manifest validation request failed')
    }
    const body = isRecord(response.body) ? response.body.validation : undefined
    return cloudReleaseValidationReportSchema.parse(body)
  }

  /**
   * Privately stage a release manifest and its approved file payloads under a persistent upload request ID.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Upload request ID, manifest, and verified file byte buffers.
   * @returns Staged revision record, validation report, and idempotency flag.
   */
  async stageRevision(adminToken: string, input: {
    readonly uploadRequestId: string
    readonly manifest: CloudReleaseManifest
    readonly files: ReadonlyMap<string, Buffer>
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly validation: CloudReleaseValidationReport
    readonly idempotentReplay: boolean
  }> {
    const encodedFiles = Array.from(input.files.entries()).map(([relativePath, buffer]) => ({
      relativePath,
      contentBase64: buffer.toString('base64'),
    }))
    const response = await this.postJson('/v1/admin/deployments/stage', {
      uploadRequestId: input.uploadRequestId,
      manifest: input.manifest,
      files: encodedFiles,
    }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Staging release revision failed')
    }
    const parsed = z.object({
      revision: deploymentRevisionRecordSchema,
      validation: cloudReleaseValidationReportSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
    return parsed
  }

  /**
   * Promote a staged verified revision using compare-and-swap against the expected active revision ID.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Persistent activation request ID, target revision ID, expected active revision ID, and optional ingress flag.
   * @returns Activated revision record, active state, and idempotency flag.
   */
  async activateRevision(adminToken: string, input: {
    readonly activationRequestId: string
    readonly revisionId: string
    readonly expectedActiveRevisionId: string
    readonly enableIngress?: boolean | undefined
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/admin/deployments/activate', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Activating release revision failed')
    }
    return z.object({
      revision: deploymentRevisionRecordSchema,
      active: activeDeploymentStateSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Roll back future runs to an earlier verified revision using compare-and-swap.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Rollback request ID, target revision ID, expected current active revision ID, and optional ingress flag.
   * @returns Activated rolled-back revision, active state, and idempotency flag.
   */
  async rollbackRevision(adminToken: string, input: {
    readonly rollbackRequestId: string
    readonly targetRevisionId: string
    readonly expectedActiveRevisionId: string
    readonly enableIngress?: boolean | undefined
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/admin/deployments/rollback', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Rolling back release revision failed')
    }
    return z.object({
      revision: deploymentRevisionRecordSchema,
      active: activeDeploymentStateSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Inspect active revision, revision history, bound routes, challenges, live Feishu listener state,
   * and redacted audit log.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @returns Redacted operational snapshot.
   */
  async inspect(adminToken: string): Promise<ResidentAdminInspectSnapshot> {
    const response = await this.postJson('/v1/admin/deployments/inspect', {}, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Inspecting resident service failed')
    }
    return z.object({
      tenantId: z.string().min(1),
      capabilities: linuxCapabilityInventorySchema,
      active: activeDeploymentStateSchema,
      revisions: z.array(deploymentRevisionRecordSchema),
      routes: z.array(boundFeishuGroupRouteSchema),
      activeChallenges: z.array(redactedGroupBindingChallengeSchema),
      feishuListener: cloudFeishuListenerSnapshotSchema,
      auditLog: z.array(cloudAuditLogEntrySchema),
    }).strict().parse(response.body)
  }

  /**
   * Start a short-lived single-use guided Feishu group binding challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - App ID, project code, target revision ID, authorized Feishu sender, and optional TTL.
   * @returns Challenge metadata and single-use copyable code.
   */
  async beginGroupBinding(adminToken: string, input: {
    readonly appId: string
    readonly projectCode: string
    readonly targetRevisionId: string
    readonly authorizedSender: VerifiedPerson
    readonly ttlMs?: number | undefined
  }): Promise<{ readonly challenge: RedactedGroupBindingChallenge; readonly code: string }> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/begin', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Starting Feishu group binding challenge failed')
    }
    return z.object({
      challenge: redactedGroupBindingChallengeSchema,
      code: z.string().min(1),
    }).strict().parse(response.body)
  }

  /**
   * Read the current redacted status of a guided Feishu group binding challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param challengeId - Challenge UUID.
   * @returns Updated redacted challenge state.
   */
  async getGroupBindingStatus(adminToken: string, challengeId: string): Promise<RedactedGroupBindingChallenge> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/status', { challengeId }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading Feishu group binding status failed')
    }
    return z.object({
      challenge: redactedGroupBindingChallengeSchema,
    }).strict().parse(response.body).challenge
  }

  /**
   * Confirm a captured Feishu group binding challenge, enabling task admission for the bound group.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Challenge ID, bot Open ID, recipient policy, group readability, and named approvers.
   * @returns Committed group route and confirmed challenge.
   */
  async confirmGroupBinding(adminToken: string, input: {
    readonly challengeId: string
    readonly botOpenId: string
    readonly recipientPolicy: 'dm_only' | 'group_notice_and_dm' | 'approved_snapshot_to_group'
    readonly groupReadable: boolean
    readonly approvers: readonly CloudAudiencePerson[]
  }): Promise<{ readonly route: BoundFeishuGroupRoute; readonly challenge: RedactedGroupBindingChallenge }> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/confirm', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Confirming Feishu group binding failed')
    }
    return z.object({
      route: boundFeishuGroupRouteSchema,
      challenge: redactedGroupBindingChallengeSchema,
    }).strict().parse(response.body)
  }

  /**
   * Cancel a pending or captured Feishu group binding challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param challengeId - Challenge UUID.
   * @returns Cancelled challenge status.
   */
  async cancelGroupBinding(adminToken: string, challengeId: string): Promise<RedactedGroupBindingChallenge> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/cancel', { challengeId }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling Feishu group binding failed')
    }
    return z.object({
      challenge: redactedGroupBindingChallengeSchema,
    }).strict().parse(response.body).challenge
  }

  /**
   * Shut down cloud task admission and obtain server confirmation that the Feishu App-ID
   * WebSocket listener stopped on ingress before returning ownership to local Desktop.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Persistent release request ID, Feishu App ID, expected active revision ID, and optional generation.
   * @returns Server-confirmed listener stop status and updated active deployment state.
   */
  async releaseFeishuApp(adminToken: string, input: {
    readonly releaseRequestId: string
    readonly appId: string
    readonly expectedActiveRevisionId: string
    readonly expectedGeneration?: number | undefined
  }): Promise<{
    readonly released: true
    readonly appId: string
    readonly listenerStopped: true
    readonly releasedAt: string
    readonly active: ActiveDeploymentState
    readonly revision: DeploymentRevisionRecord
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/admin/feishu/release', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Releasing cloud Feishu App-ID listener failed')
    }
    return z.object({
      released: z.literal(true),
      appId: z.string().min(1),
      listenerStopped: z.literal(true),
      releasedAt: z.iso.datetime(),
      active: activeDeploymentStateSchema,
      revision: deploymentRevisionRecordSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  private toError(statusCode: number, body: unknown, fallback: string): ResidentAdminClientError {
    if (isRecord(body)) {
      const code = typeof body.code === 'string' ? body.code : `HTTP_${statusCode}`
      const message = typeof body.message === 'string' ? body.message : fallback
      return new ResidentAdminClientError(statusCode, code, message, body)
    }
    return new ResidentAdminClientError(statusCode, `HTTP_${statusCode}`, `${fallback} (HTTP ${statusCode})`)
  }

  private postJson(
    path: string,
    payload: Readonly<Record<string, unknown>>,
    authorization: string | undefined,
  ): Promise<{ readonly statusCode: number; readonly body: unknown }> {
    const url = new URL(path, this.baseUrl)
    const serialized = JSON.stringify(payload)
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(serialized, 'utf8'),
      Accept: 'application/json',
    }
    if (authorization !== undefined) headers.Authorization = authorization

    const expectedSha256 = this.config.serverCertSha256
    const options: RequestOptions = {
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port === '' ? 443 : Number(url.port),
      path: url.pathname,
      method: 'POST',
      headers,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      ...(this.config.caCertPem !== undefined ? { ca: this.config.caCertPem } : {}),
      ...(this.config.clientCertPem !== undefined && this.config.clientKeyPem !== undefined
        ? { cert: this.config.clientCertPem, key: this.config.clientKeyPem }
        : {}),
      ...(expectedSha256 !== undefined
        ? {
          checkServerIdentity: (hostname, cert) => {
            const standardError = checkServerIdentity(hostname, cert)
            if (standardError) return standardError
            if (cert.raw.length === 0) return new Error('TLS server certificate was unavailable for fingerprint verification')
            const actual = createHash('sha256').update(cert.raw).digest()
            const expected = Buffer.from(expectedSha256, 'hex')
            if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
              return new Error('TLS server certificate fingerprint mismatch')
            }
            return undefined
          },
        }
        : {}),
    }

    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (err: Error | null, result?: { readonly statusCode: number; readonly body: unknown }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else if (result) resolve(result)
      }

      const req = httpsRequest(options, (res) => {
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          bytes += buf.byteLength
          if (bytes > MAX_ADMIN_RESPONSE_BYTES) {
            req.destroy()
            finish(new ResidentAdminClientError(0, 'RESPONSE_TOO_LARGE', 'Resident admin response exceeded byte limit'))
            return
          }
          chunks.push(buf)
        })
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let body: unknown = null
          if (text.trim() !== '') {
            try {
              body = JSON.parse(text)
            } catch {
              finish(new ResidentAdminClientError(res.statusCode ?? 0, 'INVALID_JSON', 'Resident admin returned malformed JSON'))
              return
            }
          }
          finish(null, { statusCode: res.statusCode ?? 0, body })
        })
        res.once('error', (err) => {
          finish(new ResidentAdminClientError(0, classifyTransportError(err), err.message))
        })
      })

      const timer = setTimeout(() => {
        req.destroy(new ResidentAdminClientError(0, 'TIMEOUT', `Resident admin TLS request timed out after ${this.config.timeoutMs}ms`))
      }, this.config.timeoutMs)

      req.once('error', (err) => {
        if (err instanceof ResidentAdminClientError) finish(err)
        else finish(new ResidentAdminClientError(0, classifyTransportError(err), err.message))
      })
      req.end(serialized)
    })
  }
}

function classifyTransportError(err: Error): string {
  if (/fingerprint mismatch/i.test(err.message)) return 'TLS_PIN_MISMATCH'
  if (/cert|tls|ssl|self-signed|unable to verify/i.test(err.message)) return 'TLS_VERIFY_FAILED'
  if (/timed out/i.test(err.message)) return 'TIMEOUT'
  return 'TRANSPORT_ERROR'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
