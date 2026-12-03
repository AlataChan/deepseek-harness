#!/usr/bin/env node
/**
 * Restricted SSH operation #1: digest-verified one-time deployment runner (`octopus-ssh-deploy`).
 *
 * Invoked exclusively via OpenSSH `restrict,expiry-time=...,command="..."` + single-command
 * root invocation. Never opens an interactive shell or runs arbitrary commands:
 * 1. Strictly parses `SSH_ORIGINAL_COMMAND` (`octopus-ssh-deploy <grantId> <bundleB64> <manifestSha> <orgB64> <firstAdmin>`).
 * 2. Validates the host-issued deployment grant (expiry, manifest SHA-256, first-admin match).
 * 3. Atomically consumes the one-time grant (`O_CREAT | O_EXCL`) BEFORE launching the installer,
 *    refusing reuse after success OR interruption so retries require fresh IT authorization.
 * 4. Verifies Ed25519 manifest signature, target Linux architecture, and tarball SHA-256 before unpack.
 * 5. Spawns the bundle's embedded-Node installer in a dedicated process group (`detached: true`)
 *    under a server-enforced deadline, killing `-pgid` on timeout/disconnect without touching
 *    running resident systemd services, and writes a durable outcome record.
 */
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, constants as fsConstants, existsSync, openSync, writeSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertSafeToken,
  assertSha256Hex,
  createCodedError,
  failWithError,
  optionalStringFlag,
  parseCliFlags,
  sha256File,
  verifySignedManifest,
  writeJsonAtomic,
} from './release-lib.mjs'

/**
 * Decode a base64url string safely.
 * @param {string} encoded - Base64url string.
 * @param {string} label - Field name.
 * @returns {string} UTF-8 decoded string.
 */
function decodeBase64Url(encoded, label) {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(encoded)) {
    throw createCodedError('INVALID_SSH_COMMAND', `Malformed base64url token for ${label}`)
  }
  const value = Buffer.from(encoded, 'base64url').toString('utf8').trim()
  if (!value || value.includes('\n') || value.includes('\r')) {
    throw createCodedError('INVALID_SSH_COMMAND', `Decoded ${label} is empty or multi-line`)
  }
  return value
}

/**
 * Parse and strictly validate `SSH_ORIGINAL_COMMAND` for `octopus-ssh-deploy`.
 * @param {string | undefined} rawCommand - Raw OpenSSH `SSH_ORIGINAL_COMMAND`.
 * @returns {{
 *   grantId: string
 *   bundleSource: string
 *   manifestSha256: string
 *   organizationName: string
 *   firstAdminMemberId: string
 * }} Validated deployment command parameters.
 */
function parseDeployCommand(rawCommand) {
  if (!rawCommand || rawCommand.includes('\n') || rawCommand.includes('\r')) {
    throw createCodedError('INVALID_SSH_COMMAND', 'Missing or malformed SSH_ORIGINAL_COMMAND')
  }
  const tokens = rawCommand.trim().split(/\s+/)
  if (tokens.length !== 6 || tokens[0] !== 'octopus-ssh-deploy') {
    throw createCodedError(
      'INVALID_SSH_COMMAND',
      'Only `octopus-ssh-deploy <grantId> <bundleB64> <manifestSha256> <orgB64> <firstAdmin>` is permitted',
    )
  }
  return {
    grantId: assertSafeToken(tokens[1], 'grantId'),
    bundleSource: decodeBase64Url(tokens[2], 'bundleSource'),
    manifestSha256: assertSha256Hex(tokens[3], 'manifestSha256'),
    organizationName: decodeBase64Url(tokens[4], 'organizationName'),
    firstAdminMemberId: assertSafeToken(tokens[5], 'firstAdminMemberId'),
  }
}

/**
 * Resolve a local bundle tarball path safely (supports absolute path or `file://` URL).
 * @param {string} source - Bundle source string.
 * @returns {string} Resolved absolute path to `.tar.gz`.
 */
function resolveBundleTarballPath(source) {
  const pathStr = source.startsWith('file://') ? fileURLToPath(source) : source
  if (!isAbsolute(pathStr) || pathStr.includes('..') || !pathStr.endsWith('.tar.gz')) {
    throw createCodedError('INVALID_BUNDLE_SOURCE', 'Bundle source must be an absolute path to a .tar.gz release bundle')
  }
  return resolve(pathStr)
}

