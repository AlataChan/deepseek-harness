/**
 * Settings section for 我的知识库 (3A Persistent Left Directory + Right Document Workspace).
 * Keeps failure states, CRUD, sequential multi-file upload, migration warnings,
 * and document lifecycle polling/actions intact while replacing accordion expansion
 * with a persistent master-detail workspace.
 * @module @deepseek-ai/dsh-experimental-desktop-ask-knowledge/client/LibrarySettingsSection
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AskKnowledgeKey } from './locales.ts'
import { DocumentList } from './DocumentList.tsx'
import { documentNeedsAttention, type DocumentStatusItem } from './DocumentStatus.tsx'
import { formatDocumentCount } from './library-initial.ts'
import css from './LibrarySettingsSection.module.css'

function cx(...parts: readonly (string | false | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ')
}

function formatUpdatedAt(iso: string | undefined): string | undefined {
  if (iso === undefined || iso === '') return undefined
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return undefined
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** One catalog row on the management page. */
export interface SettingsLibrary {
  readonly id: string
  readonly displayName: string
  readonly documentCount?: number
  readonly createdAt?: string
  readonly lastUsedAt?: string
}

/** Remotes the settings section needs. */
export interface LibrarySettingsRemotes {
  listLibraries: () => Promise<{ ok: boolean; value?: readonly SettingsLibrary[] }>
  removeLibrary: (libraryId: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  createLibrary?: (displayName: string) => Promise<{ ok: boolean; value?: SettingsLibrary; error?: { message?: string } }>
  renameLibrary?: (libraryId: string, displayName: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  listDocuments?: (libraryId: string) => Promise<{ ok: boolean; value?: readonly DocumentStatusItem[]; warning?: string }>
  addDocument?: (libraryId: string, file: File) => Promise<void>
  openOriginal?: (item: DocumentStatusItem) => Promise<void>
  viewText?: (item: DocumentStatusItem) => Promise<void>
  viewSources?: (item: DocumentStatusItem) => Promise<void>
  retryStage?: (item: DocumentStatusItem) => Promise<void>
  resumeExtraction?: (item: DocumentStatusItem) => Promise<void>
  cancelProcessing?: (item: DocumentStatusItem) => Promise<void>
  approveBudget?: (item: DocumentStatusItem) => Promise<void>
  deleteDocument?: (item: DocumentStatusItem) => Promise<void>
}

type DocumentLoadState =
  | { readonly state: 'ready'; readonly items: readonly DocumentStatusItem[]; readonly error?: string; readonly warning?: string }
  | { readonly state: 'failed'; readonly error?: string }

type FilterTab = 'all' | 'attention'

/** Maximum number of libraries scanned on cold open for attention discovery (bounded, one-shot). */
const ATTENTION_SCAN_LIMIT = 24
/** Concurrent read-only listDocuments requests during the one-shot cold-open scan. */
const ATTENTION_SCAN_CONCURRENCY = 3

/** Injected remotes and locale. */
export interface LibrarySettingsSectionProps extends LibrarySettingsRemotes {
  t: (key: AskKnowledgeKey) => string
}

/**
 * Render the 3A 我的知识库 master-detail management workspace.
 * @param props - remotes and locale.
 * @returns the section.
 */
export function LibrarySettingsSection({
  listLibraries,
  removeLibrary,
  createLibrary,
  renameLibrary,
  listDocuments,
  addDocument,
  openOriginal,
  viewText,
  viewSources,
  retryStage,
  resumeExtraction,
  cancelProcessing,
  approveBudget,
  deleteDocument,
  t,
}: LibrarySettingsSectionProps) {
  const [rows, setRows] = useState<readonly SettingsLibrary[]>([])
  const [error, setError] = useState<string | undefined>()
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | undefined>()
  const [docMap, setDocMap] = useState<Record<string, DocumentLoadState>>({})
  const [uploading, setUploading] = useState<string | undefined>()
  const [uploadMessage, setUploadMessage] = useState<string | undefined>()
  const [query, setQuery] = useState('')
  const [filterTab, setFilterTab] = useState<FilterTab>('all')
  const [creating, setCreating] = useState(false)
  const [createDraft, setCreateDraft] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renamingId, setRenamingId] = useState<string | undefined>()
  const [renameDraft, setRenameDraft] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)
  const [scanningOthers, setScanningOthers] = useState(false)
  const uploadBusy = useRef(false)

