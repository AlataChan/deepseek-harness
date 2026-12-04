/**
 * Host-owned per-tenant administrator register, last-administrator protection,
 * audited host recovery, and local control IPC for SSH challenge verification
 * and synchronous revocation fencing into the tenant runtime writer.
 *
 * Only host administration (IT) writes the register file; the restricted SSH
 * verifier and tenant runtime read it and fail closed whenever the register is
 * unavailable, malformed, or older than the tenant's fenced generation.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/admin-register
 */

import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { identifierFamilies } from './person-identity.ts'
import { MAX_FRAME_BYTES, NdjsonLineBuffer } from './ndjson-framing.ts'

/** Current schema version for host-owned per-tenant administrator registers. */
export const ADMIN_REGISTER_SCHEMA_VERSION = 1

/** Wire protocol version for local host-to-tenant administrator control IPC. */
export const ADMIN_CONTROL_IPC_PROTOCOL_VERSION = 1

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)

const registerFeishuPersonSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().trim().min(1).max(256),
  tenantId: z.string().trim().min(1).max(256),
  family: z.enum(identifierFamilies),
  value: z.string().trim().min(1).max(256),
}).strict()

/** One administrator grant row owned by IT in the host-side per-tenant register. */
export const adminRegisterEntrySchema = z.object({
  memberId: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(128),
  sshPrincipal: z.string().trim().min(1).max(256),
  grantGeneration: z.number().int().positive(),
  status: z.enum(['active', 'revoked']),
  authorizedProjects: z.array(z.string().trim().min(1).max(128)).min(1),
  feishuPerson: registerFeishuPersonSchema.nullable().optional(),
  grantedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedReason: z.string().trim().min(1).max(256).nullable(),
}).strict()

/** One host-side administrator grant entry. */
export type AdminRegisterEntry = z.infer<typeof adminRegisterEntrySchema>

/** One immutable audit row recording host-side administrator register mutations. */
export const adminRegisterAuditEntrySchema = z.object({
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  action: z.enum(['init', 'grant', 'revoke', 'recover']),
  hostActor: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128),
  sshPrincipal: z.string().trim().min(1).max(256),
  grantGeneration: z.number().int().positive(),
  registerGeneration: z.number().int().positive(),
  reason: z.string().trim().min(1).max(512),
}).strict()

/** One host-side administrator register audit entry. */
export type AdminRegisterAuditEntry = z.infer<typeof adminRegisterAuditEntrySchema>

/** Host-owned per-tenant administrator register persisted by IT. */
export const tenantAdminRegisterSchema = z.object({
  schemaVersion: z.literal(ADMIN_REGISTER_SCHEMA_VERSION),
  tenantId: z.string().trim().min(1).max(128),
  organizationName: z.string().trim().min(1).max(128),
  registerGeneration: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
  firstAdminBootstrapPolicy: z.enum(['server_admin', 'hardware_required']).optional(),
  admins: z.array(adminRegisterEntrySchema),
  auditLog: z.array(adminRegisterAuditEntrySchema).default([]),
}).strict()

/** Validated per-tenant administrator register read from the Linux host. */
export type TenantAdminRegister = z.infer<typeof tenantAdminRegisterSchema>

/** Closed error codes emitted by host administrator register and control IPC operations. */
export type AdminRegisterErrorCode =
  | 'ADMIN_REGISTER_UNAVAILABLE'
  | 'ADMIN_REGISTER_STALE'
  | 'ADMIN_REGISTER_INVALID'
  | 'ADMIN_NOT_AUTHORIZED'
  | 'SSH_PRINCIPAL_MISMATCH'
  | 'LAST_ADMIN_PROTECTED'
  | 'RECOVERY_REASON_REQUIRED'
  | 'FENCE_UNCONFIRMED'

/** Typed error for host-side administrator register validation, fencing, and recovery failures. */
export class AdminRegisterError extends Error {
  /**
   * @param code - Closed machine-readable error code.
   * @param message - Non-secret diagnostic message.
   */
  constructor(
    readonly code: AdminRegisterErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'AdminRegisterError'
  }
}

/** Options controlling register reads and permission enforcement. */
export interface ReadAdminRegisterOptions {
  /** Minimum register generation already observed/fenced by the tenant runtime. */
  readonly minRegisterGeneration?: number | undefined
  /** Reject group/world-writable register files (`mode & 0o022 !== 0`); enabled in production Linux hosts. */
  readonly enforcePermissions?: boolean | undefined
}

/**
 * Read and validate a host-owned per-tenant administrator register, failing closed
 * if the file is missing, symlinked, writable by non-owners, malformed, for another
 * tenant, or older than the tenant's fenced generation.
 *
 * @param registerPath - Absolute filesystem path to the per-tenant register JSON file.
 * @param expectedTenantId - Tenant ID that must match the register's `tenantId`.
 * @param options - Optional minimum fenced generation and POSIX mode enforcement.
 * @returns Validated `TenantAdminRegister`.
 */
