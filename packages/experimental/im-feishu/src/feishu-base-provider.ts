/**
 * Typed Feishu Base (Bitable v1) provider implementing strictly two named operations:
 * - Get Record (`GET /open-apis/bitable/v1/apps/:app_token/tables/:table_id/records/:record_id`)
 *   with strict field projection and delegated-identity or caller-scoped gateway verification.
 * - Update Record (`PUT /open-apis/bitable/v1/apps/:app_token/tables/:table_id/records/:record_id`)
 *   updating strictly one configured writable plain-text field on one existing record.
 *
 * Official references:
 * - https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/get
 * - https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/update
 *
 * Feishu Base Update Record documents neither an idempotency key (`client_token`) nor
 * compare-and-set semantics. This provider explicitly declares `supportsIdempotencyKey: false`
 * and `supportsCompareAndSet: false`, classifying network/timeout/5xx/ambiguous outcomes as
 * `uncertain` so the durable service holds them for operator reconciliation instead of retrying.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/feishu-base-provider
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { HttpFetchFn } from './feishu-outbound.ts'
import { redactConnectorSecrets } from './feishu-base-credentials.ts'

/** Official Feishu Bitable plain-text field type code (`1` = multiline/plain text). */
export const FEISHU_BASE_TEXT_FIELD_TYPE = 1

/** Maximum length for plain-text marker values written by the named update operation. */
export const MAX_FEISHU_BASE_TEXT_VALUE_CHARS = 1024

/** Feishu error codes representing definitive non-mutating refusals (no side effect occurred). */
const DEFINITIVE_REFUSAL_FEISHU_CODES = new Set<number>([
  1254002, // Fail / permission denied or invalid request
  1254040, // AppTokenNotFound
  1254041, // TableIdNotFound
  1254043, // RecordIdNotFound
  1254044, // FieldIdNotFound
  1254045, // FieldNameNotFound
  1254060, // TextFieldConvFail / invalid field value
  1254302, // RolePermNotAllow / advanced permission denied
  99991663, // Invalid access token
  99991668, // Invalid user access token
  99991672, // Missing required scope
  99991677, // Expired user access token
])

/** Feishu error codes specifically indicating caller/record authorization denial or revocation. */
const PERMISSION_DENIED_FEISHU_CODES = new Set<number>([
  1254002,
  1254302,
  99991663,
  99991668,
  99991672,
  99991677,
])

const OFFICIAL_FEISHU_ORIGINS = new Set(['https://open.feishu.cn', 'https://open.larksuite.com'])

/** Field binding pairing an immutable Feishu `field_id` with its configured `field_name`. */
export const feishuBaseFieldBindingSchema = z.object({
  fieldId: z.string().trim().min(1).max(128),
  fieldName: z.string().trim().min(1).max(256),
}).strict()

/** Configured field binding for projection or single-field write. */
export type FeishuBaseFieldBinding = z.infer<typeof feishuBaseFieldBindingSchema>

/** Single configured writable plain-text marker field on an enrolled test record. */
export const feishuBaseWritableFieldSchema = z.object({
  fieldId: z.string().trim().min(1).max(128),
  fieldName: z.string().trim().min(1).max(256),
  fieldType: z.literal('text'),
  maxLength: z.number().int().min(1).max(MAX_FEISHU_BASE_TEXT_VALUE_CHARS).default(256),
}).strict()

/** Configured single writable plain-text field specification. */
export type FeishuBaseWritableField = z.infer<typeof feishuBaseWritableFieldSchema>

/** Provider capability declaration reflecting official Feishu Base Update Record documentation. */
export interface FeishuBaseProviderCapabilities {
  readonly supportsIdempotencyKey: false
  readonly supportsCompareAndSet: false
  readonly supportsFieldSchemaVerification: true
}

/** Static provider capabilities matching official Feishu Base v1 Update Record documentation. */
export const FEISHU_BASE_PROVIDER_CAPABILITIES: FeishuBaseProviderCapabilities = {
  supportsIdempotencyKey: false,
  supportsCompareAndSet: false,
  supportsFieldSchemaVerification: true,
}

/** Authentication material passed to {@link FeishuBaseProvider} for one call. */
export type FeishuBaseProviderAuth =
  | {
    readonly mode: 'delegated_user_token'
    readonly accessToken: string
    readonly expectedFeishuAppId: string
    readonly expectedFeishuTenantKey: string
    readonly expectedFeishuOpenId: string
    readonly expectedFeishuUnionId?: string | null | undefined
  }
  | {
    readonly mode: 'caller_scoped_gateway'
    readonly gatewayUrl: string
    readonly bearerToken: string
    readonly expectedFeishuAppId: string
    readonly expectedFeishuTenantKey: string
    readonly expectedFeishuOpenId: string
    readonly expectedFeishuUnionId?: string | null | undefined
    readonly callerMemberId: string
    readonly callerPersonKey: string
  }

/** Request parameters for typed Feishu Base Get Record with strict field projection. */
export interface FeishuBaseGetRecordRequest {
  readonly appToken: string
  readonly tableId: string
  readonly recordId: string
  readonly readProjectionFields: readonly FeishuBaseFieldBinding[]
  readonly verifyFieldSchema?: boolean | undefined
  readonly auth: FeishuBaseProviderAuth
}

