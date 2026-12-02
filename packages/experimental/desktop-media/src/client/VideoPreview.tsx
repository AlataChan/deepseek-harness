/** Seekable inline playback for one workspace MP4. */
import { useEffect, useRef, useState } from 'react'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import type { MediaSessionRemotes, MediaWorkRow } from './remotes.ts'
import css from './WorksPanel.module.css'

/** Load one workspace work over the authenticated desktop connection.
 * @param props - owning workspace and session, selected work, and actions.
 * @returns a player with the existing native-open fallback.
 */
export function VideoPreview({ work, sessionId, workspaceId, run, openFile, close, t }: {
  work: Pick<MediaWorkRow, 'artifactId' | 'name'>
  sessionId: string
  workspaceId: string
  run: NonNullable<MediaSessionRemotes['videoProject']>
  openFile: () => void
  close: () => void
} & PropsLocale<typeof NS>) {
  const [src, setSrc] = useState<string>()
  const [failed, setFailed] = useState(false)
  const panel = useRef<HTMLElement>(null)

  useEffect(() => { panel.current?.focus() }, [])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let url: string | undefined
    const load = async (): Promise<void> => {
      const chunks: BlobPart[] = []
      let version: string | undefined
      let size: number | undefined
      let offset = 0
      do {
        const result = await run({
          workspaceId, sessionId: SessionId(sessionId), operation: {
            kind: 'preview', artifactId: work.artifactId, offset, ...version === undefined ? {} : { version },
          },
        }, signal)
        signal.throwIfAborted()
        if (!result.ok || result.value.kind !== 'preview') throw new Error('Preview unavailable')
        const page = result.value
        if ((version !== undefined && page.version !== version) || (size !== undefined && page.size !== size)) {
          throw new Error('Preview changed during loading')
        }
        size = page.size
        version = page.version
        const part = Uint8Array.from(atob(page.bytes), char => char.charCodeAt(0))
        if (part.length === 0 || offset + part.length > size) throw new Error('Invalid preview chunk')
        chunks.push(part)
        offset += part.length
      } while (offset < size)
      url = URL.createObjectURL(new Blob(chunks, { type: 'video/mp4' }))
      setSrc(url)
    }
    void load().catch(() => { if (!signal.aborted) setFailed(true) })
    return () => {
      controller.abort()
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [run, sessionId, work.artifactId, workspaceId])

  return (
    <section ref={panel} tabIndex={-1} className={css.preview} aria-label={t('preview.title')}>
      <div className={css.header}>
        <span>{work.name}</span>
        <button type="button" onClick={close}>{t('preview.close')}</button>
      </div>
      {failed
        ? <p role="status">{t('preview.failed')}</p>
        : src === undefined
          ? <p role="status">{t('preview.loading')}</p>
          : <video aria-label={t('preview.title')} controls playsInline preload="metadata" src={src} onError={() => { setFailed(true) }} />}
      <button type="button" onClick={openFile}>{t('works.open')}</button>
    </section>
  )
}