export async function readTenantAdminRegister(
  registerPath: string,
  expectedTenantId: string,
  options: ReadAdminRegisterOptions = {},
): Promise<TenantAdminRegister> {
  if (!isAbsolute(registerPath)) {
    throw new AdminRegisterError('ADMIN_REGISTER_UNAVAILABLE', 'Administrator register path must be absolute')
  }
  let stat: Awaited<ReturnType<typeof fs.lstat>>
  try {
    stat = await fs.lstat(registerPath)
  } catch {
    throw new AdminRegisterError('ADMIN_REGISTER_UNAVAILABLE', 'Host administrator register is unavailable')
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new AdminRegisterError('ADMIN_REGISTER_UNAVAILABLE', 'Host administrator register must be a regular file')
  }
  if (options.enforcePermissions && (stat.mode & 0o022) !== 0) {
    throw new AdminRegisterError(
      'ADMIN_REGISTER_UNAVAILABLE',
      `Host administrator register permissions are too permissive (0${(stat.mode & 0o777).toString(8)})`,
    )
  }
  let raw: string
  try {
    raw = await fs.readFile(registerPath, 'utf8')
  } catch {
    throw new AdminRegisterError('ADMIN_REGISTER_UNAVAILABLE', 'Unable to read host administrator register')
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch {
    throw new AdminRegisterError('ADMIN_REGISTER_INVALID', 'Host administrator register contains malformed JSON')
  }
  const parsed = tenantAdminRegisterSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new AdminRegisterError(
      'ADMIN_REGISTER_INVALID',
      `Host administrator register failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid register'}`,
    )
  }
  const register = parsed.data
  if (register.tenantId !== expectedTenantId) {
    throw new AdminRegisterError(
      'ADMIN_REGISTER_INVALID',
      `Host administrator register tenant mismatch (expected '${expectedTenantId}', got '${register.tenantId}')`,
    )
  }
  if (
    options.minRegisterGeneration !== undefined
    && register.registerGeneration < options.minRegisterGeneration
  ) {
    throw new AdminRegisterError(
      'ADMIN_REGISTER_STALE',
      `Host administrator register generation ${register.registerGeneration} is behind fenced generation ${options.minRegisterGeneration}`,
    )
  }
  return register
}

/**
 * Find an active administrator entry by member ID in a validated register.
 *
 * @param register - Validated host administrator register.
 * @param memberId - Tenant member ID.
 * @returns Matching active administrator entry, or `undefined`.
 */
export function findActiveAdminInRegister(
  register: TenantAdminRegister,
  memberId: string,
): AdminRegisterEntry | undefined {
  return register.admins.find(entry => entry.memberId === memberId && entry.status === 'active')
}

/**
 * Find an active administrator entry matching both `memberId` and the actual
 * authenticated SSH principal reported by OpenSSH.
 *
 * @param register - Validated host administrator register.
 * @param memberId - Tenant member ID.
 * @param sshPrincipal - Actual SSH principal authenticated by `sshd`.
 * @returns Matching active administrator entry, or `undefined`.
 */
export function findActiveAdminByPrincipal(
  register: TenantAdminRegister,
  memberId: string,
  sshPrincipal: string,
): AdminRegisterEntry | undefined {
  return register.admins.find(
    entry => entry.memberId === memberId && entry.sshPrincipal === sshPrincipal && entry.status === 'active',
  )
}

/**
 * Atomically persist a host-owned administrator register with restricted permissions.
 *
 * @param registerPath - Absolute target path for the register JSON file.
 * @param register - Validated register content to write.
 * @param mode - File permission mode (`0o640` default so host admin writes and tenant/SSH verifier read).
 * @returns Completion once synced and renamed into place.
 */