/** Request parameters for typed Feishu Base single-field Update Record. */
export interface FeishuBaseUpdateRecordRequest {
  readonly appToken: string
  readonly tableId: string
  readonly recordId: string
  readonly writableField: FeishuBaseWritableField
  readonly value: string
  readonly verifyFieldSchema?: boolean | undefined
  /** Skip read-only delegated identity and field-schema checks when already completed before dispatch reservation. */
  readonly prevalidated?: boolean | undefined
  readonly auth: FeishuBaseProviderAuth
}

/** Typed outcome of Feishu Base Get Record. */
export type FeishuBaseGetRecordResult =
  | {
    readonly kind: 'ok'
    readonly recordId: string
    readonly projectedFields: Readonly<Record<string, string | number | boolean | null>>
    readonly recordDigest: string
    readonly verifiedTenantKey: string
    readonly verifiedOpenId: string
    readonly providerRequestId: string | null
  }
  | {
    readonly kind: 'denied'
    readonly code: string
    readonly feishuCode: number | null
    readonly httpStatus: number | null
    readonly message: string
    readonly providerRequestId: string | null
  }
  | {
    readonly kind: 'unknown'
    readonly code: string
    readonly httpStatus: number | null
    readonly message: string
    readonly providerRequestId: string | null
  }

/** Typed outcome of Feishu Base single-field Update Record. */
export type FeishuBaseUpdateRecordResult =
  | {
    readonly kind: 'settled'
    readonly recordId: string
    readonly fieldName: string
    readonly returnedValue: string
    readonly providerRequestId: string | null
  }
  | {
    readonly kind: 'failed'
    readonly code: string
    readonly feishuCode: number | null
    readonly httpStatus: number | null
    readonly message: string
    readonly providerRequestId: string | null
  }
  | {
    readonly kind: 'uncertain'
    readonly code: string
    readonly httpStatus: number | null
    readonly message: string
    readonly providerRequestId: string | null
  }

/** Configuration for {@link FeishuBaseProvider}. */
export interface FeishuBaseProviderConfig {
  /** Official Feishu Open Platform origin (`https://open.feishu.cn` or `https://open.larksuite.com`). */
  readonly domain?: string | undefined
  /** Round-trip request timeout in milliseconds (headers + response body). */
  readonly timeoutMs?: number | undefined
  /** Optional injected HTTP fetch implementation for keyless tests and local fixtures. */
  readonly fetchFn?: HttpFetchFn | undefined
  /** Allow non-official origins only when explicitly enabled for local keyless fixture harnesses. */
  readonly allowCustomOriginForTest?: boolean | undefined
}

const userInfoResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z.object({
    open_id: z.string().min(1),
    union_id: z.string().min(1).optional(),
    tenant_key: z.string().min(1),
  }).optional(),
})

const fieldListResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z.object({
    items: z.array(z.object({
      field_id: z.string().min(1),
      field_name: z.string().min(1),
      type: z.number().int(),
    })).optional(),
  }).optional(),
})

const recordEnvelopeSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z.object({
    record: z.object({
      record_id: z.string().min(1).optional(),
      id: z.string().min(1).optional(),
      fields: z.record(z.string(), z.unknown()).optional(),
    }).optional(),
  }).optional(),
})

const gatewayRecordResponseSchema = z.object({
  authorized: z.boolean(),
  code: z.string().min(1).optional(),
  message: z.string().optional(),
  verifiedAppId: z.string().min(1).optional(),
  verifiedTenantKey: z.string().min(1).optional(),
  verifiedOpenId: z.string().min(1).optional(),
  providerRequestId: z.string().min(1).nullable().optional(),
  record: z.object({
    recordId: z.string().min(1),
    fields: z.record(z.string(), z.unknown()),
  }).optional(),
})

const richTextSegmentSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
})

function validateFeishuOrigin(origin: string, allowCustomOriginForTest: boolean): string {
  const parsed = new URL(origin)
  if (allowCustomOriginForTest) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new TypeError('Feishu Base fixture origin must use http or https')
    }
    return parsed.origin
  }
  if (
    parsed.protocol !== 'https:'
    || !OFFICIAL_FEISHU_ORIGINS.has(parsed.origin)
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.pathname !== '/'
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw new TypeError('Feishu Base API domain must be an official HTTPS origin (https://open.feishu.cn or https://open.larksuite.com)')
  }
  return parsed.origin
}

function parseGatewayUrl(
  gatewayUrl: string,
  allowCustomOriginForTest: boolean,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string } {
  let parsed: URL
  try {
    parsed = new URL(gatewayUrl)
  } catch {
    return { ok: false, message: 'Invalid connector gateway URL' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, message: 'Connector gateway URL must not embed credentials' }
  }
  if (!allowCustomOriginForTest && parsed.protocol !== 'https:') {
    return { ok: false, message: 'Connector gateway URL must use HTTPS' }
  }
  return { ok: true, url: parsed.toString() }
}

function extractRichTextArray(value: readonly unknown[]): string | null {
  const parts: string[] = []
  for (const item of value) {
    const seg = richTextSegmentSchema.safeParse(item)
    if (!seg.success || typeof seg.data.text !== 'string') {
      return null
    }
    parts.push(seg.data.text)
  }
  return parts.join('')
}

function normalizeProjectedScalar(value: unknown): string | number | boolean | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (Array.isArray(value)) {
    return extractRichTextArray(value)
  }
  return null
}

function normalizeReturnedPlainText(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return extractRichTextArray(value)
  }
  return null
}

/**
 * Compute a deterministic SHA-256 digest over a projected Feishu Base record snapshot.
 *
 * @param params - Enrolled record coordinates and projected scalar fields.
 * @returns Lowercase 64-character SHA-256 hex digest.
 */
