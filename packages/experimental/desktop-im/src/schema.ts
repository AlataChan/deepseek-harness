/** Validated desktop settings and public connection status; no credential values on reads. */
import { z } from 'zod'

/** Channels supported by the installed desktop integration. */
export const channelSchema = z.enum(['feishu', 'dingtalk'])
/** Local administrator-selected routing and execution settings. */
export const connectionConfigSchema = z.object({
  appId: z.string().trim().min(1).max(256), tenantId: z.string().trim().min(1).max(256),
  chatId: z.string().trim().min(1).max(256), senderId: z.string().trim().min(1).max(256),
  cwd: z.string().min(1).max(4096), provider: z.string().trim().min(1).max(256), model: z.string().trim().min(1).max(256),
}).strict()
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
}).strict()
/** Strict input schema for confirming a matched pairing attempt (never accepts client-supplied identity). */
export const confirmPairingInputSchema = z.object({
  attemptId: z.uuid(),
  cwd: z.string().min(1).max(4096),
  provider: z.string().trim().min(1).max(256),
  model: z.string().trim().min(1).max(256),
}).strict()
/** Settings snapshot accepted by the browser at the wire boundary. */
export const snapshotSchema = z.object({
  channel: channelSchema, config: connectionConfigSchema.nullable(), enabled: z.boolean(),
  secretConfigured: z.boolean(), phase: phaseSchema,
  error: z.enum(['startup', 'delivery', 'storage', 'shutdown']).nullable(),
  pairing: pairingStateSchema.optional(),
}).strict()
export type {
  ImChannel,
  ConnectionConfig,
  ImSnapshot,
  ImPairingIdentity,
  ImPairingState,
  BeginPairingInput,
  ConfirmPairingInput,
} from './types.ts'
