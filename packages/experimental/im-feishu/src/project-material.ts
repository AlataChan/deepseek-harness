/**
 * Grant-checked search and citation helpers for approved pinned project material.
 * Reads only the task's pinned readable file allowlist inside its immutable snapshot
 * after rechecking live caller and audience authorization, returning exact file SHA-256
 * digests and line references into matched content.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/project-material
 */

import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { TaskAdmissionError } from './person-identity.ts'
import { confineTaskPath, type PinnedTaskPaths } from './project-publication.ts'

/** Model-facing tool name for searching pinned approved project material. */
export const PROJECT_MATERIAL_SEARCH_TOOL = 'project_material_search'

/** Model-facing tool name for sealing a typed versioned task deliverable. */
export const SAVE_TASK_DELIVERABLE_TOOL = 'save_task_deliverable'

/** Explicit Phase B project-material workflow tools; never implicitly added to legacy empty tool ceilings. */
export const PROJECT_MATERIAL_TOOLS = [
  PROJECT_MATERIAL_SEARCH_TOOL,
  SAVE_TASK_DELIVERABLE_TOOL,
] as const

/** Maximum query length accepted by {@link searchPinnedProjectMaterial}. */
export const MAX_PROJECT_SEARCH_QUERY_CHARS = 512

/** Maximum number of matched excerpts returned by one project material search call. */
export const MAX_PROJECT_SEARCH_RESULTS = 20

/** Default number of matched excerpts returned when caller omits `maxResults`. */
export const DEFAULT_PROJECT_SEARCH_RESULTS = 8

/** Maximum single-file byte size scanned directly as UTF-8 project text. */
export const MAX_PROJECT_SEARCH_FILE_BYTES = 4 * 1024 * 1024

/** Strict schema validating `project_material_search` tool arguments. */
export const projectMaterialSearchArgsSchema = z.object({
  query: z.string().trim().min(1).max(MAX_PROJECT_SEARCH_QUERY_CHARS),
  maxResults: z.number().int().min(1).max(MAX_PROJECT_SEARCH_RESULTS).optional(),
}).strict()

/** Validated arguments for `project_material_search`. */
export type ProjectMaterialSearchArgs = z.infer<typeof projectMaterialSearchArgsSchema>

/** One matched excerpt inside an approved snapshot file with its SHA-256 digest and line citation. */
export interface ProjectMaterialMatch {
  readonly relativePath: string
  readonly fileSha256: string
  readonly lineStart: number
  readonly lineEnd: number
  readonly excerpt: string
  readonly reference: string
}

/** Unique cited snapshot file entry returned alongside search matches. */
export interface CitedProjectMaterialFile {
  readonly relativePath: string
  readonly fileSha256: string
  readonly bytes: number
}

/** Structured result of searching one task's pinned readable project material. */
export interface ProjectMaterialSearchResult {
  readonly snapshotVersion: string
  readonly projectCode: string
  readonly audience: 'private' | 'group'
  readonly query: string
  readonly searchedFileCount: number
  readonly matches: readonly ProjectMaterialMatch[]
  readonly citedFiles: readonly CitedProjectMaterialFile[]
}

/** Inputs required to search approved pinned project material with live grant verification. */
export interface SearchPinnedProjectMaterialInput {
  readonly paths: PinnedTaskPaths
  readonly projectCode: string
  readonly snapshotVersion: string
  readonly audience: 'private' | 'group'
  readonly query: string
  readonly maxResults?: number | undefined
  readonly maxExcerptChars?: number | undefined
  /** Optional map of `relativePath -> expected sha256` from the pinned manifest to detect drift. */
  readonly expectedFileDigests?: ReadonlyMap<string, string> | undefined
  /** Live authorization callback run before inspecting any file; must throw or return denial on revoked access. */
  readonly verifyLiveAccess: () => Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }>
}

function tokenizeSearchTerms(query: string): readonly string[] {
  const normalized = query.trim().toLowerCase()
  if (normalized === '') return []
  const parts = normalized.split(/[\s,;:!?，。；：！？/\\|]+/).filter(token => token.length > 0)
  return parts.length > 0 ? [...new Set(parts)] : [normalized]
}

function isLikelyBinary(bytes: Buffer): boolean {
  const limit = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

function scoreLine(lowerLine: string, fullQueryLower: string, terms: readonly string[]): number {
  if (lowerLine.includes(fullQueryLower)) return terms.length + 2
  let hits = 0
  for (const term of terms) {
    if (lowerLine.includes(term)) hits += 1
  }
  return hits
}

function formatCitationReference(
  snapshotVersion: string,
  relativePath: string,
  lineStart: number,
  lineEnd: number,
  fileSha256: string,
): string {
  return `${snapshotVersion}/${relativePath}#L${lineStart}-L${lineEnd} (sha256:${fileSha256.slice(0, 12)})`
}

/**
 * Resolve one pinned snapshot file inside the task's readable allowlist and compute its SHA-256 digest.
 *
 * @param paths - Task snapshot, draft, and readable snapshot allowlist.
 * @param relativePath - Snapshot-relative file path.
 * @returns Canonical relative path, byte length, and lowercase SHA-256 digest.
 */
export async function hashPinnedSnapshotFile(
  paths: PinnedTaskPaths,
  relativePath: string,
): Promise<CitedProjectMaterialFile> {
  if (isAbsolute(relativePath) || relativePath.trim() === '') {
    throw new TaskAdmissionError('path-denied', `Invalid snapshot relative path '${relativePath}'`)
  }
  const confined = await confineTaskPath(
    { ...paths, cwd: paths.snapshotPath },
    join(paths.snapshotPath, relativePath),
    'read',
  )
  const info = await lstat(confined)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new TaskAdmissionError('path-denied', `Snapshot entry '${relativePath}' is not a regular file`)
  }
  const raw = await readFile(confined)
  return {
    relativePath,
    fileSha256: createHash('sha256').update(raw).digest('hex'),
    bytes: raw.byteLength,
  }
}