/**
 * Atomically consume a one-time deployment grant using `O_CREAT | O_EXCL`.
 * @param {string} consumedPath - Path to `.consumed` lock file.
 * @param {string} grantId - Grant ID being consumed.
 */
function consumeGrantAtomically(consumedPath, grantId) {
  let fd
  try {
    fd = openSync(consumedPath, 'wx', 0o600)
    writeSync(fd, `${JSON.stringify({ grantId, consumedAt: new Date().toISOString(), pid: process.pid })}\n`)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      throw createCodedError(
        'DEPLOY_GRANT_ALREADY_USED',
        `Deployment grant '${grantId}' was already consumed; issue a fresh grant to retry`,
      )
    }
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Check whether any process in `pgid` is still alive.
 * @param {number} pgid - Process group ID.
 * @returns {boolean} True when at least one process in the group exists.
 */
function isProcessGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Terminate a dedicated installer process group (`SIGTERM` then `SIGKILL`) without touching systemd services.
 * @param {number} pgid - Dedicated installer process group ID.
 * @returns {Promise<void>} Completion once the process group is completely gone.
 */
async function terminateProcessGroup(pgid) {
  try {
    process.kill(-pgid, 'SIGTERM')
  } catch {
    return
  }
  const graceDeadline = Date.now() + 2_000
  while (Date.now() < graceDeadline && isProcessGroupAlive(pgid)) {
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  if (isProcessGroupAlive(pgid)) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {
      /* process group already exited */
    }
    const killDeadline = Date.now() + 2_000
    while (Date.now() < killDeadline && isProcessGroupAlive(pgid)) {
      await new Promise(resolveWait => setTimeout(resolveWait, 100))
    }
  }
}

/**
 * Copy a regular file (rejecting symlinks via `O_NOFOLLOW`) into a private root-owned custody directory.
 * @param {string} srcPath - External file path.
 * @param {string} destPath - Destination path inside a private 0700 custody directory.
 * @param {string} errorCode - Machine-readable code if the input is missing or not a regular file.
 * @returns {Promise<void>} Completion once copied with mode 0600.
 */
async function captureRegularFileNoFollow(srcPath, destPath, errorCode) {
  let srcHandle
  try {
    srcHandle = await fs.open(srcPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    const stat = await srcHandle.stat()
    if (!stat.isFile()) {
      throw createCodedError(errorCode, `Release input '${srcPath}' is not a regular file`)
    }
    const dstHandle = await fs.open(destPath, 'wx', 0o600)
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024)
      let offset = 0
      for (;;) {
        const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, offset)
        if (bytesRead === 0) break
        await dstHandle.write(buffer, 0, bytesRead)
        offset += bytesRead
      }
      await dstHandle.chmod(0o600)
    } finally {
      await dstHandle.close()
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.code === errorCode) {
      throw error
    }
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ELOOP') {
      throw createCodedError(errorCode, `Release input '${srcPath}' must not be a symlink`)
    }
    throw createCodedError(errorCode, `Failed to capture release input '${srcPath}'`)
  } finally {
    if (srcHandle) await srcHandle.close().catch(() => { /* ignore */ })
  }
}

/**
 * Verify a pre-captured custody file lives in a private directory owned by the current UID (mode 0700).
 * @param {string} filePath - Pre-captured file path passed by `octopus-ssh-deploy-bootstrap.sh`.
 * @param {string} errorCode - Machine-readable code on custody violation.
 * @returns {Promise<string>} Verified resolved path.
 */
