/** Typed face of `scripts/desktop-plugin-adapters/open-artifact.mjs`. */

export const OPEN_ARTIFACT_CLIENT_SHA256: string

export const OPEN_ARTIFACT_PATCHED_CLIENT_SHA256: string

export function patchOpenArtifactClientSource(
  source: string,
  options?: { expectedSha256?: string },
): string

export function adaptOpenArtifact(directory: string): {
  clientPath: string
  sourceSha256: string
  patchedSha256: string
}

export function verifyAdaptedOpenArtifact(directory: string): {
  clientPath: string
  patchedSha256: string
}
