/**
 * Supported host tuples for desktop-operation backends.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/platform
 */

/** Supervised out-of-process MCP backend identity. */
export type DesktopOperationBackend = 'agent-desktop' | 'cua-driver'

/* v8 ignore start -- closed-union exhaustiveness guard */
/**
 * Exhaustiveness check for closed `DesktopOperationBackend` unions.
 * @param value - Unreachable discriminant value.
 * @returns Never returns.
 * @throws {Error} Always throws with the unexpected value.
 */
export function assertNeverBackend(value: never): never {
  throw new Error(`desktop-operation: unexpected backend ${String(value)}`)
}
/* v8 ignore stop */

/**
 * Whether this process tuple can spawn the selected desktop-operation backend.
 * `agent-desktop` supports `darwin-arm64` only. `cua-driver` supports `darwin-arm64` and `win32-x64`.
 * @param platform - `process.platform` or a test tuple.
 * @param arch - `process.arch` or a test tuple.
 * @param backend - Configured backend; defaults to `'agent-desktop'` so release defaults remain macOS Apple Silicon only.
 * @returns True when the selected backend is qualified on `platform` and `arch`.
 */
export function isDesktopOperationPlatform(
  platform: string,
  arch: string,
  backend: DesktopOperationBackend = 'agent-desktop',
): boolean {
  switch (backend) {
    case 'agent-desktop':
      return platform === 'darwin' && arch === 'arm64'
    case 'cua-driver':
      return (platform === 'darwin' && arch === 'arm64') || (platform === 'win32' && arch === 'x64')
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNeverBackend(backend)
  }
}
