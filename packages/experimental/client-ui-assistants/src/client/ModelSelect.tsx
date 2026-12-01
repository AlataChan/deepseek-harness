import type { ReactElement } from 'react'
import type { AssistantModelOption, ModelCatalogStatus } from './models.ts'
import { FOLLOW_COORDINATOR_VALUE, parseModelRoute } from './models.ts'
import type { AssistantLocaleKey } from './locales.ts'

/** Props of the catalog-backed model select shared by the assistant pickers. */
export interface ModelSelectProps {
  options: readonly AssistantModelOption[]
  value: string
  onChange: (value: string) => void
  t: (key: AssistantLocaleKey) => string
  className?: string | undefined
  /** Empty-selection label; the empty option is offered only while the value is empty unless `keepUnset`. */
  unsetLabel?: string | undefined
  /** Optional `follow_coordinator` option rendered alongside concrete model options. */
  followCoordinatorLabel?: string | undefined
  /** Keep the empty option available while a catalog route is selected. */
  keepUnset?: boolean | undefined
  testId?: string | undefined
  /** Catalog freshness state; non-ready states disable selection until the current fetch settles. */
  catalogStatus?: ModelCatalogStatus | undefined
}

/**
 * Select one `provider:model` route from the served catalog, or `follow_coordinator`.
 * A route the catalog no longer lists stays visible and is explicitly marked unavailable
 * instead of silently rendering an unmatched value.
 * @param props - catalog options, current route value, and change handler.
 * @returns the rendered select control.
 */
export function ModelSelect({
  options,
  value,
  onChange,
  t,
  className,
  unsetLabel,
  followCoordinatorLabel,
  keepUnset = false,
  testId,
  catalogStatus = 'ready',
}: ModelSelectProps): ReactElement {
  const disabled = catalogStatus !== 'ready'
  const isFollow = value === FOLLOW_COORDINATOR_VALUE
  const currentRoute = isFollow ? undefined : parseModelRoute(value)
  const currentMissing = value !== ''
    && !isFollow
    && !options.some(option => `${option.provider}:${option.id}` === value)
  const markUnavailable = catalogStatus === 'ready' || (catalogStatus === 'loading' && options.length > 0)

  return (
    <select
      className={className}
      data-testid={testId}
      disabled={disabled}
      aria-busy={catalogStatus === 'loading' || undefined}
      value={value}
      onChange={(event) => { onChange(event.target.value) }}
    >
      {unsetLabel !== undefined && (keepUnset || value === '') && (
        <option value="">{unsetLabel}</option>
      )}
      {followCoordinatorLabel !== undefined && (
        <option value={FOLLOW_COORDINATOR_VALUE}>{followCoordinatorLabel}</option>
      )}
      {options.map(option => (
        <option key={`${option.provider}:${option.id}`} value={`${option.provider}:${option.id}`}>
          {option.provider} / {option.name}
        </option>
      ))}
      {currentMissing && (
        <option value={value}>
          {currentRoute
            ? (markUnavailable
              ? `${currentRoute.provider} / ${currentRoute.model} ${t('modelUnavailable')}`
              : `${currentRoute.provider} / ${currentRoute.model}`)
            : (markUnavailable ? `${value} ${t('modelUnavailable')}` : value)}
        </option>
      )}
    </select>
  )
}
