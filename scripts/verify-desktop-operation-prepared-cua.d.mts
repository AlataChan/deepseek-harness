export type PreparedCodesignSpawnLike = (
  command: string,
  args: readonly string[],
  options: { readonly encoding: 'utf8' },
) => {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error
}

export const CUA_UPSTREAM_TEAM_ID: 'YCK386LBJ7'
export const CUA_UPSTREAM_IDENTIFIER: 'cua-driver'
export const CUA_UPSTREAM_AUTHORITY: string
export const PREPARED_OFFLINE_POLICY: string

export interface PreparedCuaCliArgs {
  readonly cuaAssetDir: string
  readonly appDataDir: string
  readonly offline: true
  readonly appTarget: string
}

export interface RevalidatedPreparedCuaRoot {
  readonly assetDirectory: string
  readonly binaryPath: string
  readonly binaryBytes: number
  readonly binarySha256: string
  readonly codesign: {
    readonly identifier: string
    readonly teamId: string
    readonly authority: string
    readonly cdHash: string
    readonly architectures: readonly string[]
  }
}

export interface ResolvedPreparedCuaOptions {
  readonly appDataDir: string
  readonly assetDirectory: string
  readonly binaryPath: string
  readonly revalidated: RevalidatedPreparedCuaRoot
}

export function readMachOArchitecturesMjs(filePath: string): string[]

export function parsePreparedCuaCliArgs(argv: readonly string[]): PreparedCuaCliArgs | null

export function assertPreparedCuaHostSupported(platform?: string, arch?: string): void

export function trackOwnedHandle(handle: unknown): void

export function terminateOwnedHandlesBounded(handles: readonly unknown[], timeoutMs?: number): Promise<void>

export function revalidatePreparedCuaAssetRoot(
  cuaAssetDir: string,
  options?: {
    readonly repoNativeDir?: string
    readonly platform?: string
    readonly arch?: string
    readonly runSpawn?: PreparedCodesignSpawnLike
  },
): RevalidatedPreparedCuaRoot

export function resolvePreparedCuaOptions(
  appTarget: string,
  pluginDir: string,
  options?: {
    readonly cuaAssetDir?: string
    readonly appDataDir?: string
    readonly offline?: boolean
    readonly testHooks?: {
      readonly repoNativeDir?: string
      readonly platform?: string
      readonly arch?: string
      readonly runCodesignSpawn?: PreparedCodesignSpawnLike
    }
  },
): ResolvedPreparedCuaOptions | null
