/**
 * Desktop 4B Models layout: persistent left provider rail + right pane for
 * direct editing of the selected provider or inline 3-step guided addition.
 * Built entirely over the existing ModelsSettingsStore, ProviderEditor,
 * CustomProviderCard, and settings/credential/probe wire APIs.
 */

import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  SegmentedControl,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from './slot-contract.ts'
import { CustomProviderCard } from './CustomProviderCard.tsx'
import { ProviderEditor } from './ProviderEditor.tsx'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type { ProviderRow } from './store.ts'
import type { en } from './locales.ts'
import type {
  AddableRow,
  CatalogDraft,
  EditorTarget,
  ProviderIdentity,
} from './ModelsSection.tsx'
import styles from './ModelsSection.module.css'

type AddMode = 'catalog' | 'custom'
type ModelsChildSlots = 'settings.models.provider-card' | 'settings.models.footer'
type ModelsRenderSlot = PropsRenderSlots<ModelsChildSlots>['renderSlot']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function configuredModelCount(
  row: ProviderRow,
  namespace: SettingsNamespaceView | undefined,
  schema: SettingsSchemaOperations,
): number | undefined {
  if (namespace === undefined) return undefined
  const profile = schema.getPath(namespace.value, row.entry.settingsPath)
  if (!isRecord(profile) || !Array.isArray(profile['models'])) return undefined
  return profile['models'].length
}

/** Props for {@link ModelsRailWorkspace}. */
export interface ModelsRailWorkspaceProps {
  readonly rows: readonly ProviderRow[]
  readonly configured: readonly ProviderRow[]
  readonly addable: readonly AddableRow[]
  readonly namespaces: ReadonlyMap<string, SettingsNamespaceView>
  readonly writable: boolean
  readonly anyUsable: boolean
  readonly piAi: SettingsNamespaceView | undefined
  readonly protocols: readonly string[]
  readonly reasoningLevels: readonly string[]
  readonly catalogOffered: boolean
  readonly catalogEnabled: boolean
  readonly customOffered: boolean
  readonly customEnabled: boolean
  readonly bothOffered: boolean
  readonly addOpen: boolean
  readonly addMode: AddMode
  readonly mode: AddMode
  readonly addId: string
  readonly switchLocked: boolean
  readonly catalogBusy: boolean
  readonly mounted: (candidate: AddMode) => boolean
  readonly draft: CatalogDraft | undefined
  readonly addRow: ProviderRow | undefined
  readonly selectedProvider: string | undefined
  readonly operations: ModelsOperations
  readonly schema: SettingsSchemaOperations
  readonly t: (key: keyof typeof en) => string
  readonly renderSlot: ModelsRenderSlot
  readonly targetOf: (row: ProviderRow) => EditorTarget
  readonly keyConfiguredOf: (row: ProviderRow) => boolean
  readonly providerCopy: (template: string, target: ProviderIdentity) => string
  readonly needsSetup: (row: ProviderRow, anyUsable: boolean) => boolean
  readonly onSelectProvider: (provider: string) => void
  readonly onOpenAdd: (initialMode: AddMode) => void
  readonly onChangeAddMode: (next: AddMode) => void
  readonly onSelectCatalogTarget: (target: EditorTarget) => void
  readonly onCatalogBusyChange: (busy: boolean) => void
  readonly onCustomBusyChange: (busy: boolean) => void
  readonly onCloseAdd: (changed: boolean, target?: ProviderIdentity) => void
  readonly onSavedEdit: (target: ProviderIdentity) => void
  readonly onRequestDelete: (target: EditorTarget) => void
}

/**
 * Render the 4B persistent provider rail and direct-edit / guided-add pane.
 * @param props - state and actions owned by {@link ModelsSection}.
 * @returns the two-column workspace.
 */