/**
 * Search only the pinned readable file list after verifying live caller and audience grants.
 * Never walks outside `paths.readableSnapshotFiles` and fails closed if authorization fails
 * or a pinned file's digest no longer matches its manifest entry.
 *
 * @param input - Pinned task paths, query, audience, optional digest expectations, and live grant verifier.
 * @returns Bounded matches with exact file digests and line references.
 */
export async function searchPinnedProjectMaterial(
  input: SearchPinnedProjectMaterialInput,
): Promise<ProjectMaterialSearchResult> {
  const access = await input.verifyLiveAccess()
  if (!access.allowed) {
    throw new TaskAdmissionError('revoked', access.reason)
  }

  const parsed = projectMaterialSearchArgsSchema.safeParse({
    query: input.query,
    ...(input.maxResults !== undefined ? { maxResults: input.maxResults } : {}),
  })
  if (!parsed.success) {
    throw new TaskAdmissionError('grant-mismatch', `Invalid project material search query: ${parsed.error.issues[0]?.message ?? 'invalid'}`)
  }

  const query = parsed.data.query
  const maxResults = parsed.data.maxResults ?? DEFAULT_PROJECT_SEARCH_RESULTS
  const maxExcerptChars = Math.max(80, Math.min(input.maxExcerptChars ?? 400, 1200))
  const readableFiles = input.paths.readableSnapshotFiles ?? []
  if (readableFiles.length === 0) {
    return {
      snapshotVersion: input.snapshotVersion,
      projectCode: input.projectCode,
      audience: input.audience,
      query,
      searchedFileCount: 0,
      matches: [],
      citedFiles: [],
    }
  }

  const fullQueryLower = query.toLowerCase()
  const terms = tokenizeSearchTerms(query)
  const scoredMatches: Array<{
    readonly score: number
    readonly match: ProjectMaterialMatch
    readonly cited: CitedProjectMaterialFile
  }> = []
  let searchedFileCount = 0

  for (const relativePath of readableFiles) {
    if (isAbsolute(relativePath) || relativePath.trim() === '') continue
    const confined = await confineTaskPath(
      { ...input.paths, cwd: input.paths.snapshotPath },
      join(input.paths.snapshotPath, relativePath),
      'read',
    )
    const info = await lstat(confined)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new TaskAdmissionError('path-denied', `Pinned snapshot file '${relativePath}' is not a regular file`)
    }
    if (info.size > MAX_PROJECT_SEARCH_FILE_BYTES) continue
    const raw = await readFile(confined)
    const fileSha256 = createHash('sha256').update(raw).digest('hex')
    const expectedDigest = input.expectedFileDigests?.get(relativePath)
    if (expectedDigest !== undefined && expectedDigest !== fileSha256) {
      throw new TaskAdmissionError(
        'path-denied',
        `Pinned snapshot file '${relativePath}' digest mismatch against approved manifest`,
      )
    }
    searchedFileCount += 1
    if (isLikelyBinary(raw)) continue

    const text = raw.toString('utf8')
    const lines = text.split(/\r?\n/)
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx] ?? ''
      const score = scoreLine(line.toLowerCase(), fullQueryLower, terms)
      if (score <= 0) continue
      const startIdx = Math.max(0, idx - 1)
      const endIdx = Math.min(lines.length - 1, idx + 1)
      const rawExcerpt = lines.slice(startIdx, endIdx + 1).join('\n').trim()
      const excerpt = rawExcerpt.length > maxExcerptChars
        ? `${rawExcerpt.slice(0, maxExcerptChars - 1)}…`
        : rawExcerpt
      const lineStart = startIdx + 1
      const lineEnd = endIdx + 1
      scoredMatches.push({
        score,
        match: {
          relativePath,
          fileSha256,
          lineStart,
          lineEnd,
          excerpt,
          reference: formatCitationReference(input.snapshotVersion, relativePath, lineStart, lineEnd, fileSha256),
        },
        cited: {
          relativePath,
          fileSha256,
          bytes: raw.byteLength,
        },
      })
    }
  }

  scoredMatches.sort((a, b) => (
    b.score - a.score
    || a.match.relativePath.localeCompare(b.match.relativePath)
    || a.match.lineStart - b.match.lineStart
  ))

  const selected: ProjectMaterialMatch[] = []
  const citedByPath = new Map<string, CitedProjectMaterialFile>()
  const seenRanges = new Set<string>()
  for (const item of scoredMatches) {
    if (selected.length >= maxResults) break
    const rangeKey = `${item.match.relativePath}:${item.match.lineStart}-${item.match.lineEnd}`
    if (seenRanges.has(rangeKey)) continue
    seenRanges.add(rangeKey)
    selected.push(item.match)
    if (!citedByPath.has(item.cited.relativePath)) {
      citedByPath.set(item.cited.relativePath, item.cited)
    }
  }

  return {
    snapshotVersion: input.snapshotVersion,
    projectCode: input.projectCode,
    audience: input.audience,
    query,
    searchedFileCount,
    matches: selected,
    citedFiles: [...citedByPath.values()],
  }
}
