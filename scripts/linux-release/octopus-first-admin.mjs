#!/usr/bin/env node
/** Privileged local bootstrap for the first administrator of an installed Linux tenant. */
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assertSafeToken, assertSha256Hex, createCodedError, failWithError,
  loadAdminRegisterModule, readResidentTls, tenantSlugForId, writeJsonAtomic,
} from './release-lib.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function main() {
  if (process.getuid?.() !== 0) throw createCodedError('ADMIN_REQUIRED', 'Server administrator authorization is required')
  const [action, ...args] = process.argv.slice(2)
  if (!((action === 'status' && args.length === 0) || (action === 'verify' && args.length === 4))) {
    throw createCodedError('INVALID_ARGUMENT', 'Expected status or verify <challengeId> <nonce> <deviceId> <fingerprint>')
  }
  const etc = '/etc/dsh-im'
  const tenants = join(etc, 'tenants')
  const dirs = (await readdir(tenants, { withFileTypes: true })).filter(e => e.isDirectory())
  if (dirs.length !== 1) throw createCodedError('TENANT_AMBIGUOUS', 'Exactly one installed tenant is required')
  const directory = join(tenants, dirs[0].name)
  const registerPath = join(directory, 'admin-register.json')
  for (const path of [etc, tenants, directory, registerPath]) {
    const st = await lstat(path)
    if (st.uid !== 0 || (st.mode & 0o022) !== 0 || st.isSymbolicLink()) {
      throw createCodedError('ADMIN_REGISTER_INVALID', 'Host configuration must be root-owned and protected')
    }
  }
  const tenantId = assertSafeToken(JSON.parse(await readFile(registerPath, 'utf8')).tenantId, 'tenantId')
  const slug = tenantSlugForId(tenantId)
  if (slug !== dirs[0].name) throw createCodedError('TENANT_MISMATCH', 'Register tenant and directory disagree')
  const im = await loadAdminRegisterModule('/opt/octopus/current')
  const register = await im.readTenantAdminRegister(registerPath, tenantId, { enforcePermissions: true })
  const client = new im.AdminControlIpcClient(`/run/dsh-im-admin/${slug}/control.sock`, tenantId, 5000)
  const state = await client.firstAdminStatus()
  if (action === 'status') {
    return { ...state, ...await readResidentTls(etc, slug) }
  }
  const [challengeId, nonce, deviceId, publicKeyFingerprint] = args
  if (!uuid.test(challengeId) || !uuid.test(deviceId) || !/^[a-zA-Z0-9_-]{16,256}$/.test(nonce)) {
    throw createCodedError('INVALID_ARGUMENT', 'Invalid bootstrap challenge, device, or nonce')
  }
  assertSha256Hex(publicKeyFingerprint, 'publicKeyFingerprint')
  const memberId = state.firstAdminMemberId
  const entry = im.findActiveAdminInRegister(register, memberId)
  if (state.firstAdminStatus !== 'unclaimed' || !entry) throw createCodedError('ADMIN_REQUIRED', 'First administrator enrollment is unavailable')
  const digest = createHash('sha256').update(JSON.stringify([
    tenantId, challengeId, nonce, memberId, deviceId, publicKeyFingerprint, register.registerGeneration,
  ])).digest('hex')
  const grant = join(directory, `bootstrap-${challengeId}.grant`)
  // A group member with control-socket access cannot manufacture this root-owned witness.
  await writeJsonAtomic(grant, digest, 0o644)
  try {
    return await client.verifySshChallenge({
      tenantId, challengeId, nonce, memberId, deviceId, publicKeyFingerprint,
      sshKeyKind: 'server_admin_bootstrap', verifiedSshPrincipal: entry.sshPrincipal,
    })
  } finally {
    await unlink(grant).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

main().then(result => { process.stdout.write(JSON.stringify(result) + '\n') }).catch(error => { failWithError(error, 1) })
