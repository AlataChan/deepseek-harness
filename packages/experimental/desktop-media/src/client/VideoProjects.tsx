/** Edit, restore, preview, and export a workspace video timeline. */

import { useEffect, useRef, useState } from 'react'
import type {
  SessionVideoProjectRequest, SessionVideoProjectResult, VideoProject, VideoProjectRecipe, VideoProjectTracks,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import type { MediaSessionRemotes, MediaWorkRow } from './remotes.ts'
import css from './WorksPanel.module.css'
import { RecipeEditor } from './RecipeEditor.tsx'

type Shot = Extract<SessionVideoProjectRequest['operation'], { kind: 'save' }>['shots'][number]
type Operation = SessionVideoProjectRequest['operation']
type Budget = Extract<SessionVideoProjectResult, { kind: 'budget' }>
type Notice = 'projects.failed' | 'projects.conflict' | 'projects.exported' | 'projects.runtime' | 'projects.saved' | 'recipe.setup'

/** Video project form, scoped to the selected workspace and Session.
 * @param props - the current workspace, session, and callbacks.
 * @returns the project editor.
 */
export function VideoProjects({ workspaceId, sessionId, run, media, assetsRevision, onExport, onPreview, t }: {
  workspaceId: string
  sessionId: string
  run: NonNullable<MediaSessionRemotes['videoProject']>
  media: MediaSessionRemotes
  assetsRevision: number
  onExport: () => void
  onPreview: (work: MediaWorkRow) => void
} & PropsLocale<typeof NS>) {
  const [projects, setProjects] = useState<readonly VideoProject[]>([])
  const [assets, setAssets] = useState<readonly MediaWorkRow[]>([])
  const [project, setProject] = useState<VideoProject>()
  const [title, setTitle] = useState('')
  const [shots, setShots] = useState<readonly Shot[]>([])
  const [assetId, setAssetId] = useState('')
  const [tracks, setTracks] = useState<VideoProjectTracks>({ layout: 'landscape' })
  const [recipe, setRecipe] = useState<VideoProjectRecipe>()
  const [recipeCatalog, setRecipeCatalog] = useState<Extract<SessionVideoProjectResult, { kind: 'recipeOptions' }>>()
  const [frame, setFrame] = useState<string>()
  const [revision, setRevision] = useState<number>()
  const [dirty, setDirty] = useState(false)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<Notice>()
  const [reload, setReload] = useState(0)
  const [budget, setBudget] = useState<{ projectId: string; value?: Budget }>()
  const lifetime = useRef<AbortController>()
  const projectId = project?.projectId
  const head = project?.revisions[0]?.revision

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    const signal = controller.signal
    void run({ workspaceId, sessionId: SessionId(sessionId), operation: { kind: 'list' } }, signal).then((result) => {
      if (signal.aborted) return
      if (result.ok && result.value.kind === 'list') setProjects(result.value.projects)
      else setNotice('projects.failed')
    }).catch(() => { if (!signal.aborted) setNotice('projects.failed') })
    return () => { controller.abort() }
  }, [workspaceId, sessionId, run, reload])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void media.listMediaWorks({ workspaceId }, signal).then((result) => {
      if (signal.aborted) return
      if (result.ok) {
        setAssets(result.value)
      } else setNotice('projects.failed')
    }).catch(() => { if (!signal.aborted) setNotice('projects.failed') })
    return () => { controller.abort() }
  }, [workspaceId, media, assetsRevision, reload])

  useEffect(() => {
    if (projectId === undefined) return
    const controller = new AbortController()
    const { signal } = controller
    const unavailable = (): void => { if (!signal.aborted) setBudget({ projectId }) }
    void run({ workspaceId, sessionId: SessionId(sessionId), operation: { kind: 'budget', projectId } }, signal).then((result) => {
      if (!signal.aborted && result.ok && result.value.kind === 'budget') setBudget({ projectId, value: result.value })
      else unavailable()
    }).catch(unavailable)
    return () => { controller.abort() }
  }, [workspaceId, sessionId, run, projectId, head, reload, assetsRevision])

  const load = (next: VideoProject | undefined, number?: number): void => {
    const head = next?.revisions[0]
    const selected = number === undefined ? head : next?.revisions.find(item => item.revision === number)
    setProject(next)
    setRevision(selected?.revision)
    setTitle(selected?.title ?? '')
    setShots(selected?.shots ?? [])
    setTracks(selected?.tracks ?? (selected === undefined ? { layout: 'landscape' } : {}))
    setRecipe(selected?.recipe)
    setFrame(undefined)
    setDirty(false)
    setNotice(undefined)
  }

  const dispatch = async (operation: Operation): Promise<void> => {
    const signal = lifetime.current?.signal
    if (signal === undefined || pending) return
    setPending(true)
    setNotice(undefined)
    try {
      const result = await run({ workspaceId, sessionId: SessionId(sessionId), operation }, signal)
      signal.throwIfAborted()
      if (!result.ok) {
        setNotice(result.error.code === 'session/media-failed' && result.error.details.code === 'project-conflict'
          ? 'projects.conflict'
          : result.error.code === 'session/media-failed' && result.error.details.code === 'runtime-missing'
            ? 'projects.runtime'
            : result.error.code === 'session/media-failed' && result.error.details.code === 'recipe-runtime-missing'
              ? 'recipe.setup' : 'projects.failed')
        return
      }
      if (result.value.kind === 'save') {
        const saved = result.value.project
        setProjects(current => [saved, ...current.filter(item => item.projectId !== saved.projectId)])
        load(saved)
        setNotice('projects.saved')
      }
      if (result.value.kind === 'export') {
        setNotice('projects.exported')
        onExport()
      }
      if (result.value.kind === 'recipeOptions') {
        setRecipeCatalog(result.value)
        if (recipe === undefined) {
          setRecipe({ theme: result.value.themes[0] ?? 'ink-press', frame: 0 })
          setDirty(true)
        }
      }
      if (result.value.kind === 'recipePreview') setFrame(result.value.bytes)
    } catch {
      if (!signal.aborted) setNotice('projects.failed')
    } finally {
      if (!signal.aborted) setPending(false)
    }
  }

  const move = (index: number, offset: number): void => {
    const next = [...shots]
    const from = next[index]
    const to = next[index + offset]
    if (from === undefined || to === undefined) return
    next[index] = to
    next[index + offset] = from
    setShots(next)
    setDirty(true)
  }

  const isHistorical = revision !== project?.revisions[0]?.revision
  const pictures = assets.filter(work => work.kind === 'video' || work.kind === 'composed'
    || (work.kind === 'import' && /\.(?:mov|mp4|png|jpe?g|webp)$/iu.test(work.name)))
  const audio = assets.filter(work => work.kind === 'speech' || /\.(?:wav|mp3|m4a)$/iu.test(work.name))
  const captions = assets.filter(work => /\.srt$/iu.test(work.name))
  const narration = tracks.narration ?? []
  const editTracks = (value: VideoProjectTracks): void => { setTracks(value); setDirty(true) }
  return (
    <form className={css.project} aria-label={t('projects.title')} onSubmit={(event) => {
      event.preventDefault()
      void dispatch({
        kind: 'save', title, shots, tracks, expectedRevision: project?.revisions[0]?.revision ?? 0,
        ...recipe === undefined ? {} : { recipe },
        ...project === undefined ? {} : { projectId: project.projectId },
      })
    }}>
      <fieldset disabled={pending}>
        <label>
          {t('projects.title')}
          <select value={project?.projectId ?? ''} onChange={(event) => { load(projects.find(item => item.projectId === event.target.value)) }}>
            <option value="">{t('projects.new')}</option>
            {projects.map(item => <option key={item.projectId} value={item.projectId}>{item.revisions[0]?.title}</option>)}
          </select>
        </label>
        {project === undefined ? null : (
          <label>
            {t('projects.version')}
            <select value={revision} onChange={(event) => { load(project, Number(event.target.value)) }}>
              {project.revisions.map(item => <option key={item.revision} value={item.revision}>{item.revision}</option>)}
            </select>
          </label>
        )}
        {budget?.projectId === projectId && budget !== undefined ? (
          budget.value === undefined ? <p>{t('projects.budgetUnavailable')}</p> : (
            <div>
              <p>{t('projects.sessionBudget', {
                ...budget.value.session, yuan: budget.value.session.yuan.toFixed(3),
              })}</p>
              <p>{t('projects.assetSpend', { calls: budget.value.project.calls, yuan: budget.value.project.yuan.toFixed(3) })}</p>
              {budget.value.project.unavailableSources > 0
                ? <p>{t('projects.budgetMissingSources', { count: budget.value.project.unavailableSources })}</p> : null}
            </div>
          )
        ) : null}
        <label>
          {t('projects.name')}
          <input required maxLength={100} value={title} onChange={(event) => { setTitle(event.target.value); setDirty(true) }} />
        </label>
        <div className={css.projectControls}>
          <select aria-label={t('projects.clip')} value={assetId} onChange={(event) => { setAssetId(event.target.value) }}>
            <option value="">{t('projects.clip')}</option>
            {pictures.map(asset => <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>)}
          </select>
          <button type="button" disabled={assetId === ''} onClick={() => {
            setShots([...shots, { artifactId: assetId }]); setDirty(true)
          }}>{t('projects.add')}</button>
        </div>
        <ol>
          {shots.map((shot, index) => {
            const asset = pictures.find(item => item.artifactId === shot.artifactId)
            return (
              <li key={shot.shotId ?? `${index}:${shot.artifactId}`}>
                <span>{asset?.name ?? t('projects.missingClip')}</span>
                <div className={css.projectControls}>
                  {asset === undefined || /\.(?:png|jpe?g|webp)$/iu.test(asset.name) ? null : (
                    <button type="button" onClick={() => { onPreview(asset) }}>{t('projects.preview')}</button>
                  )}
                  <label>
                    {t('projects.seconds')}
                    <input type="number" min="0.2" max="120" step="0.1" value={shot.durationSeconds ?? ''} onChange={(event) => {
                      const seconds = event.target.valueAsNumber
                      setShots(shots.map((item, at) => {
                        if (at !== index) return item
                        const { durationSeconds: _previous, ...identity } = item
                        return Number.isFinite(seconds) ? { ...identity, durationSeconds: seconds } : identity
                      }))
                      setDirty(true)
                    }} />
                  </label>
                  <button type="button" disabled={index === 0} onClick={() => { move(index, -1) }}>{t('projects.up')}</button>
                  <button type="button" disabled={index + 1 === shots.length} onClick={() => { move(index, 1) }}>{t('projects.down')}</button>
                  <button type="button" onClick={() => { setShots(shots.filter((_, i) => i !== index)); setDirty(true) }}>
                    {t('projects.remove')}
                  </button>
                </div>
              </li>
            )
          })}
        </ol>
        {recipe !== undefined && recipeCatalog !== undefined ? (
          <RecipeEditor
            recipe={recipe}
            catalog={recipeCatalog}
            screenshots={pictures.filter(work => /\.png$/iu.test(work.name))}
            t={t}
            onEdit={(value) => { setRecipe(value); setFrame(undefined); setDirty(true) }}
          />
        ) : (
          <button type="button" onClick={() => { void dispatch({ kind: 'recipeOptions' }) }}>{t('recipe.title')}</button>
        )}
        {recipe !== undefined && project !== undefined && revision !== undefined && !dirty ? (
          <button type="button" onClick={() => { void dispatch({ kind: 'recipePreview', projectId: project.projectId, revision }) }}>
            {t('recipe.preview')}
          </button>
        ) : null}
        {frame === undefined ? null : (
          <img className={css.recipeFrame} alt={t('recipe.preview')} src={`data:image/png;base64,${frame}`} />
        )}
        <label>
          {t('projects.layout')}
          <select value={tracks.layout ?? ''} onChange={(event) => {
            const layout = event.target.value
            const { layout: _previous, ...rest } = tracks
            editTracks(layout === 'portrait' || layout === 'landscape' ? { ...rest, layout } : rest)
          }}>
            <option value="">{t('projects.original')}</option>
            <option value="landscape">{t('projects.landscape')}</option>
            <option value="portrait">{t('projects.portrait')}</option>
          </select>
        </label>
        <label>
          {t('projects.music')}
          <select value={tracks.musicId ?? ''} onChange={(event) => {
            const { musicId: _previous, ...rest } = tracks
            editTracks(event.target.value === '' ? rest : { ...rest, musicId: event.target.value })
          }}>
            <option value="">{t('projects.noTrack')}</option>
            {audio.map(asset => <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>)}
          </select>
        </label>
        <label>
          {t('projects.captions')}
          <select value={tracks.subtitlesId ?? ''} onChange={(event) => {
            const { subtitlesId: _previous, ...rest } = tracks
            editTracks(event.target.value === '' ? rest : { ...rest, subtitlesId: event.target.value })
          }}>
            <option value="">{t('projects.noTrack')}</option>
            {captions.map(asset => <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>)}
          </select>
        </label>
        {audio.length === 0 ? null : (
          <label>
            {t('projects.narration')}
            <select value="" disabled={narration.length >= 16} onChange={(event) => {
              editTracks({ ...tracks, narration: [...narration, { artifactId: event.target.value, startsAtSeconds: 0 }] })
            }}>
              <option value="" disabled>{t('projects.addNarration')}</option>
              {audio.map(asset => <option key={asset.artifactId} value={asset.artifactId}>{asset.name}</option>)}
            </select>
          </label>
        )}
        {narration.map((entry, index) => (
          <div className={css.projectControls} key={`${index}:${entry.artifactId}`}>
            <span>{audio.find(asset => asset.artifactId === entry.artifactId)?.name ?? t('projects.missingClip')}</span>
            <label>
              {t('projects.offset')}
              <input type="number" min="0" max="480" step="0.1" required value={entry.startsAtSeconds} onChange={(event) => {
                const startsAtSeconds = event.target.valueAsNumber
                if (Number.isFinite(startsAtSeconds)) editTracks({ ...tracks, narration: narration.map((item, at) =>
                  at === index ? { ...item, startsAtSeconds } : item) })
              }} />
            </label>
            <button type="button" onClick={() => { editTracks({ ...tracks, narration: narration.filter((_, at) => at !== index) }) }}>
              {t('projects.remove')}
            </button>
          </div>
        ))}
        <div className={css.projectControls}>
          <button type="submit" disabled={(!dirty && !isHistorical) || title.trim() === ''}>{t('projects.save')}</button>
          <button type="button" disabled={project === undefined || revision === undefined || (shots.length === 0 && recipe === undefined) || dirty}
            onClick={() => {
              if (project !== undefined && revision !== undefined) void dispatch({ kind: 'export', projectId: project.projectId, revision })
            }}>{t('projects.export')}</button>
        </div>
      </fieldset>
      {pending ? <p role="status">{t('projects.running')}</p> : null}
      {notice === undefined ? null : <p role="status">{t(notice)}</p>}
      {notice === 'projects.conflict' || notice === 'projects.failed'
        ? <button type="button" onClick={() => { load(undefined); setReload(value => value + 1) }}>{t('projects.reload')}</button>
        : null}
    </form>
  )
}
