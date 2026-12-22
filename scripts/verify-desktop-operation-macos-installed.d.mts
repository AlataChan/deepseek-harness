import type { EventEmitter } from 'node:events'
import type { PassThrough } from 'node:stream'
import type { PreparedCodesignSpawnLike } from './verify-desktop-operation-prepared-cua.mjs'

export const NONINTERACTIVE_ASSIST_CASE_IDS: readonly string[]
export const INTERACTIVE_ASSIST_CASE_IDS: readonly string[]

export function resolveAssistVerificationSigningConfig(env?: NodeJS.ProcessEnv): {
  readonly buildMode: 'internal' | 'public'
  readonly signingMode: 'internal-adhoc' | 'public-developer-id'
  readonly teamId: string | undefined
}

export interface InstalledDesktopOperationTestHooks {
  readonly platform?: string
  readonly arch?: string
  readonly cleanupTimeoutMs?: number
  readonly scratchParent?: string
  readonly repoNativeDir?: string
  readonly runCodesignSpawn?: PreparedCodesignSpawnLike
  readonly validateTarget?: (appTarget: string) => {
    readonly resources: string
    readonly node: string
    readonly companion: string
    readonly pluginRoot: string
  }
  readonly installPlugin?: (bundle: unknown, pluginSrc: string, profileDir: string) => void
  readonly createRunner?: (bundle: unknown, home: string, workspace: string) => {
    readonly seedProfile: () => void
    readonly start: (opts: { readonly offline?: boolean; readonly timeout?: number }) => Promise<void>
    readonly call: (method: string, params: Record<string, unknown>) => Promise<{
      readonly presets: readonly { readonly id?: string; readonly description?: string }[]
    }>
    readonly stop: () => Promise<void>
  }
  readonly launchFixtures?: (scratch: string, cleanupProcs: unknown[]) => Promise<{
    readonly controlsApp: { readonly pid: number }
    readonly controlsStateFile: string
    readonly focusPidBefore: number
  }>
  readonly spawnSupervisor?: (input: {
    readonly node: string
    readonly args: readonly string[]
    readonly env: Record<string, string>
    readonly offline: boolean
  }) => EventEmitter & { readonly stdin: PassThrough; readonly stdout: PassThrough; readonly kill: (sig?: string) => boolean }
  readonly checkDriverCount?: (binPath: string) => readonly string[]
  readonly runContentionCheck?: (input: {
    readonly node: string
    readonly args: readonly string[]
    readonly env: Record<string, string>
    readonly offline: boolean
  }) => { readonly status: number | null; readonly stdout: string; readonly stderr: string }
  readonly runLeaseReleaseCheck?: (input: {
    readonly node: string
    readonly args: readonly string[]
    readonly lockFile: string
    readonly offline: boolean
  }) => Promise<number | null>
}

export interface InstalledDesktopOperationSummary {
  readonly ok: true
  readonly toolCount: number
  readonly permissions: { readonly accessibility: boolean; readonly screen_recording: boolean }
  readonly rosterDescription: string
  readonly priorSkillRemoved: boolean
  readonly userEditedSkillPreserved: boolean
  readonly contentionExitCode: number | null
  readonly leaseReleasedOnClose: boolean
  readonly offline?: true
  readonly backend?: 'cua-driver'
  readonly assetDirectory?: string
  readonly resolvedBinaryPath?: string
  readonly codesignTeamId?: string
  readonly binarySha256?: string
}

export function verifyInstalledMacosDesktopOperation(
  appTarget: string,
  options?: {
    readonly cuaAssetDir?: string
    readonly appDataDir?: string
    readonly offline?: boolean
    readonly testHooks?: InstalledDesktopOperationTestHooks
  },
): Promise<InstalledDesktopOperationSummary>

export function verifyInstalledMacosDesktopAssist(
  appTarget: string,
  options?: {
    readonly smokeOnly?: boolean
    readonly operatorQualification?: boolean
    readonly scenarioId?: string
    readonly fixtureSigningTeam?: string
    readonly interactiveFixture?: boolean
    readonly fixtureApp?: string
  },
): Promise<Record<string, unknown>>
