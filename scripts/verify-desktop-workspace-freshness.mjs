#!/usr/bin/env node
/**
 * Fail pre-seed when desktop workspace packages have missing or stale built
 * outputs relative to their source files or Client type-emit intermediates.
 *
 * Accounts for multi-face builds (`build:lib:host` followed by `build:lib:client`,
 * where `tsconfig.client.json` may re-emit shared `lib/types/*.js` after Host
 * `tsdown` has finished) and cold CI builds where `git checkout` and
 * `pnpm run build` can land within the same timestamp tick.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEFAULT_PIN_PATH = 'scripts/desktop-profile-plugins.json'

/** Workspace packages embedded into the desktop harness outside profile-plugins pins. */
export const DEFAULT_EXTRA_DESKTOP_PACKAGES = Object.freeze([
  'packages/experimental/agent-team',
  'packages/experimental/assistant-registry',
  'packages/experimental/project-workspace',
  'packages/experimental/tool-agent-team',
  'apps/cli',
])

/**
 * Recursively collect all regular files under a directory.
 * @param {string} dir - Directory to traverse.
 * @param {(filePath: string) => boolean} [predicate] - Optional file filter.
 * @returns {string[]} Sorted absolute file paths.
 */
function walkFiles(dir, predicate = () => true) {
  if (!existsSync(dir)) return []
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate))
    } else if (entry.isFile() && predicate(full)) {
      results.push(full)
    }
  }
  return results.sort()
}

/**
 * Find the most recently modified file among existing candidate paths.
 * @param {readonly string[]} files - Candidate file paths.
 * @returns {{ mtimeMs: number; file: string | null }} Latest modification timestamp and path.
 */
function newestInput(files) {
  let latestMs = -1
  let latestFile = null
  for (const file of files) {
    if (!existsSync(file)) continue
    const mtimeMs = statSync(file).mtimeMs
    if (mtimeMs > latestMs) {
      latestMs = mtimeMs
      latestFile = file
    }
  }
  return { mtimeMs: latestMs, file: latestFile }
}

/**
 * Normalize a package-relative output path into POSIX form without leading `./`.
 * @param {string} rawPath - Declared manifest path.
 * @returns {string} Normalized relative path.
 */
