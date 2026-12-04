#!/usr/bin/env node
/**
 * Host IT administrator grant & one-time deployment authorization CLI (`octopus-admin-grant`).
 *
 * Manages the per-tenant host administrator register (`init`, `grant`, `revoke`,
 * `recover`, `list`) with last-administrator protection and synchronous tenant
 * writer fencing, plus expiring one-time deployment grants (`issue-deploy-grant`).
 */
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  assertSafeToken,
  assertSha256Hex,
  createCodedError,
  failWithError,
  formatOpenSshExpiryTime,
  loadAdminRegisterModule,
  optionalStringFlag,
  parseCliFlags,
  requireStringFlag,
  tenantSlugForId,
  writeJsonAtomic,
} from './release-lib.mjs'

/**
 * Optionally parse a Feishu person identity from CLI flags.
 * @param {Record<string, string | boolean>} flags - Parsed CLI flags.
 * @returns {Record<string, string> | undefined} Structured Feishu identity or undefined.
 */
function parseOptionalFeishuPerson(flags) {
  const value = optionalStringFlag(flags, 'feishu-value')
  if (!value) return undefined
  return {
    provider: 'feishu',
    appId: requireStringFlag(flags, 'feishu-app-id'),
    tenantId: requireStringFlag(flags, 'feishu-tenant-id'),
    family: optionalStringFlag(flags, 'feishu-family') ?? 'open_id',
    value,
  }
}

/**
 * Optionally change group ownership of a file to a named Linux group (best-effort when root).
 * @param {string} targetPath - File path to chown.
 * @param {string | undefined} groupName - Target POSIX group name.
 */
function applyOptionalGroup(targetPath, groupName) {
  if (!groupName) return
  if (typeof process.getuid === 'function' && process.getuid() !== 0) return
  execFileSync('chgrp', [groupName, targetPath], { stdio: 'pipe' })
}

/**
 * Parse a comma-separated list into trimmed non-empty strings.
 * @param {string} raw - Raw CSV string.
 * @returns {string[]} Non-empty entries.
 */
