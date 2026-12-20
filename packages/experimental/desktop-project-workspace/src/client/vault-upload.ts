/**
 * Client-side single-file validation, byte-preserving base64 encoding, and SHA-256
 * digest helpers for Desktop Cloud Project Asset Vault uploads.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/vault-upload
 */

/** Bounded single-file extension allowlist matching the Linux project asset vault. */
export const SUPPORTED_VAULT_ASSET_EXTENSIONS = ['.md', '.txt', '.csv', '.json', '.pdf', '.xlsx'] as const

/** Accept attribute restricting `<input type="file">` to the bounded vault allowlist. */
export const VAULT_ASSET_FILE_ACCEPT = SUPPORTED_VAULT_ASSET_EXTENSIONS.join(',')

/** Default single-file upload ceiling matching the Linux project asset vault (25 MiB). */
export const MAX_VAULT_UPLOAD_BYTES = 25 * 1024 * 1024

const CONTENT_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

/** Validation outcome for a relative vault asset path. */
export type VaultRelativePathValidation =
  | {
    readonly ok: true
    readonly relativePath: string
    readonly extension: string
    readonly contentType: string
  }
  | {
    readonly ok: false
    readonly reason: 'empty_path' | 'invalid_path' | 'unsupported_type'
    readonly extension: string
  }

/** Validation outcome for a single-file upload byte length. */
export type VaultByteLengthValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'empty_file' | 'too_large' }

/**
 * Validate a relative vault asset path and resolve its canonical MIME type.
 * @param rawPath - User-supplied relative path or selected file name.
 * @returns Normalized path and MIME type, or a typed validation failure.
 */
export function validateVaultRelativePath(rawPath: string): VaultRelativePathValidation {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty_path', extension: '' }
  }
  if (
    trimmed.includes('\0')
    || trimmed.includes('\\')
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || /^[a-zA-Z]:/.test(trimmed)
  ) {
    return { ok: false, reason: 'invalid_path', extension: '' }
  }
  const segments = trimmed.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return { ok: false, reason: 'invalid_path', extension: '' }
    }
  }
  const fileName = segments[segments.length - 1] ?? ''
  const dotIndex = fileName.lastIndexOf('.')
  const extension = dotIndex > 0 ? fileName.slice(dotIndex).toLowerCase() : ''
  const contentType = CONTENT_TYPE_BY_EXTENSION[extension]
  if (contentType === undefined) {
    return { ok: false, reason: 'unsupported_type', extension }
  }
  return {
    ok: true,
    relativePath: segments.join('/'),
    extension,
    contentType,
  }
}

/**
 * Validate that a single-file upload byte length is non-empty and within the 25 MiB ceiling.
 * @param byteLength - Exact byte count of the file or UTF-8 payload.
 * @returns Valid or typed size failure.
 */
export function validateVaultByteLength(byteLength: number): VaultByteLengthValidation {
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    return { ok: false, reason: 'empty_file' }
  }
  if (byteLength > MAX_VAULT_UPLOAD_BYTES) {
    return { ok: false, reason: 'too_large' }
  }
  return { ok: true }
}

/**
 * Encode UTF-8 text verbatim into bytes without trimming or altering line endings.
 * @param text - Multiline text or Markdown content.
 * @returns Exact UTF-8 bytes.
 */
export function encodeUtf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/**
 * Encode raw binary bytes into standard padded base64 in bounded chunks.
 * @param bytes - Raw file or UTF-8 bytes.
 * @returns Canonical base64 string.
 */
export function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

/**
 * Read a single browser `File` verbatim as raw bytes without UTF-8 transcoding.
 * @param file - Single file chosen through `<input type="file">`.
 * @returns Raw file bytes.
 */
export async function readLocalFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    const buffer = await file.arrayBuffer()
    return new Uint8Array(buffer)
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result))
      } else {
        reject(new Error('File reader did not return an ArrayBuffer'))
      }
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('Failed to read selected file'))
    }
    reader.readAsArrayBuffer(file)
  })
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

/**
 * Pure-TypeScript FIPS 180-4 SHA-256 fallback for contexts where `crypto.subtle` is unavailable.
 * @param bytes - Input bytes to hash.
 * @returns Lowercase 64-character hexadecimal SHA-256 digest.
 */
export function computeSha256HexFallback(bytes: Uint8Array): string {
  const len = bytes.byteLength
  const paddedLen = Math.ceil((len + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[len] = 0x80
  const view = new DataView(padded.buffer)
  const bitLenHi = Math.floor(len / 0x20000000)
  const bitLenLo = (len << 3) >>> 0
  view.setUint32(paddedLen - 8, bitLenHi, false)
  view.setUint32(paddedLen - 4, bitLenLo, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0
      const w2 = w[i - 2] ?? 0
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3)
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10)
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => word.toString(16).padStart(8, '0'))
    .join('')
}

/**
 * Compute the lowercase 64-character hexadecimal SHA-256 digest of raw bytes,
 * preferring WebCrypto `crypto.subtle.digest` with a deterministic pure-TS fallback.
 * @param bytes - Exact bytes to digest.
 * @returns Lowercase 64-character SHA-256 hex digest.
 */
export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  let digest: ArrayBuffer | null = null
  try {
    digest = await globalThis.crypto.subtle.digest('SHA-256', copy)
  } catch (_subtleError) {
    // Non-secure origins or restricted WebViews may lack or reject crypto.subtle; use pure-TS fallback below.
  }
  if (digest !== null) {
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  return computeSha256HexFallback(bytes)
}

/**
 * Format a byte count into a compact human-readable size label.
 * @param byteLength - Exact byte count.
 * @returns Compact size string (`B`, `KiB`, or `MiB`).
 */
export function formatByteSize(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`
  if (byteLength < 1024 * 1024) return `${(byteLength / 1024).toFixed(1)} KiB`
  return `${(byteLength / (1024 * 1024)).toFixed(2)} MiB`
}