async function assertPrivateCustodyFile(filePath, errorCode) {
  const resolved = resolve(filePath)
  const parentStat = await fs.lstat(dirname(resolved))
  const euid = typeof process.geteuid === 'function' ? process.geteuid() : 0
  if (!parentStat.isDirectory() || parentStat.uid !== euid || (parentStat.mode & 0o077) !== 0) {
    throw createCodedError(errorCode, `Pre-captured input '${resolved}' is not inside a private 0700 custody directory`)
  }
  const handle = await fs.open(resolved, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.uid !== euid || (stat.mode & 0o077) !== 0) {
      throw createCodedError(errorCode, `Pre-captured input '${resolved}' failed private regular-file custody check`)
    }
  } finally {
    await handle.close()
  }
  return resolved
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2))
  const grantsDir = resolve(optionalStringFlag(flags, 'grants-dir') ?? '/etc/dsh-im/deploy-grants')
  const defaultPubKeyPath = resolve(
    optionalStringFlag(flags, 'release-signing-pubkey') ?? '/etc/dsh-im/release-signing-pub.pem',
  )
  const preUnpackedRelease = optionalStringFlag(flags, 'unpacked-release')
  const capturedBundleArg = optionalStringFlag(flags, 'captured-bundle')
  const capturedManifestArg = optionalStringFlag(flags, 'captured-manifest')
  const capturedSigArg = optionalStringFlag(flags, 'captured-signature')

  const cmd = parseDeployCommand(process.env.SSH_ORIGINAL_COMMAND)
  const grantPath = join(grantsDir, `${cmd.grantId}.json`)
  const consumedPath = join(grantsDir, `${cmd.grantId}.consumed`)
  const outcomePath = join(grantsDir, `${cmd.grantId}.outcome.json`)

  let grant
  try {
    grant = JSON.parse(await fs.readFile(grantPath, 'utf8'))
  } catch {
    throw createCodedError('DEPLOY_GRANT_NOT_FOUND', `Deployment grant '${cmd.grantId}' was not found`)
  }
  const expiresAtMs = Date.parse(String(grant.expiresAt ?? ''))
  if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
    throw createCodedError('DEPLOY_GRANT_EXPIRED', `Deployment grant '${cmd.grantId}' has expired`)
  }
  if (grant.manifestSha256 !== cmd.manifestSha256) {
    throw createCodedError('MANIFEST_DIGEST_MISMATCH', 'Requested manifest SHA-256 does not match deployment grant')
  }
  if (grant.firstAdminMemberId !== cmd.firstAdminMemberId) {
    throw createCodedError('FIRST_ADMIN_MISMATCH', 'Requested first-admin member ID does not match deployment grant')
  }

  const pubKeyPath = typeof grant.releaseSigningPubKeyPath === 'string' && grant.releaseSigningPubKeyPath.length > 0
    ? resolve(grant.releaseSigningPubKeyPath)
    : defaultPubKeyPath

  if (!existsSync(pubKeyPath)) {
    throw createCodedError('RELEASE_SIGNING_KEY_MISSING', `Trusted release signing public key missing at ${pubKeyPath}`)
  }

  // Capture externally supplied files into a private root-owned 0700 custody directory
  // BEFORE verification so untrusted/caller-writable paths can never race TOCTOU.
  const installRoot = '/opt/octopus'
  let ownCustodyDir = null
  let custodyManifestPath
  let custodySigPath
  let custodyTarballPath
  let tempStage = null
  try {
    if (capturedBundleArg && capturedManifestArg && capturedSigArg) {
      custodyTarballPath = await assertPrivateCustodyFile(capturedBundleArg, 'BUNDLE_CAPTURE_FAILED')
      custodyManifestPath = await assertPrivateCustodyFile(capturedManifestArg, 'MANIFEST_CAPTURE_FAILED')
      custodySigPath = await assertPrivateCustodyFile(capturedSigArg, 'MANIFEST_SIG_CAPTURE_FAILED')
    } else {
      const externalTarball = resolveBundleTarballPath(cmd.bundleSource)
      const externalManifest = `${externalTarball}.manifest.json`
      const externalSig = `${externalTarball}.manifest.json.sig`
      await fs.mkdir(installRoot, { recursive: true, mode: 0o755 })
      ownCustodyDir = await fs.mkdtemp(join(installRoot, '.custody-'))
      await fs.chmod(ownCustodyDir, 0o700)
      custodyManifestPath = join(ownCustodyDir, 'manifest.json')
      custodySigPath = join(ownCustodyDir, 'manifest.json.sig')
      custodyTarballPath = join(ownCustodyDir, 'bundle.tar.gz')
      await captureRegularFileNoFollow(externalManifest, custodyManifestPath, 'MANIFEST_NOT_FOUND')
      await captureRegularFileNoFollow(externalSig, custodySigPath, 'MANIFEST_SIG_NOT_FOUND')
      await captureRegularFileNoFollow(externalTarball, custodyTarballPath, 'BUNDLE_NOT_FOUND')
    }

    // Verify signed manifest & bundle SHA-256 strictly on the captured custody bytes BEFORE consuming/unpacking.
    const manifestBytes = await fs.readFile(custodyManifestPath)
    const signatureBase64 = await fs.readFile(custodySigPath, 'utf8')
    const publicKeyPem = await fs.readFile(pubKeyPath, 'utf8')
    const { manifest } = verifySignedManifest({
      manifestBytes,
      signatureBase64,
      publicKeyPem,
      expectedManifestSha256: cmd.manifestSha256,
    })
    if (manifest.arch !== process.arch) {
      throw createCodedError(
        'ARCH_MISMATCH',
        `Release bundle architecture '${String(manifest.arch)}' does not match host '${process.arch}'`,
      )
    }
    const actualTarballSha = await sha256File(custodyTarballPath)
    if (actualTarballSha !== manifest.bundleSha256) {
      throw createCodedError(
        'BUNDLE_DIGEST_MISMATCH',
        `Bundle SHA-256 mismatch (expected ${String(manifest.bundleSha256)}, got ${actualTarballSha})`,
      )
    }

    // Atomically consume the one-time grant now (rejects reuse after success OR interruption).
    consumeGrantAtomically(consumedPath, cmd.grantId)

    const startedAt = new Date().toISOString()
    let releaseDir = preUnpackedRelease ? resolve(preUnpackedRelease) : null
    if (!releaseDir) {
      const releasesBase = join(installRoot, 'releases')
      await fs.mkdir(releasesBase, { recursive: true, mode: 0o755 })
      tempStage = await fs.mkdtemp(join(releasesBase, '.stage-'))
      await fs.chmod(tempStage, 0o700)
      execFileSync('tar', ['-xzf', custodyTarballPath, '-C', tempStage], { stdio: 'pipe' })
      releaseDir = join(tempStage, 'release')
    }
    const embeddedNode = join(releaseDir, 'bin/node')
    const installerScript = join(releaseDir, 'scripts/octopus-linux-install.mjs')
    if (!existsSync(embeddedNode) || !existsSync(installerScript)) {
      throw createCodedError('BUNDLE_INCOMPLETE', 'Release bundle is missing embedded Node or installer script')
    }
    const actualNodeSha = await sha256File(embeddedNode)
    if (actualNodeSha !== manifest.nodeSha256) {
      throw createCodedError('BUNDLE_DIGEST_MISMATCH', 'Embedded Node binary SHA-256 does not match signed manifest')
    }

    const defaultEndpoint = `https://${grant.adminTlsHost ?? '127.0.0.1'}:${grant.adminTlsPort ?? 8444}`
    const installerArgs = [
      installerScript,
      '--release-dir', releaseDir,
      '--tenant-id', String(grant.tenantId ?? 'tenant-a'),
      '--tenant-slug', String(grant.tenantSlug ?? 'a'),
      '--org-name', cmd.organizationName,
      '--first-admin-member', cmd.firstAdminMemberId,
      '--first-admin-display-name', String(grant.firstAdminDisplayName ?? cmd.firstAdminMemberId),
      '--first-admin-principal', String(grant.firstAdminPrincipal ?? `${cmd.firstAdminMemberId}@host`),
      '--authorized-projects', Array.isArray(grant.authorizedProjects) ? grant.authorizedProjects.join(',') : 'proj-default',
      '--credential-refs', Array.isArray(grant.credentialRefs) ? grant.credentialRefs.join(',') : 'cred-default',
      '--admin-tls-host', String(grant.adminTlsHost ?? '127.0.0.1'),
      '--admin-tls-port', String(grant.adminTlsPort ?? 8444),
      '--public-endpoint-url', String(grant.publicEndpointUrl ?? defaultEndpoint),
      '--actor', `deploy-grant:${cmd.grantId}`,
    ]
    if (tempStage !== null) {
      installerArgs.push('--move-release-dir')
    }
    if (typeof grant.simulateHangSeconds === 'number' && grant.simulateHangSeconds > 0) {
      installerArgs.push('--simulate-hang-seconds', String(grant.simulateHangSeconds))
    }

    const deadlineMs = Math.max(1_000, Number(grant.deadlineSeconds ?? 180) * 1000)
    const runResult = await new Promise((resolveRun) => {
      const child = spawn(embeddedNode, installerArgs, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          HOME: '/root',
          LANG: 'C.UTF-8',
        },
      })
      const pgid = child.pid
      let stdout = ''
      let stderr = ''
      let settled = false
      let terminationReason = null

      child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
      child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })

      const finish = (outcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        process.off('SIGHUP', onSignal)
        process.off('SIGTERM', onSignal)
        process.off('SIGINT', onSignal)
        resolveRun(outcome)
      }

      const abortRun = (reasonCode, statusLabel) => {
        if (settled || terminationReason) return
        terminationReason = { reasonCode, statusLabel }
        if (pgid) {
          void terminateProcessGroup(pgid).finally(() => {
            finish({
              status: statusLabel,
              errorCode: reasonCode,
              exitCode: 124,
              pgid,
              stdout,
              stderr,
            })
          })
        } else {
          finish({ status: statusLabel, errorCode: reasonCode, exitCode: 124, pgid: null, stdout, stderr })
        }
      }

      const onSignal = () => { abortRun('DEPLOY_INTERRUPTED', 'interrupted') }
      process.on('SIGHUP', onSignal)
      process.on('SIGTERM', onSignal)
      process.on('SIGINT', onSignal)

      const timer = setTimeout(() => {
        abortRun('DEPLOY_DEADLINE_EXCEEDED', 'timed_out')
      }, deadlineMs)

      child.once('error', (err) => {
        finish({
          status: 'failed',
          errorCode: 'DEPLOY_INSTALL_FAILED',
          exitCode: 1,
          pgid: pgid ?? null,
          stdout,
          stderr: `${stderr}\n${err.message}`.trim(),
        })
      })
      child.once('exit', (code, signal) => {
        if (terminationReason) return
        finish({
          status: code === 0 ? 'succeeded' : 'failed',
          errorCode: code === 0 ? null : 'DEPLOY_INSTALL_FAILED',
          exitCode: code ?? 1,
          signal,
          pgid: pgid ?? null,
          stdout,
          stderr,
        })
      })
    })

    if (runResult.status !== 'succeeded') {
      await writeJsonAtomic(outcomePath, {
        grantId: cmd.grantId,
        status: runResult.status,
        errorCode: runResult.errorCode,
        installerPgid: runResult.pgid,
        startedAt,
        finishedAt: new Date().toISOString(),
        stderr: runResult.stderr.slice(0, 2000),
      }, 0o600)
      throw createCodedError(
        runResult.errorCode ?? 'DEPLOY_INSTALL_FAILED',
        runResult.status === 'timed_out'
          ? `Installer exceeded server deadline (${String(grant.deadlineSeconds ?? 180)}s); dedicated process group ${String(runResult.pgid)} terminated`
          : (runResult.stderr.trim() || `Installer exited with status ${String(runResult.exitCode)}`),
      )
    }

    const summary = JSON.parse(runResult.stdout.trim())
    const finalSummary = {
      ...summary,
      grantId: cmd.grantId,
      manifestSha256: cmd.manifestSha256,
      bundleSha256: actualTarballSha,
    }
    await writeJsonAtomic(outcomePath, {
      grantId: cmd.grantId,
      status: 'succeeded',
      installerPgid: runResult.pgid,
      startedAt,
      finishedAt: new Date().toISOString(),
      summary: {
        tenantId: finalSummary.tenantId,
        organizationName: finalSummary.organizationName,
        endpointUrl: finalSummary.endpointUrl,
        serverCertSha256: finalSummary.serverCertSha256,
        releaseVersion: finalSummary.releaseVersion,
        reconciledExistingState: finalSummary.reconciledExistingState,
      },
    }, 0o600)

    process.stdout.write(`${JSON.stringify(finalSummary)}\n`)
  } finally {
    if (tempStage) {
      await fs.rm(tempStage, { recursive: true, force: true }).catch(() => { /* best effort */ })
    }
    if (ownCustodyDir) {
      await fs.rm(ownCustodyDir, { recursive: true, force: true }).catch(() => { /* best effort */ })
    }
  }
}

main().catch((error) => {
  failWithError(error, 1)
})
