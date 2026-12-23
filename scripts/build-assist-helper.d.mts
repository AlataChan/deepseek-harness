export interface ReadinessManifestMetadata {
  readonly sealedDiagnosticProfile: 'p0-two-window-fixture-v1'
  readonly sealedPolicy: {
    readonly guideEnabled: true
    readonly editEnabled: true
    readonly imageAssistEnabled: false
    readonly editAllowlist: ReadonlyArray<{
      readonly bundleId: string
      readonly signingTeam: string
      readonly minVersion: string
      readonly maxVersion: string
      readonly controlRole: 'AXTextField'
      readonly controlIdentifier: string
    }>
    readonly approvedRoutes: ReadonlyArray<{
      readonly providerId: 'deepseek-official'
      readonly modelId: 'deepseek-flash'
      readonly endpointUrl: string
      readonly adapterId: 'llm-deepseek'
      readonly credentialRef: 'DEEPSEEK_API_KEY'
      readonly allowLoopbackHttp: false
    }>
  }
}

export interface PilotManifestMetadata {
  readonly sealedPilotProfile: 'p2-internal-pilot-v1'
  readonly sealedPolicy: {
    readonly guideEnabled: true
    readonly editEnabled: true
    readonly imageAssistEnabled: false
    readonly voiceInputEnabled: true
    readonly globalPttHotkeyEnabled: true
    readonly spokenFeedbackEnabled: true
    readonly multiTurnEnabled: true
    readonly uiActionsEnabled: true
    readonly uiActionAllowlist: ReadonlyArray<{
      readonly bundleId: string
      readonly signingTeam: string
      readonly minVersion: string
      readonly maxVersion: string
      readonly action: 'press' | 'toggle' | 'select'
      readonly controlRole: string
      readonly expectedEffect?: string
      readonly expectedTargetIdentifier?: string
      readonly match: {
        readonly controlIdentifier?: string
        readonly exactStaticLabels?: readonly string[]
      }
    }>
    readonly editAllowlist: ReadonlyArray<{
      readonly bundleId: string
      readonly signingTeam: string
      readonly minVersion: string
      readonly maxVersion: string
      readonly controlRole: 'AXTextField' | 'AXTextArea'
      readonly controlIdentifier?: string
    }>
    readonly approvedRoutes: ReadonlyArray<{
      readonly providerId: 'deepseek-official'
      readonly modelId: 'deepseek-flash'
      readonly endpointUrl: string
      readonly adapterId: 'llm-deepseek'
      readonly credentialRef: 'DEEPSEEK_API_KEY'
      readonly allowLoopbackHttp: false
    }>
  }
}

export function validateSealedI18n(nativeAssistDir?: string): { readonly keyCount: number }

export function createReadinessManifestMetadata(fixtureSigningTeam?: string): ReadinessManifestMetadata

export function createPilotManifestMetadata(fixtureSigningTeam?: string): PilotManifestMetadata

export function buildAssistHelper(
  outDir: string,
  extraManifestFiles?: ReadonlyArray<{ readonly relPath: string; readonly absPath: string }>,
  resourcesOutDir?: string,
  options?: {
    readonly allowTestHarness?: boolean
    readonly readinessDiagnosticSealedPolicy?: boolean
    readonly pilotSealedPolicy?: boolean
    readonly fixtureSigningTeam?: string
  },
): {
  readonly helperPath: string
  readonly diagnosticPath: string
  readonly manifestPath: string
  readonly localesDir: string
  readonly fixtureAppPath?: string
  readonly i18nKeyCount: number
  readonly allowTestHarness: boolean
  readonly readinessDiagnosticSealedPolicy: boolean
  readonly pilotSealedPolicy: boolean
  readonly unsignedHelperSha256: string
  readonly unsignedDiagnosticSha256: string
}