function parseCsv(raw) {
  return raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

async function main() {
  const subcommand = process.argv[2]
  if (!subcommand) {
    throw createCodedError(
      'INVALID_ARGUMENT',
      'Usage: octopus-admin-grant <init|grant|revoke|recover|list|issue-deploy-grant> [flags]',
    )
  }
  const { flags } = parseCliFlags(process.argv.slice(3))
  const releaseRoot = optionalStringFlag(flags, 'release-root')
  const hostActor = optionalStringFlag(flags, 'actor') ?? process.env.SUDO_USER ?? process.env.USER ?? 'root'

  if (subcommand === 'issue-deploy-grant') {
    const grantsDir = resolve(optionalStringFlag(flags, 'grants-dir') ?? '/etc/dsh-im/deploy-grants')
    const grantId = assertSafeToken(requireStringFlag(flags, 'grant-id'), 'grant-id')
    const manifestSha256 = assertSha256Hex(requireStringFlag(flags, 'manifest-sha256'), 'manifest-sha256')
    const expiresInSeconds = Number(optionalStringFlag(flags, 'expires-in-seconds') ?? '900')
    if (!Number.isFinite(expiresInSeconds) || expiresInSeconds < -600 || expiresInSeconds > 86_400) {
      throw createCodedError('INVALID_ARGUMENT', 'expires-in-seconds must be a finite number')
    }
    const deadlineSeconds = Number(optionalStringFlag(flags, 'deadline-seconds') ?? '180')
    if (!Number.isFinite(deadlineSeconds) || deadlineSeconds < 1 || deadlineSeconds > 900) {
      throw createCodedError('INVALID_ARGUMENT', 'deadline-seconds must be between 1 and 900')
    }
    const tenantId = assertSafeToken(optionalStringFlag(flags, 'tenant') ?? 'tenant-a', 'tenant')
    const firstAdminMemberId = assertSafeToken(
      optionalStringFlag(flags, 'first-admin-member') ?? 'member-admin-1',
      'first-admin-member',
    )
    const firstAdminDisplayName = optionalStringFlag(flags, 'first-admin-display-name') ?? firstAdminMemberId
    const firstAdminPrincipal = assertSafeToken(
      optionalStringFlag(flags, 'first-admin-principal') ?? `${firstAdminMemberId}@host`,
      'first-admin-principal',
    )
    const authorizedProjects = parseCsv(optionalStringFlag(flags, 'authorized-projects') ?? 'proj-default')
    const credentialRefs = parseCsv(optionalStringFlag(flags, 'credential-refs') ?? 'cred-default')
    const adminTlsHost = optionalStringFlag(flags, 'admin-tls-host') ?? '127.0.0.1'
    const adminTlsPort = Number(optionalStringFlag(flags, 'admin-tls-port') ?? '8444')
    const publicEndpointUrl = optionalStringFlag(flags, 'public-endpoint-url') ?? `https://${adminTlsHost}:${adminTlsPort}`
    const releaseSigningPubKeyPath = optionalStringFlag(flags, 'release-signing-pubkey')
    const simulateHangSeconds = optionalStringFlag(flags, 'simulate-hang-seconds')
      ? Number(optionalStringFlag(flags, 'simulate-hang-seconds'))
      : undefined
    const issuedAt = new Date()
    const expiresAt = new Date(issuedAt.getTime() + expiresInSeconds * 1000)

    const grant = {
      schemaVersion: 1,
      grantId,
      tenantId,
      tenantSlug: tenantSlugForId(tenantId),
      manifestSha256,
      firstAdminMemberId,
      firstAdminDisplayName,
      firstAdminPrincipal,
      authorizedProjects,
      credentialRefs,
      adminTlsHost,
      adminTlsPort,
      publicEndpointUrl,
      ...(releaseSigningPubKeyPath ? { releaseSigningPubKeyPath } : {}),
      ...(simulateHangSeconds !== undefined ? { simulateHangSeconds } : {}),
      deadlineSeconds,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      issuedBy: hostActor,
    }
    await fs.mkdir(grantsDir, { recursive: true, mode: 0o700 })
    const grantPath = join(grantsDir, `${grantId}.json`)
    await writeJsonAtomic(grantPath, grant, 0o600)

    const pubkeyFile = optionalStringFlag(flags, 'ssh-pubkey-file')
    const authKeysFile = optionalStringFlag(flags, 'authorized-keys-file')
    let authorizedKeysUpdated = false
    if (pubkeyFile && authKeysFile) {
      const pubkeyLine = (await fs.readFile(pubkeyFile, 'utf8')).trim()
      if (!pubkeyLine || pubkeyLine.includes('\n')) {
        throw createCodedError('INVALID_ARGUMENT', 'SSH public key file must contain a single key line')
      }
      const deployCommand = optionalStringFlag(flags, 'deploy-force-command')
        ?? '/usr/bin/sudo -n /opt/octopus/bin/octopus-ssh-deploy'
      const expiryStamp = formatOpenSshExpiryTime(expiresAt)
      const entry = `restrict,expiry-time="${expiryStamp}",command="${deployCommand}" ${pubkeyLine}\n`
      await fs.mkdir(dirname(authKeysFile), { recursive: true, mode: 0o700 })
      await fs.appendFile(authKeysFile, entry, { mode: 0o600 })
      authorizedKeysUpdated = true
    }

    process.stdout.write(`${JSON.stringify({
      ok: true,
      action: 'issue-deploy-grant',
      grantPath,
      grant,
      authorizedKeysUpdated,
    })}\n`)
    return
  }

  const imFeishu = await loadAdminRegisterModule(releaseRoot)
  const tenantId = assertSafeToken(requireStringFlag(flags, 'tenant'), 'tenant')
  const slug = tenantSlugForId(tenantId)
  const registerPath = resolve(
    optionalStringFlag(flags, 'register') ?? `/etc/dsh-im/tenants/${slug}/admin-register.json`,
  )
  const groupName = optionalStringFlag(flags, 'group')

  if (subcommand === 'list') {
    const register = await imFeishu.readTenantAdminRegister(registerPath, tenantId)
    process.stdout.write(`${JSON.stringify({ ok: true, action: 'list', registerPath, register })}\n`)
    return
  }

  if (subcommand === 'init') {
    const organizationName = requireStringFlag(flags, 'org')
    const memberId = assertSafeToken(requireStringFlag(flags, 'member'), 'member')
    const displayName = optionalStringFlag(flags, 'display-name') ?? memberId
    const sshPrincipal = assertSafeToken(requireStringFlag(flags, 'principal'), 'principal')
    const authorizedProjects = parseCsv(optionalStringFlag(flags, 'projects') ?? 'proj-default')
    const feishuPerson = parseOptionalFeishuPerson(flags)
    const register = await imFeishu.initAdminRegister({
      registerPath,
      tenantId,
      organizationName,
      firstAdmin: {
        memberId,
        displayName,
        sshPrincipal,
        authorizedProjects,
        ...(feishuPerson ? { feishuPerson } : {}),
      },
      hostActor,
      mode: 0o640,
    })
    applyOptionalGroup(registerPath, groupName)
    process.stdout.write(`${JSON.stringify({ ok: true, action: 'init', registerPath, register })}\n`)
    return
  }

  if (subcommand === 'grant') {
    const memberId = assertSafeToken(requireStringFlag(flags, 'member'), 'member')
    const displayName = optionalStringFlag(flags, 'display-name') ?? memberId
    const sshPrincipal = assertSafeToken(requireStringFlag(flags, 'principal'), 'principal')
    const authorizedProjects = parseCsv(optionalStringFlag(flags, 'projects') ?? 'proj-default')
    const reason = optionalStringFlag(flags, 'reason') ?? 'Administrator granted by host operator'
    const controlSocketPath = optionalStringFlag(flags, 'control-socket')
    const feishuPerson = parseOptionalFeishuPerson(flags)
    const result = await imFeishu.grantTenantAdmin({
      registerPath,
      tenantId,
      memberId,
      displayName,
      sshPrincipal,
      authorizedProjects,
      ...(feishuPerson ? { feishuPerson } : {}),
      hostActor,
      reason,
      ...(controlSocketPath ? { controlSocketPath } : {}),
      mode: 0o640,
    })
    applyOptionalGroup(registerPath, groupName)
    process.stdout.write(`${JSON.stringify({ ok: true, action: 'grant', registerPath, ...result })}\n`)
    return
  }

  if (subcommand === 'revoke') {
    const memberId = assertSafeToken(requireStringFlag(flags, 'member'), 'member')
    const reason = requireStringFlag(flags, 'reason')
    const controlSocketPath = optionalStringFlag(flags, 'control-socket')
    const offlineTenantStopped = flags['offline-tenant-stopped'] === true
    const result = await imFeishu.revokeTenantAdmin({
      registerPath,
      tenantId,
      memberId,
      hostActor,
      reason,
      ...(controlSocketPath ? { controlSocketPath } : {}),
      offlineTenantStopped,
      mode: 0o640,
    })
    applyOptionalGroup(registerPath, groupName)
    process.stdout.write(`${JSON.stringify({ ok: true, action: 'revoke', registerPath, ...result })}\n`)
    return
  }

  if (subcommand === 'recover') {
    const replacementMemberId = assertSafeToken(requireStringFlag(flags, 'replacement-member'), 'replacement-member')
    const replacementDisplayName = optionalStringFlag(flags, 'replacement-display-name') ?? replacementMemberId
    const replacementPrincipal = assertSafeToken(
      requireStringFlag(flags, 'replacement-principal'),
      'replacement-principal',
    )
    const authorizedProjects = parseCsv(optionalStringFlag(flags, 'projects') ?? 'proj-default')
    const revokeMemberId = optionalStringFlag(flags, 'revoke-member')
      ? assertSafeToken(requireStringFlag(flags, 'revoke-member'), 'revoke-member')
      : undefined
    const reason = requireStringFlag(flags, 'reason')
    const controlSocketPath = optionalStringFlag(flags, 'control-socket')
    const offlineTenantStopped = flags['offline-tenant-stopped'] === true
    const feishuPerson = parseOptionalFeishuPerson(flags)
    const result = await imFeishu.recoverTenantAdmin({
      registerPath,
      tenantId,
      replacementAdmin: {
        memberId: replacementMemberId,
        displayName: replacementDisplayName,
        sshPrincipal: replacementPrincipal,
        authorizedProjects,
        ...(feishuPerson ? { feishuPerson } : {}),
      },
      ...(revokeMemberId ? { revokeMemberId } : {}),
      hostActor,
      reason,
      ...(controlSocketPath ? { controlSocketPath } : {}),
      offlineTenantStopped,
      mode: 0o640,
    })
    applyOptionalGroup(registerPath, groupName)
    process.stdout.write(`${JSON.stringify({ ok: true, action: 'recover', registerPath, ...result })}\n`)
    return
  }

  throw createCodedError('INVALID_ARGUMENT', `Unknown subcommand '${subcommand}'`)
}

main().catch((error) => {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'INTERNAL_ERROR'
  const exitCode = code === 'LAST_ADMIN_PROTECTED' ? 2 : code === 'FENCE_UNCONFIRMED' ? 3 : 1
  failWithError(error, exitCode)
})
