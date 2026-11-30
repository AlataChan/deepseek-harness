export declare const DEFAULT_EXTRA_DESKTOP_PACKAGES: readonly string[]

export interface DeclaredPackageOutputs {
  readonly hostOutputs: string[]
  readonly clientOutputs: string[]
}

export interface CheckWorkspaceFreshnessOptions {
  readonly repoRoot?: string
  readonly packages?: readonly string[]
}

export interface CheckWorkspaceFreshnessResult {
  readonly ok: boolean
  readonly checkedPackages: number
  readonly checkedOutputs: number
  readonly failures: string[]
}

export declare function collectDeclaredOutputs(manifest: Record<string, unknown>): DeclaredPackageOutputs

export declare function resolveDesktopWorkspacePackages(repoRoot?: string, pinRelPath?: string): string[]

export declare function checkWorkspaceFreshness(options?: CheckWorkspaceFreshnessOptions): CheckWorkspaceFreshnessResult