  const mounted = useRef(true)
  const rowsRef = useRef<readonly SettingsLibrary[]>([])
  rowsRef.current = rows
  const settledScanIds = useRef(new Set<string>())
  const inFlightScanIds = useRef(new Set<string>())
  const scanQueueRef = useRef<string[]>([])
  const activeWorkersRef = useRef(0)
  const refreshRef = useRef<(libraryId: string) => Promise<void>>(() => Promise.resolve())
  const requestSequences = useRef(new Map<string, number>())
  const cancellations = useRef(new Set<string>())
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    let current = true
    void listLibraries().then((result) => {
      if (!current) return
      if (result.ok && result.value !== undefined) {
        setRows(result.value)
        setSelectedLibraryId((prev) => {
          if (prev !== undefined && result.value?.some(row => row.id === prev)) return prev
          return result.value?.[0]?.id
        })
      } else {
        setError(t('error.docsFailed'))
      }
    }).catch((caught: unknown) => {
      if (current) setError(caught instanceof Error ? caught.message : t('error.docsFailed'))
    })
    return () => { current = false }
  }, [listLibraries])

  const refreshDocuments = async (libraryId: string) => {
    if (!listDocuments || !mounted.current) return
    const sequence = (requestSequences.current.get(libraryId) ?? 0) + 1
    requestSequences.current.set(libraryId, sequence)
    const isCurrent = () => mounted.current && requestSequences.current.get(libraryId) === sequence
    try {
      const result = await listDocuments(libraryId)
      if (!isCurrent()) return
      if (!result.ok || !result.value) throw new Error(t('error.docsFailed'))
      setDocMap(current => ({
        ...current,
        [libraryId]: {
          state: 'ready',
          items: result.value ?? [],
          ...result.warning === undefined ? {} : { warning: result.warning },
        },
      }))
    } catch (caught) {
      if (!isCurrent()) return
      const message = caught instanceof Error ? caught.message : t('error.docsFailed')
      setDocMap(current => ({
        ...current,
        [libraryId]: current[libraryId]?.state === 'ready'
          ? { ...current[libraryId], error: message }
          : { state: 'failed', error: message },
      }))
    }
  }
  refreshRef.current = refreshDocuments

  useEffect(() => {
    if (!selectedLibraryId || !listDocuments) return
    settledScanIds.current.add(selectedLibraryId)
    void refreshDocuments(selectedLibraryId)
    const timer = setInterval(() => { void refreshDocuments(selectedLibraryId) }, 1500)
    return () => { clearInterval(timer) }
  }, [selectedLibraryId, listDocuments])

  // Single persistent bounded one-shot queue for initially unselected libraries
  // (no per-library polling). IDs are marked in-flight when started and settled
  // only after completion, so row changes (rename/create/remove) during a scan
  // never drop unstarted libraries or strand scanningOthers as true.
  useEffect(() => {
    if (!listDocuments) {
      scanQueueRef.current = []
      setScanningOthers(false)
      return
    }
    const desired = rows.slice(0, ATTENTION_SCAN_LIMIT).map(row => row.id)
    const desiredSet = new Set(desired)
    scanQueueRef.current = scanQueueRef.current.filter(id => desiredSet.has(id) && id !== selectedLibraryId)
    for (const id of desired) {
      if (
        id === selectedLibraryId
        || settledScanIds.current.has(id)
        || inFlightScanIds.current.has(id)
        || scanQueueRef.current.includes(id)
      ) continue
      scanQueueRef.current.push(id)
    }
    const syncScanning = (): void => {
      if (!mounted.current) return
      setScanningOthers(inFlightScanIds.current.size > 0 || scanQueueRef.current.length > 0)
    }
    syncScanning()

    const pump = async (): Promise<void> => {
      activeWorkersRef.current += 1
      try {
        while (mounted.current) {
          const nextId = scanQueueRef.current.shift()
          if (nextId === undefined) return
          if (settledScanIds.current.has(nextId) || inFlightScanIds.current.has(nextId)) {
            syncScanning()
            continue
          }
          inFlightScanIds.current.add(nextId)
          syncScanning()
          try {
            await refreshRef.current(nextId)
            settledScanIds.current.add(nextId)
          } finally {
            inFlightScanIds.current.delete(nextId)
            syncScanning()
          }
        }
      } finally {
        activeWorkersRef.current -= 1
        syncScanning()
      }
    }

    while (
      activeWorkersRef.current < ATTENTION_SCAN_CONCURRENCY
      && scanQueueRef.current.length > 0
    ) {
      void pump()
    }
  }, [rows, listDocuments, selectedLibraryId])

  const attentionCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const [id, entry] of Object.entries(docMap)) {
      if (entry.state === 'failed') {
        counts.set(id, 1)
      } else {
        const needing = entry.items.filter(documentNeedsAttention).length
        if (needing > 0) counts.set(id, needing)
      }
    }
    return counts
  }, [docMap])

  const attentionLibraryCount = useMemo(
    () => rows.filter(row => (attentionCounts.get(row.id) ?? 0) > 0).length,
    [rows, attentionCounts],
  )

  const totalDocs = useMemo(() => {
    let total = 0
    for (const row of rows) {
      const loaded = docMap[row.id]
      if (loaded?.state === 'ready') total += loaded.items.length
      else total += row.documentCount ?? 0
    }
    return total
  }, [rows, docMap])

  const filteredRows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return rows.filter((row) => {
      if (filterTab === 'attention' && (attentionCounts.get(row.id) ?? 0) === 0) return false
      if (needle === '') return true
      return row.displayName.toLowerCase().includes(needle)
    })
  }, [rows, query, filterTab, attentionCounts])

  const selectedRow = useMemo(() => {
    if (selectedLibraryId !== undefined) {
      const exact = rows.find(row => row.id === selectedLibraryId)
      if (exact !== undefined) return exact
    }
    return filteredRows[0] ?? rows[0]
  }, [rows, filteredRows, selectedLibraryId])

  const operate = (
    action: ((item: DocumentStatusItem) => Promise<void>) | undefined,
    kind: 'other' | 'paid' | 'cancel' = 'other',
  ) => action === undefined ? undefined
    : async (item: DocumentStatusItem) => {
      setError(undefined)
      if (kind === 'cancel') cancellations.current.add(item.id)
      else if (kind === 'paid') cancellations.current.delete(item.id)
      try {
        await action(item)
      } catch (caught) {
        if (kind === 'cancel') cancellations.current.delete(item.id)
        if (mounted.current && (kind === 'cancel' || !cancellations.current.has(item.id))) {
          setError(caught instanceof Error ? caught.message : t('error.docsFailed'))
        }
      }
      if (mounted.current && item.libraryId) await refreshDocuments(item.libraryId)
    }

  const handleDeleteDocument = deleteDocument === undefined
    ? undefined
    : async (item: DocumentStatusItem): Promise<void> => {
      const isMounted = (): boolean => mounted.current
      const targetLibraryId = item.libraryId ?? selectedRow?.id
      if (targetLibraryId === undefined) return
      setError(undefined)
      await deleteDocument({ ...item, libraryId: targetLibraryId })
      if (!isMounted()) return
      await refreshDocuments(targetLibraryId)
      const libraries = await listLibraries()
      if (isMounted() && libraries.ok && libraries.value !== undefined) {
        setRows(libraries.value)
      }
    }

  const handleCreate = async (): Promise<void> => {
    if (createLibrary === undefined || createBusy) return
    const trimmed = createDraft.trim()
    if (trimmed === '') return
    setCreateBusy(true)
    setError(undefined)
    try {
      const result = await createLibrary(trimmed)
      if (!mounted.current) return
      if (!result.ok || result.value === undefined) {
        setError(result.error?.message ?? t('settings.createFailed'))
        return
      }
      const created = result.value
      setRows(current => [created, ...current.filter(item => item.id !== created.id)])
      setSelectedLibraryId(created.id)
      setCreating(false)
      setCreateDraft('')
      setFilterTab('all')
    } catch (caught: unknown) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : t('settings.createFailed'))
    } finally {
      if (mounted.current) setCreateBusy(false)
    }
  }

  const handleRename = async (): Promise<void> => {
    if (renameLibrary === undefined || renamingId === undefined || renameBusy) return
    const trimmed = renameDraft.trim()
    if (trimmed === '') return
    setRenameBusy(true)
    setError(undefined)
    try {
      const result = await renameLibrary(renamingId, trimmed)
      if (!mounted.current) return
      if (!result.ok) {
        setError(result.error?.message ?? t('picker.renameFailed'))
        return
      }
      setRows(current => current.map(item => (
        item.id === renamingId ? { ...item, displayName: trimmed } : item
      )))
      setRenamingId(undefined)
    } catch (caught: unknown) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : t('picker.renameFailed'))
    } finally {
      if (mounted.current) setRenameBusy(false)
    }
  }

  const handleRemove = (row: SettingsLibrary): void => {
    setMenuOpen(false)
    if (uploading === row.id) return
    void removeLibrary(row.id).then((result) => {
      if (!mounted.current) return
      if (result.ok) {
        setError(undefined)
        const remaining = rowsRef.current.filter(item => item.id !== row.id)
        setRows(current => current.filter(item => item.id !== row.id))
        setSelectedLibraryId(current => (current === row.id ? remaining[0]?.id : current))
        setDocMap((current) => {
          if (!(row.id in current)) return current
          const { [row.id]: _dropped, ...rest } = current
          return rest
        })
        if (renamingId === row.id) setRenamingId(undefined)
        return
      }
      setError(result.error?.message ?? t('settings.removeFailed'))
    }).catch((caught: unknown) => {
      if (mounted.current) setError(caught instanceof Error ? caught.message : t('settings.removeFailed'))
    })
  }

  const summaryText = attentionLibraryCount > 0
    ? t('settings.summaryStatsAttention')
      .replace('{libraries}', String(rows.length))
      .replace('{docs}', String(totalDocs))
      .replace('{attention}', String(attentionLibraryCount))
    : t('settings.summaryStats')
      .replace('{libraries}', String(rows.length))
      .replace('{docs}', String(totalDocs))

  const selectedDocs = selectedRow === undefined ? undefined : docMap[selectedRow.id]
  const selectedDocCount = selectedDocs?.state === 'ready'
    ? selectedDocs.items.length
    : selectedRow?.documentCount
  const selectedAttention = selectedRow === undefined ? 0 : (attentionCounts.get(selectedRow.id) ?? 0)
  const selectedUpdated = formatUpdatedAt(selectedRow?.lastUsedAt ?? selectedRow?.createdAt)

  const detailMenuItems: MenuEntry[] = selectedRow === undefined ? [] : [
    ...renameLibrary === undefined ? [] : [
      {
        id: 'rename',
        label: t('picker.rename'),
        icon: <IconEditOutlineRegular size={14} />,
        disabled: uploading === selectedRow.id,
      },
      { type: 'separator' as const, id: 'sep' },
    ],
    {
      id: 'remove',
      label: t('settings.remove'),
      icon: <IconTrashOutlineRegular size={14} />,
      danger: true,
      disabled: uploading === selectedRow.id,
    },
  ]

  return (
    <section className={css.section}>
      <div className={css.topBar}>
        <div className={css.topTitleGroup}>
          <h2 className={css.title}>{t('settings.section')}</h2>
          <span className={cx(css.stats, css.tabular)}>{summaryText}</span>
        </div>
        {createLibrary !== undefined && (
          <Button
            variant="primary"
            size="sm"
            disabled={createBusy}
            onClick={() => {
              setCreating(current => !current)
              setCreateDraft('')
              setError(undefined)
            }}
          >
            <IconPlusOutlineRegular size={13} />
            <span>{t('settings.newLibrary')}</span>
          </Button>
        )}
      </div>

      {creating && createLibrary !== undefined && (
        <form
          className={css.createBar}
          onSubmit={(event) => {
            event.preventDefault()
            void handleCreate()
          }}
        >
          <input
            type="text"
            className={css.inlineInput}
            value={createDraft}
            placeholder={t('settings.createPlaceholder')}
            aria-label={t('settings.createPlaceholder')}
            disabled={createBusy}
            onChange={(event) => { setCreateDraft(event.target.value) }}
          />
          <Button
            variant="primary"
            size="sm"
            type="submit"
            disabled={createBusy || createDraft.trim() === ''}
          >
            {t('settings.createConfirm')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={createBusy}
            onClick={() => {
              setCreating(false)
              setCreateDraft('')
            }}
          >
            {t('picker.renameCancel')}
          </Button>
        </form>
      )}

      {uploadMessage !== undefined && <p className={css.statusBanner} role="status">{uploadMessage}</p>}
      {error !== undefined && <p className={css.errorBanner} role="alert">{error}</p>}

      <div className={css.workspace}>
        <div className={css.rail}>
          <div className={css.railControls}>
            <div className={css.searchBox}>
              <span className={css.searchIcon} aria-hidden>
                <IconSearchOutlineRegular size={13} />
              </span>
              <input
                type="search"
                className={css.searchInput}
                value={query}
                placeholder={t('settings.searchPlaceholder')}
                aria-label={t('settings.searchPlaceholder')}
                onChange={(event) => { setQuery(event.target.value) }}
              />
            </div>

            <div className={css.filterTabs} role="tablist" aria-label={t('settings.section')}>
              <button
                type="button"
                role="tab"
                aria-selected={filterTab === 'all'}
                className={cx(css.filterTab, filterTab === 'all' && css.filterTabActive)}
                onClick={() => { setFilterTab('all') }}
              >
                {t('settings.filterAll')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filterTab === 'attention'}
                className={cx(css.filterTab, filterTab === 'attention' && css.filterTabActive)}
                onClick={() => { setFilterTab('attention') }}
              >
                <span>{t('settings.filterAttention')}</span>
                {attentionLibraryCount > 0 && (
                  <span className={cx(css.filterBadge, css.tabular)}>{attentionLibraryCount}</span>
                )}
              </button>
            </div>
          </div>

          <ul className={css.list}>
            {scanningOthers && filterTab === 'attention' && (
              <li className={css.railScanNote} role="status">{t('settings.scanChecking')}</li>
            )}
            {rows.length > ATTENTION_SCAN_LIMIT && filterTab === 'attention' && !scanningOthers && (
              <li className={css.railScanNote}>
                {t('settings.scanCappedNote').replace('{count}', String(ATTENTION_SCAN_LIMIT))}
              </li>
            )}
            {rows.length === 0 ? (
              <li className={css.railEmpty}>{t('settings.emptyLibraries')}</li>
            ) : filteredRows.length === 0 ? (
              <li className={css.railEmpty}>
                {scanningOthers && filterTab === 'attention' ? t('settings.scanChecking') : t('settings.noMatches')}
              </li>
            ) : (
              filteredRows.map((row) => {
                const isSelected = selectedRow?.id === row.id
                const loaded = docMap[row.id]
                const scanFailed = loaded?.state === 'failed'
                const count = loaded?.state === 'ready' ? loaded.items.length : row.documentCount
                const attention = attentionCounts.get(row.id) ?? 0
                const countText = count === undefined
                  ? undefined
                  : formatDocumentCount(t('picker.documentCount'), count)
                const dotClass = scanFailed
                  ? css.railDotError
                  : attention > 0
                    ? css.railDotWarn
                    : loaded?.state === 'ready'
                      ? css.railDotOk
                      : css.railDotMuted
                return (
                  <li key={row.id} className={css.railItem}>
                    <button
                      type="button"
                      className={cx(css.railButton, isSelected && css.railButtonSelected)}
                      aria-pressed={isSelected}
                      title={row.displayName}
                      onClick={() => {
                        setSelectedLibraryId(row.id)
                        setMenuOpen(false)
                        setRenamingId(undefined)
                      }}
                    >
                      <span className={cx(css.railDot, dotClass)} aria-hidden />
                      <span className={css.railText}>
                        <span className={css.railName}>{row.displayName}</span>
                        <span className={cx(css.railMeta, css.tabular)}>
                          <span>{t('picker.typeLibrary')}</span>
                          {countText !== undefined && (
                            <>
                              <span aria-hidden>·</span>
                              <span>{countText}</span>
                            </>
                          )}
                          {scanFailed ? (
                            <span className={css.railErrorText}>{t('settings.scanFailedBadge')}</span>
                          ) : attention > 0 ? (
                            <span className={css.railWarnText}>
                              {t('settings.attentionCount').replace('{count}', String(attention))}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })
            )}
          </ul>
        </div>

        <div className={css.detail}>
          {selectedRow === undefined ? (
            <div className={css.detailEmpty}>
              <p className={css.detailEmptyText}>
                {rows.length === 0 ? t('settings.emptyLibraries') : t('settings.selectLibraryPrompt')}
              </p>
            </div>
          ) : (
            <>
              <div className={css.detailHeader}>
                <div className={css.detailTitleBlock}>
                  {renamingId === selectedRow.id ? (
                    <form
                      className={css.renameForm}
                      onSubmit={(event) => {
                        event.preventDefault()
                        void handleRename()
                      }}
                    >
                      <input
                        type="text"
                        className={css.inlineInput}
                        value={renameDraft}
                        placeholder={t('picker.renamePlaceholder')}
                        aria-label={t('picker.renamePlaceholder')}
                        disabled={renameBusy}
                        onChange={(event) => { setRenameDraft(event.target.value) }}
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        type="submit"
                        disabled={renameBusy || renameDraft.trim() === ''}
                      >
                        {t('picker.renameSave')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={renameBusy}
                        onClick={() => { setRenamingId(undefined) }}
                      >
                        {t('picker.renameCancel')}
                      </Button>
                    </form>
                  ) : (
                    <>
                      <h3 className={css.detailTitle}>{selectedRow.displayName}</h3>
                      <div className={cx(css.detailMeta, css.tabular)}>
                        {selectedDocCount !== undefined && (
                          <span>
                            {t('settings.detailMeta').replace('{count}', String(selectedDocCount))}
                          </span>
                        )}
                        {selectedAttention > 0 ? (
                          <span className={css.detailMetaWarn}>
                            {t('settings.attentionCount').replace('{count}', String(selectedAttention))}
                          </span>
                        ) : selectedDocs?.state === 'ready' && selectedDocs.items.length > 0 ? (
                          <span className={css.detailMetaOk}>{t('settings.detailReady')}</span>
                        ) : null}
                        {selectedUpdated !== undefined && (
                          <span>{t('settings.detailUpdated').replace('{time}', selectedUpdated)}</span>
                        )}
                      </div>
                    </>
                  )}
                </div>

                <div className={css.detailActions}>
                  {addDocument !== undefined && (
                    <label
                      className={cx(
                        css.upload,
                        uploading !== undefined && css.uploadDisabled,
                      )}
                    >
                      <IconPlusOutlineRegular size={13} />
                      <span>
                        {uploading === selectedRow.id ? t('batchRunning') : t('settings.addDocuments')}
                      </span>
                      <input
                        type="file"
                        multiple
                        aria-label={`${t('settings.addDocuments')}: ${selectedRow.displayName}`}
                        disabled={uploading !== undefined}
                        className={css.fileInput}
                        onChange={(event) => {
                          const targetRow = selectedRow
                          const files = Array.from(event.currentTarget.files ?? [])
                          event.currentTarget.value = ''
                          if (files.length === 0 || uploadBusy.current) return
                          uploadBusy.current = true
                          setUploading(targetRow.id)
                          setSelectedLibraryId(targetRow.id)
                          setError(undefined)
                          setUploadMessage(undefined)
                          void (async () => {
                            const failures: string[] = []
                            let added = 0
                            try {
                              for (const file of files) {
                                try {
                                  await addDocument(targetRow.id, file)
                                  added += 1
                                } catch (caught) {
                                  failures.push(`${file.name}: ${caught instanceof Error ? caught.message : t('ingest.failed')}`)
                                }
                                if (!mounted.current) break
                                await refreshDocuments(targetRow.id)
                              }
                              const result = await listLibraries()
                              if (mounted.current) {
                                if (result.ok && result.value !== undefined) setRows(result.value)
                                setUploadMessage(t('settings.addedDocuments').replace('{count}', String(added)))
                                if (failures.length > 0) setError(failures.join('\n'))
                              }
                            } catch (caught) {
                              if (mounted.current) {
                                setError(caught instanceof Error ? caught.message : t('error.docsFailed'))
                              }
                            } finally {
                              uploadBusy.current = false
                              if (mounted.current) setUploading(undefined)
                            }
                          })()
                        }}
                      />
                    </label>
                  )}

                  <Menu
                    open={menuOpen}
                    portal
                    compact
                    autoFocus
                    align="end"
                    onClose={() => { setMenuOpen(false) }}
                    onSelect={(itemId) => {
                      if (itemId === 'rename') {
                        setMenuOpen(false)
                        setRenamingId(selectedRow.id)
                        setRenameDraft(selectedRow.displayName)
                        setError(undefined)
                      } else if (itemId === 'remove') {
                        handleRemove(selectedRow)
                      }
                    }}
                    items={detailMenuItems}
                    anchor={(
                      <button
                        type="button"
                        className={css.moreBtn}
                        aria-label={t('settings.moreActions')}
                        aria-expanded={menuOpen}
                        onClick={() => { setMenuOpen(current => !current) }}
                      >
                        <IconEllipsisOutlineRegular size={15} />
                      </button>
                    )}
                  />
                </div>
              </div>

              <div className={css.detailBody}>
                {listDocuments !== undefined && (
                  <>
                    {selectedDocs?.state === 'ready' && selectedDocs.warning && (
                      <p className={css.errorBanner} role="alert">
                        {t('docs.migrationWarning').replace('{error}', selectedDocs.warning)}
                      </p>
                    )}
                    {selectedDocs?.state === 'ready' ? (
                      <DocumentList
                        items={selectedDocs.items}
                        t={t}
                        onOpenOriginal={operate(openOriginal)}
                        onViewText={operate(viewText)}
                        onViewSources={operate(viewSources)}
                        onRetry={operate(retryStage, 'paid')}
                        onResume={operate(resumeExtraction, 'paid')}
                        onCancel={operate(cancelProcessing, 'cancel')}
                        onApproveBudget={operate(approveBudget, 'paid')}
                        onDelete={handleDeleteDocument}
                      />
                    ) : selectedDocs?.state !== 'failed' ? (
                      <p className={css.loadingText} role="status">{t('docs.loading')}</p>
                    ) : null}
                    {selectedDocs?.error && (
                      <p className={css.errorBanner} role="alert">{selectedDocs.error}</p>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  )
}
