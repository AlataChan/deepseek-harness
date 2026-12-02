/** Client-safe Ark route defaults and validation for Seedance 2.0. */

/** Default Ark inference API base URL. */
export const SEEDANCE_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'

/** Default Seedance 2.0 model identifier. */
export const SEEDANCE_MODEL = 'doubao-seedance-2-0-260128'

/** A Seedance 2.0 model or an inference endpoint configured for it. */
export const SEEDANCE_TARGET_PATTERN = /^(?:doubao-seedance-2-0(?:-[a-z0-9]+)*-\d{6}|ep-[a-z0-9-]+)$/

/** Path appended to the configured Ark API base URL. */
export const SEEDANCE_TASK_PATH = '/contents/generations/tasks'

/**
 * Canonicalize an HTTPS API base or a copied create-task URL.
 * @param input - address supplied by the user or deployment.
 * @returns canonical base URL, or undefined when invalid.
 */
export function seedanceBaseUrl(input: string): string | undefined {
  try {
    const url = new URL(input.trim())
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined
    const path = url.pathname.replace(/\/+$/, '')
    const base = path.endsWith(SEEDANCE_TASK_PATH) ? path.slice(0, -SEEDANCE_TASK_PATH.length) : path
    return url.origin + base
  } catch (error) {
    if (error instanceof TypeError) return undefined
    throw error
  }
}
