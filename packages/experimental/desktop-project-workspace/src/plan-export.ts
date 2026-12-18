/**
 * Opt-in, path-safe, symlink-safe `PROJECT_PLAN.md` deterministic exporter and
 * external-edit reconciler. Private cards, private session links, credentials,
 * and permission grants are strictly excluded from the exported file.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/plan-export
 */

import { createHash, randomBytes } from 'node:crypto'
import { lstat, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  ProjectPlanCardId,
  ProjectWorkspaceError,
  type ProjectPlanBoard,
  type ProjectPlanCard,
  type ProjectPlanExportResult,
  type ProjectPlanPriority,
  type ProjectPlanStatus,
} from '@deepseek-ai/dsh-experimental-project-workspace'
import type { ExportedCardBaseline, ReconciledCardEdit } from './sqlite-store.ts'

/** Canonical filename exported into the workspace root when opted in. */
export const PROJECT_PLAN_FILENAME = 'PROJECT_PLAN.md'

const STATUS_ORDER: readonly ProjectPlanStatus[] = ['todo', 'in_progress', 'review', 'done']
const STATUS_HEADINGS: Readonly<Record<ProjectPlanStatus, string>> = {
  todo: 'Todo',
  in_progress: 'In Progress',
  review: 'Review',
  done: 'Done',
}
const HEADING_TO_STATUS: Readonly<Record<string, ProjectPlanStatus>> = {
  todo: 'todo',
  'in progress': 'in_progress',
  in_progress: 'in_progress',
  review: 'review',
  done: 'done',
}

/**
 * Compute deterministic SHA-256 hex digest of UTF-8 Markdown content.
 * @param content - UTF-8 Markdown text.
 * @returns Hex digest prefixed with `sha256:`.
 */
export function digestPlanMarkdown(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`
}

function escapeSingleLine(value: string): string {
  return value.replaceAll('\r', ' ').replaceAll('\n', ' ').trim()
}

/**
 * Deterministically render the shared (non-private) Plan board into
 * `PROJECT_PLAN.md`. Private cards and private links are never rendered.
 * @param title - Project workspace display title.
 * @param board - Shared-audience Plan board snapshot.
 * @returns Deterministic Markdown text ending in a single newline.
 */
export function renderProjectPlanMarkdown(title: string, board: ProjectPlanBoard): string {
  const sharedCards = board.cards.filter(card => !card.isPrivate)
  const lines: string[] = [
    `<!-- dsh-project-plan workspaceId=${board.workspaceId} boardRevision=${board.boardRevision} -->`,
    `# ${escapeSingleLine(title)} — Project Plan`,
    '',
    'This file is exported from the local Octopus Project Plan store. Private tasks, credentials, and permission grants are excluded.',
    '',
  ]

  for (const status of STATUS_ORDER) {
    lines.push(`## ${STATUS_HEADINGS[status]}`)
    const columnCards = sharedCards
      .filter(card => card.status === status)
      .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt || a.cardId.localeCompare(b.cardId))
    if (columnCards.length === 0) {
      lines.push('_None_')
      lines.push('')
      continue
    }
    for (const card of columnCards) {
      const box = status === 'done' ? 'x' : ' '
      lines.push(`- [${box}] [${card.priority}] ${escapeSingleLine(card.title)} <!-- dsh-card:${card.cardId} rev:${card.revision} -->`)
      if (card.assigneeLabel !== null && card.assigneeLabel.trim().length > 0) {
        lines.push(`  - Assignee: ${escapeSingleLine(card.assigneeLabel)}`)
      }
      if (card.description.length > 0) {
        for (const descLine of card.description.replaceAll('\r\n', '\n').split('\n')) {
          lines.push(`  > ${descLine}`)
        }
      }
    }
    lines.push('')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