export async function writeTenantAdminRegisterAtomic(
  registerPath: string,
  register: TenantAdminRegister,
  mode = 0o640,
): Promise<void> {
  const validated = tenantAdminRegisterSchema.parse(register)
  const dir = dirname(registerPath)
  await fs.mkdir(dir, { recursive: true })
  const tempPath = `${registerPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  const payload = `${JSON.stringify(validated, null, 2)}\n`
  const handle = await fs.open(tempPath, 'wx', mode)
  try {
    await handle.writeFile(payload, 'utf8')
    await handle.chmod(mode)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => { /* best effort before unlink */ })
    await fs.unlink(tempPath).catch(() => { /* best effort cleanup */ })
    throw error
  }
  await handle.close()
  await fs.rename(tempPath, registerPath)
}

/** Input for creating a new per-tenant host administrator register with its first IT-assigned administrator. */
export interface InitAdminRegisterInput {
  readonly registerPath: string
  readonly tenantId: string
  readonly organizationName: string
  readonly firstAdminBootstrapPolicy?: TenantAdminRegister['firstAdminBootstrapPolicy']
  readonly firstAdmin: {
    readonly memberId: string
    readonly displayName: string
    readonly sshPrincipal: string
    readonly authorizedProjects: readonly string[]
    readonly feishuPerson?: AdminRegisterEntry['feishuPerson']
  }
  readonly hostActor: string
  readonly mode?: number | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Initialize a new per-tenant host administrator register with its first active administrator.
 *
 * @param input - Tenant identity, organization name, first administrator mapping, and host operator actor.
 * @returns Newly written `TenantAdminRegister`.
 */
export async function initAdminRegister(input: InitAdminRegisterInput): Promise<TenantAdminRegister> {
  const nowIso = new Date((input.now ?? Date.now)()).toISOString()
  const entry: AdminRegisterEntry = adminRegisterEntrySchema.parse({
    memberId: input.firstAdmin.memberId,
    displayName: input.firstAdmin.displayName,
    sshPrincipal: input.firstAdmin.sshPrincipal,
    grantGeneration: 1,
    status: 'active',
    authorizedProjects: [...input.firstAdmin.authorizedProjects],
    ...(input.firstAdmin.feishuPerson !== undefined ? { feishuPerson: input.firstAdmin.feishuPerson } : {}),
    grantedAt: nowIso,
    revokedAt: null,
    revokedReason: null,
  })
  const register: TenantAdminRegister = tenantAdminRegisterSchema.parse({
    schemaVersion: ADMIN_REGISTER_SCHEMA_VERSION,
    tenantId: input.tenantId,
    organizationName: input.organizationName,
    registerGeneration: 1,
    updatedAt: nowIso,
    ...(input.firstAdminBootstrapPolicy ? { firstAdminBootstrapPolicy: input.firstAdminBootstrapPolicy } : {}),
    admins: [entry],
    auditLog: [{
      seq: 1,
      at: nowIso,
      action: 'init',
      hostActor: input.hostActor,
      memberId: entry.memberId,
      sshPrincipal: entry.sshPrincipal,
      grantGeneration: 1,
      registerGeneration: 1,
      reason: 'Initialized per-tenant administrator register with first administrator',
    }],
  })
  await writeTenantAdminRegisterAtomic(input.registerPath, register, input.mode ?? 0o640)
  return register
}

/** Input for granting or re-granting an administrator in the host register. */
export interface GrantTenantAdminInput {
  readonly registerPath: string
  readonly tenantId: string
  readonly memberId: string
  readonly displayName: string
  readonly sshPrincipal: string
  readonly authorizedProjects: readonly string[]
  readonly feishuPerson?: AdminRegisterEntry['feishuPerson']
  readonly hostActor: string
  readonly reason: string
  readonly controlSocketPath?: string | undefined
  readonly mode?: number | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Grant (or re-grant with a bumped generation) an administrator in the host-side register.
 *
 * @param input - Member ID, personal SSH principal, projects, and host audit metadata.
 * @returns Updated register and newly assigned grant generation.
 */
export async function grantTenantAdmin(input: GrantTenantAdminInput): Promise<{
  readonly register: TenantAdminRegister
  readonly entry: AdminRegisterEntry
}> {
  const existing = await readTenantAdminRegister(input.registerPath, input.tenantId)
  const nowIso = new Date((input.now ?? Date.now)()).toISOString()
  const nextRegisterGeneration = existing.registerGeneration + 1
  const prior = existing.admins.find(item => item.memberId === input.memberId)
  const conflictPrincipal = existing.admins.find(
    item => item.status === 'active' && item.memberId !== input.memberId && item.sshPrincipal === input.sshPrincipal,
  )
  if (conflictPrincipal) {
    throw new AdminRegisterError(
      'SSH_PRINCIPAL_MISMATCH',
      `SSH principal '${input.sshPrincipal}' is already assigned to active administrator '${conflictPrincipal.memberId}'`,
    )
  }
  const nextGrantGeneration = (prior?.grantGeneration ?? 0) + 1
  const entry: AdminRegisterEntry = adminRegisterEntrySchema.parse({
    memberId: input.memberId,
    displayName: input.displayName,
    sshPrincipal: input.sshPrincipal,
    grantGeneration: nextGrantGeneration,
    status: 'active',
    authorizedProjects: [...input.authorizedProjects],
    ...(input.feishuPerson !== undefined
      ? { feishuPerson: input.feishuPerson }
      : prior?.feishuPerson !== undefined ? { feishuPerson: prior.feishuPerson } : {}),
    grantedAt: nowIso,
    revokedAt: null,
    revokedReason: null,
  })
  const admins = prior
    ? existing.admins.map(item => (item.memberId === input.memberId ? entry : item))
    : [...existing.admins, entry]
  const nextSeq = (existing.auditLog.at(-1)?.seq ?? 0) + 1
  const updated: TenantAdminRegister = tenantAdminRegisterSchema.parse({
    ...existing,
    registerGeneration: nextRegisterGeneration,
    updatedAt: nowIso,
    admins,
    auditLog: [
      ...existing.auditLog,
      {
        seq: nextSeq,
        at: nowIso,
        action: 'grant',
        hostActor: input.hostActor,
        memberId: entry.memberId,
        sshPrincipal: entry.sshPrincipal,
        grantGeneration: entry.grantGeneration,
        registerGeneration: nextRegisterGeneration,
        reason: input.reason.trim() || 'Administrator granted by host operator',
      },
    ],
  })
  await writeTenantAdminRegisterAtomic(input.registerPath, updated, input.mode ?? 0o640)
  if (input.controlSocketPath) {
    const client = new AdminControlIpcClient(input.controlSocketPath, input.tenantId)
    await client.fenceAdminRegister({
      tenantId: input.tenantId,
      registerGeneration: nextRegisterGeneration,
    })
  }
  return { register: updated, entry }
}

/** Input for revoking an administrator in the host register and fencing the tenant writer. */
export interface RevokeTenantAdminInput {
  readonly registerPath: string
  readonly tenantId: string
  readonly memberId: string
  readonly hostActor: string
  readonly reason: string
  /** Local tenant control Unix socket; when supplied, revocation succeeds only after the writer acknowledges fencing. */
  readonly controlSocketPath?: string | undefined
  readonly controlTimeoutMs?: number | undefined
  /** Explicitly allow offline revocation only when the host operator verified the tenant runtime is stopped. */
  readonly offlineTenantStopped?: boolean | undefined
  readonly mode?: number | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Revoke an administrator in the host register, guarding the last active administrator,
 * and synchronously fence the old grant generation inside the tenant writer before
 * reporting revocation complete.
 *
 * @param input - Target member ID, audit reason, and tenant control socket for writer fencing.
 * @returns Updated register, revoked entry, and tenant writer fence confirmation.
 */
export async function revokeTenantAdmin(input: RevokeTenantAdminInput): Promise<{
  readonly register: TenantAdminRegister
  readonly revoked: AdminRegisterEntry
  readonly fenced: boolean
  readonly invalidatedSessionIds: readonly string[]
}> {
  const existing = await readTenantAdminRegister(input.registerPath, input.tenantId)
  const target = existing.admins.find(item => item.memberId === input.memberId)
  if (!target) {
    throw new AdminRegisterError('ADMIN_NOT_AUTHORIZED', `Administrator '${input.memberId}' is not in the host register`)
  }
  const activeAdmins = existing.admins.filter(item => item.status === 'active')
  if (target.status === 'active' && activeAdmins.length <= 1) {
    throw new AdminRegisterError(
      'LAST_ADMIN_PROTECTED',
      `Refusing to revoke the last active administrator '${input.memberId}'; use audited recovery to replace them atomically`,
    )
  }
  if (!input.controlSocketPath && !input.offlineTenantStopped) {
    throw new AdminRegisterError(
      'FENCE_UNCONFIRMED',
      'Revocation requires a live tenant control socket to fence the old generation (or explicit offline confirmation when stopped)',
    )
  }
  const nowIso = new Date((input.now ?? Date.now)()).toISOString()
  const nextRegisterGeneration = existing.registerGeneration + 1
  const nextGrantGeneration = target.grantGeneration + 1
  const revoked: AdminRegisterEntry = adminRegisterEntrySchema.parse({
    ...target,
    grantGeneration: nextGrantGeneration,
    status: 'revoked',
    revokedAt: nowIso,
    revokedReason: input.reason.trim() || 'Revoked by host operator',
  })
  const admins = existing.admins.map(item => (item.memberId === input.memberId ? revoked : item))
  const nextSeq = (existing.auditLog.at(-1)?.seq ?? 0) + 1
  const updated: TenantAdminRegister = tenantAdminRegisterSchema.parse({
    ...existing,
    registerGeneration: nextRegisterGeneration,
    updatedAt: nowIso,
    admins,
    auditLog: [
      ...existing.auditLog,
      {
        seq: nextSeq,
        at: nowIso,
        action: 'revoke',
        hostActor: input.hostActor,
        memberId: revoked.memberId,
        sshPrincipal: revoked.sshPrincipal,
        grantGeneration: revoked.grantGeneration,
        registerGeneration: nextRegisterGeneration,
        reason: input.reason.trim() || 'Revoked by host operator',
      },
    ],
  })
  await writeTenantAdminRegisterAtomic(input.registerPath, updated, input.mode ?? 0o640)

  if (input.controlSocketPath) {
    const client = new AdminControlIpcClient(input.controlSocketPath, input.tenantId, input.controlTimeoutMs ?? 5_000)
    try {
      const ack = await client.fenceAdminRegister({
        tenantId: input.tenantId,
        registerGeneration: nextRegisterGeneration,
        revokedMemberId: revoked.memberId,
        revokedGrantGeneration: target.grantGeneration,
      })
      if (ack.fencedRegisterGeneration < nextRegisterGeneration) {
        throw new AdminRegisterError(
          'FENCE_UNCONFIRMED',
          'Tenant runtime writer did not confirm fencing of the revoked administrator generation',
        )
      }
      return {
        register: updated,
        revoked,
        fenced: true,
        invalidatedSessionIds: ack.invalidatedSessionIds,
      }
    } catch (error) {
      if (error instanceof AdminRegisterError) throw error
      throw new AdminRegisterError(
        'FENCE_UNCONFIRMED',
        `Host register updated to generation ${nextRegisterGeneration}, but tenant writer fencing failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return {
    register: updated,
    revoked,
    fenced: false,
    invalidatedSessionIds: [],
  }
}

