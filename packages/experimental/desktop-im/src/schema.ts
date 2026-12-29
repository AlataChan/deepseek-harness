/** Validated desktop settings and public connection status; no credential values on reads. */
import { z } from 'zod'
import type { ConnectionConfig } from './types.ts'

/** Full Orca-aligned Feishu bot tenant scopes requested upfront during one-scan QR registration. */
export const FEISHU_QR_REQUESTED_TENANT_SCOPES = [
  'im:message:send_as_bot',
  'im:message:update',
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:message.group_at_msg.include_bot:readonly',
  'im:message:readonly',
  'im:message.reactions:write_only',
  'im:resource',
  'im:chat:read',
  'im:chat.members:read',
  'im:chat.members:bot_access',
  'im:message.group_msg',
] as const

/** Core 1:1 private-chat tenant scopes required before Stage B1 activates a Feishu/Lark bot. */
export const FEISHU_B1_REQUIRED_TENANT_SCOPES = [
  'im:message:send_as_bot',
  'im:message:update',
  'im:message.p2p_msg:readonly',
  'im:resource',
] as const

/** Channels supported by the installed desktop integration. */
export const channelSchema = z.enum(['feishu', 'dingtalk'])
/** Regional brand supported by Feishu and Lark connections. */
export const feishuDomainSchema = z.enum(['feishu', 'lark'])
/** Local administrator-selected routing and execution settings. */
export const connectionConfigSchema = z.object({
  appId: z.string().trim().min(1).max(256), tenantId: z.string().trim().min(1).max(256),
  chatId: z.string().trim().min(1).max(256), senderId: z.string().trim().min(1).max(256),
  cwd: z.string().min(1).max(4096), provider: z.string().trim().min(1).max(256), model: z.string().trim().min(1).max(256),
  domain: feishuDomainSchema.optional(),
}).strict()

/**
 * Normalize a connection config before persisting to disk: omit `domain` for default `'feishu'`
 * so older `.strict()` builds keep reading Feishu `feishu.json` files without error, writing
 * `domain: 'lark'` only for Lark connections.
 * @param config - Validated connection config.
 * @returns Normalized config suitable for backward-compatible disk persistence.
 */
export function normalizePersistedConnectionConfig(config: ConnectionConfig): ConnectionConfig {
  const base: ConnectionConfig = {
    appId: config.appId,
    tenantId: config.tenantId,
    chatId: config.chatId,
    senderId: config.senderId,
    cwd: config.cwd,
    provider: config.provider,
    model: config.model,
  }
  return config.domain === 'lark' ? { ...base, domain: 'lark' } : base
}

/** Public connection lifecycle. A successful socket connection does not assert platform subscriptions. */
export const phaseSchema = z.enum(['off', 'connecting', 'connected', 'error'])
/** Platform-derived identity captured by a local guided pairing attempt. */
export const pairingIdentitySchema = z.object({
  appId: z.string().trim().min(1).max(256),
  tenantId: z.string().trim().min(1).max(256),
  chatId: z.string().trim().min(1).max(256),
  senderId: z.string().trim().min(1).max(256),
}).strict()
/** In-memory local guided pairing status included in redacted channel snapshots. */
export const pairingStateSchema = z.object({
  attemptId: z.uuid(),
  status: z.enum(['listening', 'matched', 'expired', 'cancelled', 'failed']),
  appId: z.string().trim().min(1).max(256),
  expectedChatId: z.string().trim().min(1).max(256).nullable(),
  code: z.string().min(1).max(128).nullable(),
  expiresAt: z.iso.datetime(),
  detected: pairingIdentitySchema.nullable(),
  error: z.enum(['startup', 'shutdown']).nullable(),
}).strict()
/** Strict input schema for starting a local guided pairing attempt. */
export const beginPairingInputSchema = z.object({
  appId: z.string().trim().min(1).max(256),
  secret: z.string().max(8192),
  expectedChatId: z.string().max(256).optional(),
  domain: feishuDomainSchema.optional(),
}).strict()
/** Strict input schema for confirming a matched pairing attempt (never accepts client-supplied identity). */
export const confirmPairingInputSchema = z.object({
  attemptId: z.uuid(),
  cwd: z.string().min(1).max(4096),
  provider: z.string().trim().min(1).max(256),
  model: z.string().trim().min(1).max(256),
}).strict()
/** Redacted Feishu/Lark QR onboarding and staged pending-app status returned to the browser. */
export const feishuQrStateSchema = z.object({
  attemptId: z.uuid(),
  status: z.enum(['polling', 'activating', 'awaiting_first_dm', 'scope_missing', 'failed', 'expired', 'cancelled']),
  qrUrl: z.url().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  domain: feishuDomainSchema,
  appId: z.string().trim().min(1).max(256).nullable(),
  botName: z.string().max(256).nullable(),
  pairingCode: z.string().min(1).max(128).nullable(),
  missingScopes: z.array(z.string().min(1)),
  ungrantedRequestedScopes: z.array(z.string().min(1)),
  cancelledMayHaveCreatedApp: z.boolean(),
  error: z.enum(['workspace_permissions', 'scope_missing', 'startup', 'network', 'rejected', 'storage']).nullable(),
}).strict()
/** Strict input schema for starting Feishu/Lark QR onboarding or repairing pending scopes. */
export const beginFeishuQrInputSchema = z.object({
  cwd: z.string().trim().min(1).max(4096).optional(),
  provider: z.string().trim().min(1).max(256).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  appName: z.string().trim().min(1).max(128).optional(),
  fixWorkspacePermissions: z.boolean().optional(),
  repairPendingApp: z.boolean().optional(),
}).strict()
/** Strict input schema for retrying activation of a staged pending Feishu/Lark app. */
export const retryFeishuPendingInputSchema = z.object({
  cwd: z.string().min(1).max(4096).optional(),
  provider: z.string().trim().min(1).max(256).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  fixWorkspacePermissions: z.boolean().optional(),
}).strict()
/** Settings snapshot accepted by the browser at the wire boundary. */
export const snapshotSchema = z.object({
  channel: channelSchema, config: connectionConfigSchema.nullable(), enabled: z.boolean(),
  secretConfigured: z.boolean(), phase: phaseSchema,
  error: z.enum(['startup', 'delivery', 'storage', 'shutdown']).nullable(),
  pairing: pairingStateSchema.optional(),
  inboundVerified: z.boolean().optional(),
  feishuQr: feishuQrStateSchema.optional(),
}).strict()
export type {
  ImChannel,
  FeishuDomain,
  ConnectionConfig,
  ImSnapshot,
  ImPairingIdentity,
  ImPairingState,
  BeginPairingInput,
  ConfirmPairingInput,
  FeishuQrState,
  BeginFeishuQrInput,
  RetryFeishuPendingInput,
} from './types.ts'
