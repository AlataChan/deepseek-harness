/**
 * Root-scope data-source gate (1A Split-Pane Data Bench): filterable source
 * list on the left, compact local upload dropzone + real schema/sample
 * inspector on the right, and a single pinned footer CTA.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconDatabaseOutlineRegular,
  IconPaperclipOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { encodeAskDataBytes, readFileBytes } from './bytes.ts'
import type { AskDataKey } from './locales.ts'
import { PreviewPanel, type PreviewTable } from './PreviewPanel.tsx'
import { failureCopy, warningCopy } from './rule-copy.ts'
import {
  ASK_DATA_TEMPLATE_CSV,
  offerAskDataTemplate,
  type AskDataTemplateOffer,
} from './template.ts'
import css from './DataSourcePage.module.css'

const PITFALL_KEYS = ['pitfall1', 'pitfall2', 'pitfall3', 'pitfall4', 'pitfall5'] as const

type SourceFilterTab = 'all' | 'import' | 'saved' | 'sample'

/** One listed source row from the Host (metadata-only). */
export interface ListedSource {
  readonly id: string
  readonly displayName: string
  readonly kind: 'sample' | 'import' | 'saved'
  readonly lastUsedAt?: string
  readonly missing: boolean
  readonly warnings: readonly string[]
  readonly sourceFormat?: string
  readonly sizeBytes?: number
  readonly updatedAt?: string
  readonly databaseHint?: string
  readonly readonly?: boolean
}

/** Import or on-demand preview returned by the Host. */
export interface ListedPreview {
  readonly source: ListedSource
  readonly tables: readonly PreviewTable[]
  readonly warnings: readonly string[]
}

/** Host remotes the page calls. */
export interface DataSourcePageRemotes {
  listSources: (signal?: AbortSignal) => Promise<RemoteResult<readonly ListedSource[]>>
  importSpreadsheet: (
    request: { filename: string; bytes: string; replaceSourceId?: string },
    signal?: AbortSignal,
  ) => Promise<RemoteResult<ListedPreview>>
  importSample: (signal?: AbortSignal) => Promise<RemoteResult<ListedPreview>>
  /** Optional on-demand preview read for one selected locally managed source. */
  previewSource?: (
    request: { sourceId: string },
    signal?: AbortSignal,
  ) => Promise<RemoteResult<ListedPreview | null>>
  commit: (
    request: { sourceId: string; sessionId?: string; workspaceId?: string },
    signal?: AbortSignal,
  ) => Promise<RemoteResult<{ sessionId: string }>>
  createAdvanced: (request: { workspaceId?: string }) => Promise<RemoteResult<{ sessionId: string }>>
}

/** Page actions that live outside the Host remotes. */
export interface DataSourcePageActions {
  cancel: () => Promise<void>
  onCommitted: (sessionId: string) => void
  onAdvanced: (sessionId: string) => void
  currentBlankSessionId?: string
  /** Current Session when it already carries an ask-data bind. */
  currentBound?: { sessionId: string; sourceId: string }
  workspaceId?: string
  sqlite3Missing?: boolean
}

/** Full props for the data-source gate. */
export interface DataSourcePageProps extends DataSourcePageRemotes, DataSourcePageActions {
  t: (key: AskDataKey) => string
}

/**
 * Render the 1A split-pane 选一份要问的数据 workbench.
 * @param props - remotes, cancel/commit, locale.
 * @returns the gate.
 */