/** Input for audited host recovery (atomically granting a replacement admin and optionally revoking a compromised one). */
export interface RecoverTenantAdminInput {
  readonly registerPath: string
  readonly tenantId: string
  readonly replacementAdmin: {
    readonly memberId: string
    readonly displayName: string
    readonly sshPrincipal: string
    readonly authorizedProjects: readonly string[]
    readonly feishuPerson?: AdminRegisterEntry['feishuPerson']
  }
  readonly revokeMemberId?: string | undefined
  readonly hostActor: string
  readonly reason: string
  readonly controlSocketPath?: string | undefined
  readonly controlTimeoutMs?: number | undefined
  readonly offlineTenantStopped?: boolean | undefined
  readonly mode?: number | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Perform audited host administrator recovery, atomically installing a named replacement
 * administrator and optionally revoking an existing (even last) administrator while
 * fencing the tenant runtime writer.
 *
 * @param input - Replacement administrator, optional revoked member ID, mandatory audit reason, and fencing socket.
 * @returns Updated register, replacement entry, optional revoked entry, and fencing status.
 */
export async function recoverTenantAdmin(input: RecoverTenantAdminInput): Promise<{
  readonly register: TenantAdminRegister
  readonly replacement: AdminRegisterEntry
  readonly revoked: AdminRegisterEntry | null
  readonly fenced: boolean
  readonly invalidatedSessionIds: readonly string[]
}> {
  if (input.reason.trim().length < 8) {
    throw new AdminRegisterError('RECOVERY_REASON_REQUIRED', 'Audited recovery requires an explicit reason (at least 8 characters)')
  }
  if (!input.hostActor.trim()) {
    throw new AdminRegisterError('RECOVERY_REASON_REQUIRED', 'Audited recovery requires an explicit host operator actor')
  }
  if (input.revokeMemberId === input.replacementAdmin.memberId) {
    throw new AdminRegisterError('LAST_ADMIN_PROTECTED', 'Recovery replacement member ID cannot match the revoked member ID')
  }
  if (input.revokeMemberId && !input.controlSocketPath && !input.offlineTenantStopped) {
    throw new AdminRegisterError(
      'FENCE_UNCONFIRMED',
      'Recovery revoking an existing administrator requires a tenant control socket (or offline confirmation when stopped)',
    )
  }

  const existing = await readTenantAdminRegister(input.registerPath, input.tenantId)
  const nowIso = new Date((input.now ?? Date.now)()).toISOString()
  const nextRegisterGeneration = existing.registerGeneration + 1

  let admins = [...existing.admins]
  let revoked: AdminRegisterEntry | null = null
  let revokedPriorGeneration: number | undefined

  if (input.revokeMemberId) {
    const target = admins.find(item => item.memberId === input.revokeMemberId)
    if (!target) {
      throw new AdminRegisterError('ADMIN_NOT_AUTHORIZED', `Administrator '${input.revokeMemberId}' not found for recovery revocation`)
    }
    revokedPriorGeneration = target.grantGeneration
    const revokedEntry = adminRegisterEntrySchema.parse({
      ...target,
      grantGeneration: target.grantGeneration + 1,
      status: 'revoked',
      revokedAt: nowIso,
      revokedReason: `recovery: ${input.reason.trim()}`,
    })
    revoked = revokedEntry
    admins = admins.map(item => (item.memberId === input.revokeMemberId ? revokedEntry : item))
  }

  const conflictPrincipal = admins.find(
    item => item.status === 'active'
      && item.memberId !== input.replacementAdmin.memberId
      && item.sshPrincipal === input.replacementAdmin.sshPrincipal,
  )
  if (conflictPrincipal) {
    throw new AdminRegisterError(
      'SSH_PRINCIPAL_MISMATCH',
      `SSH principal '${input.replacementAdmin.sshPrincipal}' is already assigned to active administrator '${conflictPrincipal.memberId}'`,
    )
  }

  const priorReplacement = admins.find(item => item.memberId === input.replacementAdmin.memberId)
  const replacement: AdminRegisterEntry = adminRegisterEntrySchema.parse({
    memberId: input.replacementAdmin.memberId,
    displayName: input.replacementAdmin.displayName,
    sshPrincipal: input.replacementAdmin.sshPrincipal,
    grantGeneration: (priorReplacement?.grantGeneration ?? 0) + 1,
    status: 'active',
    authorizedProjects: [...input.replacementAdmin.authorizedProjects],
    ...(input.replacementAdmin.feishuPerson !== undefined
      ? { feishuPerson: input.replacementAdmin.feishuPerson }
      : priorReplacement?.feishuPerson !== undefined ? { feishuPerson: priorReplacement.feishuPerson } : {}),
    grantedAt: nowIso,
    revokedAt: null,
    revokedReason: null,
  })
  admins = priorReplacement
    ? admins.map(item => (item.memberId === replacement.memberId ? replacement : item))
    : [...admins, replacement]

  let seq = existing.auditLog.at(-1)?.seq ?? 0
  const auditEntries: AdminRegisterAuditEntry[] = [...existing.auditLog]
  if (revoked) {
    auditEntries.push({
      seq: ++seq,
      at: nowIso,
      action: 'recover',
      hostActor: input.hostActor.trim(),
      memberId: revoked.memberId,
      sshPrincipal: revoked.sshPrincipal,
      grantGeneration: revoked.grantGeneration,
      registerGeneration: nextRegisterGeneration,
      reason: `revoked during recovery: ${input.reason.trim()}`,
    })
  }
  auditEntries.push({
    seq: ++seq,
    at: nowIso,
    action: 'recover',
    hostActor: input.hostActor.trim(),
    memberId: replacement.memberId,
    sshPrincipal: replacement.sshPrincipal,
    grantGeneration: replacement.grantGeneration,
    registerGeneration: nextRegisterGeneration,
    reason: `granted during recovery: ${input.reason.trim()}`,
  })

  const updated: TenantAdminRegister = tenantAdminRegisterSchema.parse({
    ...existing,
    registerGeneration: nextRegisterGeneration,
    updatedAt: nowIso,
    admins,
    auditLog: auditEntries,
  })
  await writeTenantAdminRegisterAtomic(input.registerPath, updated, input.mode ?? 0o640)

  if (input.controlSocketPath) {
    const client = new AdminControlIpcClient(input.controlSocketPath, input.tenantId, input.controlTimeoutMs ?? 5_000)
    const ack = await client.fenceAdminRegister({
      tenantId: input.tenantId,
      registerGeneration: nextRegisterGeneration,
      ...(revoked ? { revokedMemberId: revoked.memberId, revokedGrantGeneration: revokedPriorGeneration } : {}),
    })
    if (ack.fencedRegisterGeneration < nextRegisterGeneration) {
      throw new AdminRegisterError('FENCE_UNCONFIRMED', 'Tenant runtime writer did not confirm recovery fencing')
    }
    return {
      register: updated,
      replacement,
      revoked,
      fenced: true,
      invalidatedSessionIds: ack.invalidatedSessionIds,
    }
  }
  return {
    register: updated,
    replacement,
    revoked,
    fenced: false,
    invalidatedSessionIds: [],
  }
}

// ---------------------------------------------------------------------------
// Local host-to-tenant control IPC (SSH challenge verification & fencing)
// ---------------------------------------------------------------------------

/** Command submitted over local host control IPC by the restricted SSH challenge verifier. */
export const verifySshChallengeCommandSchema = z.object({
  tenantId: z.string().trim().min(1).max(128),
  challengeId: z.uuid(),
  nonce: z.string().trim().min(16).max(256),
  memberId: z.string().trim().min(1).max(128),
  deviceId: z.uuid(),
  publicKeyFingerprint: sha256HexSchema,
  verifiedSshPrincipal: z.string().trim().min(1).max(256),
  sshKeyKind: z.enum(['admin_personal', 'deployment', 'shared', 'server_admin_bootstrap']),
}).strict()

/** Validated SSH challenge verification payload sent from host SSH verifier to tenant runtime. */
export type VerifySshChallengeCommand = z.infer<typeof verifySshChallengeCommandSchema>

/** Command submitted by host IT grant tooling to fence an administrator register generation inside the tenant writer. */
export const fenceAdminRegisterCommandSchema = z.object({
  tenantId: z.string().trim().min(1).max(128),
  registerGeneration: z.number().int().positive(),
  revokedMemberId: z.string().trim().min(1).max(128).optional(),
  revokedGrantGeneration: z.number().int().positive().optional(),
}).strict()

/** Validated administrator register fencing command. */
export type FenceAdminRegisterCommand = z.infer<typeof fenceAdminRegisterCommandSchema>

const firstAdminStatusSchema = z.object({
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  firstAdminMemberId: z.string(),
  firstAdminStatus: z.enum(['unclaimed', 'claimed', 'hardware_required', 'unavailable']),
}).strict()

/** Host-authorized onboarding discovery returned by the tenant writer. */
export type FirstAdminStatus = z.infer<typeof firstAdminStatusSchema>

const adminControlRequestSchema = z.discriminatedUnion('type', [
  z.object({ id: z.uuid(), type: z.literal('first_admin_status') }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('init'),
    protocolVersion: z.number().int().positive(),
    tenantId: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('verify_ssh_challenge'),
    command: verifySshChallengeCommandSchema,
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('fence_admin_register'),
    command: fenceAdminRegisterCommandSchema,
  }).strict(),
])