const SECTION_HEADING_RE = /^##\s+(.+?)\s*$/
const CARD_LINE_RE = /^-\s+\[([ xX])\]\s+(?:\[(low|medium|high)\]\s+)?(.+?)\s*<!--\s*dsh-card:([^\s]+)\s+rev:(\d+)\s*-->\s*$/
const BULLET_TASK_RE = /^-\s+\[/
const ASSIGNEE_META_RE = /^\s{2}-\s+Assignee:\s+/
const DESC_LINE_RE = /^\s{2}>\s?(.*)$/

/**
 * Parse structured edits to existing cards from an externally edited
 * `PROJECT_PLAN.md` file. Preserves full card titles (including `(@...)`),
 * multi-line blockquotes, and explicit description deletion (`""`), and rejects
 * malformed card rows without mutating either SQLite or the file.
 * @param markdown - Raw UTF-8 Markdown content read from disk.
 * @returns Structured card edits keyed by stable `ProjectPlanCardId`.
 */
export function parseProjectPlanMarkdown(markdown: string): readonly ReconciledCardEdit[] {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const edits: ReconciledCardEdit[] = []
  const seenIds = new Set<string>()
  let currentSectionStatus: ProjectPlanStatus | undefined
  let activeEdit: {
    cardId: ProjectPlanCardId
    baseRevision: number
    title: string
    status: ProjectPlanStatus
    priority?: ProjectPlanPriority
    descriptionLines: string[]
  } | undefined

  const flushActive = (): void => {
    if (activeEdit !== undefined) {
      edits.push({
        cardId: activeEdit.cardId,
        baseRevision: activeEdit.baseRevision,
        title: activeEdit.title,
        status: activeEdit.status,
        ...activeEdit.priority === undefined ? {} : { priority: activeEdit.priority },
        description: activeEdit.descriptionLines.join('\n'),
      })
      activeEdit = undefined
    }
  }

  for (const line of lines) {
    const headingMatch = SECTION_HEADING_RE.exec(line)
    if (headingMatch !== null) {
      flushActive()
      const heading = (headingMatch[1] ?? '').trim().toLowerCase()
      currentSectionStatus = HEADING_TO_STATUS[heading]
      continue
    }
    if (BULLET_TASK_RE.test(line)) {
      const cardMatch = CARD_LINE_RE.exec(line)
      if (cardMatch === null) {
        throw new ProjectWorkspaceError(
          'INVALID_INPUT',
          `malformed card entry in PROJECT_PLAN.md: ${line.trim()}`,
        )
      }
      flushActive()
      const checked = (cardMatch[1] ?? '').toLowerCase() === 'x'
      const priority = cardMatch[2] as ProjectPlanPriority | undefined
      const rawTitle = (cardMatch[3] ?? '').trim()
      const cardId = ProjectPlanCardId(cardMatch[4] ?? '')
      const baseRevision = Number(cardMatch[5])
      if (seenIds.has(cardId)) {
        throw new ProjectWorkspaceError(
          'INVALID_INPUT',
          `duplicate card entry "${cardId}" in PROJECT_PLAN.md`,
        )
      }
      seenIds.add(cardId)
      const status: ProjectPlanStatus = checked
        ? 'done'
        : (currentSectionStatus === 'done' ? 'todo' : (currentSectionStatus ?? 'todo'))
      activeEdit = {
        cardId,
        baseRevision,
        title: rawTitle,
        status,
        ...priority === undefined ? {} : { priority },
        descriptionLines: [],
      }
      continue
    }
    if (activeEdit !== undefined) {
      if (ASSIGNEE_META_RE.test(line)) continue
      const descMatch = DESC_LINE_RE.exec(line)
      if (descMatch !== null) {
        activeEdit.descriptionLines.push(descMatch[1] ?? '')
      } else if (line.trim().length > 0) {
        flushActive()
      }
    }
  }
  flushActive()
  return edits
}

/**
 * Verify that `<workspacePath>/PROJECT_PLAN.md` stays strictly inside the
 * canonical workspace root and is neither a symlink nor a directory.
 * @param workspacePath - Registered canonical workspace path.
 * @returns Verified canonical root and target file path.
 */
export async function assertSafeExportPath(workspacePath: string): Promise<{
  readonly canonicalRoot: string
  readonly targetPath: string
  readonly existingContent: string | null
}> {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(workspacePath)
  } catch (error: unknown) {
    throw new ProjectWorkspaceError(
      'UNSAFE_EXPORT_PATH',
      `workspace directory is unavailable for PROJECT_PLAN.md export: ${error instanceof Error ? error.message : String(error)}`,
      { path: workspacePath },
    )
  }
  const targetPath = resolve(canonicalRoot, PROJECT_PLAN_FILENAME)
  const rel = relative(canonicalRoot, targetPath)
  if (rel.startsWith('..') || rel.includes(sep) || dirname(targetPath) !== canonicalRoot) {
    throw new ProjectWorkspaceError(
      'UNSAFE_EXPORT_PATH',
      `export target "${targetPath}" escapes workspace root "${canonicalRoot}"`,
      { path: targetPath },
    )
  }

  let existingContent: string | null = null
  try {
    const info = await lstat(targetPath)
    if (info.isSymbolicLink()) {
      throw new ProjectWorkspaceError(
        'UNSAFE_EXPORT_PATH',
        `refusing to read or write symlinked export file "${targetPath}"`,
        { path: targetPath },
      )
    }
    if (!info.isFile()) {
      throw new ProjectWorkspaceError(
        'UNSAFE_EXPORT_PATH',
        `refusing to overwrite non-file export target "${targetPath}"`,
        { path: targetPath },
      )
    }
    const targetReal = await realpath(targetPath)
    if (dirname(targetReal) !== canonicalRoot) {
      throw new ProjectWorkspaceError(
        'UNSAFE_EXPORT_PATH',
        `export target realpath "${targetReal}" escapes workspace root "${canonicalRoot}"`,
        { path: targetPath },
      )
    }
    existingContent = await readFile(targetPath, 'utf8')
  } catch (error: unknown) {
    if (error instanceof ProjectWorkspaceError) throw error
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') throw error
  }

  return { canonicalRoot, targetPath, existingContent }
}

