/**
 * Protected credential custody for Phase D Feishu Base delegated user tokens and
 * caller-scoped connector gateway credentials.
 *
 * Stores secret token material exclusively in DSH's existing protected credential
 * store (`ctx.credentials`, scope `im-connector-feishu-base`) or a mode-`0600`
 * host-local fallback file when `ctx.credentials` is unmounted. Never persists
 * secrets into SQLite deployment/connector stores, manifests, rendered UI state,
 * model inputs, or audit logs, and unconditionally rejects general app or tenant
 * access tokens.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/feishu-base-credentials
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'

/** Credential scope registered under `ctx.credentials` for Phase D Feishu Base connectors. */
export const FEISHU_BASE_CREDENTIAL_SCOPE = 'im-connector-feishu-base'

/** Supported Feishu Base read permission scopes for Get Record. */
export const FEISHU_BASE_READ_SCOPES = [
  'bitable:app:readonly',
  'bitable:app',
  'base:record:retrieve',
] as const

/** Supported Feishu Base write permission scopes for Update Record. */
export const FEISHU_BASE_WRITE_SCOPES = [
  'bitable:app',
  'base:record:update',
] as const

const APP_OR_TENANT_TOKEN_PREFIXES = ['t-', 'a-', 'tenant_', 'app_'] as const

const delegatedUserTokenRecordSchema = z.object({
  kind: z.literal('delegated_user_token'),
  tokenType: z.literal('user_access_token'),
  accessToken: z.string().min(8).max(4096),
  resourceId: z.string().trim().min(1).max(128),
  feishuAppId: z.string().trim().min(1).max(128),
  feishuTenantKey: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128),
  feishuOpenId: z.string().trim().min(1).max(256),
  feishuUnionId: z.string().trim().min(1).max(256).nullable().default(null),
  scopes: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
  expiresAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

const gatewayCredentialRecordSchema = z.object({
  kind: z.literal('caller_scoped_gateway'),
  resourceId: z.string().trim().min(1).max(128),
  gatewayUrl: z.url().max(2048),
  bearerToken: z.string().min(8).max(4096),
  feishuAppId: z.string().trim().min(1).max(128),
  feishuTenantKey: z.string().trim().min(1).max(128),
  expiresAt: z.iso.datetime().nullable().default(null),
  updatedAt: z.iso.datetime(),
}).strict()

/** Protected delegated Feishu user credential stored out of band from SQLite and manifests. */
export type DelegatedFeishuUserCredential = z.infer<typeof delegatedUserTokenRecordSchema>

/** Protected caller-scoped connector gateway credential stored out of band from SQLite and manifests. */
export type CallerScopedGatewayCredential = z.infer<typeof gatewayCredentialRecordSchema>

/** Error thrown when a connector credential fails policy, scope, or format validation. */
export class ConnectorCredentialError extends Error {
  /** Closed machine-readable credential error code. */
  readonly code:
    | 'APP_TOKEN_FORBIDDEN'
    | 'CREDENTIAL_INVALID'
    | 'CREDENTIAL_MISSING'
    | 'CREDENTIAL_EXPIRED'
    | 'CREDENTIAL_SCOPE_INSUFFICIENT'
    | 'CREDENTIAL_IDENTITY_MISMATCH'
    | 'CREDENTIAL_STORAGE_INSECURE'

  constructor(
    code:
      | 'APP_TOKEN_FORBIDDEN'
      | 'CREDENTIAL_INVALID'
      | 'CREDENTIAL_MISSING'
      | 'CREDENTIAL_EXPIRED'
      | 'CREDENTIAL_SCOPE_INSUFFICIENT'
      | 'CREDENTIAL_IDENTITY_MISMATCH'
      | 'CREDENTIAL_STORAGE_INSECURE',
    message: string,
  ) {
    super(message)
    this.name = 'ConnectorCredentialError'
    this.code = code
  }
}

/** Input required to bind a participant's delegated Feishu `user_access_token`. */
export interface BindDelegatedFeishuUserTokenInput {
  readonly resourceId: string
  readonly feishuAppId: string
  readonly feishuTenantKey: string
  readonly memberId: string
  readonly feishuOpenId: string
  readonly feishuUnionId?: string | null | undefined
  readonly tokenType: string
  readonly accessToken: string
  readonly scopes: readonly string[]
  readonly expiresAt: string
}

/** Input required to bind a caller-scoped connector gateway credential for one resource. */
export interface BindConnectorGatewayCredentialInput {
  readonly resourceId: string
  readonly gatewayUrl: string
  readonly bearerToken: string
  readonly feishuAppId: string
  readonly feishuTenantKey: string
  readonly expiresAt?: string | null | undefined
}

/** Redacted non-secret summary of a stored delegated Feishu user credential. */
export interface RedactedDelegatedCredentialStatus {
  readonly configured: boolean
  readonly expired: boolean
  readonly resourceId: string
  readonly memberId: string
  readonly feishuAppId: string | null
  readonly feishuTenantKey: string | null
  readonly feishuOpenId: string | null
  readonly scopes: readonly string[]
  readonly hasReadScope: boolean
  readonly hasWriteScope: boolean
  readonly expiresAt: string | null
  readonly updatedAt: string | null
}

/** Redacted non-secret summary of a stored caller-scoped gateway credential. */
export interface RedactedGatewayCredentialStatus {
  readonly configured: boolean
  readonly expired: boolean
  readonly resourceId: string
  readonly gatewayOrigin: string | null
  readonly feishuAppId: string | null
  readonly feishuTenantKey: string | null
  readonly expiresAt: string | null
  readonly updatedAt: string | null
}

/** Options configuring {@link FeishuBaseCredentialStore}. */
export interface FeishuBaseCredentialStoreOptions {
  /** Optional Cordis context supplying `ctx.credentials`. */
  readonly ctx?: Context | undefined
  /** Optional host-protected directory (`0o700`) used only when `ctx.credentials` is unmounted. */
  readonly fallbackDir?: string | undefined
  /** Optional clock override for deterministic expiry tests. */
  readonly now?: (() => number) | undefined
}

function stableSegment(prefix: 'u' | 'gw', raw: string): string {
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24)
  return `${prefix}-${digest}`
}