const adminControlResponseSchema = z.discriminatedUnion('type', [
  z.object({ id: z.uuid(), type: z.literal('first_admin_status_ack'), status: firstAdminStatusSchema }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('init_ack'),
    protocolVersion: z.number().int().positive(),
    tenantId: z.string().min(1),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('verify_ssh_challenge_ack'),
    verified: z.literal(true),
    challengeId: z.uuid(),
    memberId: z.string().min(1),
    deviceId: z.uuid(),
    grantGeneration: z.number().int().positive(),
    registerGeneration: z.number().int().positive(),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('fence_admin_register_ack'),
    fenced: z.literal(true),
    fencedRegisterGeneration: z.number().int().positive(),
    invalidatedSessionIds: z.array(z.string().min(1)),
  }).strict(),
  z.object({
    id: z.string().min(1),
    type: z.literal('error'),
    code: z.string().min(1),
    message: z.string().min(1),
  }).strict(),
])

/** Tenant-runtime callback interface handling host-side SSH verification and revocation fencing. */
export interface AdminControlHandler {
  /** Discover the designated first administrator and whether first-device enrollment is available. */
  firstAdminStatus(): Promise<FirstAdminStatus>
  /** Verify and consume an SSH challenge inside the tenant runtime's serialized writer. */
  verifySshChallenge(command: VerifySshChallengeCommand): Promise<{
    readonly verified: true
    readonly challengeId: string
    readonly memberId: string
    readonly deviceId: string
    readonly grantGeneration: number
    readonly registerGeneration: number
  }>
  /** Fence a host administrator register generation and invalidate stale HTTPS admin sessions inside the writer. */
  fenceAdminRegister(command: FenceAdminRegisterCommand): Promise<{
    readonly fenced: true
    readonly fencedRegisterGeneration: number
    readonly invalidatedSessionIds: readonly string[]
  }>
}

