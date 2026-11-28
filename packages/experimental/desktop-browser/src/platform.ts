/**
 * Platform gating and override resolution for `desktop-browser`.
 * Browser-operation integration activates exclusively on macOS `arm64`.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/platform
 */

/** Parsed host platform identity. */
export interface PlatformIdentity {
  readonly platform: string
  readonly arch: string
}

/**
 * Whether `platform` + `arch` is qualified for built-in browser-operation support.
 * @param platform - Node platform identifier (e.g. `process.platform`).
 * @param arch - CPU architecture identifier (e.g. `process.arch`).
 * @returns True exclusively on `darwin` + `arm64`.
 */
export function isBrowserOperationPlatform(platform: string, arch: string): boolean {
  return platform === 'darwin' && arch === 'arm64'
}

/**
 * Resolve runtime platform identity from optional validated config override (`"<platform>-<arch>"`)
 * or fall back to live `process.platform` and `process.arch`.
 * @param override - Optional `<platform>-<arch>` override string; empty selects host process identity.
 * @returns Resolved `{ platform, arch }` pair.
 * @throws {Error} When a non-empty override does not match `<platform>-<arch>`.
 */
export function resolveTargetPlatform(override: string): PlatformIdentity {
  const trimmed = override.trim()
  if (trimmed === '') {
    return { platform: process.platform, arch: process.arch }
  }
  const dash = trimmed.indexOf('-')
  if (dash <= 0 || dash === trimmed.length - 1) {
    throw new Error(`desktop-browser: platformOverride must be empty or "<platform>-<arch>", received ${JSON.stringify(override)}`)
  }
  return {
    platform: trimmed.slice(0, dash),
    arch: trimmed.slice(dash + 1),
  }
}
