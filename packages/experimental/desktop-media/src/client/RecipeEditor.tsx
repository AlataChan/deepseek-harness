/** User-selected parameters for the pinned desktop Shotcraft template. */

import type { SessionVideoProjectResult, VideoProjectRecipe } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import type { MediaWorkRow } from './remotes.ts'
import css from './WorksPanel.module.css'

/** Show template, shot, frame, and PNG replacement controls.
 * @param props - validated catalog entries, draft, and asset options.
 * @returns inline form fields for a saved Shotcraft recipe.
 */
export function RecipeEditor({ recipe, catalog, screenshots, onEdit, t }: {
  recipe: VideoProjectRecipe
  catalog: Extract<SessionVideoProjectResult, { kind: 'recipeOptions' }>
  screenshots: readonly MediaWorkRow[]
  onEdit: (recipe: VideoProjectRecipe | undefined) => void
} & PropsLocale<typeof NS>) {
  const imageRows = recipe.screenshots ?? []
  const selectedShot = catalog.shots.find(row => row.id === recipe.shot)
  const openSlots = catalog.textures.filter(texture => !imageRows.some(row => row.texture === texture))
  return (
    <div className={css.recipeFields}>
      <label>
        {t('recipe.theme')}
        <select value={recipe.theme} onChange={(event) => {
          const theme = event.target.value
          onEdit({ ...recipe, theme, screenshots: theme === 'ink-press' ? imageRows : [] })
        }}>
          {catalog.themes.map(theme => <option key={theme} value={theme}>{theme}</option>)}
        </select>
      </label>
      <label>
        {t('recipe.shot')}
        <select value={recipe.shot ?? ''} onChange={(event) => {
          onEdit({ ...recipe, shot: event.target.value || undefined, frame: 0 })
        }}>
          <option value="">{t('recipe.full')}</option>
          {catalog.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.id}</option>)}
        </select>
      </label>
      <label>
        {t('recipe.frame')}
        <input type="number" min="0" max={(selectedShot?.frames ?? catalog.frames) - 1} step="1" value={recipe.frame}
          onChange={(event) => {
            if (Number.isInteger(event.target.valueAsNumber)) onEdit({ ...recipe, frame: event.target.valueAsNumber })
          }} />
      </label>
      {recipe.theme === 'ink-press' && screenshots.length > 0 && openSlots.length > 0 ? (
        <label>
          {t('recipe.texture')}
          <select value="" onChange={(event) => {
            const image = screenshots[0]
            if (image) onEdit({ ...recipe, screenshots: [...imageRows, { texture: event.target.value, artifactId: image.artifactId }] })
          }}>
            <option value="" disabled>{t('recipe.addTexture')}</option>
            {openSlots.map(slot => <option key={slot} value={slot}>{slot}</option>)}
          </select>
        </label>
      ) : null}
      {imageRows.map(row => (
        <label key={row.texture}>
          {row.texture}
          <select value={row.artifactId} onChange={(event) => {
            const artifactId = event.target.value
            onEdit({ ...recipe, screenshots: artifactId === ''
              ? imageRows.filter(item => item.texture !== row.texture)
              : imageRows.map(item => item.texture === row.texture ? { ...item, artifactId } : item) })
          }}>
            <option value="">{t('projects.remove')}</option>
            {screenshots.map(image => <option key={image.artifactId} value={image.artifactId}>{image.name}</option>)}
          </select>
        </label>
      ))}
      {!catalog.ready ? <p>{t('recipe.setup')}</p> : null}
      <button type="button" onClick={() => { onEdit(undefined) }}>{t('recipe.remove')}</button>
    </div>
  )
}
