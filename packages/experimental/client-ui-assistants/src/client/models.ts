/** Served model options and the provider:model encoding shared by assistant pickers. */

/** One served model the assistant pickers may select. */
export interface AssistantModelOption {
  readonly id: string
  readonly name: string
  readonly provider: string
}

/** Freshness options for loading the served model catalog. */
export interface LoadModelsOptions {
  /**
   * Bypass background in-flight coalescing so a model control opened after
   * settings changes always reads the current served catalog.
   */
  readonly fresh?: boolean | undefined
}

/** Readiness state of the served model catalog feeding assistant pickers. */
export type ModelCatalogStatus = 'ready' | 'loading' | 'error'

/** One provider/model route picked from the served catalog. */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/** Sentinel `<select>` option value indicating a teammate follows the coordinator's current route. */
export const FOLLOW_COORDINATOR_VALUE = '__follow_coordinator__'

/**
 * Encode one model route as a `<select>` value.
 * @param selection - route stored on a profile, conversation, or seat.
 * @returns `provider:model`, or the empty string when absent.
 */
export function modelRouteValue(selection: ModelRoute | undefined): string {
  if (selection === undefined) return ''
  return `${selection.provider}:${selection.model}`
}

/**
 * Encode a team seat's route mode and override into a `<select>` value.
 * @param seat - seat record containing optional routeMode and modelOverride.
 * @returns `__follow_coordinator__`, `provider:model`, or `''`.
 */
export function seatRouteValue(seat: {
  readonly routeMode?: 'fixed' | 'follow_coordinator' | 'profile' | undefined
  readonly modelOverride?: ModelRoute | undefined
}): string {
  if (seat.routeMode === 'follow_coordinator') return FOLLOW_COORDINATOR_VALUE
  return modelRouteValue(seat.modelOverride)
}

/**
 * Decode one `<select>` value into a model route.
 * @param value - `provider:model`, or the empty string for no selection.
 * @returns the route, or undefined for an empty value.
 */
export function parseModelRoute(value: string): ModelRoute | undefined {
  if (value === '') return undefined
  const cut = value.indexOf(':')
  if (cut <= 0 || cut === value.length - 1) return undefined
  const provider = value.slice(0, cut)
  const model = value.slice(cut + 1)
  return { provider, model }
}