export function computeProjectedRecordDigest(params: {
  readonly appToken: string
  readonly tableId: string
  readonly recordId: string
  readonly projectedFields: Readonly<Record<string, string | number | boolean | null>>
}): string {
  const sortedEntries = Object.keys(params.projectedFields)
    .sort()
    .map(key => [key, params.projectedFields[key]] as const)
  return createHash('sha256')
    .update(JSON.stringify({
      appToken: params.appToken,
      tableId: params.tableId,
      recordId: params.recordId,
      fields: sortedEntries,
    }))
    .digest('hex')
}

/**
 * Project raw Feishu Base `fields` down to ONLY the configured read-projection fields.
 * Every unprojected column is unconditionally dropped before returning to callers or models.
 *
 * @param rawFields - Raw `fields` map returned by Feishu Base Get Record.
 * @param readProjectionFields - Configured allowed read field bindings.
 * @returns Strictly projected scalar field map keyed by configured `fieldName`.
 */
export function projectFeishuBaseRecordFields(
  rawFields: Readonly<Record<string, unknown>>,
  readProjectionFields: readonly FeishuBaseFieldBinding[],
): Record<string, string | number | boolean | null> {
  const projected: Record<string, string | number | boolean | null> = {}
  for (const field of readProjectionFields) {
    projected[field.fieldName] = normalizeProjectedScalar(rawFields[field.fieldName])
  }
  return projected
}

/**
 * Typed HTTP provider for Feishu Base v1 Get Record and single-field Update Record.
 */
export class FeishuBaseProvider {
  /** Static capability flags matching official Feishu Base v1 Update Record documentation. */
  readonly capabilities: FeishuBaseProviderCapabilities = FEISHU_BASE_PROVIDER_CAPABILITIES
  private readonly domain: string
  private readonly timeoutMs: number
  private readonly fetchFn: HttpFetchFn
  private readonly allowCustomOriginForTest: boolean

  constructor(config: FeishuBaseProviderConfig = {}) {
    this.allowCustomOriginForTest = config.allowCustomOriginForTest === true
    this.domain = validateFeishuOrigin(config.domain ?? 'https://open.feishu.cn', this.allowCustomOriginForTest)
    this.timeoutMs = config.timeoutMs ?? 10_000
    this.fetchFn = config.fetchFn ?? fetch
  }