/**
 * Atomically write `content` to `<canonicalRoot>/PROJECT_PLAN.md` using an
 * exclusive temporary file (`'wx'`, `0o600`) followed by a symlink re-check and
 * atomic `rename`.
 * @param canonicalRoot - Verified canonical workspace directory.
 * @param targetPath - Verified `<canonicalRoot>/PROJECT_PLAN.md` path.
 * @param content - Deterministic UTF-8 Markdown content.
 */
export async function atomicWritePlanMarkdown(
  canonicalRoot: string,
  targetPath: string,
  content: string,
): Promise<void> {
  const tempPath = join(canonicalRoot, `.PROJECT_PLAN.${randomBytes(8).toString('hex')}.tmp`)
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close()
    await unlink(tempPath).catch(() => {})
    throw error
  }
  await handle.close()

  try {
    // Re-check target immediately before rename to narrow symlink TOCTOU.
    try {
      const info = await lstat(targetPath)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new ProjectWorkspaceError(
          'UNSAFE_EXPORT_PATH',
          `refusing to replace unsafe export target "${targetPath}"`,
          { path: targetPath },
        )
      }
    } catch (error: unknown) {
      if (error instanceof ProjectWorkspaceError) throw error
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
    }
    await rename(tempPath, targetPath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

/**
 * Run the full opt-in export / external-edit detection / reconciliation flow
 * over one workspace's `PROJECT_PLAN.md`.
 * @param input - Export policy, current shared board, and reconciliation callbacks.
 * @returns Export or reconciliation outcome.
 */
export async function runProjectPlanExport(input: {
  readonly workspacePath: string
  readonly title: string
  readonly mode: 'safe' | 'reconcile' | 'overwrite'
  readonly readSharedBoard: () => ProjectPlanBoard
  readonly applyReconciledEdits: (edits: readonly ReconciledCardEdit[]) => {
    readonly updatedCardIds: readonly ProjectPlanCardId[]
    readonly boardRevision: number
  }
  readonly recordExport: (
    digest: string,
    boardRevision: number,
    reconciled: boolean,
    exportedCards: Readonly<Record<string, ExportedCardBaseline>>,
  ) => void
}): Promise<ProjectPlanExportResult> {
  const initialBoard = input.readSharedBoard()
  if (!initialBoard.planExportEnabled) {
    throw new ProjectWorkspaceError(
      'EXPORT_DISABLED',
      'PROJECT_PLAN.md export is opt-in and currently disabled for this workspace',
    )
  }

  const { canonicalRoot, targetPath, existingContent } = await assertSafeExportPath(input.workspacePath)
  const expectedDigest = initialBoard.planExportDigest
  const externalDigest = existingContent === null ? undefined : digestPlanMarkdown(existingContent)
  const hasExternalEdit = existingContent !== null
    && (expectedDigest === null || externalDigest !== expectedDigest)

  if (hasExternalEdit && input.mode === 'safe') {
    return {
      status: 'external-edit-detected',
      filePath: targetPath,
      digest: externalDigest ?? '',
      boardRevision: initialBoard.boardRevision,
      expectedDigest,
      ...externalDigest === undefined ? {} : { externalDigest },
    }
  }

  let updatedCardIds: readonly ProjectPlanCardId[] = []
  let reconciled = false
  if (hasExternalEdit && input.mode === 'reconcile') {
    const parsed = parseProjectPlanMarkdown(existingContent)
    const applied = input.applyReconciledEdits(parsed)
    updatedCardIds = applied.updatedCardIds
    reconciled = true
  }

  const finalBoard = input.readSharedBoard()
  const rendered = renderProjectPlanMarkdown(input.title, finalBoard)
  const digest = digestPlanMarkdown(rendered)
  const exportedCards: Record<string, ExportedCardBaseline> = {}
  for (const card of filterSharedPlanCards(finalBoard.cards)) {
    exportedCards[card.cardId] = {
      revision: card.revision,
      title: escapeSingleLine(card.title),
      description: card.description.replaceAll('\r\n', '\n'),
      status: card.status,
      priority: card.priority,
    }
  }
  await atomicWritePlanMarkdown(canonicalRoot, targetPath, rendered)
  input.recordExport(digest, finalBoard.boardRevision, reconciled, exportedCards)

  return {
    status: reconciled ? 'reconciled' : 'exported',
    filePath: targetPath,
    digest,
    boardRevision: finalBoard.boardRevision,
    ...reconciled ? { updatedCardIds } : {},
  }
}

/**
 * Filter a card list defensively so private cards never slip into shared output.
 * @param cards - Candidate card list.
 * @returns Only non-private cards.
 */
export function filterSharedPlanCards(cards: readonly ProjectPlanCard[]): readonly ProjectPlanCard[] {
  return cards.filter(card => !card.isPrivate)
}