function assertNotAppOrTenantToken(tokenType: string, accessToken: string): void {
  const normalizedType = tokenType.trim().toLowerCase()
  if (normalizedType !== 'user_access_token') {
    throw new ConnectorCredentialError(
      'APP_TOKEN_FORBIDDEN',
      `Connector requires a delegated 'user_access_token'; token type '${tokenType}' is forbidden`,
    )
  }
  const trimmed = accessToken.trim()
  for (const prefix of APP_OR_TENANT_TOKEN_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      throw new ConnectorCredentialError(
        'APP_TOKEN_FORBIDDEN',
        'General Feishu tenant_access_token or app_access_token values are forbidden for delegated connector authorization',
      )
    }
  }
  if (/^Bearer\s+/i.test(trimmed)) {
    throw new ConnectorCredentialError(
      'CREDENTIAL_INVALID',
      'Store the raw delegated user_access_token without a Bearer prefix',
    )
  }
}

/**
 * Scrub accidental bearer tokens or secret-looking substrings from diagnostic messages.
 *
 * @param text - Candidate diagnostic or error message.
 * @returns Redacted diagnostic text safe for administrative logs and API responses.
 */
export function redactConnectorSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[A-Z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b[utg]-[A-Za-z0-9._~+/=-]{8,}\b/g, '[REDACTED_TOKEN]')
    .replace(/(?:access_token|bearerToken|authorization|secret|token)\s*[:=]\s*["']?[^\s"',}]+["']?/gi, '[REDACTED_CREDENTIAL]')
}

/**
 * Check whether a granted scope list satisfies Feishu Base Get Record authorization.
 *
 * @param scopes - Delegated OAuth scope list.
 * @returns True when at least one official Feishu Base read scope is present.
 */
