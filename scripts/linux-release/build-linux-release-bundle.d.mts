/** Mandatory staged ESM runtime specifiers verified inside the disposable target-arch container. */
export const IMPORT_CHECK_REQUIRED_SPECIFIERS: readonly string[]

/** Per-step Docker command timeouts (ms) and post-timeout container lifetime buffer for step 3c. */
export const IMPORT_CHECK_TIMEOUTS_MS: {
  readonly start: number
  readonly mkdir: number
  readonly cpBin: number
  readonly cpNodeModules: number
  readonly execImport: number
  readonly cleanup: number
  readonly lifetimeBuffer: number
}

/**
 * Compute the disposable container backstop sleep lifetime in whole seconds so it strictly
 * exceeds the additive duration of all post-start Docker steps plus safety headroom.
 * @param timeouts - Optional override timeout budget in ms.
 * @returns Positive integer sleep duration in seconds.
 */
export function computeImportCheckContainerLifetimeSeconds(
  timeouts?: typeof IMPORT_CHECK_TIMEOUTS_MS,
): number

/**
 * Build the ESM import verification snippet executed by the staged Linux Node binary.
 * @param requiredSpecifiers - Module specifiers that must resolve and import cleanly.
 * @returns Node `--input-type=module` source string.
 */
export function buildImportCheckScript(requiredSpecifiers?: readonly string[]): string

/**
 * Verify that the staged Linux Node binary can cleanly import all mandatory runtime ESM modules
 * inside a network-isolated disposable container matching `arch`.
 * @param options - Docker context, image, architecture, staged release directory, and optional runner overrides.
 * @returns Parsed verification output.
 */
export function verifyStagedReleaseImports(options: {
  readonly dockerContext: string
  readonly dockerImage: string
  readonly arch: 'arm64' | 'x64'
  readonly releaseDir: string
  readonly containerName?: string
  readonly timeouts?: typeof IMPORT_CHECK_TIMEOUTS_MS
  readonly runCommand?: (
    bin: string,
    args: readonly string[],
    timeout?: number,
    extraEnv?: Record<string, string>,
  ) => Promise<string>
}): Promise<{ readonly ok: true; readonly checked: readonly { readonly spec: string; readonly exports: number }[] }>
