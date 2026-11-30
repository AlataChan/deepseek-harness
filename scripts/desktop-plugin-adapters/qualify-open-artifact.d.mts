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
}