export function hasFeishuBaseReadScope(scopes: readonly string[]): boolean {
  return scopes.some(scope => (FEISHU_BASE_READ_SCOPES as readonly string[]).includes(scope))
}

/**
 * Check whether a granted scope list satisfies Feishu Base Update Record authorization.
 *
 * @param scopes - Delegated OAuth scope list.
 * @returns True when at least one official Feishu Base write scope is present.
 */
export function hasFeishuBaseWriteScope(scopes: readonly string[]): boolean {
  return scopes.some(scope => (FEISHU_BASE_WRITE_SCOPES as readonly string[]).includes(scope))
}

/**
 * Protected credential store for Feishu Base delegated identities and caller-scoped gateways.
 * Reads and writes through `ctx.credentials` (`GrantRecord`) when available, falling back to
 * mode-`0600` files inside a dedicated `0o700` host directory only when `ctx.credentials` is absent.
 */
export class FeishuBaseCredentialStore {
  private readonly ctx: Context | undefined
  private readonly fallbackDir: string | undefined
  private readonly now: () => number
  private readonly memoryFallback = new Map<string, unknown>()

  constructor(options: FeishuBaseCredentialStoreOptions = {}) {
    this.ctx = options.ctx
    this.fallbackDir = options.fallbackDir
    this.now = options.now ?? (() => Date.now())
  }

