/**
 * Authenticated TLS 1.3 HTTPS client for the Desktop Host to read the Linux runtime's Participant Room.
 * Strictly requires HTTPS, TLS 1.3, verified certificates (CA PEM and/or pinned leaf SHA-256 fingerprint),
 * and per-connection bearer credentials. Never sends host cookies or client-supplied person identities.
 * @module @deepseek-ai/dsh-experimental-im-feishu/participant-room-client
 */
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { createHash, timingSafeEqual } from 'node:crypto'
import { checkServerIdentity } from 'node:tls'
import { z } from 'zod'
import {
  participantRoomChallengeSchema,
  participantRoomReadSchema,
  type ParticipantRoomChallenge,
  type ParticipantRoomRead,
} from './participant-room-port.ts'

const MAX_RESPONSE_BYTES = 1024 * 1024

/** Strict https endpoint URL without credentials, query string, or fragment. */
export const participantRoomEndpointUrlSchema = z.string().url().refine((value) => {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:'
      && parsed.username === ''
      && parsed.password === ''
      && parsed.search === ''
      && parsed.hash === ''
  } catch {
    return false
  }
}, 'Participant room endpoint must be a clean https:// URL')

/** Optional exact 64-hex-char SHA-256 certificate fingerprint (colons stripped during normalization). */
export const sha256FingerprintSchema = z.string().min(1).transform(value => value.replaceAll(':', '').trim().toLowerCase())
  .refine(value => /^[0-9a-f]{64}$/.test(value), 'Server certificate fingerprint must be a 64-character SHA-256 hex digest')

/** Validated configuration for connecting the Desktop Host to the Linux runtime over TLS 1.3. */
export const participantRoomRemoteConfigSchema = z.object({
  endpointUrl: participantRoomEndpointUrlSchema,
  /** Explicit PEM CA or self-signed server certificate trusted for this Linux runtime. */
  caCertPem: z.string().min(1).optional(),
  /** Exact SHA-256 hex fingerprint of the expected leaf server certificate. */
  serverCertSha256: sha256FingerprintSchema.optional(),
  /** Optional mTLS client certificate PEM. */
  clientCertPem: z.string().min(1).optional(),
  /** Optional mTLS client private key PEM. */
  clientKeyPem: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().max(60_000).default(10_000),
}).strict().refine(
  config => (config.clientCertPem === undefined) === (config.clientKeyPem === undefined),
  'clientCertPem and clientKeyPem must be supplied together',
)

/** Raw input configuration for the remote TLS room client. */
export type ParticipantRoomRemoteRawConfig = z.input<typeof participantRoomRemoteConfigSchema>
/** Validated configuration for the remote TLS room client. */
export type ParticipantRoomRemoteConfig = z.output<typeof participantRoomRemoteConfigSchema>

/**
 * Authenticated read-only HTTPS client targeting the Linux `im-runtime` Participant Room server.
 */
export class RemoteParticipantRoomClient {
  private readonly config: ParticipantRoomRemoteConfig
  private readonly baseUrl: URL

  /**
   * @param rawConfig - HTTPS endpoint and explicit certificate verification settings.
   */
  constructor(rawConfig: ParticipantRoomRemoteRawConfig) {
    this.config = participantRoomRemoteConfigSchema.parse(rawConfig)
    this.baseUrl = new URL(this.config.endpointUrl)
  }

  /**
   * Request a fresh host-minted connection id, bearer secret, and single-use DM confirmation code.
   * @returns Validated pairing challenge including the Desktop Host bearer secret.
   */
  async begin(): Promise<ParticipantRoomChallenge & { readonly connectionToken: string }> {
    const response = await this.postJson('/v1/participant-room/begin', {}, undefined)
    if (response.statusCode !== 200) {
      throw new Error(`Participant room pairing request rejected (HTTP ${response.statusCode})`)
    }
    const parsed = participantRoomChallengeSchema.safeParse(response.body)
    if (!parsed.success || !parsed.data.connectionToken) {
      throw new Error('Participant room pairing response failed validation')
    }
    return { ...parsed.data, connectionToken: parsed.data.connectionToken }
  }

  /**
   * Read the participant room using the persisted connection id and bearer secret.
   * Sends no browser cookie and no client-supplied person identity.
   * @param connectionId - Host-minted connection id.
   * @param connectionToken - Host-minted bearer secret kept in Desktop Host credentials.
   * @param taskId - Optional task to view.
   * @returns Validated read-only room projection or denial with no task body.
   */
  async read(connectionId: string, connectionToken: string, taskId?: string): Promise<ParticipantRoomRead> {
    if (!z.string().uuid().safeParse(connectionId).success) throw new Error('Desktop connection id is not valid')
    if (connectionToken.trim() === '') throw new Error('Desktop connection token is missing')
    if (taskId !== undefined && !z.string().uuid().safeParse(taskId).success) throw new Error('Task id is not valid')
    const response = await this.postJson(
      '/v1/participant-room/read',
      taskId === undefined ? {} : { taskId },
      `Bearer ${connectionId}.${connectionToken}`,
    )
    if (response.statusCode === 401) return { kind: 'unpaired' }
    if (response.statusCode !== 200) return { kind: 'denied' }
    const parsed = participantRoomReadSchema.safeParse(response.body)
    return parsed.success ? parsed.data : { kind: 'denied' }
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
      ...(expectedSha256 !== undefined ? {
        checkServerIdentity: (hostname, cert) => {
          const standardError = checkServerIdentity(hostname, cert)
          if (standardError) return standardError
          if (!cert?.raw) return new Error('TLS server certificate was unavailable for fingerprint verification')
          const actual = createHash('sha256').update(cert.raw).digest()
          const expected = Buffer.from(expectedSha256, 'hex')
          if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
            return new Error('TLS server certificate fingerprint mismatch')
          }
          return undefined
        },
      } : {}),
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
          if (bytes > MAX_RESPONSE_BYTES) {
            req.destroy()
            finish(new Error('Participant room response exceeded byte limit'))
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
              finish(new Error('Participant room returned malformed JSON'))
              return
            }
          }
          finish(null, { statusCode: res.statusCode ?? 0, body })
        })
        res.once('error', (err) => { finish(err) })
      })

      const timer = setTimeout(() => {
        req.destroy(new Error(`Participant room TLS request timed out after ${this.config.timeoutMs}ms`))
      }, this.config.timeoutMs)

      req.once('error', (err) => { finish(err) })
      req.end(serialized)
    })
  }
}
