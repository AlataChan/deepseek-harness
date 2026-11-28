/**
 * Host plugin entrypoint for the constrained, lazy-prepared, session-isolated
 * `agent-browser 0.43.0` capability and `browserUse` provider.
 * @module @deepseek-ai/dsh-experimental-browser-operation
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-browser-use'
import { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/brand'
import { resolveConfig, type BrowserOperationConfig, type ResolvedBrowserOperationConfig } from './config.ts'
import { BrowserOperationRunner, type BrowserRunnerHooks } from './runner.ts'

export {
  assertNoForbiddenOverrides,
  Config,
  resolveConfig,
  scrubUrlCredentials,
  validateHttpUrl,
  validateRef,
  validateSelector,
  validateTabId,
  type BrowserOperationConfig,
  type ResolvedBrowserOperationConfig,
} from './config.ts'
export {
  INSTALLATION_RECORD_SCHEMA_VERSION,
  installPinnedRuntime,
  MACOS_SYSTEM_BROWSERS,
  platformLockKey,
  qualifiedPlatformTarget,
  readDependencyLock,
  readInstallationRecordDetailed,
  releaseInstallRoot,
  resolveAndVerifyPinnedBinary,
  resolveQualifiedBrowserExecutable,
  RUNTIME_LOCK_ID,
  RUNTIME_MANIFEST_DIGEST,
  sha256File,
  validateInstallationRecord,
  writeInstallationRecordAtomic,
  type BinaryVerificationResult,
  type BrowserExecutableResult,
  type DependencyLock,
  type InstallProgressCallback,
  type InstallationRecord,
  type PlatformLockEntry,
  type ReadInstallationRecordResult,
} from './installer.ts'
export {
  browserPresentationMeta,
  renderCloseResult,
  renderLinkUrlResult,
  renderNavigateResult,
  renderReadResult,
  renderSnapshotResult,
  renderTabsResult,
  type BrowserPresentationMeta,
  type BrowserScreenshotRef,
  type BrowserToolErrorCode,
  type BrowserToolResult,
} from './presentation.ts'
export {
  BrowserOperationRunner,
  type BrowserOperationService,
  type BrowserOperationStatus,
  type BrowserRunnerHooks,
} from './runner.ts'
export {
  BrowserOperationError,
  BrowserOperationSessionKey,
  BrowserSessionRuntime,
  buildCliEnvironment,
  confirmLiveIdentityBeforeSignal,
  hasExactArgToken,
  readProcessTable,
  terminateVerifiedIdentities,
  verifyCandidateDaemonRow,
  verifyOwnedBrowserRows,
  type OwnedBrowserState,
  type OwnedProcessIdentity,
  type OwnedProcessInspection,
  type ProcessInspector,
  type PsRow,
  type RuntimeLifecycleObserver,
} from './runtime.ts'
export { BROWSER_OPERATION_GUIDANCE, registerBrowserOperationTools } from './tools.ts'

/** Cordis plugin name for the browser-operation Host service and provider. */
export const name = 'experimental-browser-operation'

/** Host services required to register the exclusive `browserUse` provider and bind Agent lifetimes. */
export const inject = ['browserUse', 'agents'] as const

/**
 * Create a {@link BrowserOperationRunner} with optional test hooks and register it on `ctx`.
 * Exposed as a factory for Host composition and deterministic lifecycle testing.
 * @param ctx - Host Cordis context supplying `browserUse` and `agents`.
 * @param resolved - Pre-validated configuration.
 * @param hooks - Optional process inspector / lifecycle observer overrides.
 * @returns Configured runner instance (or `undefined` when disabled).
 */
export function mountBrowserOperationHost(
  ctx: Context,
  resolved: ResolvedBrowserOperationConfig,
  hooks?: BrowserRunnerHooks,
): BrowserOperationRunner | undefined {
  if (!resolved.enabled) return undefined

  let conflictReason: string | undefined
  let providerRegistered = false

  if (ctx.browserUse.providerName !== undefined) {
    conflictReason = `browserUse slot already held by "${ctx.browserUse.providerName}". Disable the conflicting browser provider in plugins/settings and reload.`
  } else {
    try {
      ctx.effect(
        () => ctx.browserUse.register(BrowserUseProviderName('browser-operation')),
        'browserOperation.provider',
      )
      providerRegistered = true
    } catch (error) {
      conflictReason = error instanceof Error ? error.message : String(error)
    }
  }

  const runner = new BrowserOperationRunner(ctx, resolved, { providerRegistered, conflictReason }, hooks)
  ctx.provide('browserOperation', runner)
  return runner
}

/**
 * Cordis plugin entrypoint for the Host `browserOperation` service and `browserUse` provider.
 * @param ctx - Host Cordis context.
 * @param rawConfig - Deployment configuration validated via {@link resolveConfig}.
 */
export function apply(ctx: Context, rawConfig: BrowserOperationConfig = {}): void {
  const resolved = resolveConfig(rawConfig)
  mountBrowserOperationHost(ctx, resolved)
}
