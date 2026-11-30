/**
 * Refuse untracked or silently deleted files under `docs/plans/` so worktree
 * merges and cleanup sweeps never orphan or drop plan documents.
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

/** Options controlling repository inspection for `docs/plans/` safety checks. */
export interface VerifyPlansTrackedOptions {
  /** Repository root directory containing `.git` and `docs/plans`. */
  readonly cwd?: string
  /** Explicit override permitting intentional deletion of a committed plan file. */
  readonly allowPlanDeletion?: boolean
}

/** Result of inspecting `docs/plans/` tracking and deletion state in Git. */
export interface PlansTrackingCheckResult {
  /** Untracked non-ignored paths under `docs/plans/`. */
  readonly untracked: readonly string[]
  /** Committed `docs/plans/` paths deleted relative to `HEAD`. */
  readonly deleted: readonly string[]
}

function splitNullSeparated(output: string): string[] {
  return output.split('\0').filter(entry => entry.length > 0).sort()
}

function hasHeadCommit(cwd: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, stdio: 'ignore' })
    return true
  } catch {
    // A brand-new repository before its initial commit has no HEAD to diff against.
    return false
  }
}

/**
 * Inspect `docs/plans/` for untracked files and deletions against `HEAD`.
 * @param options - repository directory and deletion-override flags.
 * @returns sorted lists of untracked and deleted `docs/plans/` paths.
 */
export function inspectPlansTracking(options: VerifyPlansTrackedOptions = {}): PlansTrackingCheckResult {
  const cwd = options.cwd ?? resolve(import.meta.dirname, '..')
  const untrackedRaw = execFileSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z', '--', 'docs/plans'],
    { cwd, encoding: 'utf8' },
  )
  const untracked = splitNullSeparated(untrackedRaw)
  if (options.allowPlanDeletion === true || !hasHeadCommit(cwd)) {
    return { untracked, deleted: [] }
  }
  const deletedRaw = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=D', '-z', 'HEAD', '--', 'docs/plans'],
    { cwd, encoding: 'utf8' },
  )
  return { untracked, deleted: splitNullSeparated(deletedRaw) }
}

/**
 * Assert that `docs/plans/` has neither untracked files nor unapproved deletions.
 * @param options - repository directory and deletion-override flags.
 */
export function verifyPlansTracked(options: VerifyPlansTrackedOptions = {}): void {
  const { untracked, deleted } = inspectPlansTracking(options)
  const problems: string[] = []
  if (untracked.length > 0) {
    problems.push(
      'Untracked file(s) under docs/plans/ must be staged and committed so worktree merges or cleanups never sweep them away:\n'
      + untracked.map(path => `  ${path}`).join('\n')
      + '\nRun `git add docs/plans/...` and commit validated bilingual triplets.',
    )
  }
  if (deleted.length > 0) {
    problems.push(
      'Committed file(s) under docs/plans/ were deleted relative to HEAD:\n'
      + deleted.map(path => `  ${path}`).join('\n')
      + '\nRestore them with `git checkout HEAD -- docs/plans/...` or set DSH_ALLOW_PLAN_DELETION=1 for an intentional removal.',
    )
  }
  if (problems.length > 0) {
    throw new Error(`verify-plans-tracked:\n${problems.join('\n\n')}`)
  }
}

if (import.meta.main) {
  try {
    verifyPlansTracked({
      allowPlanDeletion: process.env.DSH_ALLOW_PLAN_DELETION === '1',
    })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
