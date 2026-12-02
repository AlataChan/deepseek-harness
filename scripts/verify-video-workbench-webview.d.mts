/** One recorded browser `securitypolicyviolation` payload. */
export interface CspViolationRecord {
  readonly effectiveDirective?: string
  readonly violatedDirective?: string
  readonly blockedURI?: string
}

/** Resolved CSP header value and its source binary or config path. */
export interface ResolvedDesktopCsp {
  readonly csp: string
  readonly source: string
}

/** Partitioned CSP violations separating `media-src` from other directives. */
export interface PartitionedCspViolations {
  readonly mediaViolations: readonly CspViolationRecord[]
  readonly otherViolations: readonly CspViolationRecord[]
}

/**
 * Resolve the exact CSP enforced by the target `.app`'s compiled binary when
 * present, falling back to `apps/desktop/src-tauri/tauri.conf.json`.
 * @param targetArg - Target `.app` bundle or resources directory path.
 * @param repoRoot - Repository root containing `apps/desktop/src-tauri/tauri.conf.json`.
 * @returns The resolved CSP string and its source path.
 */
export function resolveTargetDesktopCsp(targetArg?: string, repoRoot?: string): ResolvedDesktopCsp

/**
 * Separate `media-src` CSP violations from all other directives without
 * suppressing non-media entries.
 * @param violations - Collected `securitypolicyviolation` entries.
 * @returns Media-directive violations and preserved non-media violations.
 */
export function partitionMediaCspViolations(
  violations: readonly CspViolationRecord[],
): PartitionedCspViolations
