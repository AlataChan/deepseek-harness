/** Durable Feishu/Lark QR pending-record storage, scope evaluation, and SDK registration bridge. */
import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  FeishuOutboundClient,
  toFeishuApiOrigin,
  type HttpFetchFn,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import {
  connectionConfigSchema,
  FEISHU_B1_REQUIRED_TENANT_SCOPES,
  FEISHU_QR_REQUESTED_TENANT_SCOPES,
  feishuDomainSchema,
  type ConnectionConfig,
  type FeishuDomain,
} from './schema.ts'

/** Opaque credential reference format owned by desktop-im channel controllers. */
export const storedSecretRefSchema = z.string().regex(
  /^desktop-im\/(?:feishu|dingtalk)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
)

/** Previously active `feishu.json` snapshot saved durably inside `feishu-pending.json` before switching. */
export const previousStoredRecordSchema = z.object({
  config: connectionConfigSchema,
  enabled: z.boolean(),
  generation: z.uuid(),
  secretRef: storedSecretRefSchema.nullable(),
}).strict()

/** Persisted snapshot of a prior `feishu.json` record used for crash-safe promotion rollback. */
export type PreviousStoredRecord = z.output<typeof previousStoredRecordSchema>

/** Durable staging file written at `<imDir>/feishu-pending.json` (never holds raw app secrets). */
export const feishuPendingRecordSchema = z.object({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  promotionStage: z.enum(['staged', 'switching']),
  appId: z.string().trim().min(1).max(256),
  secretRef: storedSecretRefSchema,
  domain: feishuDomainSchema,
  cwd: z.string().min(1).max(4096),
  provider: z.string().trim().min(1).max(256),
  model: z.string().trim().min(1).max(256),
  ownerOpenId: z.string().trim().min(1).max(256).nullable(),
  chatId: z.string().trim().min(1).max(256).nullable(),
  tenantId: z.string().trim().min(1).max(256).nullable(),
  botName: z.string().max(256).nullable(),
  welcomeUuid: z.string().min(1).max(50),
  missingScopes: z.array(z.string().min(1)),
  ungrantedRequestedScopes: z.array(z.string().min(1)),
  previousStoredRecord: previousStoredRecordSchema.nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Parsed `feishu-pending.json` staging record. */
export type FeishuPendingRecord = z.output<typeof feishuPendingRecordSchema>

/** Result fields resolved by `@larksuiteoapi/node-sdk`'s `registerApp`. */
export interface FeishuRegisterAppResult {
  readonly client_id: string
  readonly client_secret: string
  readonly user_info?: {
    readonly open_id?: string
    readonly tenant_brand?: string
  }
}

/** Arguments passed to `@larksuiteoapi/node-sdk`'s `registerApp` (or an injected test stub). */
export interface FeishuRegisterAppOptions {
  readonly signal?: AbortSignal
  readonly onQRCodeReady: (info: { readonly url: string; readonly expireIn: number }) => void
  readonly onStatusChange?: (info: { readonly status: string; readonly interval?: number }) => void
  readonly appPreset?: { readonly name?: string; readonly desc?: string }
  readonly addons?: {
    readonly preset?: boolean
    readonly scopes?: { readonly tenant?: string[] }
    readonly events?: { readonly items?: { readonly tenant?: string[] } }
    readonly callbacks?: { readonly items?: string[] }
  }
  readonly createOnly?: boolean
  readonly appId?: string
}

/** Injectable registration entry point matching `@larksuiteoapi/node-sdk`'s `registerApp`. */
export type FeishuRegisterAppFn = (options: FeishuRegisterAppOptions) => Promise<FeishuRegisterAppResult>

/** Outcome of probing bot metadata, granted scopes, and optional welcome DM resolution. */
export interface FeishuQrProbeResult {
  readonly botName: string | null
  readonly missingScopes: string[]
  readonly ungrantedRequestedScopes: string[]
  readonly chatId: string | null
  readonly tenantId: string | null
}

/** Injectable probe + welcome-message hook used during Stage B1 activation. */
export type FeishuQrProbeFn = (input: {
  readonly appId: string
  readonly appSecret: string
  readonly domain: FeishuDomain
  readonly ownerOpenId: string | null
  readonly existingChatId: string | null
  readonly existingTenantId: string | null
  readonly welcomeUuid: string
}) => Promise<FeishuQrProbeResult>

const FEISHU_PENDING_FILE = 'feishu-pending.json'

/** Closed reasons a Feishu/Lark QR onboarding request conflicts with existing local onboarding state. */
export type FeishuQrConflictReason = 'pending-exists' | 'pairing-active'

/**
 * Typed refusal raised when a staged pending app, a guided pairing listener, or another QR scan
 * blocks starting or retrying Feishu/Lark QR onboarding. The Host maps `reason` to a structured Remote error code.
 */
export class FeishuQrConflictError extends Error {
  /**
   * @param reason - `pending-exists` for a staged app awaiting activation; `pairing-active` for an active pairing listener or QR scan.
   * @param message - English operator diagnostic.
   */
  constructor(readonly reason: FeishuQrConflictReason, message: string) {
    super(message)
    this.name = 'FeishuQrConflictError'
  }
}

const SECRET_FIELD_PATTERN = /((?:client|app)_?secret)(["']?\s*[:=]\s*["']?)[^\s"',}&]+/giu
const MAX_DIAGNOSTIC_LENGTH = 500

/**
 * Format a QR onboarding failure for Host logs with `client_secret` / `appSecret` values masked.
 * @param error - Rejection raised by `registerApp`, preflight, or the controller.
 * @returns Single-line diagnostic containing the error name, optional string `code`, and redacted message.
 */
export function redactFeishuQrDiagnostic(error: unknown): string {
  let name = 'Error'
  let message: string
  if (error instanceof Error) {
    name = error.name
    message = error.message
  } else if (typeof error === 'object' && error !== null) {
    message = 'description' in error && typeof error.description === 'string' ? error.description : 'non-Error rejection'
  } else {
    message = String(error)
  }
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? ` [${error.code}]`
    : ''
  const redacted = message.replace(/\s+/gu, ' ').replace(SECRET_FIELD_PATTERN, '$1$2[redacted]')
  return `${name}${code}: ${redacted.slice(0, MAX_DIAGNOSTIC_LENGTH)}`
}

/**
 * Build the exact Orca-aligned `addons` payload passed to `lark.registerApp`.
 * Keeps `preset: false` so only the declared 12 IM scopes, message event, and card callback are requested.
 * @returns Fresh mutable `addons` object for `lark.registerApp`.
 */
export function buildFeishuQrAddons(): NonNullable<FeishuRegisterAppOptions['addons']> {
  return {
    preset: false,
    scopes: { tenant: [...FEISHU_QR_REQUESTED_TENANT_SCOPES] },
    events: { items: { tenant: ['im.message.receive_v1'] } },
    callbacks: { items: ['card.action.trigger'] },
  }
}

/**
 * Compare granted tenant scopes against both the 4 blocking B1 core p2p scopes and the full 12 requested scopes.
 * @param grantedScopes - Granted tenant scope names returned by `GET /open-apis/application/v6/scopes`.
 * @returns Blocking missing B1 scopes and all ungranted requested scopes.
 */
export function evaluateFeishuGrantedScopes(grantedScopes: readonly string[]): {
  readonly missingRequired: string[]
  readonly ungrantedRequested: string[]
} {
  const granted = new Set(grantedScopes)
  return {
    missingRequired: FEISHU_B1_REQUIRED_TENANT_SCOPES.filter(scope => !granted.has(scope)),
    ungrantedRequested: FEISHU_QR_REQUESTED_TENANT_SCOPES.filter(scope => !granted.has(scope)),
  }
}

/**
 * Read and validate `<directory>/feishu-pending.json` when present.
 * @param directory - Private desktop-im settings directory.
 * @returns Validated pending record, or `null` when no pending file exists.
 */
export async function readFeishuPending(directory: string): Promise<FeishuPendingRecord | null> {
  let raw: string
  try {
    raw = await readFile(join(directory, FEISHU_PENDING_FILE), 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
  return feishuPendingRecordSchema.parse(JSON.parse(raw))
}

/**
 * Persist `<directory>/feishu-pending.json` atomically with owner-only `0600` permissions.
 * @param directory - Private desktop-im settings directory.
 * @param record - Validated pending record.
 * @returns Completion after atomic write.
 */
export async function writeFeishuPending(directory: string, record: FeishuPendingRecord): Promise<void> {
  const checked = feishuPendingRecordSchema.parse(record)
  await writeFileAtomic(join(directory, FEISHU_PENDING_FILE), `${JSON.stringify(checked)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  })
}

/**
 * Remove `<directory>/feishu-pending.json`, ignoring `ENOENT`.
 * @param directory - Private desktop-im settings directory.
 * @returns Completion after removal.
 */
export async function removeFeishuPending(directory: string): Promise<void> {
  try {
    await unlink(join(directory, FEISHU_PENDING_FILE))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
}

/**
 * Invoke `@larksuiteoapi/node-sdk`'s `registerApp` dynamically at runtime.
 * @param options - Registration parameters including `addons`, `createOnly`, `signal`, and callbacks.
 * @returns Newly registered or re-authorized app credentials and optional scanning user info.
 */
export async function invokeDefaultFeishuRegisterApp(options: FeishuRegisterAppOptions): Promise<FeishuRegisterAppResult> {
  const sdk = await import('@larksuiteoapi/node-sdk')
  // CommonJS interop may expose named exports only under `default` in bundled Hosts.
  const registerApp: typeof sdk.registerApp | undefined = resolveSdkExport(sdk.registerApp)
    ?? (sdk as { default?: { registerApp?: typeof sdk.registerApp } }).default?.registerApp
  if (typeof registerApp !== 'function') {
    throw new TypeError('@larksuiteoapi/node-sdk does not export registerApp; update the Feishu SDK to a version with QR app registration')
  }
  return registerApp({
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    onQRCodeReady: options.onQRCodeReady,
    ...(options.onStatusChange !== undefined ? {
      onStatusChange: (info) => { options.onStatusChange?.(info) },
    } : {}),
    ...(options.appPreset !== undefined ? { appPreset: options.appPreset } : {}),
    ...(options.addons !== undefined ? { addons: options.addons } : {}),
    ...(options.createOnly !== undefined ? { createOnly: options.createOnly } : {}),
    ...(options.appId !== undefined ? { appId: options.appId } : {}),
  })
}

function resolveSdkExport<T>(value: T | undefined): T | undefined {
  return typeof value === 'function' ? value : undefined
}

/**
 * Create the production Feishu/Lark activation probe that inspects `/bot/v3/info`,
 * checks `/application/v6/scopes`, and sends an idempotent welcome DM by `open_id`
 * when `chatId` or `tenantId` still needs resolution.
 * @param fetchFn - Optional injected HTTP fetch for keyless tests.
 * @returns Probe function bound to the supplied fetch implementation.
 */
export function createDefaultFeishuQrProbe(fetchFn?: HttpFetchFn): FeishuQrProbeFn {
  return async (input) => {
    const client = new FeishuOutboundClient({
      appId: input.appId,
      appSecret: input.appSecret,
      domain: toFeishuApiOrigin(input.domain),
      ...(fetchFn !== undefined ? { fetchFn } : {}),
    })
    const [botInfo, grantedScopes] = await Promise.all([
      client.getBotInfo(),
      client.listGrantedTenantScopes(),
    ])
    const { missingRequired, ungrantedRequested } = evaluateFeishuGrantedScopes(grantedScopes)
    let chatId = input.existingChatId
    let tenantId = input.existingTenantId
    if (missingRequired.length === 0 && input.ownerOpenId !== null && (chatId === null || tenantId === null)) {
      const welcome = await client.sendTextToOpenId({
        openId: input.ownerOpenId,
        text: 'Octopus 桌面飞书机器人已连接就绪。直接在这里发消息即可与本机助手对话。',
        uuid: input.welcomeUuid,
      })
      if (chatId === null && welcome.chatId !== undefined) chatId = welcome.chatId
      if (tenantId === null && welcome.tenantKey !== undefined) tenantId = welcome.tenantKey
    }
    return {
      botName: botInfo.appName ?? null,
      missingScopes: missingRequired,
      ungrantedRequestedScopes: ungrantedRequested,
      chatId,
      tenantId,
    }
  }
}

/**
 * Validate that a connection config snapshot preserves only the allowed fields before persisting.
 * @param config - Candidate config record.
 * @returns Validated config.
 */
export function validateStoredConfig(config: ConnectionConfig): ConnectionConfig {
  return connectionConfigSchema.parse(config)
}
