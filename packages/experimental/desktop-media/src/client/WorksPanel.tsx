/**
 * Dismissible Works overlay list.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ChangeEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular, IconCopyOutlineRegular, IconDownloadOutlineRegular, IconFolderOpenOutlineRegular, IconPlayOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionListState, VideoProject } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HostObservable, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { encodeMediaBytes, readCloneFile as readMediaFile } from './VoicePicker.tsx'
import { NS } from './locales.ts'
import type { MediaSessionRemotes, MediaWorkRow } from './remotes.ts'
import { projectRemoteOf } from './remotes.ts'
import { setWorksOpen, subscribeWorks, worksOpen } from './works-state.ts'
import type { WorkbenchStore } from './workbench-store.ts'
import { VideoPreview } from './VideoPreview.tsx'
import css from './WorksPanel.module.css'

/** One row from `sessions.list`. */
export interface ListedSession {
  readonly id: string
  readonly workspaceId?: string
}

/** Actions injected by the browser plugin. */
export interface WorksPanelInjected {
  remotes: MediaSessionRemotes
  current?: ListedSession
  sessionFeed?: HostObservable<SessionListState>
  workspaceForSession?: (sessionId: string) => string | undefined
  sessionsById: Readonly<Record<string, ListedSession>>
  openSession: (sessionId: string) => void
  openProject?: (projectId: string) => void
  openWorkbench?: () => void
  store?: WorkbenchStore
  pickDirectory?: () => Promise<string | null>
  copyText?: (text: string) => Promise<void>
}

/** Full props of the Works overlay. */
export type WorksPanelProps = WorksPanelInjected & PropsLocale<typeof NS>

type Filter = 'all' | 'conversation'

// Bound browser memory before base64 encoding. The Host enforces its wire limit independently.
const IMPORT_MAX_BYTES = 20 * 1024 * 1024

const KIND_KEY = {
  video: 'card.video',
  speech: 'card.speech',
  composed: 'card.composed',
  import: 'card.import',
} as const

/**
 * Render the Works overlay when open.
 * @param props - remotes, session list, and locale.
 * @returns the overlay, or null while closed.
 */
