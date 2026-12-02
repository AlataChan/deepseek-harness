/**
 * Library picker (2A Master-Detail Library & Docs Modal).
 * Occupies conversation.askKnowledge.picker, never askData.gate.
 * Rendered as ui-primitives headless Modal. Left column searches libraries and
 * isolates destructive delete inside a portaled Menu. Right column previews the
 * selected library's documents with a whole-library vs selected-documents switch
 * and an inline batch-upload view. The choose-file control keeps a transparent
 * file input over the visible button (no HTML accept, native listeners) so Tauri
 * WebView can open the native picker.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconLoadingOutlineRegular,
  IconPaperclipOutlineRegular,
  IconPlusOutlineRegular,
  IconQueueOutlineRegular,
  IconSearchOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  ingestFilenameExtension,
  ingestFilenameStem,
  isAcceptedIngestExtension,
  isDefaultLibraryName,
  uploadLibraryDocument,
  unusedLibraryName,
} from './ingest-file.ts'
import type { AskKnowledgeSelectionItem } from './AskKnowledgeDock.tsx'
import type { DocumentStatusItem } from './DocumentStatus.tsx'
import type { AskKnowledgeKey } from './locales.ts'
import { formatDocumentCount } from './library-initial.ts'
import css from './LibraryPicker.module.css'

function cx(...parts: readonly (string | false | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ')
}

/** One catalog row the picker can hang. */
export interface PickerLibrary {
  readonly id: string
  readonly displayName: string
  readonly documentCount?: number
  readonly createdAt?: string
  readonly lastUsedAt?: string
  readonly missing?: boolean
}

/** Result of `finishAskKnowledgeIngest` as the picker reads it. */
export interface PickerIngestResult {
  readonly status: 'applied' | 'deferred' | 'failed'
  readonly deferredCount?: number
  readonly rawRelPath?: string
  readonly error?: string
}

/** One file's place in the queued batch. */
type BatchState = 'queued' | 'running' | 'done' | 'failed'

/** One queued file with its own outcome. */
interface BatchEntry {
  readonly name: string
  readonly state: BatchState
  readonly reason?: string
}

/** What one file's ingest settled as. */
type IngestOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'retained' }
  | { readonly kind: 'deferred' }
  | { readonly kind: 'failed'; readonly reason: string }

type PickerStatusTone = 'neutral' | 'active' | 'warn' | 'error'

interface PickerDocumentLifecycle {
  readonly key: AskKnowledgeKey
  readonly tone: PickerStatusTone
}

interface PickerDocument {
  readonly id: string
  readonly name: string
  readonly extSource: string
  readonly searchable: boolean
  readonly lifecycle?: PickerDocumentLifecycle
  readonly legacyPath?: string
}

interface DocsLoadState {
  readonly status: 'loading' | 'ready' | 'failed'
  readonly items: readonly PickerDocument[]
  readonly error?: string
}

/* v8 ignore next 3 -- closed DocumentStatusItem status union */
function assertNeverStatus(value: never): never {
  throw new Error(`unreachable document status: ${String(value)}`)
}

function pickerLifecycle(item: DocumentStatusItem): PickerDocumentLifecycle | undefined {
  switch (item.status) {
    case 'active':
    case 'queued':
      if (item.stage === 'conversion') return { key: 'docs.statusConverting', tone: 'active' }
      if (item.stage === 'chunking') return { key: 'docs.statusChunking', tone: 'active' }
      return { key: 'docs.statusEnriching', tone: 'active' }
    case 'paused':
      return {
        key: item.stage === 'awaiting_approval' ? 'docs.statusAwaitingApproval' : 'docs.statusPaused',
        tone: 'warn',
      }
    case 'failed':
      return { key: 'docs.statusFailed', tone: 'error' }
    case 'completed':
      return item.wikiReady === true
        ? { key: 'docs.statusCompleted', tone: 'neutral' }
        : { key: 'docs.statusWikiIncomplete', tone: 'warn' }
    case 'cancelled':
      return { key: 'docs.statusCancelled', tone: 'neutral' }
    case 'retained':
      if (item.searchable) return undefined
      return {
        key: item.originalAvailable ? 'docs.originalSaved' : 'docs.originalUnavailable',
        tone: item.originalAvailable ? 'neutral' : 'warn',
      }
    /* v8 ignore next -- closed DocumentStatusItem status union */
    default:
      return assertNeverStatus(item.status)
  }
}

