export const QUALIFICATION_FIXTURE_BUNDLE_ID: 'dev.octopus.assist.two-window-fixture'
export const QUALIFICATION_FIXTURE_APP_NAME: 'OctopusTwoWindowFixture'
export const QUALIFICATION_FIXTURE_VERSION: '1.0'
export const QUALIFICATION_FIXTURE_DOCUMENTS: readonly string[]
export const QUALIFICATION_SCENARIO_IDS: readonly string[]

export interface ParsedAssistVerifyCliArgs {
  readonly mode: 'cua' | 'assist-smoke' | 'assist-only' | 'assist-qualify'
  readonly appTarget: string
  readonly scenarioId?: string
  readonly fixtureSigningTeam: string
}

export interface ProbedDisplayInfo {
  readonly displayId: string
  readonly width: number
  readonly height: number
}

export interface InstalledBuildIdentity {
  readonly appVersion: string
  readonly signingMode: 'internal-adhoc' | 'public-developer-id'
  readonly teamId?: string
  readonly helperCdHash: string
  readonly allowTestHarness: boolean
  readonly manifestVerified: boolean
  readonly readinessProfilePresent: boolean
}

export interface InteractiveAssistCaseResult {
  readonly id: string
  readonly required: true
  readonly status: 'passed' | 'failed' | 'skipped'
  readonly detail: string
}

export interface SyncProcessResultLike {
  readonly status: number | null
  readonly stdout?: string
  readonly stderr?: string
}

export interface OwnedFixtureChildLike {
  readonly pid?: number | undefined
  readonly stdout: NodeJS.EventEmitter | null
  readonly stderr: NodeJS.EventEmitter | null
  readonly exitCode: number | null
  readonly signalCode: string | null
  once(event: 'error', listener: (err: Error) => void): unknown
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  kill(signal?: string): boolean
}

export interface OwnedFixtureStateSnapshot {
  readonly pid: number
  readonly secureReadCounter: number
  readonly deptValue: string
  readonly contactValue: string
  readonly documents: readonly string[]
}

export interface OwnedFixtureHandle {
  readonly pid: number
  readonly eventLogPath: string
  readonly stateFilePath: string
  readonly probe: {
    readonly pid: number
    readonly startTime: string
    readonly executablePath: string
    readonly arch: string
    readonly bundleId: string
    readonly signingTeam: string
    readonly version: string
    readonly codeSignValid: boolean
    readonly documents: readonly string[]
  }
  readEventLog(): Promise<string>
  readState(): Promise<OwnedFixtureStateSnapshot | undefined>
  terminateAndJoin(graceMs?: number): Promise<void>
}

export function parseAssistVerifyCliArgs(argv: readonly string[]): ParsedAssistVerifyCliArgs

export function parseDisplayTopologyJson(rawJson: string): ProbedDisplayInfo[]

export function probeMacosDisplayTopology(
  runSync?: (cmd: string, args: readonly string[], opts: Record<string, unknown>) => SyncProcessResultLike,
): ProbedDisplayInfo[]

export function inspectInstalledBuildIdentity(input: {
  readonly appPath: string
  readonly helperBin: string
  readonly manifestPath: string
  readonly signingMode: 'internal-adhoc' | 'public-developer-id'
  readonly teamId?: string
  readonly runSync?: (cmd: string, args: readonly string[], opts: Record<string, unknown>) => SyncProcessResultLike
  readonly readText?: (path: string) => string
}): InstalledBuildIdentity

export function launchOwnedDisposableTwoWindowFixture(options?: {
  readonly delayedAxMs?: number
  readonly fixtureAppPath?: string
  readonly spawnSyncFn?: (cmd: string, args: readonly string[], opts: Record<string, unknown>) => SyncProcessResultLike
  readonly spawnFn?: (exe: string, args: readonly string[], opts: Record<string, unknown>) => OwnedFixtureChildLike
}): Promise<OwnedFixtureHandle>

export function evaluateInteractiveAssistScenarios(context: {
  readonly app: string
  readonly helperBin: string
  readonly manifestPath: string
  readonly harnessNm: string
  readonly signingMode: 'internal-adhoc' | 'public-developer-id'
  readonly teamId?: string
  readonly probe: {
    readonly ok?: boolean
    readonly permissions?: {
      readonly accessibility?: boolean
      readonly inputMonitoring?: boolean
      readonly screenRecording?: boolean
    }
  }
  readonly operatorQualification?: boolean
  readonly scenarioId?: string
  readonly fixtureSigningTeam?: string
  readonly isInteractiveTty?: boolean
  readonly inspectBuild?: (input: Parameters<typeof inspectInstalledBuildIdentity>[0]) => InstalledBuildIdentity
  readonly probeDisplays?: () => ProbedDisplayInfo[]
  readonly runController?: (input: {
    readonly scenarioIds: readonly string[]
    readonly buildIdentity: InstalledBuildIdentity
    readonly permissions: {
      readonly accessibility: boolean
      readonly inputMonitoring: boolean
      readonly screenRecording: boolean
    }
    readonly displays: ProbedDisplayInfo[]
    readonly fixtureSigningTeam: string
  }) => Promise<InteractiveAssistCaseResult[]>
}): Promise<InteractiveAssistCaseResult[]>
