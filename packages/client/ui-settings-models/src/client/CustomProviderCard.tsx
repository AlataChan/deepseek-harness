/**
 * The card that declares a provider pi-ai does not ship — an OpenAI-compatible
 * gateway, a self-hosted server, Volcengine Ark, or a provider newer than the
 * installed catalog.
 *
 * This is a create, not an edit, which is why it is its own form rather than
 * the provider editor with extra fields: the route id is being *chosen* here,
 * and the settings address does not exist until it is. It renders as the
 * custom-API panel of the section's add card; the card's mode switch names it
 * when both modes are offered, and with the custom mode alone the card shows
 * this form directly. One `settings.mutate` sets the whole profile at
 * `providers.<route>`; the key travels separately through `credentials/set`
 * under the reference the profile records, exactly as an existing provider's
 * key does.
 *
 * When `guided` is enabled (desktop 4B layout), the same fields and writes are
 * organized into three guided steps with a Volcengine Ark OpenAI Chat
 * Completions preset (China Beijing default endpoint, editable custom URL,
 * BytePlus ModelArk AP overseas endpoint, scoped API key without Project ID,
 * and quiet Seedance scope note).
 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { apiKeyFailure } from './apiKey.ts'
import { ApiKeyInput } from './ApiKeyInput.tsx'
import { EditorFooter } from './EditorFooter.tsx'
import { validateDeepSeekModels } from './DeepSeekModelsEditor.tsx'
import { ModelListEditor } from './ModelListEditor.tsx'
import type { ModelDraft } from './ModelListEditor.tsx'
import { validateReasoningEfforts } from './ModelReasoningEfforts.tsx'
import { deriveKeyRef } from './store.ts'
import { protocolLabel } from './protocol-label.ts'
import type { ModelsOperations } from './operations.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/** The settings namespace a hand-declared provider is written into. */
const NS = 'llm-pi-ai'

/** Official Volcengine Ark China Mainland (Beijing) OpenAI-compatible endpoint. */
export const ARK_BEIJING_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'

/** Official BytePlus ModelArk Asia-Pacific endpoint (separate overseas key). */
export const ARK_BYTEPLUS_AP_BASE_URL = 'https://ark.ap-southeast.bytepluses.com/api/v3'

/** Default route stem for a Volcengine Ark custom provider. */
const ARK_ROUTE_STEM = 'volcengine-ark'

/** Required protocol for the Volcengine Ark preset. */
const OPENAI_COMPLETIONS = 'openai-completions'

type GuidedPreset = 'ark' | 'custom'
type ArkRegion = 'beijing' | 'custom' | 'byteplus'

/**
 * A route id usable as a settings key AND as the stem of a credential name.
 * The leading letter is the second half of that: `deriveKeyRef` uppercases the
 * id and replaces every non-alphanumeric run with `_`, and a credential
 * reference is a POSIX shell identifier, which cannot start with a digit.
 */
const ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Derive an unused route id from `stem` against existing routes.
 * @param stem - base lowercase slug matching {@link ROUTE_PATTERN}.
 * @param taken - already-configured route ids.
 * @returns an unused route id.
 */
export function uniqueRouteId(stem: string, taken: readonly string[]): string {
  if (!taken.includes(stem)) return stem
  let suffix = 2
  while (taken.includes(`${stem}-${String(suffix)}`)) suffix += 1
  return `${stem}-${String(suffix)}`
}

/** Quick-jump target for a dormant built-in catalog provider. */
export interface CatalogQuickPick {
  readonly provider: string
  readonly displayName: string
}

/** Props of {@link CustomProviderCard}. */
export interface CustomProviderCardProps {
  /** Route ids already declared, so the card refuses to shadow one. */
  taken: readonly string[]
  /** Wire protocols the adapter can serve, in the order it reports them. */
  protocols: readonly string[]
  /** Reasoning levels the adapter's schema accepts, in escalation order; empty shows no reasoning control. */
  reasoningLevels: readonly string[]
  /**
   * Revision of the `llm-pi-ai` user section this card opened at, sent with
   * the create so a route another tab declared meanwhile is a refusal rather
   * than a silent overwrite of its whole profile.
   */
  revision: number
  /** The Host operations this card writes and interrogates through. */
  operations: ModelsOperations
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Disable writes (read-only settings provider). */
  readOnly: boolean
  /** Close the card; `changed` reports whether a provider was created. */
  onClose: (changed: boolean) => void
  /**
   * Called once per change with whether the create or the list's endpoint
   * interrogation is in flight, so the owner can hold its surface still.
   */
  onBusyChange?: (busy: boolean) => void
  /** Use the 4B 3-step guided layout with Volcengine Ark preset support. */
  guided?: boolean
  /** Optional dormant built-in providers surfaced as quick-jump buttons in Step 1. */
  catalogQuickPicks?: readonly CatalogQuickPick[]
  /** Jump into the catalog tab with a specific dormant provider selected. */
  onPickCatalog?: (provider: string) => void
}

