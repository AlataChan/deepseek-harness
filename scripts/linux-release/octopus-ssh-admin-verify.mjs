#!/usr/bin/env node
/**
 * Restricted SSH operation #2: administrator challenge verifier (`octopus-ssh-admin-verify`).
 *
 * Invoked exclusively by OpenSSH `authorized_keys` `restrict,command="..."` or `ForceCommand`
 * with the authenticated SSH principal and key kind pinned by the host configuration.
 * Never opens an interactive shell, never accepts arbitrary commands, rejects shared or
 * deployment keys, validates the principal against the host-owned per-tenant administrator
 * register, and attests the single-use challenge over the tenant's local control IPC socket.
 */
import { join, resolve } from 'node:path'
import {
  assertSafeToken,
  assertSha256Hex,
  createCodedError,
  failWithError,
  loadAdminRegisterModule,
  optionalStringFlag,
  parseCliFlags,
  requireStringFlag,
  tenantSlugForId,
} from './release-lib.mjs'

const ALLOWED_KEY_KINDS = new Set(['admin_personal', 'deployment', 'shared'])

/**
 * Parse and strictly validate `SSH_ORIGINAL_COMMAND` for `octopus-ssh-admin-verify`.
 * @param {string | undefined} rawCommand - Raw OpenSSH `SSH_ORIGINAL_COMMAND` value.
 * @returns {{
 *   tenantId: string
 *   challengeId: string
 *   nonce: string
 *   memberId: string
 *   deviceId: string
 *   publicKeyFingerprint: string
 * }} Validated command arguments.
 */
function parseOriginalCommand(rawCommand) {
  if (!rawCommand || rawCommand.includes('\n') || rawCommand.includes('\r')) {
    throw createCodedError('INVALID_SSH_COMMAND', 'Missing or malformed SSH_ORIGINAL_COMMAND')
  }
  const tokens = rawCommand.trim().split(/\s+/)
  if (tokens.length !== 7 || tokens[0] !== 'octopus-ssh-admin-verify') {
    throw createCodedError(
      'INVALID_SSH_COMMAND',
      'Only `octopus-ssh-admin-verify <tenantId> <challengeId> <nonce> <memberId> <deviceId> <fp>` is permitted',
    )
  }
  return {
    tenantId: assertSafeToken(tokens[1], 'tenantId'),
    challengeId: assertSafeToken(tokens[2], 'challengeId'),
    nonce: assertSafeToken(tokens[3], 'nonce'),
    memberId: assertSafeToken(tokens[4], 'memberId'),
    deviceId: assertSafeToken(tokens[5], 'deviceId'),
    publicKeyFingerprint: assertSha256Hex(tokens[6], 'publicKeyFingerprint'),
  }
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2))
  const principal = assertSafeToken(requireStringFlag(flags, 'principal'), 'principal')
  const keyKind = optionalStringFlag(flags, 'key-kind') ?? 'admin_personal'
  if (!ALLOWED_KEY_KINDS.has(keyKind)) {
    throw createCodedError('INVALID_ARGUMENT', `Unsupported key-kind '${keyKind}'`)
  }
  if (keyKind !== 'admin_personal') {
    throw createCodedError(
      'SSH_KEY_KIND_REJECTED',
      `SSH key kind '${keyKind}' is not permitted for administrator verification`,
    )
  }

  const parsed = parseOriginalCommand(process.env.SSH_ORIGINAL_COMMAND)
  const slug = tenantSlugForId(parsed.tenantId)
  const registerRoot = resolve(optionalStringFlag(flags, 'register-root') ?? '/etc/dsh-im/tenants')
  const controlRoot = resolve(optionalStringFlag(flags, 'control-root') ?? '/run/dsh-im-admin')
  const registerPath = join(registerRoot, slug, 'admin-register.json')
  const controlSocketPath = join(controlRoot, slug, 'control.sock')
  const enforcePermissions = flags['allow-relaxed-permissions'] !== true

  const imFeishu = await loadAdminRegisterModule(optionalStringFlag(flags, 'release-root'))
  const register = await imFeishu.readTenantAdminRegister(registerPath, parsed.tenantId, {
    enforcePermissions,
  })
  const activeEntry = imFeishu.findActiveAdminByPrincipal(register, parsed.memberId, principal)
  if (!activeEntry) {
    throw createCodedError(
      'SSH_PRINCIPAL_MISMATCH',
      `SSH principal '${principal}' is not an active administrator for member '${parsed.memberId}' in tenant '${parsed.tenantId}'`,
    )
  }

  const client = new imFeishu.AdminControlIpcClient(controlSocketPath, parsed.tenantId, 5_000)
  const ack = await client.verifySshChallenge({
    tenantId: parsed.tenantId,
    challengeId: parsed.challengeId,
    nonce: parsed.nonce,
    memberId: parsed.memberId,
    deviceId: parsed.deviceId,
    publicKeyFingerprint: parsed.publicKeyFingerprint,
    verifiedSshPrincipal: principal,
    sshKeyKind: 'admin_personal',
  })

  process.stdout.write(`${JSON.stringify({
    verified: true,
    tenantId: parsed.tenantId,
    challengeId: ack.challengeId,
    memberId: ack.memberId,
    deviceId: ack.deviceId,
    verifiedSshPrincipal: principal,
    grantGeneration: ack.grantGeneration,
    registerGeneration: ack.registerGeneration,
  })}\n`)
}

main().catch((error) => {
  failWithError(error, 1)
})