  private async readRawRecord(segment: string): Promise<unknown> {
    const creds = this.ctx?.get('credentials')
    if (creds !== undefined) {
      const record = await creds.readRecord(credentialKey(FEISHU_BASE_CREDENTIAL_SCOPE, segment))
      if (record !== undefined && record.kind === 'grant') {
        return record.payload
      }
      return undefined
    }
    if (this.fallbackDir !== undefined) {
      const target = join(this.fallbackDir, `${segment}.grant.json`)
      try {
        const info = await stat(target)
        if ((info.mode & 0o077) !== 0) {
          throw new ConnectorCredentialError(
            'CREDENTIAL_STORAGE_INSECURE',
            `Protected credential file '${target}' must have mode 0600`,
          )
        }
        const raw = await readFile(target, 'utf8')
        const parsed: unknown = JSON.parse(raw)
        return parsed
      } catch (error) {
        if (error instanceof ConnectorCredentialError) throw error
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
          return undefined
        }
        throw error
      }
    }
    return this.memoryFallback.get(segment)
  }

  private async writeRawRecord(segment: string, payload: unknown): Promise<void> {
    const creds = this.ctx?.get('credentials')
    if (creds !== undefined) {
      await creds.modifyRecord(
        credentialKey(FEISHU_BASE_CREDENTIAL_SCOPE, segment),
        () => Promise.resolve({ kind: 'grant' as const, payload }),
      )
      return
    }
    if (this.fallbackDir !== undefined) {
      await mkdir(this.fallbackDir, { recursive: true, mode: 0o700 })
      const target = join(this.fallbackDir, `${segment}.grant.json`)
      const temp = `${target}.tmp-${randomUUID()}`
      const handle = await open(temp, 'w', 0o600)
      try {
        await handle.writeFile(`${JSON.stringify(payload)}\n`, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temp, target)
      return
    }
    this.memoryFallback.set(segment, payload)
  }

  private async deleteRawRecord(segment: string): Promise<boolean> {
    const creds = this.ctx?.get('credentials')
    if (creds !== undefined) {
      const existing = await creds.readRecord(credentialKey(FEISHU_BASE_CREDENTIAL_SCOPE, segment))
      if (existing === undefined) return false
      await creds.deleteRecord(credentialKey(FEISHU_BASE_CREDENTIAL_SCOPE, segment))
      return true
    }
    if (this.fallbackDir !== undefined) {
      const target = join(this.fallbackDir, `${segment}.grant.json`)
      try {
        await unlink(target)
        return true
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
          return false
        }
        throw error
      }
    }
    return this.memoryFallback.delete(segment)
  }

  /**
   * Store or rotate a participant's delegated Feishu `user_access_token` in protected storage.
   * Rejects app/tenant tokens and malformed payloads before writing.
   *
   * @param input - Delegated token and bound identity/app/tenant metadata.
   * @returns Redacted status view (never contains the secret token).
   */
  async bindDelegatedUserToken(
    input: BindDelegatedFeishuUserTokenInput,
  ): Promise<RedactedDelegatedCredentialStatus> {
    assertNotAppOrTenantToken(input.tokenType, input.accessToken)
    const nowIso = new Date(this.now()).toISOString()
    const parsed = delegatedUserTokenRecordSchema.safeParse({
      kind: 'delegated_user_token',
      tokenType: 'user_access_token',
      accessToken: input.accessToken.trim(),
      resourceId: input.resourceId.trim(),
      feishuAppId: input.feishuAppId.trim(),
      feishuTenantKey: input.feishuTenantKey.trim(),
      memberId: input.memberId.trim(),
      feishuOpenId: input.feishuOpenId.trim(),
      feishuUnionId: input.feishuUnionId?.trim() || null,
      scopes: [...new Set(input.scopes.map(s => s.trim()).filter(Boolean))],
      expiresAt: input.expiresAt,
      updatedAt: nowIso,
    })
    if (!parsed.success) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_INVALID',
        `Delegated Feishu user token metadata is invalid: ${parsed.error.issues[0]?.message ?? 'validation failed'}`,
      )
    }
    const segment = stableSegment('u', `${parsed.data.resourceId}:${parsed.data.memberId}`)
    await this.writeRawRecord(segment, parsed.data)
    return this.toRedactedDelegatedStatus(parsed.data.resourceId, parsed.data.memberId, parsed.data)
  }

  /**
   * Revoke and remove a participant's delegated Feishu user credential from protected storage.
   *
   * @param resourceId - Enrolled resource identifier.
   * @param memberId - Organization member identifier.
   * @returns True when a stored credential existed and was removed.
   */
  async revokeDelegatedUserToken(resourceId: string, memberId: string): Promise<boolean> {
    const segment = stableSegment('u', `${resourceId.trim()}:${memberId.trim()}`)
    return this.deleteRawRecord(segment)
  }

  /**
   * Resolve a participant's delegated Feishu user credential for live provider execution.
   * Fails closed on missing, expired, wrong-app, wrong-tenant, or wrong-participant credentials.
   *
   * @param params - Expected resource, member, Feishu app/tenant, open_id, and required operation.
   * @returns Validated delegated credential for immediate in-memory provider use.
   */
  async resolveDelegatedUserToken(params: {
    readonly resourceId: string
    readonly memberId: string
    readonly expectedFeishuAppId: string
    readonly expectedFeishuTenantKey: string
    readonly expectedFeishuOpenId: string
    readonly operation: 'read_record' | 'update_field'
  }): Promise<DelegatedFeishuUserCredential> {
    const segment = stableSegment('u', `${params.resourceId.trim()}:${params.memberId.trim()}`)
    const raw = await this.readRawRecord(segment)
    if (raw === undefined) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_MISSING',
        `No delegated Feishu user credential is bound for member '${params.memberId}' on resource '${params.resourceId}'`,
      )
    }
    const parsed = delegatedUserTokenRecordSchema.safeParse(raw)
    if (!parsed.success) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_INVALID',
        'Stored delegated Feishu credential is malformed or incompatible',
      )
    }
    const cred = parsed.data
    assertNotAppOrTenantToken(cred.tokenType, cred.accessToken)
    if (Date.parse(cred.expiresAt) <= this.now()) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_EXPIRED',
        `Delegated Feishu user credential for member '${params.memberId}' has expired`,
      )
    }
    if (cred.feishuAppId !== params.expectedFeishuAppId) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_IDENTITY_MISMATCH',
        `Delegated credential app scope '${cred.feishuAppId}' does not match enrolled resource app '${params.expectedFeishuAppId}'`,
      )
    }
    if (cred.feishuTenantKey !== params.expectedFeishuTenantKey) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_IDENTITY_MISMATCH',
        `Delegated credential tenant '${cred.feishuTenantKey}' does not match enrolled resource tenant '${params.expectedFeishuTenantKey}'`,
      )
    }
    if (cred.feishuOpenId !== params.expectedFeishuOpenId) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_IDENTITY_MISMATCH',
        `Delegated credential Feishu identity does not match authenticated participant '${params.memberId}'`,
      )
    }
    if (params.operation === 'read_record' && !hasFeishuBaseReadScope(cred.scopes)) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_SCOPE_INSUFFICIENT',
        'Delegated Feishu credential lacks required Base read scope (bitable:app:readonly, base:record:retrieve, or bitable:app)',
      )
    }
    if (params.operation === 'update_field' && !hasFeishuBaseWriteScope(cred.scopes)) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_SCOPE_INSUFFICIENT',
        'Delegated Feishu credential lacks required Base write scope (bitable:app or base:record:update)',
      )
    }
    return cred
  }

  /**
   * Inspect non-secret status for a participant's delegated Feishu credential.
   *
   * @param resourceId - Enrolled resource identifier.
   * @param memberId - Organization member identifier.
   * @returns Redacted status view without exposing any token value.
   */
  async getDelegatedCredentialStatus(
    resourceId: string,
    memberId: string,
  ): Promise<RedactedDelegatedCredentialStatus> {
    const segment = stableSegment('u', `${resourceId.trim()}:${memberId.trim()}`)
    const raw = await this.readRawRecord(segment)
    const parsed = raw !== undefined ? delegatedUserTokenRecordSchema.safeParse(raw) : undefined
    return this.toRedactedDelegatedStatus(
      resourceId.trim(),
      memberId.trim(),
      parsed?.success === true ? parsed.data : undefined,
    )
  }

  /**
   * Store or rotate a caller-scoped connector gateway credential in protected storage.
   *
   * @param input - Gateway endpoint URL, bearer token, and bound app/tenant scope.
   * @returns Redacted status view (never contains the bearer token).
   */
  async bindGatewayCredential(
    input: BindConnectorGatewayCredentialInput,
  ): Promise<RedactedGatewayCredentialStatus> {
    const nowIso = new Date(this.now()).toISOString()
    const parsed = gatewayCredentialRecordSchema.safeParse({
      kind: 'caller_scoped_gateway',
      resourceId: input.resourceId.trim(),
      gatewayUrl: input.gatewayUrl.trim(),
      bearerToken: input.bearerToken.trim(),
      feishuAppId: input.feishuAppId.trim(),
      feishuTenantKey: input.feishuTenantKey.trim(),
      expiresAt: input.expiresAt ?? null,
      updatedAt: nowIso,
    })
    if (!parsed.success) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_INVALID',
        `Caller-scoped gateway credential metadata is invalid: ${parsed.error.issues[0]?.message ?? 'validation failed'}`,
      )
    }
    const segment = stableSegment('gw', parsed.data.resourceId)
    await this.writeRawRecord(segment, parsed.data)
    return this.toRedactedGatewayStatus(parsed.data.resourceId, parsed.data)
  }

  /**
   * Revoke and remove a caller-scoped connector gateway credential from protected storage.
   *
   * @param resourceId - Enrolled resource identifier.
   * @returns True when a stored gateway credential existed and was removed.
   */
  async revokeGatewayCredential(resourceId: string): Promise<boolean> {
    const segment = stableSegment('gw', resourceId.trim())
    return this.deleteRawRecord(segment)
  }

  /**
   * Resolve a caller-scoped connector gateway credential for live provider execution.
   *
   * @param params - Expected resource, Feishu app, and tenant scope.
   * @returns Validated gateway credential for immediate in-memory provider use.
   */
  async resolveGatewayCredential(params: {
    readonly resourceId: string
    readonly expectedFeishuAppId: string
    readonly expectedFeishuTenantKey: string
  }): Promise<CallerScopedGatewayCredential> {
    const segment = stableSegment('gw', params.resourceId.trim())
    const raw = await this.readRawRecord(segment)
    if (raw === undefined) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_MISSING',
        `No caller-scoped connector gateway credential is bound for resource '${params.resourceId}'`,
      )
    }
    const parsed = gatewayCredentialRecordSchema.safeParse(raw)
    if (!parsed.success) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_INVALID',
        'Stored caller-scoped gateway credential is malformed',
      )
    }
    const cred = parsed.data
    if (cred.expiresAt !== null && Date.parse(cred.expiresAt) <= this.now()) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_EXPIRED',
        `Caller-scoped gateway credential for resource '${params.resourceId}' has expired`,
      )
    }
    if (cred.feishuAppId !== params.expectedFeishuAppId || cred.feishuTenantKey !== params.expectedFeishuTenantKey) {
      throw new ConnectorCredentialError(
        'CREDENTIAL_IDENTITY_MISMATCH',
        'Caller-scoped gateway credential does not match enrolled Feishu app or tenant scope',
      )
    }
    return cred
  }

  /**
   * Inspect non-secret status for a resource's caller-scoped gateway credential.
   *
   * @param resourceId - Enrolled resource identifier.
   * @returns Redacted gateway status view without exposing any bearer token.
   */
  async getGatewayCredentialStatus(resourceId: string): Promise<RedactedGatewayCredentialStatus> {
    const segment = stableSegment('gw', resourceId.trim())
    const raw = await this.readRawRecord(segment)
    const parsed = raw !== undefined ? gatewayCredentialRecordSchema.safeParse(raw) : undefined
    return this.toRedactedGatewayStatus(
      resourceId.trim(),
      parsed?.success === true ? parsed.data : undefined,
    )
  }

  private toRedactedDelegatedStatus(
    resourceId: string,
    memberId: string,
    cred: DelegatedFeishuUserCredential | undefined,
  ): RedactedDelegatedCredentialStatus {
    if (cred === undefined) {
      return {
        configured: false,
        expired: false,
        resourceId,
        memberId,
        feishuAppId: null,
        feishuTenantKey: null,
        feishuOpenId: null,
        scopes: [],
        hasReadScope: false,
        hasWriteScope: false,
        expiresAt: null,
        updatedAt: null,
      }
    }
    return {
      configured: true,
      expired: Date.parse(cred.expiresAt) <= this.now(),
      resourceId,
      memberId,
      feishuAppId: cred.feishuAppId,
      feishuTenantKey: cred.feishuTenantKey,
      feishuOpenId: cred.feishuOpenId,
      scopes: [...cred.scopes],
      hasReadScope: hasFeishuBaseReadScope(cred.scopes),
      hasWriteScope: hasFeishuBaseWriteScope(cred.scopes),
      expiresAt: cred.expiresAt,
      updatedAt: cred.updatedAt,
    }
  }

  private toRedactedGatewayStatus(
    resourceId: string,
    cred: CallerScopedGatewayCredential | undefined,
  ): RedactedGatewayCredentialStatus {
    if (cred === undefined) {
      return {
        configured: false,
        expired: false,
        resourceId,
        gatewayOrigin: null,
        feishuAppId: null,
        feishuTenantKey: null,
        expiresAt: null,
        updatedAt: null,
      }
    }
    let gatewayOrigin: string | null = null
    try {
      gatewayOrigin = new URL(cred.gatewayUrl).origin
    } catch {
      // Invalid URLs stay redacted as null in status summaries.
      gatewayOrigin = null
    }
    return {
      configured: true,
      expired: cred.expiresAt !== null && Date.parse(cred.expiresAt) <= this.now(),
      resourceId,
      gatewayOrigin,
      feishuAppId: cred.feishuAppId,
      feishuTenantKey: cred.feishuTenantKey,
      expiresAt: cred.expiresAt,
      updatedAt: cred.updatedAt,
    }
  }
}