function toModernPickerDoc(item: DocumentStatusItem): PickerDocument {
  const trimmed = item.filename.trim()
  const isLegacyRaw = !item.originalAvailable && item.id === item.filename && trimmed.startsWith('raw/')
  const name = trimmed === ''
    ? documentLabel(item.id)
    : isLegacyRaw
      ? documentLabel(trimmed)
      : trimmed
  const lifecycle = pickerLifecycle(item)
  return {
    id: item.id,
    name,
    extSource: trimmed === '' ? item.id : trimmed,
    searchable: item.searchable,
    ...lifecycle === undefined ? {} : { lifecycle },
  }
}

function toLegacyPickerDoc(path: string): PickerDocument {
  return {
    id: path,
    name: documentLabel(path),
    extSource: path,
    searchable: true,
    legacyPath: path,
  }
}

function toSelectionItem(doc: PickerDocument): AskKnowledgeSelectionItem {
  return doc.legacyPath ?? { id: doc.id, name: doc.name }
}

function lifecycleToneClass(tone: PickerStatusTone): string | undefined {
  if (tone === 'active') return css.docMetaActive
  if (tone === 'warn') return css.docMetaWarn
  if (tone === 'error') return css.docMetaError
  return undefined
}

// A new library, and a row still untitled, take the first SUCCESSFUL file's
// stem; every later file in the batch leaves the name alone.
function shouldNameFromStem(library: PickerLibrary | undefined, untitled: string): boolean {
  return library === undefined || isDefaultLibraryName(library.displayName, untitled)
}

function updateBatchEntry(
  entries: readonly BatchEntry[],
  index: number,
  patch: { state: BatchState; reason?: string },
): readonly BatchEntry[] {
  return entries.map((entry, at) => at === index ? { ...entry, ...patch } : entry)
}

/**
 * Display name of one vault document path: `raw/name.md` reads as `name`.
 * @param path - vault-relative document path.
 * @returns the label shown in the document list.
 */
