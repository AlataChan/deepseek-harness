/** On-demand local Shotcraft worker for saved video project recipes. */

import { execFile } from 'node:child_process'
import { access, copyFile, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { SessionVideoProjectResult, VideoProjectRecipe } from '@deepseek-ai/dsh-api-session-controller'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { MediaError } from './error.ts'
import { resolveMediaHome } from './media-home.ts'

const runtimeSchema = z.strictObject({
  source: z.string().refine(isAbsolute),
  browser: z.string().refine(isAbsolute),
})
const manifestSchema = z.object({
  revision: z.string().regex(/^[a-f0-9]{40}$/u),
  remotion: z.string().min(1),
  themes: z.array(z.string()),
  frames: z.number().int().positive(),
  shots: z.record(z.string(), z.tuple([z.number().int().nonnegative(), z.number().int().positive()])),
  textures: z.array(z.string()),
})

/** Identity recorded with a local project's immutable recipe. */
export interface RecipePin {
  readonly templateRevision: string
  readonly rendererVersion: string
}

async function loadRecipe() {
  const home = resolveDshHome()
  const directory = join(home, 'skills', 'conversation-media-creation', 'shotcraft')
  const worker = join(directory, 'render.mjs')
  const manifest = await readFile(join(directory, 'ink-press.json'), 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new MediaError('recipe-runtime-missing', 'The bundled Shotcraft skill could not be found')
    }
    throw error
  })
  const index = manifestSchema.parse(JSON.parse(manifest))
  const path = join(resolveMediaHome(), 'shotcraft-runtime.json')
  let runtime: z.infer<typeof runtimeSchema> | undefined
  try {
    runtime = runtimeSchema.parse(JSON.parse(await readFile(path, 'utf8')))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  return { home, worker, index, runtime }
}

/** Read the locally seeded template catalog on demand.
 * @returns the themes, shots, replacement slots, and opt-in runtime status.
 */
export async function recipeOptions(): Promise<Extract<SessionVideoProjectResult, { kind: 'recipeOptions' }>> {
  const { runtime, index } = await loadRecipe()
  return {
    kind: 'recipeOptions', ready: runtime !== undefined, themes: index.themes, frames: index.frames,
    shots: Object.entries(index.shots).map(([id, [, frames]]) => ({ id, frames })),
    textures: index.textures,
  }
}

/** Validate a recipe against the seeded version before persisting it.
 * @param recipe - user-selected theme, shot, frame, and replacement slots.
 * @returns the source and renderer versions recorded with the revision.
 */
export async function validateRecipe(recipe: VideoProjectRecipe): Promise<RecipePin> {
  const { index } = await loadRecipe()
  const frameCount = recipe.shot === undefined ? index.frames : index.shots[recipe.shot]?.[1]
  const screenshots = recipe.screenshots ?? []
  const slots = new Set(screenshots.map(row => row.texture))
  if (!index.themes.includes(recipe.theme) || frameCount === undefined || recipe.frame >= frameCount
    || (screenshots.length > 0 && recipe.theme !== 'ink-press') || slots.size !== screenshots.length
    || screenshots.some(row => !index.textures.includes(row.texture))) {
    throw new MediaError('project-invalid', 'Select a template theme, frame, and distinct replacement slots')
  }
  return { templateRevision: index.revision, rendererVersion: index.remotion }
}

/** Render a saved recipe in the user's opted-in local runtime.
 * @param recipe - validated template parameters.
 * @param images - sha-verified workspace PNGs in the same replacement order.
 * @param output - absolute destination in a private Host directory.
 * @param signal - caller lifetime.
 * @param ffmpegHome - configured FFmpeg prefix for a movie export.
 */
export async function renderRecipe(
  recipe: VideoProjectRecipe, images: readonly string[], output: string, signal: AbortSignal, ffmpegHome?: string,
): Promise<void> {
  const { home, worker, runtime } = await loadRecipe()
  if (runtime === undefined) throw new MediaError('recipe-runtime-missing', 'Set up Shotcraft locally before rendering')
  await access(worker)
  const directory = dirname(output)
  const screenshots: Record<string, string> = {}
  for (const [index, replacement] of (recipe.screenshots ?? []).entries()) {
    const source = images[index]
    if (source === undefined) throw new MediaError('project-invalid', 'A workspace screenshot is unavailable')
    const name = `input-${index}.png`
    await copyFile(source, join(directory, name))
    screenshots[replacement.texture] = name
  }
  const project = join(directory, 'shotcraft.json')
  await writeFile(project, JSON.stringify({ theme: recipe.theme, shot: recipe.shot, frame: recipe.frame, screenshots }), { flag: 'wx', mode: 0o600 })
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)])
  lifetime.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const child = execFile(process.execPath, [worker, output.endsWith('.png') ? 'preview' : 'render', project, output], {
      cwd: directory,
      env: {
        DSH_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        OCTOPUS_SHOTCRAFT_SOURCE: runtime.source, OCTOPUS_SHOTCRAFT_BROWSER: runtime.browser,
        ...ffmpegHome === undefined ? {} : { OCTOPUS_MEDIA_HOME: ffmpegHome },
      },
      maxBuffer: 4 * 1024 * 1024,
    }, (error) => {
      if (lifetime.aborted) {
        const reason: unknown = lifetime.reason
        reject(reason instanceof Error ? reason : new DOMException('The render was cancelled', 'AbortError'))
      }
      else if (error !== null) reject(new MediaError('task-failed', 'The local Shotcraft worker could not render this recipe'))
      else resolve()
    })
    const stop = () => { child.kill('SIGTERM') }
    lifetime.addEventListener('abort', stop, { once: true })
    child.once('close', () => { lifetime.removeEventListener('abort', stop) })
    if (lifetime.aborted) stop()
  })
}
