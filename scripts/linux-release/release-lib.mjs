/**
 * Shared helpers for Octopus Linux release packaging, host grant CLI,
 * restricted SSH operations, and idempotent embedded-Node installation.
 */
import { createHash, randomUUID, sign, verify, X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SAFE_TOKEN_RE = /^[A-Za-z0-9._:@/-]{1,128}$/
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/**
 * Parse CLI flags (`--key value` and `--key=value`, plus bare boolean flags).
 * @param {readonly string[]} argv - Arguments after the script/subcommand.
 * @returns {{ flags: Record<string, string | boolean>, positional: string[] }} Parsed flags and positional tokens.
 */
export function parseCliFlags(argv) {
  /** @type {Record<string, string | boolean>} */
  const flags = {}
  /** @type {string[]} */
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const eqIndex = token.indexOf('=')
    if (eqIndex !== -1) {
      flags[token.slice(2, eqIndex)] = token.slice(eqIndex + 1)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { flags, positional }
}

/**
 * Require a non-empty string CLI flag.
 * @param {Record<string, string | boolean>} flags - Parsed CLI flags.
 * @param {string} name - Flag name without leading `--`.
 * @returns {string} Non-empty trimmed flag value.
 */
export function requireStringFlag(flags, name) {
  const value = flags[name]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw createCodedError('INVALID_ARGUMENT', `Missing required flag --${name}`)
  }
  return value.trim()
}

/**
 * Read an optional string CLI flag.
 * @param {Record<string, string | boolean>} flags - Parsed CLI flags.
 * @param {string} name - Flag name without leading `--`.
 * @returns {string | undefined} Trimmed string value or undefined.
 */
export function optionalStringFlag(flags, name) {
  const value = flags[name]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Construct an Error carrying a machine-readable `code` property.
 * @param {string} code - Closed machine-readable error code.
 * @param {string} message - Non-secret diagnostic message.
 * @returns {Error & { code: string }} Coded Error instance.
 */
export function createCodedError(code, message) {
  const error = new Error(message)
  return Object.assign(error, { code })
}

/**
 * Validate a strict CLI token without shell metacharacters or whitespace.
 * @param {string} value - Candidate token.
 * @param {string} label - Field name for diagnostics.
 * @returns {string} Validated token.
 */
export function assertSafeToken(value, label) {
  if (!SAFE_TOKEN_RE.test(value) || value.includes('..') || value.startsWith('-')) {
    throw createCodedError('INVALID_ARGUMENT', `Invalid ${label} token`)
  }
  return value
}

/**
 * Validate a lowercase 64-character SHA-256 hex digest.
 * @param {string} value - Candidate digest.
 * @param {string} label - Field name for diagnostics.
 * @returns {string} Validated digest.
 */
export function assertSha256Hex(value, label) {
  if (!SHA256_HEX_RE.test(value)) {
    throw createCodedError('INVALID_ARGUMENT', `Invalid SHA-256 digest for ${label}`)
  }
  return value
}

/**
 * Derive the filesystem tenant slug (`tenant-a` -> `a`, `tenant-b` -> `b`, or direct safe slug).
 * @param {string} tenantId - Tenant identifier.
 * @returns {string} Validated lowercase directory slug.
 */
export function tenantSlugForId(tenantId) {
  const trimmed = tenantId.trim()
  const raw = trimmed.startsWith('tenant-') ? trimmed.slice('tenant-'.length) : trimmed
  if (!SAFE_SLUG_RE.test(raw)) {
    throw createCodedError('INVALID_TENANT_ID', `Unsupported tenant identifier '${tenantId}'`)
  }
  return raw
}

/**
 * Compute lowercase hex SHA-256 over a Buffer.
 * @param {Buffer} data - Raw bytes.
 * @returns {string} 64-character lowercase hex digest.
 */
export function sha256Buffer(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Compute lowercase hex SHA-256 of a file on disk.
 * @param {string} filePath - Path to file.
 * @returns {Promise<string>} 64-character lowercase hex digest.
 */
export async function sha256File(filePath) {
  return sha256Buffer(await fs.readFile(filePath))
}

/**
 * Sign raw manifest bytes with an Ed25519 private key in PEM format.
 * @param {Buffer} manifestBytes - Exact manifest JSON bytes.
 * @param {string} privateKeyPem - Ed25519 PKCS#8 private key PEM.
 * @returns {string} Base64 Ed25519 signature.
 */
export function signEd25519Manifest(manifestBytes, privateKeyPem) {
  return sign(null, manifestBytes, privateKeyPem).toString('base64')
}

/**
 * Verify a Linux release manifest's exact SHA-256 digest and Ed25519 signature.
 * @param {{
 *   manifestBytes: Buffer
 *   signatureBase64: string
 *   publicKeyPem: string
 *   expectedManifestSha256: string
 * }} input - Manifest bytes, signature, trusted public key, and expected digest.
 * @returns {{ manifestSha256: string, manifest: Record<string, unknown> }} Parsed manifest and verified digest.
 */
export function verifySignedManifest(input) {
  const actualSha = sha256Buffer(input.manifestBytes)
  if (actualSha !== input.expectedManifestSha256) {
    throw createCodedError(
      'MANIFEST_DIGEST_MISMATCH',
      `Manifest SHA-256 mismatch (expected ${input.expectedManifestSha256}, got ${actualSha})`,
    )
  }
  const sigBytes = Buffer.from(input.signatureBase64.trim(), 'base64')
  const signatureOk = verify(null, input.manifestBytes, input.publicKeyPem, sigBytes)
  if (!signatureOk) {
    throw createCodedError('MANIFEST_SIGNATURE_INVALID', 'Ed25519 signature verification failed for release manifest')
  }
  let parsed
  try {
    parsed = JSON.parse(input.manifestBytes.toString('utf8'))
  } catch {
    throw createCodedError('MANIFEST_INVALID', 'Release manifest is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createCodedError('MANIFEST_INVALID', 'Release manifest root must be a JSON object')
  }
  return { manifestSha256: actualSha, manifest: parsed }
}

/**
 * Read the public TLS trust material configured for the resident HTTPS service.
 * @param {string} etc - Host configuration directory.
 * @param {string} slug - Validated tenant directory slug.
 * @returns {Promise<{endpointUrl:string,caCertPem:string,serverCertSha256:string}>} Certificate and endpoint.
 */
export async function readResidentTls(etc, slug) {
  const text = await fs.readFile(join(etc, `tenant-${slug}-resident.env`), 'utf8')
  const settings = new Map(text.split('\n').flatMap(line => {
    const match = /^(DSH_IM_ADMIN_TLS_(?:HOST|PORT|CERT))=(.*)$/.exec(line)
    return match ? [[match[1], JSON.parse(match[2])]] : []
  }))
  const host = settings.get('DSH_IM_ADMIN_TLS_HOST')
  const port = Number(settings.get('DSH_IM_ADMIN_TLS_PORT'))
  if (typeof host !== 'string' || !/^[a-zA-Z0-9.:-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw createCodedError('TLS_CONFIG_INVALID', 'Resident TLS host or port is invalid')
  }
  const cert = new X509Certificate(await fs.readFile(settings.get('DSH_IM_ADMIN_TLS_CERT')))
  const address = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  return { endpointUrl: `https://${isIP(address) === 6 ? `[${address}]` : address}:${port}`,
    caCertPem: cert.toString(), serverCertSha256: createHash('sha256').update(cert.raw).digest('hex') }
}

/**
 * Dynamically load the built `@deepseek-ai/dsh-experimental-im-feishu` module
 * from an installed Linux release root or workspace checkout.
 * @param {string | undefined} releaseRoot - Optional explicit release root directory.
 * @returns {Promise<Record<string, any>>} Loaded module exports.
 */
export async function loadAdminRegisterModule(releaseRoot) {
  if (releaseRoot) return import(pathToFileURL(join(resolve(releaseRoot), 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/admin-register.js')).href)
  const candidates = []
  candidates.push(join(HERE, '../node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/admin-register.js'))
  candidates.push('/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/admin-register.js')
  candidates.push(join(HERE, '../../packages/experimental/im-feishu/lib/admin-register.js'))
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return import(pathToFileURL(candidate).href)
    }
  }
  throw createCodedError(
    'IM_FEISHU_MODULE_MISSING',
    'Could not locate built @deepseek-ai/dsh-experimental-im-feishu/lib/admin-register.js',
  )
}

/**
 * Dynamically load the built `@deepseek-ai/dsh-experimental-im-feishu` store-recovery module
 * from an installed Linux release root or workspace checkout.
 * @param {string | undefined} releaseRoot - Optional explicit release root directory.
 * @returns {Promise<Record<string, any>>} Loaded store-recovery module exports.
 */
export async function loadStoreRecoveryModule(releaseRoot) {
  if (releaseRoot) {
    return import(pathToFileURL(join(resolve(releaseRoot), 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js')).href)
  }
  const candidates = [
    join(HERE, '../node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js'),
    '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js',
    join(HERE, '../../packages/experimental/im-feishu/lib/store-recovery.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return import(pathToFileURL(candidate).href)
    }
  }
  throw createCodedError(
    'IM_FEISHU_MODULE_MISSING',
    'Could not locate built @deepseek-ai/dsh-experimental-im-feishu/lib/store-recovery.js',
  )
}

/**
 * Atomically write a JSON file with restricted permissions (`wx` + `fsync` + `rename`).
 * @param {string} targetPath - Absolute destination path.
 * @param {unknown} data - Serializable JSON object.
 * @param {number} mode - POSIX file mode.
 * @returns {Promise<void>} Completion once renamed into place.
 */
export async function writeJsonAtomic(targetPath, data, mode = 0o600) {
  if (!isAbsolute(targetPath)) {
    throw createCodedError('INVALID_ARGUMENT', `Target path must be absolute: ${targetPath}`)
  }
  await fs.mkdir(dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  const payload = `${JSON.stringify(data, null, 2)}\n`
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
  await fs.rename(tempPath, targetPath)
}

/**
 * Format a Date as OpenSSH `authorized_keys` `expiry-time` (`YYYYMMDDHHMMSS` in host local time).
 * @param {Date} date - Expiration timestamp.
 * @returns {string} 14-digit OpenSSH `expiry-time` string.
 */
export function formatOpenSshExpiryTime(date) {
  const pad = (n) => String(n).padStart(2, '0')
  return [
    String(date.getFullYear()),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('')
}

/**
 * Emit a structured non-secret error payload to stderr and exit non-zero.
 * @param {unknown} error - Caught error or coded error.
 * @param {number} fallbackExitCode - Exit code when error does not specify one.
 * @returns {never} Terminates the process.
 */
export function failWithError(error, fallbackExitCode = 1) {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'INTERNAL_ERROR'
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${JSON.stringify({ ok: false, code, message })}\n`)
  process.exit(fallbackExitCode)
}

/**
 * Reconcile the resident's installer-owned route setting with the configured Feishu service.
 * @param {string} dropInDir - Resident systemd override directory.
 * @param {string} etcRoot - IM service configuration directory.
 * @param {string} slug - Validated tenant slug.
 * @param {string} state - systemctl show properties for the ingress service.
 * @returns {Promise<(() => Promise<void>) | undefined>} Undo an override change after a failed upgrade.
 */
export async function reconcileResidentRoute(dropInDir, etcRoot, slug, state) {
  const dropIn = join(dropInDir, '30-octopus-standalone.conf')
  const route = `/run/dsh-im-routes/${slug}/route.sock`
  const contents = `[Service]\nUnsetEnvironment=DSH_IM_ROUTE_IPC_SOCKET=${route}\n`
  const previous = await fs.readFile(dropIn, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (previous !== null && previous !== contents) {
    throw createCodedError('CONFIG_CONFLICT', `Preserve custom resident configuration at ${dropIn}`)
  }
  const ingressConfigured = existsSync(join(etcRoot, 'ingress.env')) || existsSync(join(etcRoot, 'ingress.patch.yml'))
  const standalone = !ingressConfigured && !existsSync(route) && /^ActiveState=inactive$/m.test(state)
    && /^DropInPaths=$/m.test(state)
    && (/^UnitFileState=disabled$/m.test(state) || /^LoadState=not-found$/m.test(state))
  if (standalone === (previous !== null)) return
  if (standalone) {
    await fs.mkdir(dropInDir, { recursive: true, mode: 0o755 })
    await fs.writeFile(dropIn, contents, { flag: 'wx', mode: 0o644 })
  } else {
    await fs.unlink(dropIn)
  }
  return async () => {
    if (previous === null) await fs.unlink(dropIn)
    else await fs.writeFile(dropIn, previous, { flag: 'wx', mode: 0o644 })
  }
}
