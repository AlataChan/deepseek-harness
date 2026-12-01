/** Typed face of `scripts/desktop-plugin-adapters/qualify-open-artifact.mjs`. */

export function resolveExplicitTarballPath(
  argv: string[],
  env?: NodeJS.ProcessEnv,
): string

export function qualifyOpenArtifactTarball(tarballPath: string): {
  tarballPath: string
  patchedSha256: string
  panelId: string
  zhPanel: string
  zhTitle: string
  enPanel: string
  enTitle: string
  transactionalPreserved: boolean
  nativeCarrierPristineRejected: boolean
  nativeCarrierAdaptedActive: boolean
}

export function applyClientUnderNativeCarrier(source: string): {
  error?: string
  eventSourceConstructions: number
  panelRegistered: boolean
  updateTimersScheduled: number
  updateSlotsRegistered: number
}