/**
 * Render the custom-provider creation card.
 * @param props - existing routes, protocol choices, wire faces, and copy.
 * @returns the creation card.
 */
export function CustomProviderCard(props: CustomProviderCardProps): ReactNode {
  const {
    taken,
    protocols,
    reasoningLevels,
    operations,
    t,
    onBusyChange,
    guided = false,
    catalogQuickPicks,
    onPickCatalog,
  } = props
  const arkAvailable = guided && protocols.includes(OPENAI_COMPLETIONS)
  // The write is checked against the revision on which this draft was opened.
  const [openedAt] = useState(() => props.revision)
  const [preset, setPreset] = useState<GuidedPreset>(() => (arkAvailable ? 'ark' : 'custom'))
  const [arkRegion, setArkRegion] = useState<ArkRegion>('beijing')
  const [route, setRoute] = useState(() => (arkAvailable ? uniqueRouteId(ARK_ROUTE_STEM, taken) : ''))
  const [displayName, setDisplayName] = useState(() => (arkAvailable ? t('guidedPresetArk') : ''))
  const [baseURL, setBaseURL] = useState(() => (arkAvailable ? ARK_BEIJING_BASE_URL : ''))
  const [protocol, setProtocol] = useState(() => (
    arkAvailable ? OPENAI_COMPLETIONS : (protocols[0] ?? '')
  ))
  const [keyDraft, setKeyDraft] = useState('')
  /** Normalized endpoint URL that the current non-blank guided key was entered for. */
  const [keyBoundUrl, setKeyBoundUrl] = useState<string | undefined>(undefined)
  const [destinationCleared, setDestinationCleared] = useState(false)
  const [models, setModels] = useState<readonly ModelDraft[]>([])
  const [busy, setBusy] = useState(false)
  const [listBusy, setListBusy] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(() => !arkAvailable)
  useEffect(() => { onBusyChange?.(busy || listBusy) }, [busy, listBusy, onBusyChange])
  const [failure, setFailure] = useState<string | undefined>(undefined)
  /**
   * The profile write landed. Only the key write can still be outstanding, so
   * the fields that describe the provider are settled and the retry path is
   * the credential alone.
   */
  const [committed, setCommitted] = useState(false)
  const disabled = props.readOnly || busy
  /** Everything but the key stops being editable once the provider exists. */
  const profileDisabled = disabled || committed

  const isGuidedArk = guided && arkAvailable && preset === 'ark'
  const routeInvalid = route.length > 0 && !ROUTE_PATTERN.test(route)
  const routeTaken = taken.includes(route)
  const normalizedBaseURL = baseURL.trim()
  const baseUrlInvalid = baseURL.length > 0 && !isHttpUrl(normalizedBaseURL)
  const modelFailure = validateDeepSeekModels(models) ?? validateReasoningEfforts(models)
  const keyFailure = apiKeyFailure(keyDraft)
  const keyValue = keyDraft.trim()
  const arkKeyMissing = isGuidedArk && keyValue.length === 0
  const ready = route.length > 0 && !routeInvalid && !routeTaken
    && normalizedBaseURL.length > 0 && !baseUrlInvalid && models.length > 0 && modelFailure === undefined
    && keyFailure === undefined && !arkKeyMissing
  const hint = failure !== undefined || ready
    || keyFailure !== undefined
    || route.length === 0 || routeInvalid || routeTaken || baseUrlInvalid
    ? undefined
    : normalizedBaseURL.length === 0
      ? t('customNeedsBaseUrl')
      : arkKeyMissing
        ? t('keyRequired')
        : modelFailure !== undefined
          ? `${t('model')} ${String(modelFailure.index + 1)}: ${t(modelFailure.key)}`
          : t('customNeedsModels')

  const clearCredentialForDestinationChange = (clearModels: boolean): void => {
    const hadSensitiveState = keyDraft.trim().length > 0 || (clearModels && models.length > 0)
    if (keyDraft.length > 0) setKeyDraft('')
    setKeyBoundUrl(undefined)
    if (clearModels && models.length > 0) setModels([])
    if (hadSensitiveState) setDestinationCleared(true)
  }

  const selectArkPreset = (): void => {
    if (profileDisabled) return
    const destinationChanged = preset !== 'ark' || normalizedBaseURL !== ARK_BEIJING_BASE_URL
    if (destinationChanged) clearCredentialForDestinationChange(true)
    setPreset('ark')
    setArkRegion('beijing')
    if (protocols.includes(OPENAI_COMPLETIONS)) setProtocol(OPENAI_COMPLETIONS)
    setBaseURL(ARK_BEIJING_BASE_URL)
    if (route === '' || route.startsWith(ARK_ROUTE_STEM)) {
      setRoute(uniqueRouteId(ARK_ROUTE_STEM, taken))
    }
    if (displayName === '' || displayName === t('guidedPresetArk')) {
      setDisplayName(t('guidedPresetArk'))
    }
    setAdvancedOpen(false)
  }

  const selectCustomPreset = (): void => {
    if (profileDisabled) return
    if (preset !== 'custom') clearCredentialForDestinationChange(true)
    setPreset('custom')
    if (baseURL === ARK_BEIJING_BASE_URL || baseURL === ARK_BYTEPLUS_AP_BASE_URL) {
      setBaseURL('')
    }
    if (route.startsWith(ARK_ROUTE_STEM)) setRoute('')
    if (displayName === t('guidedPresetArk')) setDisplayName('')
    setAdvancedOpen(true)
  }

  const selectArkRegion = (region: ArkRegion): void => {
    if (profileDisabled) return
    const nextUrl = region === 'beijing'
      ? ARK_BEIJING_BASE_URL
      : region === 'byteplus'
        ? ARK_BYTEPLUS_AP_BASE_URL
        : normalizedBaseURL
    if (region !== arkRegion || nextUrl !== normalizedBaseURL) {
      clearCredentialForDestinationChange(true)
    }
    setArkRegion(region)
    if (region === 'beijing') setBaseURL(ARK_BEIJING_BASE_URL)
    else if (region === 'byteplus') setBaseURL(ARK_BYTEPLUS_AP_BASE_URL)
    else if (normalizedBaseURL === ARK_BEIJING_BASE_URL || normalizedBaseURL === ARK_BYTEPLUS_AP_BASE_URL) {
      setBaseURL('')
    }
  }

  /** Perform the create, returning a failure message or undefined. */
  const createOnce = async (): Promise<string | undefined> => {
    const keyRef = deriveKeyRef(route)
    const storesKey = keyValue.length > 0
    if (!committed) {
      const profile = {
        ...displayName.length === 0 ? {} : { displayName },
        ...storesKey ? { apiKeyEnv: keyRef } : {},
        api: protocol,
        baseURL: normalizedBaseURL,
        models: models.map(model => ({ ...model })),
      }
      const written = await operations.writeSettings(
        NS,
        [{ op: 'set', path: ['providers', route], value: profile as JsonValue }],
        openedAt,
      )
      if (written.kind !== 'written') {
        return written.kind === 'conflict' ? t('conflict') : written.message
      }
      setCommitted(true)
    }
    if (storesKey) {
      const stored = await operations.storeCredential(keyRef, keyValue)
      if (stored !== undefined) return stored
    }
    return undefined
  }

  const create = async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      const outcome = await createOnce()
      if (outcome !== undefined) {
        setFailure(outcome)
        return
      }
      props.onClose(true)
    } finally {
      setBusy(false)
    }
  }

  if (!guided) {
    return (
      <div className={styles['editor']}>
        <div className={styles['field']}>
          <span className={styles['fieldLabel']}>{t('customRoute')}</span>
          <input
            className={styles['input']}
            type="text"
            value={route}
            placeholder="acme-gateway"
            aria-label={t('customRoute')}
            disabled={profileDisabled}
            onChange={(event) => { setRoute(event.target.value) }}
          />
        </div>
        {routeInvalid || routeTaken
          ? <p className={styles['error']}>{t(routeInvalid ? 'customRouteInvalid' : 'customRouteTaken')}</p>
          : <p className={styles['advancedHint']}>{t('customRouteHint')}</p>}
        <div className={styles['field']}>
          <span className={styles['fieldLabel']}>{t('customDisplayName')}</span>
          <input
            className={styles['input']}
            type="text"
            value={displayName}
            placeholder={route.length === 0 ? t('customDisplayName') : route}
            aria-label={t('customDisplayName')}
            disabled={profileDisabled}
            onChange={(event) => { setDisplayName(event.target.value) }}
          />
        </div>
        <div className={styles['field']}>
          <span className={styles['fieldLabel']}>{t('baseUrl')}</span>
          <input
            className={styles['input']}
            type="text"
            value={baseURL}
            placeholder={t(protocol === 'anthropic-messages'
              ? 'customAnthropicBaseUrlPlaceholder'
              : 'customBaseUrlPlaceholder')}
            aria-label={t('baseUrl')}
            aria-invalid={baseUrlInvalid}
            disabled={profileDisabled}
            onChange={(event) => { setBaseURL(event.target.value) }}
          />
        </div>
        {baseUrlInvalid ? <p className={styles['error']}>{t('customBaseUrlInvalid')}</p> : null}
        <div className={styles['field']}>
          <span className={styles['fieldLabel']}>{t('customApi')}</span>
          <select
            className={`${styles['input']} ${styles['selectInput']}`}
            value={protocol}
            aria-label={t('customApi')}
            disabled={profileDisabled}
            onChange={(event) => { setProtocol(event.target.value) }}
          >
            {protocols.map(choice => <option key={choice} value={choice}>{protocolLabel(t, choice)}</option>)}
          </select>
        </div>
        <div className={styles['field']}>
          <span className={styles['fieldLabel']}>{t('keyInput')}</span>
          <ApiKeyInput
            t={t}
            value={keyDraft}
            placeholder={t('keyPlaceholder')}
            aria-label={t('keyInput')}
            disabled={disabled}
            onChange={(event) => { setKeyDraft(event.target.value) }}
          />
          {keyFailure === undefined
            ? null
            : <p className={styles['error']}>{t(keyFailure === 'keyBlank' ? 'keyBlankNew' : keyFailure)}</p>}
        </div>
        <ModelListEditor
          models={models}
          onChange={setModels}
          reasoningLevels={reasoningLevels}
          probe={{
            settingsNs: NS,
            baseURL: normalizedBaseURL,
            api: protocol,
            ...keyValue.length === 0 ? {} : { apiKey: keyValue },
          }}
          probeBlocked={baseUrlInvalid
            ? 'customBaseUrlInvalid'
            : keyFailure === 'keyBlank' ? 'keyBlankNew' : keyFailure}
          operations={operations}
          t={t}
          disabled={profileDisabled}
          onBusyChange={setListBusy}
        />
        {failure !== undefined ? <p className={styles['error']}>{failure}</p> : null}
        {hint === undefined ? null : <p className={styles['advancedHint']}>{hint}</p>}
        <EditorFooter
          t={t}
          busy={busy}
          submitDisabled={disabled || !ready}
          submitLabelKey="create"
          submitBusyLabelKey="creating"
          onCancel={() => { props.onClose(committed) }}
          onSubmit={() => { void create() }}
        />
      </div>
    )
  }

  const showAdvanced = advancedOpen || routeInvalid || routeTaken || route.length === 0

  return (
    <div className={styles['guidedForm']}>
      <div className={styles['guidedStep']}>
        <div className={styles['guidedStepTitle']}>{t('guidedStep1')}</div>
        <div className={styles['presetGrid']}>
          {arkAvailable ? (
            <button
              type="button"
              className={`${styles['presetTile']} ${preset === 'ark' ? styles['presetTileActive'] : ''}`}
              aria-pressed={preset === 'ark'}
              disabled={profileDisabled}
              onClick={selectArkPreset}
            >
              <span className={styles['presetHead']}>
                <span className={styles['presetName']}>{t('guidedPresetArk')}</span>
                <span className={styles['presetBadge']}>{t('guidedPresetRecommended')}</span>
              </span>
              <span className={styles['presetDesc']}>{t('guidedPresetArkDesc')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`${styles['presetTile']} ${preset === 'custom' ? styles['presetTileActive'] : ''}`}
            aria-pressed={preset === 'custom'}
            disabled={profileDisabled}
            onClick={selectCustomPreset}
          >
            <span className={styles['presetHead']}>
              <span className={styles['presetName']}>{t('guidedPresetCustom')}</span>
            </span>
            <span className={styles['presetDesc']}>{t('guidedPresetCustomDesc')}</span>
          </button>
          {catalogQuickPicks !== undefined && onPickCatalog !== undefined
            ? catalogQuickPicks.slice(0, 4).map(pick => (
              <button
                key={pick.provider}
                type="button"
                className={styles['presetTile']}
                disabled={profileDisabled || listBusy}
                onClick={() => { onPickCatalog(pick.provider) }}
              >
                <span className={styles['presetHead']}>
                  <span className={styles['presetName']}>{pick.displayName}</span>
                  <span className={styles['presetTag']}>{t('guidedPresetCatalogJump')}</span>
                </span>
                <span className={styles['presetDesc']}>{pick.provider}</span>
              </button>
            ))
            : null}
        </div>

        {preset === 'ark' && arkAvailable ? (
          <div className={styles['field']}>
            <span className={styles['fieldLabel']}>{t('arkRegionLabel')}</span>
            <div className={styles['regionRow']} role="group" aria-label={t('arkRegionLabel')}>
              <button
                type="button"
                className={`${styles['regionButton']} ${arkRegion === 'beijing' ? styles['regionButtonActive'] : ''}`}
                aria-pressed={arkRegion === 'beijing'}
                disabled={profileDisabled}
                onClick={() => { selectArkRegion('beijing') }}
              >
                {t('arkRegionBeijing')}
              </button>
              <button
                type="button"
                className={`${styles['regionButton']} ${arkRegion === 'custom' ? styles['regionButtonActive'] : ''}`}
                aria-pressed={arkRegion === 'custom'}
                disabled={profileDisabled}
                onClick={() => { selectArkRegion('custom') }}
              >
                {t('arkRegionCustom')}
              </button>
              <button
                type="button"
                className={`${styles['regionButton']} ${arkRegion === 'byteplus' ? styles['regionButtonActive'] : ''}`}
                aria-pressed={arkRegion === 'byteplus'}
                disabled={profileDisabled}
                onClick={() => { selectArkRegion('byteplus') }}
              >
                {t('arkRegionBytePlus')}
              </button>
            </div>
            {arkRegion === 'byteplus' ? (
              <p className={styles['regionNotice']}>{t('arkRegionBytePlusNotice')}</p>
            ) : null}
          </div>
        ) : null}

        <div className={styles['field']}>
          <span className={styles['fieldLabel']}>{t('baseUrl')}</span>
          <input
            className={styles['input']}
            type="text"
            value={baseURL}
            placeholder={t(protocol === 'anthropic-messages'
              ? 'customAnthropicBaseUrlPlaceholder'
              : 'customBaseUrlPlaceholder')}
            aria-label={t('baseUrl')}
            aria-invalid={baseUrlInvalid}
            disabled={profileDisabled}
            onChange={(event) => {
              const nextUrl = event.target.value
              const trimmedNext = nextUrl.trim()
              if (keyBoundUrl !== undefined && trimmedNext !== keyBoundUrl) {
                clearCredentialForDestinationChange(isGuidedArk)
              }
              setBaseURL(nextUrl)
              if (preset === 'ark') {
                if (trimmedNext === ARK_BEIJING_BASE_URL) setArkRegion('beijing')
                else if (trimmedNext === ARK_BYTEPLUS_AP_BASE_URL) setArkRegion('byteplus')
                else setArkRegion('custom')
              }
            }}
          />
          {baseUrlInvalid ? <p className={styles['error']}>{t('customBaseUrlInvalid')}</p> : null}
          {destinationCleared ? <p className={styles['regionNotice']} role="status">{t('arkDestinationClearedNotice')}</p> : null}
          {preset === 'ark' && arkAvailable ? (
            <p className={styles['advancedHint']}>{t('arkScopeNote')}</p>
          ) : null}
        </div>
      </div>

      <div className={styles['guidedStep']}>
        <div className={styles['guidedStepTitle']}>{t('guidedStep2')}</div>
        <div className={styles['field']}>
          <span className={styles['fieldLabel']}>{t('keyInput')}</span>
          <ApiKeyInput
            t={t}
            value={keyDraft}
            placeholder={t('keyPlaceholder')}
            aria-label={t('keyInput')}
            disabled={disabled}
            onChange={(event) => {
              const nextKey = event.target.value
              setKeyDraft(nextKey)
              if (nextKey.trim().length > 0) {
                setKeyBoundUrl(normalizedBaseURL)
                setDestinationCleared(false)
              } else {
                setKeyBoundUrl(undefined)
              }
            }}
          />
          {keyFailure === undefined
            ? (preset === 'ark' && arkAvailable
              ? <p className={styles['advancedHint']}>{t('arkKeyHint')}</p>
              : null)
            : <p className={styles['error']}>{t(keyFailure === 'keyBlank' ? 'keyBlankNew' : keyFailure)}</p>}
        </div>
        {preset === 'ark' && arkAvailable ? (
          <p className={styles['advancedHint']}>{t('arkModelHint')}</p>
        ) : null}
        <ModelListEditor
          models={models}
          onChange={setModels}
          reasoningLevels={reasoningLevels}
          probe={{
            settingsNs: NS,
            baseURL: normalizedBaseURL,
            api: protocol,
            ...keyValue.length === 0 ? {} : { apiKey: keyValue },
          }}
          probeBlocked={baseUrlInvalid
            ? 'customBaseUrlInvalid'
            : keyFailure === 'keyBlank'
              ? 'keyBlankNew'
              : keyFailure !== undefined
                ? keyFailure
                : arkKeyMissing
                  ? 'keyRequired'
                  : undefined}
          operations={operations}
          t={t}
          disabled={profileDisabled}
          onBusyChange={setListBusy}
        />
      </div>

      <details
        className={styles['guidedAdvanced']}
        open={showAdvanced}
        onToggle={(event) => { setAdvancedOpen(event.currentTarget.open) }}
      >
        <summary className={styles['customizedSummary']}>{t('guidedStep3')}</summary>
        <div className={styles['customizedBody']}>
          <div className={styles['field']}>
            <span className={styles['fieldLabel']}>{t('customRoute')}</span>
            <input
              className={styles['input']}
              type="text"
              value={route}
              placeholder="acme-gateway"
              aria-label={t('customRoute')}
              disabled={profileDisabled}
              onChange={(event) => { setRoute(event.target.value) }}
            />
          </div>
          {routeInvalid || routeTaken
            ? <p className={styles['error']}>{t(routeInvalid ? 'customRouteInvalid' : 'customRouteTaken')}</p>
            : <p className={styles['advancedHint']}>{t('customRouteHint')}</p>}
          <div className={styles['field']}>
            <span className={styles['fieldLabel']}>{t('customDisplayName')}</span>
            <input
              className={styles['input']}
              type="text"
              value={displayName}
              placeholder={route.length === 0 ? t('customDisplayName') : route}
              aria-label={t('customDisplayName')}
              disabled={profileDisabled}
              onChange={(event) => { setDisplayName(event.target.value) }}
            />
          </div>
          <div className={styles['field']}>
            <span className={styles['fieldLabel']}>{t('customApi')}</span>
            <select
              className={`${styles['input']} ${styles['selectInput']}`}
              value={protocol}
              aria-label={t('customApi')}
              disabled={profileDisabled}
              onChange={(event) => { setProtocol(event.target.value) }}
            >
              {protocols.map(choice => <option key={choice} value={choice}>{protocolLabel(t, choice)}</option>)}
            </select>
          </div>
        </div>
      </details>

      {failure !== undefined ? <p className={styles['error']}>{failure}</p> : null}
      {hint === undefined ? null : <p className={styles['advancedHint']}>{hint}</p>}
      <EditorFooter
        t={t}
        busy={busy}
        submitDisabled={disabled || !ready}
        submitLabelKey="create"
        submitBusyLabelKey="creating"
        onCancel={() => { props.onClose(committed) }}
        onSubmit={() => { void create() }}
      />
    </div>
  )
}
