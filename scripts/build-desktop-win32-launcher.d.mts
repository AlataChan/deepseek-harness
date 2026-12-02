/** Type declarations for `scripts/build-desktop-win32-launcher.mjs`. */
export function parseLauncherBuildArgs(argv: readonly string[]): {
  checkOnly: boolean
  output: string
}

export function buildDesktopWin32Launcher(options?: {
  checkOnly?: boolean
  output?: string
  platform?: NodeJS.Platform
}): {
  output: string
  bytes: number
}