export function DataSourcePage({
  listSources, importSpreadsheet, importSample, previewSource, commit, createAdvanced,
  cancel, onCommitted, onAdvanced, currentBlankSessionId, currentBound, workspaceId,
  sqlite3Missing, t,
}: DataSourcePageProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const errorId = useId()
  const [sources, setSources] = useState<readonly ListedSource[]>([])
  const [freshPreviewId, setFreshPreviewId] = useState<string | undefined>()
  const [previewCache, setPreviewCache] = useState<Readonly<Record<string, ListedPreview | null>>>({})
  const [previewLoadingId, setPreviewLoadingId] = useState<string | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [templateOffer, setTemplateOffer] = useState<AskDataTemplateOffer | undefined>()
  const [pickedId, setPickedId] = useState<string | undefined>(currentBound?.sourceId)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<SourceFilterTab>('all')
  const [showPitfalls, setShowPitfalls] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const replaceId = useRef<string | undefined>(undefined)
  const previewSeqRef = useRef(0)

  const reload = (signal?: AbortSignal): void => {
    void listSources(signal).then((result) => {
      if (signal?.aborted) return
      if (result.ok) setSources(result.value)
    })
  }

  useEffect(() => {
    const controller = new AbortController()
    reload(controller.signal)
    return () => { controller.abort() }
  }, [])

  const fail = (result: Extract<RemoteResult<unknown>, { ok: false }>): void => {
    setError(failureCopy(result.error.code, result.error.details, result.error.message, t))
  }

  const run = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      await task()
    } finally {
      setBusy(false)
    }
  }

  const showPreview = (result: RemoteResult<ListedPreview>): void => {
    if (!result.ok) {
      fail(result)
      return
    }
    const imported = result.value
    setPreviewCache(current => ({ ...current, [imported.source.id]: imported }))
    setFreshPreviewId(imported.source.id)
    setPickedId(imported.source.id)
    setTab('all')
    setQuery('')
    reload()
  }

  const uploadFile = (file: File): void => {
    void run(async () => {
      const bytes = encodeAskDataBytes(await readFileBytes(file))
      showPreview(await importSpreadsheet({
        filename: file.name,
        bytes,
        ...replaceId.current === undefined ? {} : { replaceSourceId: replaceId.current },
      }))
      replaceId.current = undefined
    })
  }

  const startWith = (sourceId: string): void => {
    if (currentBound?.sourceId === sourceId) {
      onCommitted(currentBound.sessionId)
      return
    }
    void run(async () => {
      const result = await commit({
        sourceId,
        ...currentBlankSessionId === undefined ? {} : { sessionId: currentBlankSessionId },
        ...workspaceId === undefined ? {} : { workspaceId },
      })
      if (!result.ok) {
        fail(result)
        return
      }
      onCommitted(result.value.sessionId)
    })
  }

  const freshPreview = freshPreviewId === undefined ? undefined : previewCache[freshPreviewId] ?? undefined

  const orderedSources = useMemo(() => {
    const byId = new Map<string, ListedSource>()
    for (const row of sources) byId.set(row.id, row)
    if (freshPreview !== undefined) {
      const existing = byId.get(freshPreview.source.id)
      byId.set(freshPreview.source.id, {
        ...existing,
        ...freshPreview.source,
        warnings: freshPreview.warnings,
      })
    }
    const all = [...byId.values()]
    const recent = all
      .filter((row): row is ListedSource & { lastUsedAt: string } => row.lastUsedAt !== undefined)
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
    const recentIds = new Set(recent.map(row => row.id))
    const rest = all.filter(row => !recentIds.has(row.id))
    return [...recent, ...rest]
  }, [sources, freshPreview])

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const row of orderedSources) {
      counts.set(row.displayName, (counts.get(row.displayName) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name))
  }, [orderedSources])

  const counts = useMemo(() => {
    let importCount = 0
    let savedCount = 0
    let sampleCount = 0
    for (const row of orderedSources) {
      if (row.kind === 'import') importCount += 1
      else if (row.kind === 'saved') savedCount += 1
      else sampleCount += 1
    }
    return {
      all: orderedSources.length,
      import: importCount,
      saved: savedCount,
      sample: sampleCount,
    }
  }, [orderedSources])

  const normalizedQuery = query.trim().toLowerCase()
  const filteredSources = useMemo(() => orderedSources.filter((row) => {
    if (tab !== 'all' && row.kind !== tab) return false
    if (normalizedQuery === '') return true
    const haystack = `${row.displayName} ${row.databaseHint ?? ''}`.toLowerCase()
    return haystack.includes(normalizedQuery)
  }), [orderedSources, tab, normalizedQuery])

  const selectedSource = resolveSelectedSource(pickedId, freshPreview, orderedSources)
  const selectedId = selectedSource?.id
  const selectedKind = selectedSource?.kind
  const selectedMissing = selectedSource?.missing === true
  const hasCachedPreview = selectedId !== undefined && Object.hasOwn(previewCache, selectedId)

  useEffect(() => {
    if (
      previewSource === undefined
      || selectedId === undefined
      || selectedMissing
      || selectedKind === 'saved'
      || hasCachedPreview
    ) {
      setPreviewLoadingId(undefined)
      return
    }
    const seq = ++previewSeqRef.current
    const controller = new AbortController()
    setPreviewLoadingId(selectedId)
    void previewSource({ sourceId: selectedId }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || previewSeqRef.current !== seq) return
        setPreviewCache(current => ({
          ...current,
          [selectedId]: result.ok ? result.value : null,
        }))
        setPreviewLoadingId(current => current === selectedId ? undefined : current)
      })
      .catch(() => {
        if (controller.signal.aborted || previewSeqRef.current !== seq) return
        setPreviewCache(current => ({ ...current, [selectedId]: null }))
        setPreviewLoadingId(current => current === selectedId ? undefined : current)
      })
    return () => {
      controller.abort()
    }
  }, [previewSource, selectedId, selectedKind, selectedMissing, hasCachedPreview])

  const canStart = !busy && selectedSource !== undefined && !selectedSource.missing

  const selectRow = (row: ListedSource): void => {
    setPickedId(row.id)
    if (freshPreviewId !== undefined && freshPreviewId !== row.id) setFreshPreviewId(undefined)
  }

  const triggerReselect = (sourceId: string): void => {
    replaceId.current = sourceId
    inputRef.current?.click()
  }

  const selectedPreview = selectedId === undefined ? undefined : previewCache[selectedId] ?? undefined
  const activeTables = selectedPreview?.tables
  const activeWarnings = selectedPreview?.warnings ?? selectedSource?.warnings ?? []
  const isFreshImportPreview = selectedId !== undefined && freshPreviewId === selectedId
  const isLoadingPreview = selectedId !== undefined && previewLoadingId === selectedId

  const selectedDisambiguator = selectedSource !== undefined && duplicateNames.has(selectedSource.displayName)
    ? disambiguatorText(selectedSource, t)
    : undefined

  return (
    <div
      className={css.card}
      aria-describedby={error === undefined && sqlite3Missing !== true ? undefined : errorId}
    >
      <div className={css.header}>
        <div className={css.headerText}>
          <h2 className={css.title}>{t('title')}</h2>
          <p className={css.lead}>{t('splitLead')}</p>
        </div>
        <button
          type="button"
          className={css.close}
          aria-label={t('close')}
          onClick={() => { void cancel() }}
        >
          <IconCloseOutlineRegular size={16} />
        </button>
      </div>

      <div className={css.body}>
        <div className={css.leftPane}>
          <div className={css.toolbar}>
            <div className={css.searchBox}>
              <span className={css.searchIcon} aria-hidden>
                <IconSearchOutlineRegular size={14} />
              </span>
              <input
                type="search"
                className={css.searchInput}
                value={query}
                placeholder={t('searchPlaceholder')}
                aria-label={t('searchPlaceholder')}
                onChange={(event) => { setQuery(event.target.value) }}
              />
            </div>
            <div className={css.filterTabs} role="tablist" aria-label={t('allSources')}>
              {(
                [
                  ['all', t('tabAll'), counts.all],
                  ['import', t('tabImport'), counts.import],
                  ['saved', t('tabSaved'), counts.saved],
                  ['sample', t('tabSample'), counts.sample],
                ] as const
              ).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  className={clsx(css.filterTab, tab === key && css.filterTabActive)}
                  onClick={() => { setTab(key) }}
                >
                  {`${label} (${String(count)})`}
                </button>
              ))}
            </div>
          </div>

          <div className={css.list}>
            {filteredSources.length === 0 ? (
              <p className={css.listEmpty}>
                {orderedSources.length === 0 ? t('emptyList') : t('noMatches')}
              </p>
            ) : filteredSources.map((row) => {
              const selected = selectedSource?.id === row.id
              const duplicate = duplicateNames.has(row.displayName)
              return (
                <SourceRow
                  key={row.id}
                  row={row}
                  cachedTables={previewCache[row.id]?.tables}
                  selected={selected}
                  duplicate={duplicate}
                  t={t}
                  onSelect={() => { selectRow(row) }}
                />
              )
            })}
          </div>

          <div className={css.dbStrip}>
            <span className={css.dbStripPrompt}>{t('advancedStrip')}</span>
            <button
              type="button"
              className={css.textLink}
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  const result = await createAdvanced({
                    ...workspaceId === undefined ? {} : { workspaceId },
                  })
                  if (!result.ok) {
                    fail(result)
                    return
                  }
                  onAdvanced(result.value.sessionId)
                })
              }}
            >
              <IconDatabaseOutlineRegular size={14} />
              <span>{t('advanced')}</span>
            </button>
          </div>
        </div>

        <div className={css.rightPane}>
          <div
            className={clsx(css.dropzone, dragActive && css.dropzoneDrag)}
            onDragOver={(event) => {
              if (busy || sqlite3Missing === true) return
              event.preventDefault()
              setDragActive(true)
            }}
            onDragLeave={() => { setDragActive(false) }}
            onDrop={(event) => {
              event.preventDefault()
              setDragActive(false)
              if (busy || sqlite3Missing === true) return
              const file = event.dataTransfer.files[0]
              if (file !== undefined) uploadFile(file)
            }}
          >
            <div className={css.dropzoneTop}>
              <div className={css.dropzoneCopy}>
                <div className={css.dropzoneTitle}>{t('dropzoneTitle')}</div>
                <div className={css.dropzoneRule}>{t('dropzoneRule')}</div>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || sqlite3Missing === true}
                onClick={() => {
                  replaceId.current = undefined
                  inputRef.current?.click()
                }}
              >
                <IconPaperclipOutlineRegular size={14} />
                <span>{t('upload')}</span>
              </Button>
            </div>
            <div className={css.dropzoneLinks}>
              <button
                type="button"
                className={css.textLink}
                disabled={busy}
                onClick={() => {
                  void run(async () => { showPreview(await importSample()) })
                }}
              >
                <IconSparkleRegular size={13} />
                <span>{t('sample')}</span>
              </button>
              <button
                type="button"
                className={clsx(css.textLink, css.textLinkMuted)}
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    setTemplateOffer(await offerAskDataTemplate())
                  })
                }}
              >
                {t('downloadTemplate')}
              </button>
              <button
                type="button"
                className={clsx(css.textLink, css.textLinkMuted)}
                aria-expanded={showPitfalls}
                onClick={() => { setShowPitfalls(current => !current) }}
              >
                <span>{showPitfalls ? t('pitfallsOpen') : t('pitfallsClosed')}</span>
                {showPitfalls
                  ? <IconChevronUpOutlineRegular size={12} />
                  : <IconChevronDownOutlineRegular size={12} />}
              </button>
            </div>
            {showPitfalls ? (
              <div className={css.pitfallBox}>
                <div className={css.pitfallHeading}>{t('pitfallsTitle')}</div>
                <ul className={css.pitfalls}>
                  {PITFALL_KEYS.map(key => (
                    <li key={key}>{t(key)}</li>
                  ))}
                </ul>
                <p className={css.pitfallHint}>{t('templateHint')}</p>
              </div>
            ) : null}
            {templateOffer === 'saved' ? <p className={css.calloutInfo}>{t('templateSaved')}</p> : null}
            {templateOffer === 'copied' ? <p className={css.calloutInfo}>{t('templateCopied')}</p> : null}
            {templateOffer === 'shown' ? (
              <div className={css.templateFallback}>
                <p className={css.helper}>{t('templateCopyFallback')}</p>
                <textarea
                  className={css.templateBody}
                  readOnly
                  value={ASK_DATA_TEMPLATE_CSV.replace(/^\uFEFF/, '')}
                />
              </div>
            ) : null}
          </div>

          <input
            ref={inputRef}
            className={css.hiddenInput}
            type="file"
            accept=".xlsx,.csv"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file === undefined) return
              uploadFile(file)
            }}
          />

          {sqlite3Missing === true ? (
            <p id={errorId} className={css.calloutDanger} role="alert">
              {t('sqlite3Missing')}
            </p>
          ) : null}

          {error !== undefined ? (
            <div className={css.calloutDangerRow}>
              <p
                id={sqlite3Missing === true ? undefined : errorId}
                className={css.errorText}
                role="alert"
              >
                {error}
              </p>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  void run(async () => { showPreview(await importSample()) })
                }}
              >
                {t('useSample')}
              </Button>
            </div>
          ) : null}

          <div className={css.inspector}>
            <div className={css.inspectorKicker}>
              <span>{t('inspectorHeading')}</span>
              {selectedSource !== undefined ? (
                <span className={css.tabular}>
                  {selectedSource.missing
                    ? t('inspectorUnavailable')
                    : inspectorMetaLine(selectedSource, t)}
                </span>
              ) : null}
            </div>

            {selectedSource === undefined ? (
              <p className={css.inspectorEmpty}>{t('inspectorEmpty')}</p>
            ) : (
              <>
                <div className={css.inspectorName}>{selectedSource.displayName}</div>
                {selectedSource.missing ? (
                  <div className={css.calloutDangerRow}>
                    <span className={css.errorText}>{t('inspectorMissingDetail')}</span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || sqlite3Missing === true}
                      onClick={() => { triggerReselect(selectedSource.id) }}
                    >
                      {t('reselect')}
                    </Button>
                  </div>
                ) : isLoadingPreview ? (
                  <p className={css.calloutInfo} role="status">{t('loading')}</p>
                ) : activeTables !== undefined && activeTables.length > 0 ? (
                  <PreviewPanel
                    tables={activeTables}
                    warnings={activeWarnings}
                    {...selectedDisambiguator === undefined ? {} : { note: selectedDisambiguator }}
                    showLimits={isFreshImportPreview}
                    t={t}
                    warningText={id => warningCopy(id, t)}
                  />
                ) : (
                  <div className={css.previewBody}>
                    {activeWarnings.length > 0 ? (
                      <div className={css.calloutWarn} role="note">
                        {activeWarnings.map(id => (
                          <div key={id}>
                            {t('importWarningPrefix')}
                            {warningCopy(id, t)}
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {selectedDisambiguator !== undefined ? (
                      <div className={clsx(css.previewSummary, css.tabular)}>{selectedDisambiguator}</div>
                    ) : null}
                    <p className={css.calloutInfo}>
                      {selectedSource.kind === 'saved'
                        ? t('inspectorNoPreviewSaved')
                        : t('inspectorNoPreview')}
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <div className={css.footer}>
        <div className={css.footerSelected}>
          <span
            className={clsx(
              css.statusDot,
              selectedSource === undefined
                ? css.dotIdle
                : selectedSource.missing
                  ? css.dotErr
                  : css.dotOk,
            )}
            aria-hidden
          />
          {selectedSource === undefined ? (
            <span className={css.footerMuted}>{t('footerNone')}</span>
          ) : (
            <>
              <span className={css.footerLabel}>{t('footerSelected')}</span>
              <strong className={css.footerName} title={selectedSource.displayName}>
                {selectedSource.displayName}
              </strong>
            </>
          )}
        </div>
        <div className={css.footerActions}>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => { void cancel() }}>
            {t('cancel')}
          </Button>
          <button
            type="button"
            className={css.startButton}
            disabled={!canStart}
            onClick={() => {
              if (selectedSource !== undefined && !selectedSource.missing) startWith(selectedSource.id)
            }}
          >
            {t('start')}
          </button>
        </div>
      </div>
    </div>
  )
}

function resolveSelectedSource(
  pickedId: string | undefined,
  preview: ListedPreview | undefined,
  ordered: readonly ListedSource[],
): ListedSource | undefined {
  if (pickedId !== undefined) {
    const found = ordered.find(item => item.id === pickedId)
    if (found !== undefined) return found
    if (preview?.source.id === pickedId) {
      return { ...preview.source, warnings: preview.warnings }
    }
  }
  return ordered.find(item => !item.missing) ?? ordered[0]
}

function sourceFormatLabel(row: ListedSource, t: (key: AskDataKey) => string): string {
  if (row.kind === 'sample') return t('typeSample')
  if (row.kind === 'saved') {
    const fmt = row.sourceFormat?.trim().toLowerCase()
    if (fmt === 'mysql') return t('formatMysql')
    if (fmt === 'postgres' || fmt === 'postgresql') return t('formatPostgres')
    return t('formatDb')
  }
  const fmt = row.sourceFormat?.trim().toLowerCase()
  if (fmt === 'xlsx') return t('formatXlsx')
  if (fmt === 'csv') return t('formatCsv')
  const lower = row.displayName.toLowerCase()
  if (lower.endsWith('.xlsx')) return t('formatXlsx')
  if (lower.endsWith('.csv')) return t('formatCsv')
  return t('typeTable')
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatTimestamp(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(parsed.getFullYear())}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
}

function disambiguatorText(row: ListedSource, t: (key: AskDataKey) => string): string | undefined {
  const parts: string[] = []
  if (row.databaseHint !== undefined && row.databaseHint !== '') parts.push(row.databaseHint)
  if (row.sizeBytes !== undefined) parts.push(formatByteSize(row.sizeBytes))
  if (row.readonly === true) parts.push(t('sourceReadOnly'))
  if (parts.length === 0) {
    const suffix = row.id.replace(/^saved:/, '').slice(-6)
    if (suffix !== '') parts.push(t('sourceIdTag').replace('{id}', suffix))
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function inspectorMetaLine(row: ListedSource, t: (key: AskDataKey) => string): string {
  const parts = [sourceFormatLabel(row, t)]
  if (row.sizeBytes !== undefined) parts.push(formatByteSize(row.sizeBytes))
  const ts = row.lastUsedAt ?? row.updatedAt
  if (ts !== undefined) parts.push(formatTimestamp(ts))
  if (row.kind === 'saved' && row.readonly === true) parts.push(t('sourceReadOnly'))
  return parts.join(' · ')
}

function SourceRow({
  row, cachedTables, selected, duplicate, t, onSelect,
}: {
  row: ListedSource
  cachedTables?: readonly PreviewTable[] | undefined
  selected: boolean
  duplicate: boolean
  t: (key: AskDataKey) => string
  onSelect: () => void
}) {
  const format = sourceFormatLabel(row, t)
  const totalRows = cachedTables?.reduce((sum, table) => sum + table.rowCount, 0)
  const tablesMeta = cachedTables !== undefined && cachedTables.length > 0 && totalRows !== undefined
    ? t('rowMetaTables')
      .replace('{tables}', String(cachedTables.length))
      .replace('{rows}', totalRows.toLocaleString())
    : undefined
  const ts = row.lastUsedAt ?? row.updatedAt
  const timeMeta = ts === undefined ? undefined : formatTimestamp(ts)
  const extraMeta = duplicate ? disambiguatorText(row, t) : row.databaseHint

  return (
    <button
      type="button"
      className={clsx(css.sourceRow, selected && css.sourceRowSelected)}
      aria-pressed={selected}
      title={row.displayName}
      onClick={onSelect}
    >
      <span className={clsx(css.radio, selected && css.radioSelected)} aria-hidden />
      <span className={css.sourceMain}>
        <span className={css.sourceName}>{row.displayName}</span>
        <span className={clsx(css.sourceMeta, css.tabular)}>
          <span className={css.formatMono}>{format}</span>
          {row.missing ? (
            <>
              <span aria-hidden>·</span>
              <span className={css.metaDanger}>{t('missing')}</span>
            </>
          ) : (
            <>
              {tablesMeta !== undefined ? (
                <>
                  <span aria-hidden>·</span>
                  <span>{tablesMeta}</span>
                </>
              ) : null}
              {timeMeta !== undefined ? (
                <>
                  <span aria-hidden>·</span>
                  <span>{timeMeta}</span>
                </>
              ) : null}
              {extraMeta !== undefined ? (
                <>
                  <span aria-hidden>·</span>
                  <span>{extraMeta}</span>
                </>
              ) : null}
              {row.warnings.length > 0 ? (
                <>
                  <span aria-hidden>·</span>
                  <span className={css.metaWarn}>{t('rowHasWarnings')}</span>
                </>
              ) : null}
            </>
          )}
        </span>
      </span>
    </button>
  )
}