export function ModelsRailWorkspace({
  rows,
  configured,
  addable,
  namespaces,
  writable,
  anyUsable,
  piAi,
  protocols,
  reasoningLevels,
  catalogOffered,
  catalogEnabled,
  customOffered,
  customEnabled,
  bothOffered,
  addOpen,
  mode,
  addId,
  switchLocked,
  catalogBusy,
  mounted,
  draft,
  addRow,
  selectedProvider,
  operations,
  schema,
  t,
  renderSlot,
  targetOf,
  keyConfiguredOf,
  providerCopy,
  needsSetup,
  onSelectProvider,
  onOpenAdd,
  onChangeAddMode,
  onSelectCatalogTarget,
  onCatalogBusyChange,
  onCustomBusyChange,
  onCloseAdd,
  onSavedEdit,
  onRequestDelete,
}: ModelsRailWorkspaceProps): ReactNode {
  const [query, setQuery] = useState('')
  const [editResetKey, setEditResetKey] = useState(0)

  const filteredConfigured = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return configured
    return configured.filter(row => (
      row.entry.displayName.toLowerCase().includes(needle)
      || row.entry.provider.toLowerCase().includes(needle)
    ))
  }, [configured, query])

  const selectedRow = useMemo(() => {
    if (selectedProvider !== undefined) {
      const exact = configured.find(row => row.entry.provider === selectedProvider)
      if (exact !== undefined) return exact
    }
    if (!anyUsable) {
      const setupRow = configured.find(row => needsSetup(row, anyUsable))
      if (setupRow !== undefined) return setupRow
    }
    return configured[0]
  }, [configured, selectedProvider, anyUsable, needsSetup])

  const selectedTarget = selectedRow === undefined ? undefined : targetOf(selectedRow)
  const selectedNamespace = selectedTarget === undefined
    ? undefined
    : namespaces.get(selectedTarget.settingsNs)

  const catalogQuickPicks = useMemo(
    () => addable.map(({ row }) => ({
      provider: row.entry.provider,
      displayName: row.entry.displayName,
    })),
    [addable],
  )

  const handleOpenAddClick = (): void => {
    const initial: AddMode = customEnabled ? 'custom' : 'catalog'
    onOpenAdd(initial)
  }

  return (
    <div className={styles['railWorkspace']} data-models-layout="rail">
      <div className={styles['providerRail']}>
        {catalogOffered || customOffered ? (
          <div className={styles['railTopAction']}>
            <button
              type="button"
              className={styles['railAddButton']}
              disabled={!writable || switchLocked || (!catalogEnabled && !customEnabled)}
              onClick={handleOpenAddClick}
            >
              <IconPlusOutlineRegular size={14} />
              <span>{t('add')}</span>
            </button>
          </div>
        ) : null}

        {configured.length > 0 ? (
          <div className={styles['railSearchWrap']}>
            <span className={styles['railSearchIcon']} aria-hidden>
              <IconSearchOutlineRegular size={13} />
            </span>
            <input
              type="search"
              className={styles['railSearchInput']}
              value={query}
              placeholder={t('railSearchPlaceholder')}
              aria-label={t('railSearchPlaceholder')}
              onChange={(event) => { setQuery(event.target.value) }}
            />
          </div>
        ) : null}

        <ul className={styles['railList']}>
          {addOpen ? (
            <li className={styles['railListItem']}>
              <div className={`${styles['railItemButton']} ${styles['railItemButtonSelected']}`}>
                <span className={`${styles['credentialDot']} ${styles['railDotDraft']}`} aria-hidden />
                <span className={styles['railItemBody']}>
                  <span className={styles['railItemName']}>{t('railDraftTitle')}</span>
                  <span className={styles['railItemMeta']}>{t('railDraftMeta')}</span>
                </span>
              </div>
            </li>
          ) : null}

          {configured.length === 0 && !addOpen ? (
            <li className={styles['railEmpty']}>{t('railEmpty')}</li>
          ) : filteredConfigured.length === 0 && !addOpen ? (
            <li className={styles['railEmpty']}>{t('railNoMatches')}</li>
          ) : (
            filteredConfigured.map((row) => {
              const selected = !addOpen && selectedRow?.entry.provider === row.entry.provider
              const credentialConfigured = row.credential?.configured === true
              const credentialMissing = !credentialConfigured
                && row.apiKeyEnv !== undefined
                && row.credential?.configured === false
              const modelCount = configuredModelCount(row, namespaces.get(row.entry.settingsNs), schema)
              const statusLabel = credentialConfigured
                ? t('railReady')
                : credentialMissing
                  ? t('railMissingKey')
                  : t('railNativeAuth')
              const metaParts = [
                statusLabel,
                ...modelCount !== undefined && modelCount > 0
                  ? [t('railModelCount').replace('{count}', String(modelCount))]
                  : [],
              ]
              return (
                <li key={row.entry.provider} className={styles['railListItem']}>
                  <button
                    type="button"
                    className={`${styles['railItemButton']} ${selected ? styles['railItemButtonSelected'] : ''}`}
                    aria-pressed={selected}
                    disabled={switchLocked}
                    title={row.entry.displayName}
                    onClick={() => {
                      onSelectProvider(row.entry.provider)
                      setEditResetKey(0)
                    }}
                  >
                    {credentialConfigured ? (
                      <span
                        className={`${styles['credentialDot']} ${styles['credentialDotConfigured']} ${styles['railItemDot']}`}
                        role="img"
                        aria-label={t('credentialConfigured')}
                        title={t('credentialConfigured')}
                      />
                    ) : credentialMissing ? (
                      <span
                        className={`${styles['credentialDot']} ${styles['credentialDotMissing']} ${styles['railItemDot']}`}
                        role="img"
                        aria-label={t('credentialMissing')}
                        title={t('credentialMissing')}
                      />
                    ) : (
                      <span
                        className={`${styles['credentialDot']} ${styles['railDotNeutral']} ${styles['railItemDot']}`}
                        aria-hidden
                      />
                    )}
                    <span className={styles['railItemBody']}>
                      <span className={styles['railItemHead']}>
                        <span className={styles['railItemName']}>{row.entry.displayName}</span>
                        {row.entry.declared === true ? (
                          <span className={styles['rowTag']}>{t('customTag')}</span>
                        ) : null}
                      </span>
                      <span className={styles['railItemMeta']}>{metaParts.join(' · ')}</span>
                    </span>
                  </button>
                </li>
              )
            })
          )}
        </ul>
      </div>

      <div className={styles['detailPane']}>
        {addOpen ? (
          <div className={styles['detailAddBody']}>
            <div className={styles['addModes']}>
              {bothOffered ? (
                <SegmentedControl
                  id={addId}
                  label={t('addMode')}
                  value={mode}
                  disabled={switchLocked}
                  options={[
                    {
                      value: 'catalog',
                      label: t('addCatalog'),
                      disabled: !catalogEnabled,
                      ...catalogEnabled ? {} : { title: t('addCatalogExhausted') },
                    },
                    {
                      value: 'custom',
                      label: t('addCustom'),
                      disabled: !customEnabled,
                      ...customEnabled ? {} : { title: t('addCustomUnavailable') },
                    },
                  ]}
                  onChange={onChangeAddMode}
                />
              ) : (
                <div className={styles['editorHeader']}>
                  <span className={styles['editorTitle']}>
                    {t(mode === 'catalog' ? 'addCatalog' : 'addCustom')}
                  </span>
                </div>
              )}
              <p className={styles['advancedHint']}>
                {t(mode === 'catalog' ? 'addCatalogHint' : 'addCustomHint')}
              </p>
            </div>

            {mounted('catalog') && draft !== undefined ? (
              <div
                id={`${addId}-catalog-panel`}
                {...bothOffered ? { role: 'tabpanel', 'aria-labelledby': `${addId}-catalog` } : {}}
                hidden={mode !== 'catalog'}
                className={styles['addPanel']}
              >
                <div className={styles['field']}>
                  <span className={styles['fieldLabel']}>{t('provider')}</span>
                  <select
                    className={`${styles['input']} ${styles['selectInput']}`}
                    value={draft.target.provider}
                    aria-label={t('provider')}
                    disabled={catalogBusy}
                    onChange={(event) => {
                      const picked = addable.find(candidate => candidate.row.entry.provider === event.target.value)
                      if (picked === undefined) return
                      onSelectCatalogTarget(targetOf(picked.row))
                    }}
                  >
                    {addable.map(({ row }) => (
                      <option key={row.entry.provider} value={row.entry.provider}>{row.entry.displayName}</option>
                    ))}
                  </select>
                </div>
                <ProviderEditor
                  key={draft.target.provider}
                  provider={draft.target.provider}
                  displayName={draft.target.displayName}
                  hideTitle
                  namespace={draft.namespace}
                  schema={schema}
                  settingsPath={draft.target.settingsPath}
                  operations={operations}
                  {...draft.target.defaultBaseURL === undefined ? {} : { defaultBaseURL: draft.target.defaultBaseURL }}
                  {...draft.target.baseURLEnv === undefined ? {} : { baseURLEnv: draft.target.baseURLEnv }}
                  {...draft.target.nativeAuth === undefined ? {} : { nativeAuth: draft.target.nativeAuth }}
                  {...addRow?.credentialChecks === undefined ? {} : { credentialChecks: addRow.credentialChecks }}
                  t={t}
                  readOnly={!writable}
                  onClose={(changed) => { onCloseAdd(changed, draft.target) }}
                  onBusyChange={onCatalogBusyChange}
                />
                {addRow === undefined
                  ? null
                  : renderSlot(
                    'settings.models.provider-card',
                    { provider: addRow.entry, configured: addRow.configured, keyConfigured: keyConfiguredOf(addRow) },
                    { entryKey: addRow.entry.settingsNs },
                  )}
              </div>
            ) : null}

            {mounted('custom') && piAi !== undefined ? (
              <div
                id={`${addId}-custom-panel`}
                {...bothOffered ? { role: 'tabpanel', 'aria-labelledby': `${addId}-custom` } : {}}
                hidden={mode !== 'custom'}
                className={styles['addPanel']}
              >
                <CustomProviderCard
                  guided
                  taken={rows.map(row => row.entry.provider)}
                  protocols={protocols}
                  reasoningLevels={reasoningLevels}
                  revision={piAi.revision}
                  operations={operations}
                  t={t}
                  readOnly={!writable}
                  {...bothOffered && catalogEnabled
                    ? {
                      catalogQuickPicks,
                      onPickCatalog: (provider: string) => {
                        const picked = addable.find(candidate => candidate.row.entry.provider === provider)
                        if (picked === undefined) return
                        onSelectCatalogTarget(targetOf(picked.row))
                        onChangeAddMode('catalog')
                      },
                    }
                    : {}}
                  onClose={(changed) => { onCloseAdd(changed) }}
                  onBusyChange={onCustomBusyChange}
                />
              </div>
            ) : null}
          </div>
        ) : selectedRow !== undefined && selectedTarget !== undefined && selectedNamespace !== undefined ? (
          <div className={styles['detailEditBody']}>
            <div className={styles['detailHead']}>
              <div className={styles['detailTitleGroup']}>
                <div className={styles['detailTitleRow']}>
                  <h3 className={styles['detailTitle']}>{selectedRow.entry.displayName}</h3>
                  {selectedRow.entry.declared === true ? (
                    <span className={styles['rowTag']}>{t('customTag')}</span>
                  ) : null}
                </div>
                <span className={styles['editorRoute']}>
                  {selectedRow.entry.provider} · {t('railEditHint')}
                </span>
              </div>
              {selectedRow.removable ? (
                <button
                  type="button"
                  className={styles['dangerButton']}
                  aria-label={providerCopy(t('removeProvider'), selectedTarget)}
                  disabled={!writable}
                  onClick={() => { onRequestDelete(selectedTarget) }}
                >
                  {t('remove')}
                </button>
              ) : null}
            </div>

            {selectedRow.entry.error !== undefined ? (
              <p role="alert" className={styles['error']}>{selectedRow.entry.error}</p>
            ) : null}

            {renderSlot(
              'settings.models.provider-card',
              {
                provider: selectedRow.entry,
                configured: selectedRow.configured,
                keyConfigured: keyConfiguredOf(selectedRow),
              },
              { entryKey: selectedRow.entry.settingsNs },
            )}

            <ProviderEditor
              key={`${selectedTarget.provider}:${String(editResetKey)}`}
              provider={selectedTarget.provider}
              displayName={selectedTarget.displayName}
              hideTitle
              settingsPath={selectedTarget.settingsPath}
              namespace={selectedNamespace}
              schema={schema}
              operations={operations}
              {...selectedTarget.declared === true ? { declared: true } : {}}
              {...selectedTarget.defaultBaseURL === undefined ? {} : { defaultBaseURL: selectedTarget.defaultBaseURL }}
              {...selectedTarget.baseURLEnv === undefined ? {} : { baseURLEnv: selectedTarget.baseURLEnv }}
              {...selectedTarget.nativeAuth === undefined ? {} : { nativeAuth: selectedTarget.nativeAuth }}
              {...selectedRow.credential === undefined ? {} : { credential: selectedRow.credential }}
              {...selectedRow.credentialChecks === undefined ? {} : { credentialChecks: selectedRow.credentialChecks }}
              t={t}
              readOnly={!writable}
              onClose={(changed) => {
                if (changed) onSavedEdit(selectedTarget)
                else setEditResetKey(current => current + 1)
              }}
            />
          </div>
        ) : (
          <div className={styles['detailEmpty']}>
            <p className={styles['advancedHint']}>{t('railEmpty')}</p>
          </div>
        )}
      </div>
    </div>
  )
}