function normalizeRel(rawPath) {
  return rawPath.replace(/^\.\//u, '').replaceAll('\\', '/')
}

/**
 * Discover concrete runtime JS outputs declared by a workspace package manifest.
 * @param {Record<string, any>} manifest - Parsed `package.json`.
 * @returns {{ hostOutputs: string[]; clientOutputs: string[] }} Multi-face runtime outputs.
 */
export function collectDeclaredOutputs(manifest) {
  const hostOutputs = new Set()
  const clientOutputs = new Set()

  const record = (rawPath, isClientBundle) => {
    if (typeof rawPath !== 'string' || rawPath.includes('*')) return
    const normalized = normalizeRel(rawPath)
    if (!normalized.startsWith('lib/') || !normalized.endsWith('.js')) return
    if (isClientBundle && !normalized.startsWith('lib/types/')) {
      clientOutputs.add(normalized)
    } else {
      hostOutputs.add(normalized)
    }
  }

  record(manifest.main, false)
  if (typeof manifest.dsh?.companions?.desktop === 'string') {
    record(manifest.dsh.companions.desktop, false)
  }

  if (manifest.exports && typeof manifest.exports === 'object') {
    for (const [key, entry] of Object.entries(manifest.exports)) {
      if (key.includes('*')) continue
      const target = typeof entry === 'string'
        ? entry
        : (entry && typeof entry === 'object' ? entry.default : undefined)
      record(target, key === './client')
    }
  }

  return {
    hostOutputs: [...hostOutputs].sort(),
    clientOutputs: [...clientOutputs].sort(),
  }
}

/**
 * Resolve the list of desktop workspace packages to check for freshness.
 * @param {string} repoRoot - Repository root directory.
 * @param {string} [pinRelPath] - Pin manifest path relative to `repoRoot`.
 * @returns {string[]} Deduplicated package directories relative to `repoRoot`.
 */
export function resolveDesktopWorkspacePackages(repoRoot = REPO_ROOT, pinRelPath = DEFAULT_PIN_PATH) {
  const pinFile = resolve(repoRoot, pinRelPath)
  const parsed = JSON.parse(readFileSync(pinFile, 'utf8'))
  const dirs = new Set()
  for (const plugin of parsed.plugins ?? []) {
    if (plugin?.source === 'workspace' && typeof plugin.path === 'string' && plugin.path !== '') {
      dirs.add(plugin.path)
    }
  }
  for (const extra of DEFAULT_EXTRA_DESKTOP_PACKAGES) {
    if (existsSync(join(repoRoot, extra, 'package.json'))) {
      dirs.add(extra)
    }
  }
  return [...dirs]
}

/**
 * Check that every declared Host and Client runtime output for the selected
 * workspace packages exists and is not older than its inputs.
 * @param {{ repoRoot?: string; packages?: readonly string[] }} [options] - Verification scope.
 * @returns {{ ok: boolean; checkedPackages: number; checkedOutputs: number; failures: string[] }} Structured check result.
 */
export function checkWorkspaceFreshness(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT)
  const packageDirs = options.packages ?? resolveDesktopWorkspacePackages(repoRoot)
  const failures = []
  let checkedOutputs = 0

  for (const relPkgDir of packageDirs) {
    const pkgDir = resolve(repoRoot, relPkgDir)
    const manifestPath = join(pkgDir, 'package.json')
    if (!existsSync(manifestPath)) {
      failures.push(`${relPkgDir}: missing package.json`)
      continue
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const { hostOutputs, clientOutputs } = collectDeclaredOutputs(manifest)
    if (hostOutputs.length === 0 && clientOutputs.length === 0) continue

    const srcDir = join(pkgDir, 'src')
    const clientSrcDir = join(srcDir, 'client')
    const clientSrcPrefix = `${clientSrcDir}${sep}`
    const allSrcFiles = walkFiles(srcDir)
    const localeFiles = walkFiles(join(pkgDir, 'locale'))
    const configFiles = [manifestPath, join(pkgDir, 'tsdown.config.ts')]

    const hostInputs = [
      ...allSrcFiles.filter(file => !file.startsWith(clientSrcPrefix)),
      ...localeFiles,
      ...configFiles,
    ]
    const clientInputs = [
      ...allSrcFiles,
      ...localeFiles,
      ...configFiles,
    ]
    // Detect `tsc -b tsconfig.client.json` updating `lib/types/client/**` without re-running Client `tsdown`.
    // Shared non-client `lib/types/*.js` are intentionally excluded from Host checks because
    // `build:lib:client` can legitimately re-emit shared type files after `build:lib:host` finishes.
    const clientTypeIntermediates = walkFiles(join(pkgDir, 'lib', 'types', 'client'), file => file.endsWith('.js'))

    const newestHostInput = newestInput(hostInputs)
    const newestClientInput = newestInput(clientInputs)
    const newestClientType = newestInput(clientTypeIntermediates)

    const verifyOutput = (outRel, face, inputsToCompare) => {
      checkedOutputs += 1
      const outPath = join(pkgDir, outRel)
      if (!existsSync(outPath)) {
        failures.push(`${relPkgDir}: missing built ${face} output ${outRel} — run pnpm run build before packaging`)
        return
      }
      const outMtimeMs = statSync(outPath).mtimeMs
      for (const { label, latest } of inputsToCompare) {
        if (latest.file !== null && latest.mtimeMs > outMtimeMs) {
          const relInput = relative(repoRoot, latest.file).replaceAll('\\', '/')
          const lagMs = Math.ceil(latest.mtimeMs - outMtimeMs)
          failures.push(
            `${relPkgDir}: stale ${face} output ${outRel} is older than ${label} ${relInput} by ${lagMs}ms — run pnpm run build before packaging`,
          )
          return
        }
      }
    }

    for (const outRel of hostOutputs) {
      if (outRel.startsWith('lib/types/')) {
        // Incremental `tsc -b` skips rewriting unchanged `lib/types/<rel>.js` modules
        // when sibling files change; compare each 1-to-1 type emit against its own source.
        const stem = outRel.slice('lib/types/'.length, -'.js'.length)
        const matchingSource = [
          join(srcDir, `${stem}.ts`),
          join(srcDir, `${stem}.tsx`),
          join(srcDir, `${stem}.mts`),
        ].filter(file => existsSync(file))
        const typeInputs = matchingSource.length > 0 ? matchingSource : hostInputs
        verifyOutput(outRel, 'Host type emit', [{ label: 'source', latest: newestInput(typeInputs) }])
      } else {
        verifyOutput(outRel, 'Host', [{ label: 'source', latest: newestHostInput }])
      }
    }
    for (const outRel of clientOutputs) {
      verifyOutput(outRel, 'Client', [
        { label: 'source', latest: newestClientInput },
        { label: 'Client type emit', latest: newestClientType },
      ])
    }
  }

  return {
    ok: failures.length === 0,
    checkedPackages: packageDirs.length,
    checkedOutputs,
    failures,
  }
}

/**
 * CLI entrypoint for `scripts/build-dmg.sh` pre-seed freshness gating.
 * @param {string[]} argv - Command-line arguments.
 * @returns {number} Process exit code (`0` fresh, `1` stale or missing).
 */
function main(argv) {
  let repoRoot = REPO_ROOT
  const explicitPackages = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--root') {
      repoRoot = resolve(argv[++i] ?? '')
    } else if (arg === '--package') {
      explicitPackages.push(argv[++i] ?? '')
    } else {
      console.error(`verify-desktop-workspace-freshness: unknown argument ${arg}`)
      return 1
    }
  }
  const result = checkWorkspaceFreshness({
    repoRoot,
    ...(explicitPackages.length > 0 ? { packages: explicitPackages } : {}),
  })
  if (!result.ok) {
    console.error(`verify-desktop-workspace-freshness: ${result.failures.length} stale or missing output(s):`)
    for (const failure of result.failures) {
      console.error(`  - ${failure}`)
    }
    return 1
  }
  console.log(
    `verify-desktop-workspace-freshness: ${result.checkedPackages} package(s), ${result.checkedOutputs} built output(s) are fresh`,
  )
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
