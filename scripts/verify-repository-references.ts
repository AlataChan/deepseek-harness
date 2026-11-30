/**
 * Reject maintained references to repository commits and the disallowed organization URL.
 * The runtime-consumer audit's qualified baseline and the installer publisher's
 * generated commit fields carry machine-readable release state. Only those literal
 * values are exempt. Absent objects in a shallow clone cannot match.
 */

import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { canonicalReferenceText } from './verify-public-repository-links.ts'

const root = resolve(import.meta.dirname, '..')
const organization = ['deepseek', 'harness'].join('-')
const organizationUrl = new RegExp(`\\bgithub\\.com/${organization}(?![a-z0-9-])`)
// The independent kit repository owns the engine source and documentation.
const kitRepositoryUrl = new RegExp(`\\bgithub\\.com/${organization}/libreoffice-kit(?:\\.git)?(?=/|[^a-zA-Z0-9_.-]|$)`, 'g')
const commitCandidate = /(?<![a-z0-9])[\da-f]{7,40}(?![a-z0-9])/gi
// Local execution records and historical plans retain revision evidence; they are
// not maintained product references. Runtime source and public docs remain checked.
const excludedPrefixes = [
  'vendor/', '.agents/notes/archived/', '.plans/', '.alataflow/', '.memory/',
  '.ccb/', '.ccb_config/', '.sisyphus/', '.gemini/',
]
/**
 * Fork upgrade records whose subject IS the commit trail: the staged-upgrade
 * plan, its handover, and the repair-checkpoint note pair cite the branch's
 * commits as their evidence, and the S8 re-application steps depend on them.
 * The desktop-capability round summary cites its three delivery commits the
 * same way.
 */
const excludedRecords = [
  'docs/plans/2026-10-06-upstream-selective-upgrade.md',
  'docs/plans/2026-10-06-upstream-upgrade-handover.md',
  'docs/plans/2026-10-10-desktop-capability-round-summary.md',
  '.agents/notes/implemented/process/2026-10-07-upstream-upgrade-repair-checkpoint.md',
  '.agents/notes/implemented/process/2026-10-07-upstream-upgrade-repair-checkpoint.zh.md',
]
const gitOutputLimit = 64 * 1024 * 1024
/** Audit module whose qualified baseline is a machine field, not a prose citation. */
const baselinePinFile = 'scripts/verify-upstream-runtime-consumers.ts'
/** Exported const that must name the immutable qualified commit, never `HEAD`. */
const baselinePinField = 'QUALIFIED_BASELINE_REVISION'

/** Source span of the audit pin's 40-hex string literal, excluding every other occurrence. */
function baselinePinSpans(file: string, source: string): Array<{ start: number; end: number }> {
  if (file !== baselinePinFile) return []
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const spans: Array<{ start: number; end: number }> = []
  for (const statement of parsed.statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue
    if (!statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== baselinePinField) continue
      const initializer = declaration.initializer
      if (initializer === undefined || !ts.isStringLiteral(initializer) || !/^[\da-f]{40}$/i.test(initializer.text)) continue
      spans.push({ start: initializer.getStart(parsed), end: initializer.end })
    }
  }
  return spans
}

/** Source spans of the publisher's macOS and Windows revision fields. */
function installerCommitSpans(file: string, source: string): Array<{ start: number; end: number }> {
  if (file !== 'octopus-homepage/site/downloads.js') return []
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const spans: Array<{ start: number; end: number }> = []
  for (const statement of parsed.statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'installers') continue
      const installers = declaration.initializer
      if (installers === undefined || !ts.isObjectLiteralExpression(installers)) continue
      for (const platform of installers.properties) {
        if (!ts.isPropertyAssignment(platform) || !ts.isStringLiteral(platform.name)) continue
        if (platform.name.text !== 'macos' && platform.name.text !== 'windows') continue
        if (!ts.isObjectLiteralExpression(platform.initializer)) continue
        for (const field of platform.initializer.properties) {
          if (!ts.isPropertyAssignment(field) || !ts.isStringLiteral(field.name) || field.name.text !== 'commit') continue
          const value = field.initializer
          if (!ts.isStringLiteral(value) || !/^[\da-f]{10}$/.test(value.text)) continue
          spans.push({ start: value.getStart(parsed), end: value.end })
        }
      }
    }
  }
  return spans
}