/**
 * Local permissioned Unix-socket server hosted by the tenant runtime for host-side
 * restricted SSH challenge verification and IT revocation fencing.
 */
export class AdminControlIpcServer {
  private server: Server | undefined
  private readonly sockets = new Set<Socket>()
  private closed = false

  /**
   * @param socketPath - Permissioned Unix domain socket path.
   * @param expectedTenantId - Authorized tenant ID enforced on handshake and every command.
   * @param handler - Tenant runtime store handler executing under the sole writer queue.
   * @param socketMode - POSIX permission mode (`0o600` or `0o660` inside a protected directory).
   */
  constructor(
    private readonly socketPath: string,
    private readonly expectedTenantId: string,
    private readonly handler: AdminControlHandler,
    private readonly socketMode: 0o600 | 0o660 = 0o660,
  ) {}

  /**
   * Bind the local control Unix socket and verify its POSIX mode.
   *
   * @returns Completion once listening on disk.
   */
  async listen(): Promise<void> {
    if (this.closed) throw new Error('Admin control IPC server is closed')
    if (this.server) return
    if (!isAbsolute(this.socketPath) || resolve(this.socketPath) !== this.socketPath) {
      throw new Error('Admin control IPC socket path must be canonical and absolute')
    }
    const parentDir = dirname(this.socketPath)
    await fs.mkdir(parentDir, { recursive: true })
    try {
      const existing = await fs.lstat(this.socketPath)
      if (!existing.isSocket()) {
        throw new Error(`Refusing to replace non-socket path '${this.socketPath}' for admin control IPC`)
      }
      await fs.unlink(this.socketPath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    const server = createServer((socket) => {
      this.attachSocket(socket)
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.once('listening', () => {
        server.removeListener('error', rejectListen)
        resolveListen()
      })
      server.listen(this.socketPath)
    })
    try {
      await fs.chmod(this.socketPath, this.socketMode)
    } catch (error) {
      await new Promise<void>((done) => { server.close(() => { done() }) })
      await fs.unlink(this.socketPath).catch(() => { /* best effort */ })
      throw error
    }
    this.server = server
  }

  /**
   * Close active control sockets, stop listening, and unlink the socket inode.
   *
   * @returns Completion once torn down.
   */
  async close(): Promise<void> {
    this.closed = true
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    const server = this.server
    this.server = undefined
    if (server) {
      await new Promise<void>((done) => { server.close(() => { done() }) })
    }
    await fs.unlink(this.socketPath).catch(() => { /* ignore absent socket */ })
  }

  private attachSocket(socket: Socket): void {
    this.sockets.add(socket)
    let handshaken = false
    const buffer = new NdjsonLineBuffer(MAX_FRAME_BYTES)
    socket.on('close', () => { this.sockets.delete(socket) })
    socket.on('error', () => { socket.destroy() })
    socket.on('data', (chunk: Buffer) => {
      let messages: unknown[]
      try {
        messages = buffer.push(chunk)
      } catch {
        socket.destroy()
        return
      }
      for (const message of messages) {
        void this.handleMessage(socket, message, () => handshaken, () => { handshaken = true })
      }
    })
  }

  private async handleMessage(
    socket: Socket,
    raw: unknown,
    isHandshaken: () => boolean,
    markHandshaken: () => void,
  ): Promise<void> {
    const parsed = adminControlRequestSchema.safeParse(raw)
    if (!parsed.success) {
      const id = typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string' ? raw.id : 'unknown'
      writeControlFrame(socket, { id, type: 'error', code: 'INVALID_FRAME', message: 'Invalid admin control IPC frame' })
      return
    }
    const frame = parsed.data
    try {
      if (frame.type === 'init') {
        if (frame.protocolVersion !== ADMIN_CONTROL_IPC_PROTOCOL_VERSION || frame.tenantId !== this.expectedTenantId) {
          writeControlFrame(socket, {
            id: frame.id,
            type: 'error',
            code: 'TENANT_MISMATCH',
            message: 'Unauthorized tenant or protocol version mismatch',
          })
          socket.end()
          return
        }
        markHandshaken()
        writeControlFrame(socket, {
          id: frame.id,
          type: 'init_ack',
          protocolVersion: ADMIN_CONTROL_IPC_PROTOCOL_VERSION,
          tenantId: this.expectedTenantId,
        })
        return
      }
      if (!isHandshaken()) {
        writeControlFrame(socket, { id: frame.id, type: 'error', code: 'HANDSHAKE_REQUIRED', message: 'Handshake required' })
        socket.end()
        return
      }
      if (frame.type === 'first_admin_status') {
        writeControlFrame(socket, { id: frame.id, type: 'first_admin_status_ack', status: await this.handler.firstAdminStatus() })
        return
      }
      if (frame.type === 'verify_ssh_challenge') {
        if (frame.command.tenantId !== this.expectedTenantId) {
          writeControlFrame(socket, { id: frame.id, type: 'error', code: 'TENANT_MISMATCH', message: 'Tenant mismatch' })
          return
        }
        const res = await this.handler.verifySshChallenge(frame.command)
        writeControlFrame(socket, {
          id: frame.id,
          type: 'verify_ssh_challenge_ack',
          ...res,
        })
        return
      }
      if (frame.command.tenantId !== this.expectedTenantId) {
        writeControlFrame(socket, { id: frame.id, type: 'error', code: 'TENANT_MISMATCH', message: 'Tenant mismatch' })
        return
      }
      const ack = await this.handler.fenceAdminRegister(frame.command)
      writeControlFrame(socket, {
        id: frame.id,
        type: 'fence_admin_register_ack',
        fenced: ack.fenced,
        fencedRegisterGeneration: ack.fencedRegisterGeneration,
        invalidatedSessionIds: [...ack.invalidatedSessionIds],
      })
    } catch (error) {
      if (!socket.destroyed) {
        const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'CONTROL_ERROR'
        writeControlFrame(socket, {
          id: frame.id,
          type: 'error',
          code,
          message: error instanceof Error ? error.message : 'Admin control command failed',
        })
      }
    }
  }
}

/**
 * Local Unix-socket client used by the restricted SSH challenge helper and host
 * grant-management CLI to reach the tenant runtime's serialized writer.
 */
export class AdminControlIpcClient {
  /**
   * @param socketPath - Permissioned tenant admin control Unix socket path.
   * @param tenantId - Tenant ID authenticated on handshake.
   * @param timeoutMs - Per-command timeout in milliseconds.
   */
  constructor(
    private readonly socketPath: string,
    private readonly tenantId: string,
    private readonly timeoutMs = 5_000,
  ) {}

  /** Read the current first-device enrollment state from the live tenant writer.
   * @returns Host-assigned first administrator identity and enrollment availability.
   */
  async firstAdminStatus(): Promise<FirstAdminStatus> {
    const response = await this.roundTrip({ id: randomUUID(), type: 'first_admin_status' })
    if (response.type !== 'first_admin_status_ack') throw new Error('Unexpected first administrator status response')
    return response.status
  }

  /**
   * Submit a host-verified SSH challenge attestation to the tenant runtime writer.
   *
   * @param command - Verified SSH principal and challenge binding fields.
   * @returns Verification acknowledgement with effective grant and register generations.
   */
  async verifySshChallenge(command: VerifySshChallengeCommand): Promise<{
    readonly verified: true
    readonly challengeId: string
    readonly memberId: string
    readonly deviceId: string
    readonly grantGeneration: number
    readonly registerGeneration: number
  }> {
    const validated = verifySshChallengeCommandSchema.parse(command)
    const response = await this.roundTrip({ id: randomUUID(), type: 'verify_ssh_challenge', command: validated })
    if (response.type !== 'verify_ssh_challenge_ack') {
      throw new Error(`Unexpected admin control response '${response.type}'`)
    }
    return {
      verified: true,
      challengeId: response.challengeId,
      memberId: response.memberId,
      deviceId: response.deviceId,
      grantGeneration: response.grantGeneration,
      registerGeneration: response.registerGeneration,
    }
  }

  /**
   * Synchronously fence an updated host administrator register generation in the tenant runtime writer.
   *
   * @param command - Target register generation and optional revoked member/generation details.
   * @returns Fencing confirmation and list of invalidated active admin session IDs.
   */
  async fenceAdminRegister(command: FenceAdminRegisterCommand): Promise<{
    readonly fenced: true
    readonly fencedRegisterGeneration: number
    readonly invalidatedSessionIds: readonly string[]
  }> {
    const validated = fenceAdminRegisterCommandSchema.parse(command)
    const response = await this.roundTrip({ id: randomUUID(), type: 'fence_admin_register', command: validated })
    if (response.type !== 'fence_admin_register_ack') {
      throw new Error(`Unexpected admin control response '${response.type}'`)
    }
    return {
      fenced: true,
      fencedRegisterGeneration: response.fencedRegisterGeneration,
      invalidatedSessionIds: response.invalidatedSessionIds,
    }
  }

  private roundTrip(
    request: Exclude<z.infer<typeof adminControlRequestSchema>, { readonly type: 'init' }>,
  ): Promise<z.infer<typeof adminControlResponseSchema>> {
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false
      let stage: 'init' | 'command' = 'init'
      const initId = randomUUID()
      const buffer = new NdjsonLineBuffer(MAX_FRAME_BYTES)
      const socket = createConnection(this.socketPath)
      const finish = (err: Error | null, res?: z.infer<typeof adminControlResponseSchema>) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        if (err) rejectPromise(err)
        else if (res) resolvePromise(res)
      }
      const timer = setTimeout(() => {
        finish(new Error(`Admin control IPC timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)

      socket.once('error', (error) => { finish(error) })
      socket.once('close', () => { finish(new Error('Admin control IPC socket closed before response')) })
      socket.once('connect', () => {
        writeControlFrame(socket, {
          id: initId,
          type: 'init',
          protocolVersion: ADMIN_CONTROL_IPC_PROTOCOL_VERSION,
          tenantId: this.tenantId,
        })
      })
      socket.on('data', (chunk: Buffer) => {
        let frames: unknown[]
        try {
          frames = buffer.push(chunk)
        } catch (error) {
          finish(error instanceof Error ? error : new Error('Malformed admin control IPC frame'))
          return
        }
        for (const raw of frames) {
          const parsed = adminControlResponseSchema.safeParse(raw)
          if (!parsed.success) {
            finish(new Error('Invalid admin control IPC response frame'))
            return
          }
          const msg = parsed.data
          if (msg.type === 'error') {
            const err = new Error(msg.message)
            Object.assign(err, { code: msg.code })
            finish(err)
            return
          }
          if (stage === 'init') {
            if (msg.type !== 'init_ack' || msg.id !== initId) {
              finish(new Error('Admin control IPC handshake failed'))
              return
            }
            stage = 'command'
            writeControlFrame(socket, request)
            continue
          }
          if (msg.id !== request.id) {
            finish(new Error('Admin control IPC response ID mismatch'))
            return
          }
          finish(null, msg)
          return
        }
      })
    })
  }
}

function writeControlFrame(socket: Socket, frame: object): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`${JSON.stringify(frame)}\n`)
  }
}
