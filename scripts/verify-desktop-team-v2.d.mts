export declare const MIN_TEAM_ROOM_WEBP_INLINES: number

export declare const TEAM_CLIENT_MARKERS: readonly string[]

export interface TeamHostCheck {
  readonly packageName: string
  readonly relFile: string
  readonly markers: readonly string[]
}

export declare const TEAM_HOST_CHECKS: readonly TeamHostCheck[]

export interface VerifyDesktopTeamV2Options {
  readonly windows?: boolean
}

export interface VerifyDesktopTeamV2Result {
  readonly ok: boolean
  readonly webpCount: number
  readonly failures: string[]
}

export declare function verifyDesktopTeamV2Bundle(
  appPath: string,
  options?: VerifyDesktopTeamV2Options,
): VerifyDesktopTeamV2Result