/** One prohibited reference in a maintained source file. */
export interface RepositoryReference {
  /** Repository-relative path, with forward slashes. */
  file: string
  /** One-based source line containing the reference. */
  line: number
  /** Whether the line names a repository commit or the disallowed organization URL. */
  kind: 'commit-hash' | 'organization-url'
}

function isMaintained(file: string): boolean {
  return !excludedPrefixes.some(prefix => file.startsWith(prefix)) && !excludedRecords.includes(file)
}

/**
 * Inspect a maintained source file against known commit identifiers.
 * @param file - Repository-relative path used in diagnostics and exclusions.
 * @param source - File text or a symlink's stored target.
 * @param commits - Lowercase, unambiguous full or abbreviated commit identifiers.
 * @returns One finding per line and reference kind. The audit baseline and generated installer revisions are accepted.
 */
export function findRepositoryReferences(
  file: string,
  source: string,
  commits: ReadonlySet<string>,
): RepositoryReference[] {
  if (!isMaintained(file)) return []
  const pins = [...baselinePinSpans(file, source), ...installerCommitSpans(file, source)]
  const references: RepositoryReference[] = []
  let offset = 0
  for (const [index, line] of source.split('\n').entries()) {
    if (organizationUrl.test(canonicalReferenceText(line).replace(kitRepositoryUrl, ''))) {
      references.push({ file, line: index + 1, kind: 'organization-url' })
    }
    const citesCommit = [...line.matchAll(commitCandidate)].some((match) => {
      if (!commits.has(match[0].toLowerCase())) return false
      const start = offset + match.index
      const end = start + match[0].length
      return !pins.some(pin => start >= pin.start && end <= pin.end)
    })
    if (citesCommit) references.push({ file, line: index + 1, kind: 'commit-hash' })
    offset += line.length + 1
  }
  return references
}

function readMaintainedFiles(repoRoot: string): Map<string, string> {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: gitOutputLimit,
  }).split('\0').filter(file => file !== '' && isMaintained(file))
  const sources = new Map<string, string>()
  for (const file of files) {
    const path = resolve(repoRoot, file)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() === true) sources.set(file, readlinkSync(path))
    else if (stat?.isFile() === true) {
      const source = readFileSync(path, 'utf8')
      if (!source.includes('\0')) sources.set(file, source)
    }
  }
  return sources
}

function repositoryCommits(repoRoot: string, sources: Iterable<string>): Set<string> {
  const candidates = [...new Set([...sources].flatMap(source =>
    [...source.matchAll(commitCandidate)].map(match => match[0].toLowerCase())))]
  if (candidates.length === 0) return new Set()
  const results = execFileSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    cwd: repoRoot,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    encoding: 'utf8',
    input: `${candidates.join('\n')}\n`,
    maxBuffer: gitOutputLimit,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trimEnd().split('\n')
  // Git resolves prefixes across all available objects, including unreachable ones.
  // Ambiguous prefixes do not identify one object and cannot establish a commit reference.
  return new Set(candidates.filter((candidate, index) => {
    const [object, type] = results[index]?.split(' ') ?? []
    return type === 'commit' && object?.startsWith(candidate) === true
  }))
}

/**
 * Scan tracked and nonignored new files using only the local Git object database.
 * @param repoRoot - Working tree whose files and Git objects are inspected.
 * @returns Prohibited references outside vendor and frozen Agent Notes; absent shallow-history objects cannot match.
 */
export function scanRepositoryReferences(repoRoot: string): RepositoryReference[] {
  const sources = readMaintainedFiles(repoRoot)
  const commits = repositoryCommits(repoRoot, sources.values())
  return [...sources].flatMap(([file, source]) => findRepositoryReferences(file, source, commits))
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  const references = scanRepositoryReferences(root)
  if (references.length === 0) {
    console.log('verify-repository-references: maintained files contain no repository commit identifiers or disallowed organization URLs.')
  } else {
    console.error('verify-repository-references: use release tags or maintained repository links:')
    for (const { file, line, kind } of references) console.error(`  ${file}:${String(line)} ${kind}`)
    process.exitCode = 1
  }
}