export function WorksPanel({
  remotes, current: initialCurrent, sessionsById: initialSessions, sessionFeed, workspaceForSession,
  openSession, openProject, openWorkbench, store, pickDirectory, copyText, t,
}: WorksPanelProps) {
  const [open, setOpen] = useState(worksOpen)
  const [workbenchEnabled, setWorkbenchEnabled] = useState(true)
  const [projects, setProjects] = useState<readonly VideoProject[]>([])
  const [preview, setPreview] = useState<{ sessionId: string; workspaceId: string; work: Pick<MediaWorkRow, 'artifactId' | 'name'> }>()
  const [filter, setFilter] = useState<Filter>('conversation')
  const [works, setWorks] = useState<readonly MediaWorkRow[]>([])
  const [runtime, setRuntime] = useState('')
  const [saveName, setSaveName] = useState('')
  const [saving, setSaving] = useState<string | undefined>()
  const [worksRefresh, setWorksRefresh] = useState(0)
  const [importStatus, setImportStatus] = useState<'pending' | 'failed' | 'invalid' | undefined>()
  const importInput = useRef<HTMLInputElement>(null)
  const importRequest = useRef<AbortController | undefined>(undefined)
  const subscribe = useCallback((listener: () => void) => sessionFeed?.subscribe(listener) ?? (() => {}), [sessionFeed])
  const getSnapshot = useCallback(() => sessionFeed?.getSnapshot(), [sessionFeed])
  const sessions = useSyncExternalStore(subscribe, getSnapshot)
  const sessionsById = sessions?.byId ?? initialSessions
  const selectedId = sessions === undefined
    ? initialCurrent?.id
    : Object.values(sessions.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
  const workspaceId = selectedId === undefined ? undefined
    : sessions === undefined ? initialCurrent?.workspaceId : workspaceForSession?.(selectedId)

  useEffect(() => subscribeWorks(() => {
    const next = worksOpen()
    setOpen(next)
    if (!next) {
      setPreview(undefined)
    }
  }), [])
  useEffect(() => () => { importRequest.current?.abort() }, [open, selectedId])

  useEffect(() => {
    if (!open) return
    const ac = new AbortController()
    void remotes.listMediaWorks({
      ...filter === 'conversation' && selectedId !== undefined ? { sessionId: selectedId } : {},
      ...filter === 'all' && workspaceId !== undefined ? { workspaceId } : {},
    }, ac.signal).then((result) => {
      if (result.ok && !ac.signal.aborted) setWorks(result.value)
    })
    void remotes.mediaRuntimeStatus(ac.signal).then((result) => {
      if (result.ok && !ac.signal.aborted) setWorkbenchEnabled(result.value.workbenchEnabled !== false)
      if (result.ok && !result.value.ready) setRuntime(result.value.guidance)
      if (result.ok && result.value.ready) setRuntime('')
    })
    if (remotes.videoProject !== undefined) {
      void remotes.videoProject({ operation: { kind: 'listAll' } }, ac.signal).then((result) => {
        if (result.ok && result.value.kind === 'listAll' && !ac.signal.aborted) {
          setProjects(result.value.projects)
          store?.setActivity({
            activeJobs: result.value.projects.filter(item => item.activeJob !== undefined).length,
            pendingApprovals: result.value.projects.reduce((sum, item) => sum + (item.pendingApprovalCount ?? 0), 0),
          })
        }
      })
    }
    return () => { ac.abort() }
  }, [open, filter, selectedId, workspaceId, remotes, worksRefresh, store])

  if (!open) return null

  const close = (): void => { setWorksOpen(false) }
  const projectRemote = projectRemoteOf(remotes)
  const activePreview = preview
  const showPreview = (work: Pick<MediaWorkRow, 'artifactId' | 'name'>, override?: { workspaceId: string; sessionId: string }): void => {
    const targetWorkspace = override?.workspaceId ?? workspaceId
    const targetSession = override?.sessionId ?? selectedId
    if (targetSession !== undefined && targetWorkspace !== undefined) {
      setPreview({ sessionId: targetSession, workspaceId: targetWorkspace, work })
    }
  }
  const onKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') close()
  }
  const onBackdrop = (event: MouseEvent<HTMLDivElement>): void => {
    if (event.target === event.currentTarget) close()
  }

  const importVideo = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (file === undefined || selectedId === undefined || importRequest.current !== undefined) return
    if (!/\.mp4$/iu.test(file.name) || file.size === 0 || file.size > IMPORT_MAX_BYTES) {
      input.value = ''
      setImportStatus('invalid')
      return
    }
    const request = new AbortController()
    importRequest.current = request
    setImportStatus('pending')
    try {
      const data = await readMediaFile(file)
      request.signal.throwIfAborted()
      const result = await remotes.importMediaBytes({
        filename: file.name,
        bytes: encodeMediaBytes(data),
        sessionId: selectedId,
        ...workspaceId === undefined ? {} : { workspaceId },
      }, request.signal)
      request.signal.throwIfAborted()
      setImportStatus(result.ok ? undefined : 'failed')
      if (result.ok) setWorksRefresh(value => value + 1)
    } catch {
      if (!request.signal.aborted) setImportStatus('failed')
    } finally {
      input.value = ''
      importRequest.current = undefined
      if (request.signal.aborted) setImportStatus(undefined)
    }
  }

  return createPortal((
    <div className={css.overlay} onClick={onBackdrop} onKeyDown={onKey} role="presentation">
      <section className={css.panel} role="dialog" aria-label={t('works.title')} tabIndex={-1}>
        <header className={css.header}>
          <h2>{t('works.title')}</h2>
          <button type="button" className={css.icon} aria-label={t('works.close')} onClick={close}>
            <IconCloseOutlineRegular />
          </button>
        </header>
        <div className={css.filters}>
          {workbenchEnabled && openWorkbench !== undefined ? (
            <button type="button" onClick={() => { close(); openWorkbench() }}>
              {t('shortcut.workbench')}
            </button>
          ) : null}
          <button type="button" data-active={filter === 'all' || undefined} onClick={() => { setFilter('all') }}>
            {t('works.filter.all')}
          </button>
          <button type="button" data-active={filter === 'conversation' || undefined} onClick={() => { setFilter('conversation') }}>
            {t('works.filter.conversation')}
          </button>
          {selectedId === undefined ? null : (
            <>
              <button type="button" disabled={importStatus === 'pending'} onClick={() => { importInput.current?.click() }}>
                {t('works.importVideo')}
              </button>
              <input ref={importInput} type="file" accept=".mp4,video/mp4" hidden aria-label={t('works.importVideo')} onChange={(event) => { void importVideo(event) }} />
            </>
          )}
        </div>
        {importStatus === undefined ? null : (
          <p className={css.banner} role={importStatus === 'pending' ? 'status' : 'alert'}>
            {t(importStatus === 'pending' ? 'works.importPending'
              : importStatus === 'invalid' ? 'works.importInvalid' : 'works.importFailed')}
          </p>
        )}
        {runtime === '' || activePreview !== undefined ? null : <p className={css.banner}>{t('works.runtimeMissing')}</p>}
        {activePreview !== undefined && projectRemote !== undefined ? (
          <VideoPreview
            key={JSON.stringify([activePreview.workspaceId, activePreview.sessionId, activePreview.work.artifactId])}
            workspaceId={activePreview.workspaceId}
            sessionId={activePreview.sessionId}
            run={projectRemote}
            work={activePreview.work}
            openFile={() => { void remotes.openMediaWork({ artifactId: activePreview.work.artifactId }) }}
            close={() => { setPreview(undefined) }}
            t={t}
          />
        ) : null}
        {projects.length === 0 ? null : (
          <section className={css.project}>
            <strong>{t('works.projectsSection')}</strong>
            <ul className={css.list}>
              {projects.map((proj) => {
                const headTitle = proj.draft?.title ?? proj.revisions[0]?.title ?? proj.projectId
                return (
                  <li key={proj.projectId} className={css.row}>
                    <div className={css.meta}>
                      <strong>{headTitle}</strong>
                      {proj.draft === undefined ? null : <span>{t('workbench.draftBadge')}</span>}
                      {proj.activeJob === undefined ? null : (
                        <span>{t(proj.activeJob.kind === 'preview' ? 'works.jobPreview' : 'works.jobExport')}</span>
                      )}
                      {proj.pendingApprovalCount === undefined || proj.pendingApprovalCount === 0 ? null : (
                        <span>{t('works.pendingApprovals', { count: proj.pendingApprovalCount })}</span>
                      )}
                    </div>
                    <div className={css.actions}>
                      {(() => {
                        const latest = proj.latestExport
                        if (latest === undefined || projectRemote === undefined) return null
                        return (
                          <button
                            type="button"
                            onClick={() => {
                              showPreview(latest, {
                                workspaceId: proj.workspaceId ?? latest.workspaceId ?? '',
                                sessionId: latest.sessionId,
                              })
                            }}
                          >
                            {t('preview.title')}
                          </button>
                        )
                      })()}
                      {workbenchEnabled && openProject !== undefined ? (
                        <button type="button" onClick={() => { close(); openProject(proj.projectId) }}>
                          {t('works.continueEditing')}
                        </button>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        {works.length === 0
          ? <p className={css.empty}>{t('works.empty')}</p>
          : (
            <ul className={css.list}>
              {works.map((work) => {
                const sourceGone = !Object.hasOwn(sessionsById, work.sessionId)
                return (
                  <li key={work.artifactId} className={css.row}>
                    <div className={css.meta}>
                      <span className={css.thumb} data-kind={work.kind} aria-hidden />
                      <strong>{work.name}</strong>
                      <span>{t(KIND_KEY[work.kind])}</span>
                      {work.durationSeconds === undefined ? null : <span>{t('works.durationSeconds', { seconds: work.durationSeconds })}</span>}
                      <time dateTime={work.createdAt}>{work.createdAt}</time>
                    </div>
                    <div className={css.actions}>
                      {projectRemote !== undefined && workspaceId !== undefined && work.workspaceId === workspaceId
                        && (work.kind === 'video' || work.kind === 'composed' || /\.mp4$/iu.test(work.name)) ? (
                          <button type="button" onClick={() => { showPreview(work) }}>{t('preview.title')}</button>
                        ) : null}
                      <button type="button" onClick={() => { void remotes.openMediaWork({ artifactId: work.artifactId }) }}>
                        <IconPlayOutlineRegular size={14} />
                        {t('works.open')}
                      </button>
                      <button type="button" onClick={() => { void remotes.revealMediaWork({ artifactId: work.artifactId }) }}>
                        <IconFolderOpenOutlineRegular size={14} />
                        {t('works.reveal')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          void remotes.copyMediaWorkPath({ artifactId: work.artifactId }).then((result) => {
                            if (result.ok) void copyText?.(result.value.path)
                          })
                        }}
                      >
                        <IconCopyOutlineRegular size={14} />
                        {t('works.copyPath')}
                      </button>
                      {pickDirectory === undefined
                        ? null
                        : (
                          <button
                            type="button"
                            onClick={() => {
                              setSaving(work.artifactId)
                              setSaveName(work.name)
                            }}
                          >
                            <IconDownloadOutlineRegular size={14} />
                            {t('works.saveAs')}
                          </button>
                        )}
                      {sourceGone
                        ? <span>{t('works.sourceGone')}</span>
                        : (
                          <button type="button" onClick={() => { openSession(work.sessionId) }}>
                            {t('works.openSource')}
                          </button>
                        )}
                    </div>
                    {saving !== work.artifactId || pickDirectory === undefined
                      ? null
                      : (
                        <form
                          className={css.save}
                          onSubmit={(event) => {
                            event.preventDefault()
                            void pickDirectory().then((directory) => {
                              if (directory === null) {
                                setSaving(undefined)
                                return
                              }
                              void remotes.saveMediaWorkAs({
                                artifactId: work.artifactId,
                                directory,
                                filename: saveName,
                              }).then(() => { setSaving(undefined) })
                            })
                          }}
                        >
                          <input value={saveName} onChange={(event) => { setSaveName(event.target.value) }} />
                          <button type="submit">{t('works.saveAs')}</button>
                        </form>
                      )}
                  </li>
                )
              })}
            </ul>
          )}
      </section>
    </div>
  ), document.body)
}

/**
 * Open a Session from a Works row.
 * @param sessionId - source conversation.
 * @param open - sessions.open.
 */
export function openListedSession(
  sessionId: string,
  open: (id: ReturnType<typeof SessionId>) => void,
): void {
  open(SessionId(sessionId))
}
