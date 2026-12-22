/** Type declarations for `scripts/verify-assist-installed-resolution.mjs`. */

export const DESKTOP_OPERATION_PACKAGE: string
export const REQUIRED_SQLITE_PACKAGE: string
export const REQUIRED_CLI_PRODUCTION_DEPS: readonly string[]
export const REQUIRED_ASSIST_MANIFEST_KEYS: readonly string[]

export function toPackageName(specifier: string): string

export function parseStaticRuntimeImports(source: string): {
  readonly relativeSpecifiers: string[]
  readonly bareSpecifiers: string[]
}

export function collectStaticBarePackages(entryPath: string): string[]

export interface AssistManifestDeclarationSummary {
  readonly workerImports: string[]
  readonly supervisorImports: string[]
  readonly cliProductionDepsCount: number
  readonly checkedRequiredCliDeps: string[]
}

export function verifyAssistManifestDeclarations(options: {
  readonly cliManifestPath: string
  readonly desktopOperationManifestPath: string
  readonly workerEntryPath: string
  readonly supervisorEntryPath: string
  readonly requiredCliDeps?: readonly string[]
}): AssistManifestDeclarationSummary

export function verifyRepoSourceManifestDeclarations(repoRoot: string): AssistManifestDeclarationSummary

export interface BundledHelperVerificationSummary {
  readonly helperCount: number
  readonly helperDigestMatches: number
  readonly helperSha256: string
  readonly diagnosticCount: number
}

export function verifySingleBundledHelper(appPath: string): BundledHelperVerificationSummary

export function verifyAssistManifestDigests(resourcesDir: string): {
  readonly verifiedFiles: number
}

export function stripImAndDevDepsFromCliManifest(cliManifest: Record<string, unknown>): {
  readonly sanitized: Record<string, unknown>
  readonly removedRoots: string[]
}

export interface AssistInstalledResolutionSummary {
  readonly helper: BundledHelperVerificationSummary | null
  readonly manifestDigests: { readonly verifiedFiles: number }
  readonly manifestDeclarations: AssistManifestDeclarationSummary
  readonly originalProbe: {
    readonly directDepsCount: number
    readonly peerDepsCount: number
    readonly workerDirectImports: string[]
    readonly supervisorDirectImports: string[]
    readonly sealedFilesCount: number
  }
  readonly freshCollection: {
    readonly removedRoots: string[]
    readonly collectedPackagesCount: number
    readonly unresolvedCount: number
    readonly additionalUnresolvedCount: number
    readonly sealedFilesCount: number
    readonly edgesMatchOriginal: boolean
  }
  readonly negativeControl: {
    readonly cjsSiblingResolved: boolean
    readonly rawEsmExitCode: number
    readonly hookedMissingCode: string
    readonly failingSpecifier: string
    readonly failingOwnerVerified: boolean
    readonly restoredExitCode: number
  }
}

export function verifyAssistInstalledResolution(options: {
  readonly appPath: string
  readonly nodeBin?: string
  readonly collectorPath?: string
  readonly cliManifestPath?: string
  readonly preloadGuardPath?: string
  readonly skipHelperCheck?: boolean
  readonly onBeforeCleanup?: (scratchRoot: string) => void
}): AssistInstalledResolutionSummary
