/**
 * The writable-root derivation shared by every enforcement dialect that
 * expresses a mode as a canonical allow-list: `workspace-write` means "the
 * workspace root plus the platform temp areas", and this module is that
 * meaning's one home. The Seatbelt profile
 * (`@deepseek-ai/dsh-sandbox-local`) and the in-process filesystem fence
 * (`@deepseek-ai/dsh-fs-sandbox`) both derive their allow-list here, so "the
 * write tool cannot write /tmp but bash can" asymmetries cannot arise between
 * them. The bwrap and Landlock dialects keep their own grant spellings (an
 * ephemeral `/tmp` mount, launcher-owned flags) — the honest per-runner
 * differences recorded in the sandbox RFC — with parity pinned by test.
 *
 * @module dsh-sandbox/roots
 */

import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { sep } from 'node:path'
import type { SandboxExecutionPolicy } from './index.ts'

/**
 * Resolve a granted root to the path the enforcement layer actually compares:
 * canonical (symlinks resolved), because both Seatbelt filters and the fs
 * fence's containment check match resolved paths — `/tmp` IS `/private/tmp`
 * on darwin, and an as-spelled grant would match nothing.
 * @param path - the root as configured or platform-reported.
 * @returns the canonical path, or the spelling as-is when resolution fails
 *   (a missing root matches nothing until it exists — the conservative
 *   outcome; inventing a fallback would grant a path the caller never named).
 */
export function canonicalPath(path: string): string {
  try {
    // Node's JavaScript realpath implementation lexically collapses `..`
    // before resolving a preceding symlink on some platforms. The native
    // implementation follows the filesystem's component-by-component lookup,
    // matching chdir/spawn and the enforcement layers this identity feeds.
    return realpathSync.native(path)
  } catch {
    // realpathSync.native failed: the path (or a prefix) is missing or unreadable.
    return path
  }
}

/**
 * The roots one confined execution may WRITE under — the mode's meaning as a
 * canonical, deduplicated allow-list. `read-only` allows nothing;
 * `workspace-write` allows the policy's workspace root, the host `/tmp`, and
 * the per-user platform temp dir (`os.tmpdir()` — the real temp area for
 * mkstemp-family tools; omitting it would deny what the mode promises).
 * @param policy - the file-effect policy to derive the allow-list from.
 * @returns the canonical writable roots; empty exactly under `read-only`.
 */
export function writableRoots(policy: SandboxExecutionPolicy): string[] {
  if (policy.mode !== 'workspace-write') return []
  return [...new Set([policy.workspaceRoot, '/tmp', tmpdir()].map(canonicalPath))]
}

/**
 * Determine whether `candidate` is equal to or lexically nested under `root`.
 * Callers supply canonical paths so symlinked roots compare consistently.
 * @param candidate - Canonical candidate path.
 * @param root - Canonical ancestor path.
 * @param caseSensitive - Whether comparison preserves character case.
 * @returns `true` when `candidate` equals `root` or lies beneath it.
 */
export function isSubpathOf(
  candidate: string,
  root: string,
  caseSensitive = process.platform !== 'win32',
): boolean {
  const left = caseSensitive ? candidate : candidate.toLowerCase()
  const right = caseSensitive ? root : root.toLowerCase()
  if (left === right) return true
  const prefix = right.endsWith(sep) ? right : right + sep
  return left.startsWith(prefix)
}

/**
 * Canonical, deduplicated roots explicitly denied for writes under
 * `workspace-write` (for example other registered project workspaces that sit
 * under a platform temp directory or inside a parent workspace). Excludes the
 * policy's own canonical `workspaceRoot` so a workspace never denies itself.
 * @param policy - The file-effect policy to derive denied roots from.
 * @returns Canonical denied roots; empty outside `workspace-write` or when unset.
 */
export function deniedWritableRoots(policy: SandboxExecutionPolicy): string[] {
  if (
    policy.mode !== 'workspace-write'
    || policy.deniedWritableRoots === undefined
    || policy.deniedWritableRoots.length === 0
  ) {
    return []
  }
  const allowedWorkspace = canonicalPath(policy.workspaceRoot)
  const denied = new Set<string>()
  for (const root of policy.deniedWritableRoots) {
    const canonical = canonicalPath(root)
    if (canonical !== allowedWorkspace) {
      denied.add(canonical)
    }
  }
  return [...denied]
}