  private async fetchJsonWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<
    | { readonly ok: true; readonly status: number; readonly body: unknown; readonly requestId: string | null }
    | {
      readonly ok: false
      readonly code: string
      readonly httpStatus: number | null
      readonly message: string
      readonly requestId: string | null
    }
  > {
    const controller = new AbortController()
    const timer = setTimeout(() =>{  controller.abort() }, this.timeoutMs)
    try {
      const response = await this.fetchFn(url, { ...init, signal: controller.signal })
      const requestId = response.headers.get('x-tt-logid') ?? response.headers.get('x-request-id') ?? null
      const text = await response.text()
      let body: unknown = null
      if (text.trim().length > 0) {
        try {
          body = JSON.parse(text)
        } catch {
          return {
            ok: false,
            code: 'PROVIDER_INVALID_JSON',
            httpStatus: response.status,
            message: `Provider returned malformed JSON (HTTP ${response.status})`,
            requestId,
          }
        }
      }
      return { ok: true, status: response.status, body, requestId }
    } catch (error) {
      const isAbort = error instanceof Error && (error.name === 'AbortError' || controller.signal.aborted)
      return {
        ok: false,
        code: isAbort ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
        httpStatus: null,
        message: redactConnectorSecrets(
          isAbort
            ? `Feishu Base request timed out after ${this.timeoutMs}ms`
            : error instanceof Error
              ? error.message
              : String(error),
        ),
        requestId: null,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private async verifyDelegatedUserIdentity(
    auth: Extract<FeishuBaseProviderAuth, { readonly mode: 'delegated_user_token' }>,
  ): Promise<
    | { readonly ok: true; readonly tenantKey: string; readonly openId: string }
    | { readonly ok: false; readonly kind: 'denied' | 'unknown'; readonly code: string; readonly feishuCode: number | null; readonly httpStatus: number | null; readonly message: string; readonly requestId: string | null }
  > {
    const url = `${this.domain}/open-apis/authen/v1/user_info`
    const res = await this.fetchJsonWithTimeout(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${auth.accessToken}`,
        accept: 'application/json',
      },
    })
    if (!res.ok) {
      return {
        ok: false,
        kind: 'unknown',
        code: res.code,
        feishuCode: null,
        httpStatus: res.httpStatus,
        message: res.message,
        requestId: res.requestId,
      }
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        kind: 'denied',
        code: 'DELEGATED_IDENTITY_UNAUTHORIZED',
        feishuCode: null,
        httpStatus: res.status,
        message: `Delegated Feishu user token was rejected by user_info (HTTP ${res.status})`,
        requestId: res.requestId,
      }
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      return {
        ok: false,
        kind: 'unknown',
        code: 'DELEGATED_IDENTITY_UNAVAILABLE',
        feishuCode: null,
        httpStatus: res.status,
        message: `Delegated identity verification unavailable (HTTP ${res.status})`,
        requestId: res.requestId,
      }
    }
    const parsed = userInfoResponseSchema.safeParse(res.body)
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'unknown',
        code: 'DELEGATED_IDENTITY_MALFORMED',
        feishuCode: null,
        httpStatus: res.status,
        message: 'Feishu user_info returned an unexpected payload',
        requestId: res.requestId,
      }
    }
    if (parsed.data.code !== 0 || parsed.data.data === undefined) {
      const denied = PERMISSION_DENIED_FEISHU_CODES.has(parsed.data.code) || res.status === 400
      return {
        ok: false,
        kind: denied ? 'denied' : 'unknown',
        code: denied ? 'DELEGATED_IDENTITY_UNAUTHORIZED' : 'DELEGATED_IDENTITY_ERROR',
        feishuCode: parsed.data.code,
        httpStatus: res.status,
        message: redactConnectorSecrets(parsed.data.msg ?? `Feishu user_info error ${parsed.data.code}`),
        requestId: res.requestId,
      }
    }
    if (parsed.data.data.tenant_key !== auth.expectedFeishuTenantKey) {
      return {
        ok: false,
        kind: 'denied',
        code: 'TENANT_SCOPE_MISMATCH',
        feishuCode: null,
        httpStatus: res.status,
        message: 'Delegated Feishu identity tenant_key does not match enrolled resource tenant',
        requestId: res.requestId,
      }
    }
    if (parsed.data.data.open_id !== auth.expectedFeishuOpenId) {
      return {
        ok: false,
        kind: 'denied',
        code: 'ACTOR_IDENTITY_MISMATCH',
        feishuCode: null,
        httpStatus: res.status,
        message: 'Delegated Feishu user open_id does not match authenticated participant identity',
        requestId: res.requestId,
      }
    }
    if (
      auth.expectedFeishuUnionId !== undefined
      && auth.expectedFeishuUnionId !== null
      && parsed.data.data.union_id !== undefined
      && parsed.data.data.union_id !== auth.expectedFeishuUnionId
    ) {
      return {
        ok: false,
        kind: 'denied',
        code: 'ACTOR_IDENTITY_MISMATCH',
        feishuCode: null,
        httpStatus: res.status,
        message: 'Delegated Feishu user union_id does not match bound participant identity',
        requestId: res.requestId,
      }
    }
    return {
      ok: true,
      tenantKey: parsed.data.data.tenant_key,
      openId: parsed.data.data.open_id,
    }
  }

  private async verifyTableFieldBindings(params: {
    readonly appToken: string
    readonly tableId: string
    readonly accessToken: string
    readonly expectedFields: readonly FeishuBaseFieldBinding[]
    readonly expectedWritableTextField?: FeishuBaseWritableField | undefined
  }): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly kind: 'denied' | 'unknown'; readonly code: string; readonly feishuCode: number | null; readonly httpStatus: number | null; readonly message: string; readonly requestId: string | null }
  > {
    const url = `${this.domain}/open-apis/bitable/v1/apps/${encodeURIComponent(params.appToken)}/tables/${encodeURIComponent(params.tableId)}/fields?page_size=100`
    const res = await this.fetchJsonWithTimeout(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        accept: 'application/json',
      },
    })
    if (!res.ok) {
      return {
        ok: false,
        kind: 'unknown',
        code: res.code,
        feishuCode: null,
        httpStatus: res.httpStatus,
        message: res.message,
        requestId: res.requestId,
      }
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return {
        ok: false,
        kind: 'denied',
        code: 'FIELD_SCHEMA_ACCESS_DENIED',
        feishuCode: null,
        httpStatus: res.status,
        message: `Unable to verify configured Base field schema (HTTP ${res.status})`,
        requestId: res.requestId,
      }
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      return {
        ok: false,
        kind: 'unknown',
        code: 'FIELD_SCHEMA_UNAVAILABLE',
        feishuCode: null,
        httpStatus: res.status,
        message: `Base field schema endpoint unavailable (HTTP ${res.status})`,
        requestId: res.requestId,
      }
    }
    const parsed = fieldListResponseSchema.safeParse(res.body)
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'unknown',
        code: 'FIELD_SCHEMA_MALFORMED',
        feishuCode: null,
        httpStatus: res.status,
        message: 'Feishu Base field listing returned an unexpected payload',
        requestId: res.requestId,
      }
    }
    if (parsed.data.code !== 0) {
      const denied = DEFINITIVE_REFUSAL_FEISHU_CODES.has(parsed.data.code)
      return {
        ok: false,
        kind: denied ? 'denied' : 'unknown',
        code: denied ? 'FIELD_SCHEMA_ACCESS_DENIED' : 'FIELD_SCHEMA_ERROR',
        feishuCode: parsed.data.code,
        httpStatus: res.status,
        message: redactConnectorSecrets(parsed.data.msg ?? `Feishu field listing error ${parsed.data.code}`),
        requestId: res.requestId,
      }
    }
    const items = parsed.data.data?.items ?? []
    const byId = new Map(items.map(item => [item.field_id, item] as const))
    for (const expected of params.expectedFields) {
      const actual = byId.get(expected.fieldId)
      if (actual === undefined || actual.field_name !== expected.fieldName) {
        return {
          ok: false,
          kind: 'denied',
          code: 'FIELD_SCHEMA_MISMATCH',
          feishuCode: null,
          httpStatus: res.status,
          message: `Configured field binding '${expected.fieldId}' -> '${expected.fieldName}' does not match live table schema`,
          requestId: res.requestId,
        }
      }
    }
    if (params.expectedWritableTextField !== undefined) {
      const actual = byId.get(params.expectedWritableTextField.fieldId)
      if (
        actual === undefined
        || actual.field_name !== params.expectedWritableTextField.fieldName
        || actual.type !== FEISHU_BASE_TEXT_FIELD_TYPE
      ) {
        return {
          ok: false,
          kind: 'denied',
          code: 'WRITABLE_FIELD_SCHEMA_MISMATCH',
          feishuCode: null,
          httpStatus: res.status,
          message: `Writable marker field '${params.expectedWritableTextField.fieldId}' does not match expected plain-text field '${params.expectedWritableTextField.fieldName}'`,
          requestId: res.requestId,
        }
      }
    }
    return { ok: true }
  }

  /**
   * Execute the named Feishu Base Get Record operation with strict field projection.
   *
   * @param request - Target coordinates, projection allowlist, and caller authentication.
   * @returns Strictly projected record values, explicit denial, or unknown availability state.
   */
  async getRecord(request: FeishuBaseGetRecordRequest): Promise<FeishuBaseGetRecordResult> {
    if (request.readProjectionFields.length === 0) {
      return {
        kind: 'denied',
        code: 'EMPTY_READ_PROJECTION',
        feishuCode: null,
        httpStatus: null,
        message: 'Feishu Base Get Record requires a non-empty configured read field projection',
        providerRequestId: null,
      }
    }
    if (request.auth.mode === 'caller_scoped_gateway') {
      return this.getRecordViaGateway(request, request.auth)
    }

    const identity = await this.verifyDelegatedUserIdentity(request.auth)
    if (!identity.ok) {
      return identity.kind === 'denied'
        ? {
          kind: 'denied',
          code: identity.code,
          feishuCode: identity.feishuCode,
          httpStatus: identity.httpStatus,
          message: identity.message,
          providerRequestId: identity.requestId,
        }
        : {
          kind: 'unknown',
          code: identity.code,
          httpStatus: identity.httpStatus,
          message: identity.message,
          providerRequestId: identity.requestId,
        }
    }

    if (request.verifyFieldSchema === true) {
      const schemaCheck = await this.verifyTableFieldBindings({
        appToken: request.appToken,
        tableId: request.tableId,
        accessToken: request.auth.accessToken,
        expectedFields: request.readProjectionFields,
      })
      if (!schemaCheck.ok) {
        return schemaCheck.kind === 'denied'
          ? {
            kind: 'denied',
            code: schemaCheck.code,
            feishuCode: schemaCheck.feishuCode,
            httpStatus: schemaCheck.httpStatus,
            message: schemaCheck.message,
            providerRequestId: schemaCheck.requestId,
          }
          : {
            kind: 'unknown',
            code: schemaCheck.code,
            httpStatus: schemaCheck.httpStatus,
            message: schemaCheck.message,
            providerRequestId: schemaCheck.requestId,
          }
      }
    }

    const url = `${this.domain}/open-apis/bitable/v1/apps/${encodeURIComponent(request.appToken)}/tables/${encodeURIComponent(request.tableId)}/records/${encodeURIComponent(request.recordId)}?user_id_type=open_id&text_field_as_array=false`
    const res = await this.fetchJsonWithTimeout(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${request.auth.accessToken}`,
        accept: 'application/json',
      },
    })
    if (!res.ok) {
      return {
        kind: 'unknown',
        code: res.code,
        httpStatus: res.httpStatus,
        message: res.message,
        providerRequestId: res.requestId,
      }
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return {
        kind: 'denied',
        code: res.status === 404 ? 'RECORD_NOT_FOUND' : 'RECORD_ACCESS_DENIED',
        feishuCode: null,
        httpStatus: res.status,
        message: `Feishu Base Get Record refused by platform (HTTP ${res.status})`,
        providerRequestId: res.requestId,
      }
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      return {
        kind: 'unknown',
        code: 'PROVIDER_UNAVAILABLE',
        httpStatus: res.status,
        message: `Feishu Base Get Record unavailable (HTTP ${res.status})`,
        providerRequestId: res.requestId,
      }
    }
    const parsed = recordEnvelopeSchema.safeParse(res.body)
    if (!parsed.success) {
      return {
        kind: 'unknown',
        code: 'PROVIDER_RESPONSE_MALFORMED',
        httpStatus: res.status,
        message: 'Feishu Base Get Record returned an invalid response envelope',
        providerRequestId: res.requestId,
      }
    }
    if (parsed.data.code !== 0) {
      const denied = DEFINITIVE_REFUSAL_FEISHU_CODES.has(parsed.data.code) || res.status === 400
      return denied
        ? {
          kind: 'denied',
          code: PERMISSION_DENIED_FEISHU_CODES.has(parsed.data.code) ? 'RECORD_ACCESS_DENIED' : 'RECORD_REFUSED',
          feishuCode: parsed.data.code,
          httpStatus: res.status,
          message: redactConnectorSecrets(parsed.data.msg ?? `Feishu Base error ${parsed.data.code}`),
          providerRequestId: res.requestId,
        }
        : {
          kind: 'unknown',
          code: 'PROVIDER_ERROR_UNKNOWN',
          httpStatus: res.status,
          message: redactConnectorSecrets(parsed.data.msg ?? `Feishu Base error ${parsed.data.code}`),
          providerRequestId: res.requestId,
        }
    }
    const record = parsed.data.data?.record
    const actualRecordId = record?.record_id ?? record?.id
    if (record === undefined || actualRecordId !== request.recordId) {
      return {
        kind: 'denied',
        code: 'RECORD_ID_MISMATCH',
        feishuCode: null,
        httpStatus: res.status,
        message: 'Feishu Base returned a record identifier that does not match the enrolled target record',
        providerRequestId: res.requestId,
      }
    }
    const projectedFields = projectFeishuBaseRecordFields(record.fields ?? {}, request.readProjectionFields)
    const recordDigest = computeProjectedRecordDigest({
      appToken: request.appToken,
      tableId: request.tableId,
      recordId: actualRecordId,
      projectedFields,
    })
    return {
      kind: 'ok',
      recordId: actualRecordId,
      projectedFields,
      recordDigest,
      verifiedTenantKey: identity.tenantKey,
      verifiedOpenId: identity.openId,
      providerRequestId: res.requestId,
    }
  }

  private async getRecordViaGateway(
    request: FeishuBaseGetRecordRequest,
    auth: Extract<FeishuBaseProviderAuth, { readonly mode: 'caller_scoped_gateway' }>,
  ): Promise<FeishuBaseGetRecordResult> {
    const parsedUrl = parseGatewayUrl(auth.gatewayUrl, this.allowCustomOriginForTest)
    if (!parsedUrl.ok) {
      return {
        kind: 'denied',
        code: 'GATEWAY_URL_INVALID',
        feishuCode: null,
        httpStatus: null,
        message: parsedUrl.message,
        providerRequestId: null,
      }
    }
    const url = parsedUrl.url
    const res = await this.fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.bearerToken}`,
        'content-type': 'application/json; charset=utf-8',
        accept: 'application/json',
      },
      body: JSON.stringify({
        operation: 'feishu_base_get_record',
        feishuAppId: auth.expectedFeishuAppId,
        feishuTenantKey: auth.expectedFeishuTenantKey,
        actor: {
          memberId: auth.callerMemberId,
          personKey: auth.callerPersonKey,
          feishuOpenId: auth.expectedFeishuOpenId,
          ...(auth.expectedFeishuUnionId ? { feishuUnionId: auth.expectedFeishuUnionId } : {}),
        },
        target: {
          appToken: request.appToken,
          tableId: request.tableId,
          recordId: request.recordId,
          readProjectionFields: request.readProjectionFields,
        },
      }),
    })
    if (!res.ok) {
      return {
        kind: 'unknown',
        code: res.code,
        httpStatus: res.httpStatus,
        message: res.message,
        providerRequestId: res.requestId,
      }
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return {
        kind: 'denied',
        code: 'GATEWAY_ACCESS_DENIED',
        feishuCode: null,
        httpStatus: res.status,
        message: `Caller-scoped gateway denied Get Record (HTTP ${res.status})`,
        providerRequestId: res.requestId,
      }
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      return {
        kind: 'unknown',
        code: 'GATEWAY_UNAVAILABLE',
        httpStatus: res.status,
        message: `Caller-scoped gateway unavailable (HTTP ${res.status})`,
        providerRequestId: res.requestId,
      }
    }
    const parsed = gatewayRecordResponseSchema.safeParse(res.body)
    if (!parsed.success) {
      return {
        kind: 'unknown',
        code: 'GATEWAY_RESPONSE_MALFORMED',
        httpStatus: res.status,
        message: 'Caller-scoped gateway returned an invalid payload',
        providerRequestId: res.requestId,
      }
    }
    const gw = parsed.data
    if (!gw.authorized) {
      return {
        kind: 'denied',
        code: gw.code ?? 'GATEWAY_ACCESS_DENIED',
        feishuCode: null,
        httpStatus: res.status,
        message: redactConnectorSecrets(gw.message ?? 'Caller-scoped gateway denied record read'),
        providerRequestId: gw.providerRequestId ?? res.requestId,
      }
    }
    if (
      gw.verifiedAppId !== auth.expectedFeishuAppId
      || gw.verifiedTenantKey !== auth.expectedFeishuTenantKey
      || gw.verifiedOpenId !== auth.expectedFeishuOpenId
      || gw.record === undefined
      || gw.record.recordId !== request.recordId
    ) {
      return {
        kind: 'denied',
        code: 'GATEWAY_SCOPE_MISMATCH',
        feishuCode: null,
        httpStatus: res.status,
        message: 'Caller-scoped gateway response identity, tenant, app, or record ID mismatch',
        providerRequestId: gw.providerRequestId ?? res.requestId,
      }
    }
    const projectedFields = projectFeishuBaseRecordFields(gw.record.fields, request.readProjectionFields)
    return {
      kind: 'ok',
      recordId: gw.record.recordId,
      projectedFields,
      recordDigest: computeProjectedRecordDigest({
        appToken: request.appToken,
        tableId: request.tableId,
        recordId: gw.record.recordId,
        projectedFields,
      }),
      verifiedTenantKey: gw.verifiedTenantKey,
      verifiedOpenId: gw.verifiedOpenId,
      providerRequestId: gw.providerRequestId ?? res.requestId,
    }
  }

  /**
   * Run read-only pre-mutation checks (length limit, gateway URL validation, delegated user
   * identity verification, and optional table field schema verification) without transmitting a
   * mutating provider request. Callers can finish these asynchronous read-only checks outside
   * store locks before final authorization, freshness verification, and durable `submitted`
   * reservation.
   *
   * @param request - Target coordinates, single configured writable field, exact value, and auth.
   * @returns `{ ok: true }` when pre-mutation checks pass, or a definitive pre-mutation failure.
   */
  async validateUpdatePreconditions(
    request: FeishuBaseUpdateRecordRequest,
  ): Promise<{ readonly ok: true } | Extract<FeishuBaseUpdateRecordResult, { readonly kind: 'failed' }>> {
    if (request.value.length > request.writableField.maxLength) {
      return {
        kind: 'failed',
        code: 'VALUE_TOO_LONG',
        feishuCode: null,
        httpStatus: null,
        message: `Value exceeds configured maximum length of ${request.writableField.maxLength} characters`,
        providerRequestId: null,
      }
    }
    if (request.auth.mode === 'caller_scoped_gateway') {
      const parsedUrl = parseGatewayUrl(request.auth.gatewayUrl, this.allowCustomOriginForTest)
      if (!parsedUrl.ok) {
        return {
          kind: 'failed',
          code: 'GATEWAY_URL_INVALID',
          feishuCode: null,
          httpStatus: null,
          message: parsedUrl.message,
          providerRequestId: null,
        }
      }
      return { ok: true }
    }

    const identity = await this.verifyDelegatedUserIdentity(request.auth)
    if (!identity.ok) {
      return {
        kind: 'failed',
        code: identity.code,
        feishuCode: identity.feishuCode,
        httpStatus: identity.httpStatus,
        message: identity.message,
        providerRequestId: identity.requestId,
      }
    }

    if (request.verifyFieldSchema !== false) {
      const schemaCheck = await this.verifyTableFieldBindings({
        appToken: request.appToken,
        tableId: request.tableId,
        accessToken: request.auth.accessToken,
        expectedFields: [],
        expectedWritableTextField: request.writableField,
      })
      if (!schemaCheck.ok) {
        return {
          kind: 'failed',
          code: schemaCheck.code,
          feishuCode: schemaCheck.feishuCode,
          httpStatus: schemaCheck.httpStatus,
          message: schemaCheck.message,
          providerRequestId: schemaCheck.requestId,
        }
      }
    }

    return { ok: true }
  }

  /**
   * Execute the named Feishu Base single-field Update Record operation.
   * Sends strictly `{ fields: { [writableField.fieldName]: value } }` with
   * `ignore_consistency_check=false`. Never auto-retries uncertain outcomes.
   *
   * @param request - Target coordinates, single configured writable field, exact value, and auth.
   * @returns Confirmed settlement, definitive pre-mutation failure, or durable uncertain state.
   */
  async updateRecord(request: FeishuBaseUpdateRecordRequest): Promise<FeishuBaseUpdateRecordResult> {
    if (request.value.length > request.writableField.maxLength) {
      return {
        kind: 'failed',
        code: 'VALUE_TOO_LONG',
        feishuCode: null,
        httpStatus: null,
        message: `Value exceeds configured maximum length of ${request.writableField.maxLength} characters`,
        providerRequestId: null,
      }
    }
    if (request.auth.mode === 'caller_scoped_gateway') {
      const pre = await this.validateUpdatePreconditions(request)
      if (!('ok' in pre)) {
        return pre
      }
      return this.updateRecordViaGateway(request, request.auth)
    }

    if (request.prevalidated !== true) {
      const pre = await this.validateUpdatePreconditions(request)
      if (!('ok' in pre)) {
        return pre
      }
    }

    const url = `${this.domain}/open-apis/bitable/v1/apps/${encodeURIComponent(request.appToken)}/tables/${encodeURIComponent(request.tableId)}/records/${encodeURIComponent(request.recordId)}?user_id_type=open_id&ignore_consistency_check=false`
    const payload = {
      fields: {
        [request.writableField.fieldName]: request.value,
      },
    }
    const res = await this.fetchJsonWithTimeout(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${request.auth.accessToken}`,
        'content-type': 'application/json; charset=utf-8',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      return {
        kind: 'uncertain',
        code: res.code,
        httpStatus: res.httpStatus,
        message: `${res.message}; provider lacks Update Record idempotency so operator reconciliation is required`,
        providerRequestId: res.requestId,
      }
    }
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 422) {
      const parsedErr = recordEnvelopeSchema.safeParse(res.body)
      return {
        kind: 'failed',
        code: res.status === 404 ? 'RECORD_NOT_FOUND' : 'UPDATE_REFUSED',
        feishuCode: parsedErr.success ? parsedErr.data.code : null,
        httpStatus: res.status,
        message: redactConnectorSecrets(
          parsedErr.success && parsedErr.data.msg
            ? parsedErr.data.msg
            : `Feishu Base Update Record rejected (HTTP ${res.status})`,
        ),
        providerRequestId: res.requestId,
      }
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429 || res.status < 200 || res.status >= 300) {
      return {
        kind: 'uncertain',
        code: 'PROVIDER_AMBIGUOUS_HTTP_STATUS',
        httpStatus: res.status,
        message: `Feishu Base Update Record returned ambiguous HTTP ${res.status}; operator reconciliation required`,
        providerRequestId: res.requestId,
      }
    }
    const parsed = recordEnvelopeSchema.safeParse(res.body)
    if (!parsed.success) {
      return {
        kind: 'uncertain',
        code: 'PROVIDER_RESPONSE_MALFORMED',
        httpStatus: res.status,
        message: 'Feishu Base Update Record returned a malformed response body; operator reconciliation required',
        providerRequestId: res.requestId,
      }
    }
    if (parsed.data.code !== 0) {
      if (DEFINITIVE_REFUSAL_FEISHU_CODES.has(parsed.data.code)) {
        return {
          kind: 'failed',
          code: PERMISSION_DENIED_FEISHU_CODES.has(parsed.data.code) ? 'UPDATE_ACCESS_DENIED' : 'UPDATE_REFUSED',
          feishuCode: parsed.data.code,
          httpStatus: res.status,
          message: redactConnectorSecrets(parsed.data.msg ?? `Feishu Base refused update (${parsed.data.code})`),
          providerRequestId: res.requestId,
        }
      }
      return {
        kind: 'uncertain',
        code: 'PROVIDER_AMBIGUOUS_CODE',
        httpStatus: res.status,
        message: redactConnectorSecrets(
          `${parsed.data.msg ?? `Feishu Base returned code ${parsed.data.code}`}; operator reconciliation required`,
        ),
        providerRequestId: res.requestId,
      }
    }
    const record = parsed.data.data?.record
    const actualRecordId = record?.record_id ?? record?.id
    const returnedText = record?.fields !== undefined
      ? normalizeReturnedPlainText(record.fields[request.writableField.fieldName])
      : null
    if (actualRecordId !== request.recordId || returnedText !== request.value) {
      return {
        kind: 'uncertain',
        code: 'PROVIDER_SETTLEMENT_UNVERIFIED',
        httpStatus: res.status,
        message: 'Feishu Base Update Record response did not confirm the exact target record and written marker value',
        providerRequestId: res.requestId,
      }
    }
    return {
      kind: 'settled',
      recordId: actualRecordId,
      fieldName: request.writableField.fieldName,
      returnedValue: returnedText,
      providerRequestId: res.requestId,
    }
  }

  private async updateRecordViaGateway(
    request: FeishuBaseUpdateRecordRequest,
    auth: Extract<FeishuBaseProviderAuth, { readonly mode: 'caller_scoped_gateway' }>,
  ): Promise<FeishuBaseUpdateRecordResult> {
    const url = new URL(auth.gatewayUrl).toString()
    const res = await this.fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.bearerToken}`,
        'content-type': 'application/json; charset=utf-8',
        accept: 'application/json',
      },
      body: JSON.stringify({
        operation: 'feishu_base_update_record',
        feishuAppId: auth.expectedFeishuAppId,
        feishuTenantKey: auth.expectedFeishuTenantKey,
        actor: {
          memberId: auth.callerMemberId,
          personKey: auth.callerPersonKey,
          feishuOpenId: auth.expectedFeishuOpenId,
          ...(auth.expectedFeishuUnionId ? { feishuUnionId: auth.expectedFeishuUnionId } : {}),
        },
        target: {
          appToken: request.appToken,
          tableId: request.tableId,
          recordId: request.recordId,
          writableField: request.writableField,
        },
        fields: {
          [request.writableField.fieldName]: request.value,
        },
      }),
    })
    if (!res.ok) {
      return {
        kind: 'uncertain',
        code: res.code,
        httpStatus: res.httpStatus,
        message: `${res.message}; operator reconciliation required`,
        providerRequestId: res.requestId,
      }
    }
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 422) {
      return {
        kind: 'failed',
        code: 'GATEWAY_UPDATE_REFUSED',
        feishuCode: null,
        httpStatus: res.status,
        message: `Caller-scoped gateway refused Update Record (HTTP ${res.status})`,
        providerRequestId: res.requestId,
      }
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429 || res.status < 200 || res.status >= 300) {
      return {
        kind: 'uncertain',
        code: 'GATEWAY_AMBIGUOUS_STATUS',
        httpStatus: res.status,
        message: `Caller-scoped gateway returned ambiguous HTTP ${res.status}; operator reconciliation required`,
        providerRequestId: res.requestId,
      }
    }
    const parsed = gatewayRecordResponseSchema.safeParse(res.body)
    if (!parsed.success) {
      return {
        kind: 'uncertain',
        code: 'GATEWAY_RESPONSE_MALFORMED',
        httpStatus: res.status,
        message: 'Caller-scoped gateway returned a malformed update payload; operator reconciliation required',
        providerRequestId: res.requestId,
      }
    }
    const gw = parsed.data
    if (!gw.authorized) {
      return {
        kind: 'failed',
        code: gw.code ?? 'GATEWAY_ACCESS_DENIED',
        feishuCode: null,
        httpStatus: res.status,
        message: redactConnectorSecrets(gw.message ?? 'Caller-scoped gateway denied record update'),
        providerRequestId: gw.providerRequestId ?? res.requestId,
      }
    }
    const returnedText = gw.record?.fields !== undefined
      ? normalizeReturnedPlainText(gw.record.fields[request.writableField.fieldName])
      : null
    if (
      gw.verifiedAppId !== auth.expectedFeishuAppId
      || gw.verifiedTenantKey !== auth.expectedFeishuTenantKey
      || gw.verifiedOpenId !== auth.expectedFeishuOpenId
      || gw.record?.recordId !== request.recordId
      || returnedText !== request.value
    ) {
      return {
        kind: 'uncertain',
        code: 'GATEWAY_SETTLEMENT_UNVERIFIED',
        httpStatus: res.status,
        message: 'Caller-scoped gateway did not confirm the exact written record and value',
        providerRequestId: gw.providerRequestId ?? res.requestId,
      }
    }
    return {
      kind: 'settled',
      recordId: gw.record.recordId,
      fieldName: request.writableField.fieldName,
      returnedValue: returnedText,
      providerRequestId: gw.providerRequestId ?? res.requestId,
    }
  }
}