export function documentLabel(path: string): string {
  return path.replace(/^raw\//, '').replace(/\.md$/i, '')
}

function documentExtTag(path: string, fallback: string): string {
  const cleaned = path.replace(/^raw\//, '')
  const match = /\.([a-z0-9]{1,8})$/i.exec(cleaned)
  return match?.[1] ? match[1].toUpperCase() : fallback
}

function formatLibraryDate(iso: string | undefined): string | undefined {
  if (iso === undefined || iso === '') return undefined
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return undefined
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function BatchGlyph({ state }: { state: BatchState }) {
  const className = state === 'running' ? `${css.batchGlyph} ${css.batchSpin}` : css.batchGlyph
  const Icon = state === 'queued'
    ? IconQueueOutlineRegular
    : state === 'running'
      ? IconLoadingOutlineRegular
      : state === 'done'
        ? IconCheckOutlineRegular
        : IconCloseOutlineRegular
  return <span className={className} aria-hidden><Icon size={14} /></span>
}

function batchEntryText(entry: BatchEntry, t: (key: AskKnowledgeKey) => string): string {
  /* v8 ignore next -- the driver writes every failed entry with its reason */
  if (entry.state === 'failed') return entry.reason ?? t('ingest.failed')
  if (entry.state === 'done') return entry.reason ?? t('batchDone')
  if (entry.state === 'running') return t('batchRunning')
  return t('batchQueued')
}

/** Remotes the picker needs. */
export interface LibraryPickerRemotes {
  listLibraries: () => Promise<{ ok: boolean; value?: readonly PickerLibrary[]; error?: { message?: string } }>
  createLibrary: (displayName: string) => Promise<{ ok: boolean; value?: PickerLibrary; error?: { message?: string } }>
  attach: (libraryId: string) => Promise<{ ok: boolean; value?: { readonly sessionId?: string }; error?: { message?: string } }>
  renameLibrary: (libraryId: string, displayName: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  removeLibrary: (libraryId: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  listDocuments?: (libraryId: string) => Promise<{
    ok: boolean
    value?: readonly DocumentStatusItem[]
    warning?: string
    error?: { message?: string }
  }>
  listLibraryDocuments: (libraryId: string) => Promise<{ ok: boolean; value?: readonly string[]; error?: { message?: string } }>
  beginIngest: (libraryId: string, filename: string) => Promise<{ ok: boolean; value?: string; error?: { message?: string } }>
  appendIngestChunk: (handle: string, bytes: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  finishIngest: (handle: string) => Promise<{ ok: boolean; value?: PickerIngestResult; error?: { message?: string } }>
  abortIngest?: (handle: string) => Promise<{ ok: boolean; error?: { message?: string } }>
}

/** Injected actions and remotes. */
export interface LibraryPickerInjected extends LibraryPickerRemotes {
  close: () => void
  /** Record the documents focused in this gesture for the attached session's composer dock. */
  rememberSelection: (docs: readonly AskKnowledgeSelectionItem[], sessionId?: string) => void
}

/** Picker props. */
export interface LibraryPickerProps extends LibraryPickerInjected {
  t: (key: AskKnowledgeKey) => string
}

/**
 * Operator-facing text for a failed or empty finish.
 * @param finished - remote result of `finishIngest`.
 * @param fallback - generic failure copy.
 * @param timeout - copy when the carrier timed out.
 * @returns the message to show.
 */
export function ingestFinishError(
  finished: { ok: boolean; value?: PickerIngestResult; error?: { message?: string } },
  fallback: string,
  timeout: string,
): string {
  if (!finished.ok || finished.value === undefined) {
    const message = finished.error?.message ?? fallback
    return message.includes('timed out') ? timeout : message
  }
  if (finished.value.status === 'failed') {
    const detail = finished.value.error?.trim()
    if (detail !== undefined && detail !== '') {
      return detail.includes('timed out') ? timeout : detail
    }
    return fallback
  }
  return fallback
}

/**
 * Render the 2A master-detail knowledge-library picker modal.
 * @param props - remotes, close, rememberSelection, and locale.
 * @returns the picker modal.
 */
export function LibraryPicker({
  listLibraries,
  createLibrary,
  attach,
  renameLibrary,
  removeLibrary,
  listDocuments,
  listLibraryDocuments,
  beginIngest,
  appendIngestChunk,
  finishIngest,
  abortIngest,
  rememberSelection,
  close,
  t,
}: LibraryPickerProps) {
  const [rows, setRows] = useState<readonly PickerLibrary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>()
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [rightMode, setRightMode] = useState<'docs' | 'upload'>('docs')
  const [uploadNew, setUploadNew] = useState(false)
  const [scope, setScope] = useState<'whole' | 'selected'>('whole')
  const [showRules, setShowRules] = useState(false)
  const [openMenuId, setOpenMenuId] = useState<string | undefined>()
  const [renamingId, setRenamingId] = useState<string | undefined>()
  const [renameDraft, setRenameDraft] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)
  const [ingesting, setIngesting] = useState(false)
  const [attaching, setAttaching] = useState(false)
  const [batch, setBatch] = useState<readonly BatchEntry[]>([])
  const [docsByLibrary, setDocsByLibrary] = useState<Record<string, DocsLoadState>>({})
  const [chosen, setChosen] = useState<readonly string[]>([])

  const fileInputId = useId()
  const errorId = useId()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const draftRef = useRef<PickerLibrary | undefined>(undefined)
  const targetRef = useRef<PickerLibrary | undefined>(undefined)
  const createPromise = useRef<Promise<PickerLibrary | undefined> | undefined>(undefined)
  const docsSeqRef = useRef(0)
  const attachBusyRef = useRef(false)
  const rowsRef = useRef<readonly PickerLibrary[]>([])
  rowsRef.current = rows

  useEffect(() => {
    let cancelled = false
    void listLibraries().then((result) => {
      if (cancelled) return
      if (result.ok && result.value !== undefined) {
        setRows(result.value)
        setSelectedId(current => current ?? result.value?.[0]?.id)
      } else {
        setError(result.error?.message ?? t('error.noKey'))
      }
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [listLibraries, t])

  const filteredRows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return rows
    return rows.filter(row => row.displayName.toLowerCase().includes(needle))
  }, [rows, query])

  const selectedRow = useMemo(() => {
    if (selectedId !== undefined) {
      const exact = rows.find(row => row.id === selectedId)
      if (exact !== undefined) return exact
    }
    return filteredRows[0] ?? rows[0]
  }, [rows, filteredRows, selectedId])

  const activeLibraryId = selectedRow?.id

  // Always clear focus markers and reset to whole-library default whenever the
  // active library changes (selection, menu actions, removal, or search filter).
  useEffect(() => {
    setScope('whole')
    setChosen([])
  }, [activeLibraryId])

  useEffect(() => {
    if (activeLibraryId === undefined) return
    const seq = ++docsSeqRef.current
    setDocsByLibrary(current => ({
      ...current,
      [activeLibraryId]: current[activeLibraryId]?.status === 'ready'
        ? current[activeLibraryId]
        : { status: 'loading', items: [] },
    }))
    const request = listDocuments !== undefined
      ? listDocuments(activeLibraryId).then(result => (
        result.ok && result.value !== undefined
          ? { ok: true as const, items: result.value.map(toModernPickerDoc) }
          : { ok: false as const, error: result.error?.message }
      ))
      : listLibraryDocuments(activeLibraryId).then(result => (
        result.ok && result.value !== undefined
          ? { ok: true as const, items: result.value.map(toLegacyPickerDoc) }
          : { ok: false as const, error: result.error?.message }
      ))
    void request.then((result) => {
      if (docsSeqRef.current !== seq) return
      if (result.ok) {
        setDocsByLibrary(current => ({
          ...current,
          [activeLibraryId]: { status: 'ready', items: result.items },
        }))
      } else {
        setDocsByLibrary(current => ({
          ...current,
          [activeLibraryId]: {
            status: 'failed',
            items: [],
            error: result.error ?? t('error.docsFailed'),
          },
        }))
      }
    })
  }, [activeLibraryId, listDocuments, listLibraryDocuments, t])

  const hang = async (libraryId: string, docs: readonly AskKnowledgeSelectionItem[] = []) => {
    if (attachBusyRef.current) return
    attachBusyRef.current = true
    setAttaching(true)
    setError(undefined)
    try {
      const result = await attach(libraryId)
      if (result.ok) {
        const attachedSessionId = result.value?.sessionId
        if (attachedSessionId === undefined) rememberSelection(docs)
        else rememberSelection(docs, attachedSessionId)
        close()
      } else {
        setError(result.error?.message ?? t('error.unbound'))
      }
    } finally {
      attachBusyRef.current = false
      setAttaching(false)
    }
  }

  const ensureDraft = (): Promise<PickerLibrary | undefined> => {
    if (draftRef.current !== undefined) return Promise.resolve(draftRef.current)
    if (createPromise.current !== undefined) return createPromise.current
    createPromise.current = createLibrary(
      unusedLibraryName(rows.map(row => row.displayName), t('picker.create')),
    ).then((result) => {
      createPromise.current = undefined
      if (result.ok && result.value !== undefined) {
        draftRef.current = result.value
        return result.value
      }
      setError(result.error?.message ?? t('error.noKey'))
      setRightMode('docs')
      setUploadNew(false)
      return undefined
    })
    return createPromise.current
  }

  const ingestOne = async (
    file: File,
    library: PickerLibrary,
    nameFromStem: boolean,
  ): Promise<IngestOutcome> => {
    const finished = await uploadLibraryDocument(
      {
        beginIngest,
        appendIngestChunk,
        finishIngest,
        ...abortIngest === undefined ? {} : { abortIngest },
      },
      library.id,
      file,
      t('ingest.failed'),
    )
    if (!finished.ok || finished.value === undefined || finished.value.status === 'failed') {
      return { kind: 'failed', reason: ingestFinishError(finished, t('ingest.failed'), t('ingest.timeout')) }
    }
    if (finished.value.status === 'deferred' && !finished.value.rawRelPath) return { kind: 'deferred' }
    if (nameFromStem) {
      const stem = ingestFilenameStem(file.name)
      await renameLibrary(
        library.id,
        unusedLibraryName(
          rows.map(row => row.displayName),
          stem === '' ? t('picker.create') : stem,
        ),
      )
    }
    return { kind: finished.value.status === 'deferred' ? 'retained' : 'applied' }
  }

  const ingestBatch = async (files: readonly File[]): Promise<void> => {
    setIngesting(true)
    setError(undefined)
    setBatch(files.map(file => ({ name: file.name, state: 'queued' as const })))
    let target = targetRef.current
    let nameFromStem = shouldNameFromStem(target, t('picker.create'))
    let boundId: string | undefined
    try {
      for (const [index, file] of files.entries()) {
        setBatch(current => updateBatchEntry(current, index, { state: 'running' }))
        // Screen the name before any catalog write, so an unsupported file
        // cannot leave an empty library behind.
        if (!isAcceptedIngestExtension(ingestFilenameExtension(file.name))) {
          setBatch(current => updateBatchEntry(current, index, {
            state: 'failed',
            reason: t('error.unsupportedType'),
          }))
          continue
        }
        if (target === undefined) {
          target = await ensureDraft()
          if (target === undefined) return
        }
        let outcome: IngestOutcome
        try {
          outcome = await ingestOne(file, target, nameFromStem)
        } catch (caught: unknown) {
          // One unreadable file must not abort the rest of the queue.
          outcome = {
            kind: 'failed',
            reason: caught instanceof Error ? caught.message : t('ingest.failed'),
          }
        }
        if (outcome.kind === 'applied' || outcome.kind === 'retained') {
          nameFromStem = false
          boundId = target.id
          setBatch(current => updateBatchEntry(current, index, {
            state: 'done',
            ...outcome.kind === 'retained' ? { reason: t('ingest.retained') } : {},
          }))
          continue
        }
        // Legacy deferred proposals have no searchable raw publication.
        const reason = outcome.kind === 'deferred' ? t('ingest.deferred') : outcome.reason
        setBatch(current => updateBatchEntry(current, index, { state: 'failed', reason }))
      }
    } finally {
      setIngesting(false)
    }
    if (boundId !== undefined) await hang(boundId, [])
  }
  const ingestBatchRef = useRef(ingestBatch)
  ingestBatchRef.current = ingestBatch

  const skipEmpty = async () => {
    if (attachBusyRef.current) return
    if (targetRef.current !== undefined) {
      await hang(targetRef.current.id, [])
      return
    }
    const library = await ensureDraft()
    if (library !== undefined) await hang(library.id, [])
  }

  useEffect(() => {
    if (rightMode !== 'upload') return
    const el = fileInputRef.current
    /* v8 ignore next -- Modal mounts the file input before this upload-mode effect */
    if (el === null) return
    let cancelled = false
    let ignoreEmpty = false
    let busy = false
    const deliver = (): void => {
      if (cancelled) {
        cancelled = false
        ignoreEmpty = false
        busy = false
        el.value = ''
        return
      }
      if (busy) return
      const files = [...el.files ?? []]
      if (files.length === 0) {
        if (ignoreEmpty) return
        setError(t('error.emptyPick'))
        return
      }
      busy = true
      ignoreEmpty = true
      el.value = ''
      queueMicrotask(() => { busy = false })
      void ingestBatchRef.current(files)
    }
    const onReady = (): void => { ignoreEmpty = false }
    const onCancel = (): void => { cancelled = true }
    el.addEventListener('click', onReady)
    el.addEventListener('cancel', onCancel)
    el.addEventListener('change', deliver)
    el.addEventListener('input', deliver)
    return () => {
      el.removeEventListener('click', onReady)
      el.removeEventListener('cancel', onCancel)
      el.removeEventListener('change', deliver)
      el.removeEventListener('input', deliver)
    }
  }, [rightMode, t])

  const selectLibrary = (row: PickerLibrary): void => {
    if (ingesting || attaching) return
    setSelectedId(row.id)
    setRightMode('docs')
    setUploadNew(false)
    setScope('whole')
    setChosen([])
    setOpenMenuId(undefined)
    setRenamingId(undefined)
    setError(undefined)
  }

  const startCreate = (): void => {
    if (ingesting || attaching) return
    targetRef.current = undefined
    setUploadNew(true)
    setRightMode('upload')
    setScope('whole')
    setChosen([])
    setBatch([])
    setOpenMenuId(undefined)
    setRenamingId(undefined)
    setError(undefined)
  }

  const startAdd = (row: PickerLibrary): void => {
    if (ingesting || attaching) return
    targetRef.current = row
    setSelectedId(row.id)
    setUploadNew(false)
    setRightMode('upload')
    setScope('whole')
    setChosen([])
    setBatch([])
    setOpenMenuId(undefined)
    setRenamingId(undefined)
    setError(undefined)
  }

  const startRename = (row: PickerLibrary): void => {
    if (ingesting || attaching) return
    setSelectedId(row.id)
    setRightMode('docs')
    setUploadNew(false)
    setScope('whole')
    setChosen([])
    setOpenMenuId(undefined)
    setRenamingId(row.id)
    setRenameDraft(row.displayName)
    setError(undefined)
  }

  const commitRename = async (): Promise<void> => {
    if (renamingId === undefined || renameBusy) return
    const trimmed = renameDraft.trim()
    if (trimmed === '') return
    setRenameBusy(true)
    setError(undefined)
    try {
      const result = await renameLibrary(renamingId, trimmed)
      if (!result.ok) {
        setError(result.error?.message ?? t('picker.renameFailed'))
        return
      }
      setRows(current => current.map(item => (
        item.id === renamingId ? { ...item, displayName: trimmed } : item
      )))
      setRenamingId(undefined)
    } finally {
      setRenameBusy(false)
    }
  }

  const removeRow = async (row: PickerLibrary): Promise<void> => {
    if (ingesting || attaching) return
    setError(undefined)
    setOpenMenuId(undefined)
    const result = await removeLibrary(row.id)
    if (!result.ok) {
      setError(result.error?.message ?? t('settings.removeFailed'))
      return
    }
    const remaining = rowsRef.current.filter(item => item.id !== row.id)
    setRows(current => current.filter(item => item.id !== row.id))
    setSelectedId(current => (current === row.id ? remaining[0]?.id : current))
    if (targetRef.current?.id === row.id) {
      targetRef.current = undefined
      setRightMode('docs')
      setUploadNew(false)
    }
    if (renamingId === row.id) setRenamingId(undefined)
  }

  const activeDocsState = activeLibraryId === undefined ? undefined : docsByLibrary[activeLibraryId]
  const documents = activeDocsState?.items ?? []
  const docCount = activeDocsState?.status === 'ready'
    ? documents.length
    : selectedRow?.documentCount

  const searchPlaceholder = rows.length > 0
    ? t('picker.searchPlaceholderCount').replace('{count}', String(rows.length))
    : t('picker.searchPlaceholder')

  const isSelectedScope = rightMode === 'docs' && scope === 'selected' && documents.length > 0
  const primaryLabel = rightMode === 'upload'
    ? t('picker.skipEmpty')
    : isSelectedScope
      ? (chosen.length > 0
        ? t('picker.attachSelectedCountCta').replace('{count}', String(chosen.length))
        : t('picker.docsHang'))
      : docCount !== undefined
        ? t('picker.attachWholeCountCta').replace('{count}', String(docCount))
        : t('picker.attachWholeCta')

  const primaryDisabled = ingesting || attaching
    || (rightMode === 'docs' && (selectedRow === undefined || (isSelectedScope && chosen.length === 0)))

  const handlePrimaryAction = (): void => {
    if (rightMode === 'upload') {
      void skipEmpty()
      return
    }
    if (selectedRow === undefined) return
    if (isSelectedScope) {
      const byId = new Map(documents.map(doc => [doc.id, doc]))
      const selectedDocs: AskKnowledgeSelectionItem[] = []
      for (const id of chosen) {
        const doc = byId.get(id)
        /* v8 ignore next -- chosen only holds ids from the active library's loaded rows */
        if (doc !== undefined) selectedDocs.push(toSelectionItem(doc))
      }
      void hang(selectedRow.id, selectedDocs)
    } else {
      void hang(selectedRow.id, [])
    }
  }

  return (
    <Modal
      open
      headless
      onClose={close}
      title={t('picker.title')}
      {...css.dialog === undefined ? {} : { className: css.dialog }}
    >
      <div className={css.shell} aria-describedby={error === undefined ? undefined : errorId}>
        <div className={css.header}>
          <div className={css.headerText}>
            <h2 className={css.modalTitle}>{t('picker.title')}</h2>
            <div className={css.descRow}>
              <p className={css.modalDesc}>{t('picker.summary')}</p>
              <button
                type="button"
                className={css.rulesToggle}
                aria-expanded={showRules}
                onClick={() => { setShowRules(current => !current) }}
              >
                <span>{t('picker.rulesToggle')}</span>
                {showRules
                  ? <IconChevronUpOutlineRegular size={12} />
                  : <IconChevronDownOutlineRegular size={12} />}
              </button>
            </div>
            {showRules ? (
              <div className={css.rulesBox}>
                <p>{t('picker.leadAskData')}</p>
                <p>{t('picker.leadLibrary')}</p>
                <p>{t('picker.leadPreset')}</p>
                <p>{t('picker.leadDataMode')}</p>
                <p>{t('picker.leadThicken')}</p>
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className={css.close}
            aria-label={t('picker.close')}
            onClick={close}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>

        <div className={css.splitBody}>
          <div className={css.leftPane}>
            <div className={css.leftTop}>
              <div className={css.searchBox}>
                <span className={css.searchIcon} aria-hidden>
                  <IconSearchOutlineRegular size={14} />
                </span>
                <input
                  type="search"
                  className={css.searchInput}
                  value={query}
                  placeholder={searchPlaceholder}
                  aria-label={t('picker.searchPlaceholder')}
                  onChange={(event) => { setQuery(event.target.value) }}
                />
              </div>
            </div>

            <div className={css.libList}>
              {loading ? (
                <div className={css.skeleton} aria-busy="true" aria-label={t('picker.loading')}>
                  <div className={css.skeletonBar} />
                  <div className={css.skeletonBar} />
                  <div className={css.skeletonBar} />
                </div>
              ) : rows.length === 0 ? (
                null
              ) : filteredRows.length === 0 ? (
                <p className={css.empty}>{t('picker.noMatches')}</p>
              ) : (
                filteredRows.map((row) => {
                  const selected = selectedRow?.id === row.id && !(rightMode === 'upload' && uploadNew)
                  const loaded = listDocuments !== undefined ? docsByLibrary[row.id] : undefined
                  const rowDocCount = loaded?.status === 'ready' ? loaded.items.length : row.documentCount
                  const countText = rowDocCount === undefined
                    ? undefined
                    : formatDocumentCount(t('picker.documentCount'), rowDocCount)
                  const dateText = formatLibraryDate(row.lastUsedAt ?? row.createdAt)
                  const meta = [countText, dateText].filter((part): part is string => part !== undefined).join(' · ')
                  return (
                    <div
                      key={row.id}
                      className={cx(css.libItem, selected && css.libItemSelected)}
                    >
                      <button
                        type="button"
                        className={css.libPick}
                        aria-label={row.displayName}
                        aria-pressed={selected}
                        disabled={ingesting || attaching}
                        title={row.displayName}
                        onClick={() => { selectLibrary(row) }}
                        onDoubleClick={() => { void hang(row.id, []) }}
                      >
                        <span className={css.libName}>{row.displayName}</span>
                        {meta !== '' ? (
                          <span className={cx(css.libMeta, css.tabular)}>{meta}</span>
                        ) : null}
                      </button>
                      <Menu
                        open={openMenuId === row.id}
                        portal
                        compact
                        autoFocus
                        align="end"
                        onClose={() => { setOpenMenuId(undefined) }}
                        onSelect={(itemId) => {
                          if (itemId === 'upload') startAdd(row)
                          else if (itemId === 'rename') startRename(row)
                          else if (itemId === 'remove') void removeRow(row)
                        }}
                        items={[
                          {
                            id: 'upload',
                            label: t('picker.addToLibrary'),
                            icon: <IconPlusOutlineRegular size={14} />,
                          },
                          {
                            id: 'rename',
                            label: t('picker.rename'),
                            icon: <IconEditOutlineRegular size={14} />,
                          },
                          { type: 'separator', id: 'sep' },
                          {
                            id: 'remove',
                            label: t('picker.remove'),
                            icon: <IconTrashOutlineRegular size={14} />,
                            danger: true,
                          },
                        ]}
                        anchor={(
                          <button
                            type="button"
                            className={css.moreBtn}
                            aria-label={`${t('picker.moreActions')}: ${row.displayName}`}
                            aria-expanded={openMenuId === row.id}
                            disabled={ingesting || attaching}
                            onClick={() => {
                              setOpenMenuId(current => current === row.id ? undefined : row.id)
                            }}
                          >
                            <IconEllipsisOutlineRegular size={14} />
                          </button>
                        )}
                      />
                    </div>
                  )
                })
              )}
            </div>

            <div className={css.leftFoot}>
              <Button
                variant="outline"
                size="sm"
                className={css.newLibBtn}
                disabled={ingesting}
                onClick={startCreate}
              >
                {t('picker.emptyCreate')}
              </Button>
            </div>
          </div>

          <div className={css.rightPane}>
            {rightMode === 'upload' ? (
              <>
                <div className={css.rightHead}>
                  <div className={css.uploadTopRow}>
                    {rows.length > 0 ? (
                      <button
                        type="button"
                        className={cx(css.textLink, css.textLinkMuted)}
                        disabled={ingesting}
                        onClick={() => {
                          setRightMode('docs')
                          setUploadNew(false)
                        }}
                      >
                        <IconChevronLeftOutlineRegular size={13} />
                        <span>{t('picker.backToDocs')}</span>
                      </button>
                    ) : <span />}
                    <span className={css.batchHint}>{t('picker.batchHint')}</span>
                  </div>
                  <div className={css.rightTitle}>
                    {uploadNew || targetRef.current === undefined
                      ? t('picker.uploadNewTarget')
                      : t('picker.uploadTarget').replace('{name}', targetRef.current.displayName)}
                  </div>
                </div>

                <div className={css.uploadPanel}>
                  <div className={css.uploadDropArea}>
                    <div className={css.uploadTitle}>{t('picker.uploadTitle')}</div>
                    <p className={css.uploadLead}>{t('picker.uploadLead')}</p>
                    <div className={css.uploadActions}>
                      <div className={css.chooseFile} data-file-pick="library">
                        <IconPaperclipOutlineRegular size={14} />
                        <span>{t('picker.chooseFile')}</span>
                        <input
                          id={fileInputId}
                          ref={fileInputRef}
                          className={css.fileInputOverlay}
                          type="file"
                          multiple
                          disabled={ingesting}
                        />
                      </div>
                    </div>
                  </div>

                  {ingesting ? <p className={css.ingestingNote}>{t('ingest.applying')}</p> : null}

                  {batch.length > 0 ? (
                    <div className={css.batchWrap}>
                      <div className={cx(css.batchHeading, css.tabular)}>
                        {t('picker.batchQueueTitle').replace('{count}', String(batch.length))}
                      </div>
                      <ul className={css.batch}>
                        {batch.map((entry, index) => (
                          <li
                            key={`${String(index)}-${entry.name}`}
                            className={cx(
                              css.batchItem,
                              entry.state === 'failed' && css.batchFailed,
                              entry.state === 'done' && css.batchDone,
                            )}
                          >
                            <BatchGlyph state={entry.state} />
                            <span className={css.batchName} title={entry.name}>{entry.name}</span>
                            <span className={css.batchState}>{batchEntryText(entry, t)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              </>
            ) : selectedRow === undefined ? (
              <div className={css.rightEmpty}>
                <p className={css.empty}>{t('picker.empty')}</p>
              </div>
            ) : (
              <>
                <div className={css.rightHead}>
                  {renamingId === selectedRow.id ? (
                    <form
                      className={css.renameForm}
                      onSubmit={(event) => {
                        event.preventDefault()
                        void commitRename()
                      }}
                    >
                      <input
                        type="text"
                        className={css.renameInput}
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
                    <div className={css.rightTitleRow}>
                      <div className={css.rightTitle}>{selectedRow.displayName}</div>
                      <span className={css.typeTag}>{t('picker.typeLibrary')}</span>
                    </div>
                  )}

                  <div className={css.scopeRow}>
                    <div className={css.scopeTabs} role="tablist" aria-label={t('picker.docsTitle')}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={scope === 'whole'}
                        className={cx(css.scopeTab, scope === 'whole' && css.scopeTabActive)}
                        onClick={() => { setScope('whole') }}
                      >
                        {docCount !== undefined
                          ? t('picker.scopeWholeCount').replace('{count}', String(docCount))
                          : t('picker.scopeWhole')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={scope === 'selected'}
                        className={cx(css.scopeTab, scope === 'selected' && css.scopeTabActive)}
                        onClick={() => { setScope('selected') }}
                      >
                        {chosen.length > 0
                          ? t('picker.scopeSelectedCount').replace('{count}', String(chosen.length))
                          : t('picker.scopeSelected')}
                      </button>
                    </div>
                    <button
                      type="button"
                      className={css.textLink}
                      onClick={() => { startAdd(selectedRow) }}
                    >
                      <IconPlusOutlineRegular size={13} />
                      <span>{t('picker.addDocument')}</span>
                    </button>
                  </div>
                </div>

                <div className={css.docList}>
                  {activeDocsState?.status === 'loading' ? (
                    <div className={css.skeleton} aria-busy="true" aria-label={t('docs.loading')}>
                      <div className={css.skeletonBar} />
                      <div className={css.skeletonBar} />
                    </div>
                  ) : activeDocsState?.status === 'failed' ? (
                    <p className={css.docError} role="alert">
                      {activeDocsState.error ?? t('error.docsFailed')}
                    </p>
                  ) : documents.length === 0 ? (
                    <p className={css.docEmpty}>{t('picker.docsEmpty')}</p>
                  ) : (
                    <>
                      {scope === 'selected' ? (
                        <p className={css.selectHint}>{t('picker.selectHint')}</p>
                      ) : null}
                      <ul className={css.docs}>
                        {documents.map((doc) => {
                          const checked = scope === 'whole' || chosen.includes(doc.id)
                          return (
                            <li key={doc.id} className={css.docsItem}>
                              <label className={cx(css.docsLabel, scope === 'whole' && css.docsLabelDimmed)}>
                                <input
                                  type="checkbox"
                                  className={css.docCheckbox}
                                  checked={checked}
                                  disabled={scope === 'whole'}
                                  onChange={(event) => {
                                    setChosen(current => event.target.checked
                                      ? [...current, doc.id]
                                      : current.filter(item => item !== doc.id))
                                  }}
                                />
                                <span className={css.docText}>
                                  <span className={css.docName}>{doc.name}</span>
                                  <span className={css.docMeta}>
                                    {doc.searchable ? <span>{t('picker.docSearchable')}</span> : null}
                                    {doc.searchable && doc.lifecycle !== undefined ? <span aria-hidden>·</span> : null}
                                    {doc.lifecycle !== undefined ? (
                                      <span className={lifecycleToneClass(doc.lifecycle.tone)}>
                                        {t(doc.lifecycle.key)}
                                      </span>
                                    ) : null}
                                  </span>
                                </span>
                                <span className={css.extMono}>{documentExtTag(doc.extSource, t('picker.docExtFallback'))}</span>
                              </label>
                            </li>
                          )
                        })}
                      </ul>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {error !== undefined ? (
          <div className={css.errorBar}>
            <p id={errorId} className={css.error} role="alert">{error}</p>
          </div>
        ) : null}

        <div className={css.stickyFooter}>
          <div className={css.footerSelected}>
            {rightMode === 'upload' && uploadNew ? (
              <span className={css.footerMuted}>{t('picker.uploadNewTarget')}</span>
            ) : selectedRow !== undefined ? (
              <>
                <span className={css.footerLabel}>{t('picker.footerWillAttach')}</span>
                <strong className={css.footerName} title={selectedRow.displayName}>
                  {selectedRow.displayName}
                </strong>
              </>
            ) : (
              <span className={css.footerMuted}>{t('picker.footerNone')}</span>
            )}
          </div>
          <div className={css.footerActions}>
            <Button variant="ghost" size="sm" onClick={close}>
              {t('picker.cancel')}
            </Button>
            <button
              type="button"
              className={css.primaryAction}
              disabled={primaryDisabled}
              onClick={handlePrimaryAction}
            >
              {primaryLabel}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
