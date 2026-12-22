/** Type declarations for `scripts/verify-desktop-cua-hygiene.mjs`. */
export const MAX_CUA_INSTALLER_DELTA_BYTES: number

export function scanDesktopCuaHygiene(
  resourcesDir: string,
  options?: {
    requireCua?: boolean
    cuaMode?: 'bundled' | 'download-prep' | 'excluded-baseline'
    platform?: 'darwin' | 'win32'
  },
): {
  violations: string[]
  scannedFiles: number
  scannedManifests: number
}

export function verifyInstallerSizeDelta(
  installerPath: string,
  baselineBytes: number,
  maxDeltaBytes?: number,
): {
  installerBytes: number
  baselineBytes: number
  deltaBytes: number
  ok: boolean
}
