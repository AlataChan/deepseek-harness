/**
 * Internal platform-profile builders for the local sandbox provider.
 *
 * @module @deepseek-ai/dsh-sandbox-local/profiles
 */

import { grantArgs as landlockGrantArgs } from '@deepseek-ai/node-addon-system/landlock-run'
import {
  SandboxUnavailableError,
  canonicalPath,
  deniedWritableRoots,
  isSubpathOf,
  writableRoots,
} from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'

/** Split denied roots into those outside the active workspace vs strictly nested inside it. */
function partitionDeniedRoots(policy: SandboxPolicy): {
  readonly outerDenied: string[]
  readonly nestedDenied: string[]
  readonly workspaceRoot: string
} {
  const workspaceRoot = canonicalPath(policy.workspaceRoot)
  const outerDenied: string[] = []
  const nestedDenied: string[] = []
  for (const denied of deniedWritableRoots(policy)) {
    if (isSubpathOf(denied, workspaceRoot)) {
      nestedDenied.push(denied)
    } else {
      outerDenied.push(denied)
    }
  }
  return { outerDenied, nestedDenied, workspaceRoot }
}

/**
 * Build the bwrap profile arguments for one file-effect policy.
 * @param policy - file-effect policy to express as bwrap mounts.
 * @returns profile arguments before the trailing separator and command argv.
 */
export function bwrapProfileArgs(policy: SandboxPolicy): string[] {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp')
    args.push('--bind', policy.workspaceRoot, policy.workspaceRoot)
    for (const denied of partitionDeniedRoots(policy).nestedDenied) {
      args.push('--ro-bind', denied, denied)
    }
  }
  return args
}

/**
 * Build the Landlock launcher grants for one file-effect policy.
 * Landlock is allow-only, so nested denied roots fail closed and any denied
 * root beneath `/tmp` omits `/tmp` from `readWrite`.
 * @param policy - file-effect policy to express as Landlock allow-list grants.
 * @returns launcher grant arguments before the trailing separator and command argv.
 */
export function landlockProfileArgs(policy: SandboxPolicy): string[] {
  const readWrite = ['/dev/null']
  if (policy.mode === 'workspace-write') {
    const { outerDenied, nestedDenied } = partitionDeniedRoots(policy)
    if (nestedDenied.length > 0) {
      throw new SandboxUnavailableError(
        policy.mode,
        'Landlock cannot exclude nested denied workspace roots from a writable parent workspace',
      )
    }
    const tmpRoots = new Set(['/tmp', canonicalPath('/tmp')])
    if (!outerDenied.some(root => [...tmpRoots].some(tmpRoot => isSubpathOf(root, tmpRoot)))) {
      readWrite.push('/tmp')
    }
    readWrite.push(policy.workspaceRoot)
  }
  return landlockGrantArgs({ readOnly: ['/'], readWrite })
}

/** Quote one path as an SBPL string literal. */
function sbplString(path: string): string {
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/**
 * Build the sandbox-exec arguments and SBPL profile for one policy. The
 * writable and denied roots come from the shared {@link writableRoots} and
 * {@link deniedWritableRoots} helpers (canonical, deduplicated) so the
 * Seatbelt profile and the in-process fs fence (`@deepseek-ai/dsh-fs-sandbox`)
 * enforce identical workspace boundaries.
 * @param policy - file-effect policy to express as an SBPL profile.
 * @returns sandbox-exec arguments before the trailing separator and command argv.
 */
export function seatbeltProfileArgs(policy: SandboxPolicy): string[] {
  const forms = ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* (literal ${sbplString('/dev/null')}))`]
  const roots = writableRoots(policy)
  if (roots.length > 0) {
    forms.push(`(allow file-write* ${roots.map(root => `(subpath ${sbplString(root)})`).join(' ')})`)
    const { outerDenied, nestedDenied, workspaceRoot } = partitionDeniedRoots(policy)
    if (outerDenied.length > 0) {
      forms.push(`(deny file-write* ${outerDenied.map(root => `(subpath ${sbplString(root)})`).join(' ')})`)
      // Re-allow the active workspace after outer denials so a registered parent
      // workspace cannot shadow a child workspace's own temporary grant.
      forms.push(`(allow file-write* (subpath ${sbplString(workspaceRoot)}))`)
    }
    if (nestedDenied.length > 0) {
      forms.push(`(deny file-write* ${nestedDenied.map(root => `(subpath ${sbplString(root)})`).join(' ')})`)
    }
  }
  return ['-p', forms.join(' ')]
}
