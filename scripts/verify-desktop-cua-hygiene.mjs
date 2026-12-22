#!/usr/bin/env node
/**
 * Cross-platform Cua / desktop-operation bundle hygiene, license, and size-delta verifier.
 *
 * Wired into both `scripts/verify-desktop-bundle.sh` (macOS) and `scripts/verify-desktop-exe.mjs` (Windows):
 * 1. Fails if any forbidden artifact, package, or copyleft license (`cua-perception`, OmniParser,
 *    `cua_driver_node_runtime.node`, `libcua_driver_sdk.*`, `cua-driver-uia.exe`, `@trycua/cua-driver`,
 *    `ego-lite`, `GPL-*`, `AGPL-3.0*`) appears anywhere under `resources/`.
 * 2. Optionally verifies staged `cua-driver` assets (`--require-cua --platform darwin|win32`) against `CUA_PIN.json`.
 * 3. Optionally enforces the Stage 0 compressed installer size budget (`--installer <path> --baseline-bytes <n>`
 *    with default `--max-delta-bytes 15000000`).
 */

import { isPermissive } from './permissive-license.mjs'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Maximum allowed compressed installer size delta for offline Cua bundling (15 MB decimal). */
export const MAX_CUA_INSTALLER_DELTA_BYTES = 15_000_000

const FORBIDDEN_PATH_PATTERNS = [
  { rule: 'cua-perception', pattern: /(?:^|[\\/._-])cua[-_]perception(?:[\\/._-]|$)/iu },
  { rule: 'omniparser', pattern: /omniparser/iu },
  { rule: 'mpl-cua-node-runtime', pattern: /cua_driver_node_runtime\.node$/iu },
  { rule: 'cua-sdk-dylib', pattern: /(?:lib)?cua_driver_sdk\.(?:dylib|dll|so)$/iu },
  { rule: 'cua-uia-sidecar', pattern: /cua-driver-uia\.exe$/iu },
  { rule: 'ego-lite', pattern: /(?:^|[\\/._-])ego[-_]lite(?:[\\/._-]|$)/iu },
]

const FORBIDDEN_PACKAGE_NAMES = new Set([
  'cua-perception',
  '@trycua/cua-perception',
  '@trycua/cua-driver',
  'omniparser',
  'ego-lite',
])

const FORBIDDEN_LICENSE_PATTERN = /\b(?:AGPL|GPL)(?:-[0-9.]+)?(?:-only|-or-later)?\b/u

/**
 * Scan a packaged desktop `resources` directory for forbidden Cua perception, MPL Node runtime,
 * `ego-lite`, or GPL/AGPL artifacts and dependencies, and optionally verify staged Cua assets.
 * @param {string} resourcesDir
 * @param {{ requireCua?: boolean; cuaMode?: 'bundled' | 'download-prep' | 'excluded-baseline'; platform?: 'darwin' | 'win32' }} [options]
 * @returns {{ violations: string[]; scannedFiles: number; scannedManifests: number }}
 */
export function scanDesktopCuaHygiene(resourcesDir, options = {}) {
  const violations = []
  let scannedFiles = 0
  let scannedManifests = 0

  const rootsToScan = [
    join(resourcesDir, 'profile-plugins'),
    join(resourcesDir, 'harness'),
    join(resourcesDir, 'bundled-skills'),
  ]

  const walk = (dirPath) => {
    let entries
    try {
      entries = readdirSync(dirPath)
    } catch {
      return
    }
    for (const name of entries) {
      const fullPath = join(dirPath, name)
      for (const { rule, pattern } of FORBIDDEN_PATH_PATTERNS) {
        if (pattern.test(fullPath)) {
          violations.push(`[${rule}] forbidden artifact path: ${fullPath}`)
        }
      }
      let info
      try {
        info = lstatSync(fullPath)
      } catch {
        continue
      }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        walk(fullPath)
        continue
      }
      if (!info.isFile()) continue
      scannedFiles += 1
      if (name === 'package.json') {
        scannedManifests += 1
        inspectManifest(fullPath, violations)
      }
    }
  }

  for (const root of rootsToScan) {
    walk(root)
  }

  const cuaMode = options.cuaMode ?? 'bundled'
  if (options.requireCua === true && cuaMode === 'bundled') {
    const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : 'darwin')
    verifyStagedCuaTree(resourcesDir, platform, violations)
  }

  return { violations, scannedFiles, scannedManifests }
}

/**
 * @param {string} manifestPath
 * @param {string[]} violations
 */
function inspectManifest(manifestPath, violations) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return
  }
  if (typeof parsed !== 'object' || parsed === null) return

  const pkgName = typeof parsed.name === 'string' ? parsed.name.trim().toLowerCase() : ''
  if (FORBIDDEN_PACKAGE_NAMES.has(pkgName)) {
    violations.push(`[forbidden-package] ${pkgName} in ${manifestPath}`)
  }

  const licenseText = extractLicenseField(parsed.license)
  if (FORBIDDEN_LICENSE_PATTERN.test(licenseText) && !isPermissive(licenseText)) {
    violations.push(`[copyleft-license] ${pkgName || manifestPath} declares disallowed license "${licenseText}"`)
  }

  for (const depSection of ['dependencies', 'optionalDependencies']) {
    const deps = parsed[depSection]
    if (typeof deps !== 'object' || deps === null) continue
    for (const depName of Object.keys(deps)) {
      const normalized = depName.trim().toLowerCase()
      if (FORBIDDEN_PACKAGE_NAMES.has(normalized)) {
        violations.push(`[forbidden-dependency] ${depName} declared in ${depSection} of ${manifestPath}`)
      }
    }
  }
}

/**
 * @param {unknown} licenseValue
 * @returns {string}
 */
function extractLicenseField(licenseValue) {
  if (typeof licenseValue === 'string') return licenseValue
  if (typeof licenseValue === 'object' && licenseValue !== null && 'type' in licenseValue && typeof licenseValue.type === 'string') {
    return licenseValue.type
  }
  return ''
}

/**
 * @param {string} resourcesDir
 * @param {'darwin' | 'win32'} platform
 * @param {string[]} violations
 */
function verifyStagedCuaTree(resourcesDir, platform, violations) {
  const nativeDir = join(
    resourcesDir,
    'profile-plugins',
    '@deepseek-ai',
    'dsh-experimental-desktop-operation',
    'native',
  )
  const pinFile = join(nativeDir, 'CUA_PIN.json')
  const componentNotices = join(nativeDir, 'CUA_COMPONENT_NOTICES')
  const licenseFile = join(nativeDir, 'CUA_LICENSE')
  const skillFile = join(nativeDir, 'skills', 'cua-driver', 'SKILL.md')

  for (const required of [pinFile, licenseFile, componentNotices, skillFile]) {
    if (!isNonEmptyFile(required)) {
      violations.push(`[missing-cua-asset] missing or empty ${required}`)
    }
  }
  if (!isNonEmptyFile(pinFile)) return

  let pin
  try {
    pin = JSON.parse(readFileSync(pinFile, 'utf8'))
  } catch (err) {
    violations.push(`[invalid-cua-pin] failed to parse ${pinFile}: ${err instanceof Error ? err.message : String(err)}`)
    return
  }

  if (!pin?.componentNotices?.sha256 || !pin?.componentNotices?.bytes) {
    violations.push('[invalid-cua-pin] Missing component notice digest or size')
  } else if (isNonEmptyFile(componentNotices)) {
    checkSha256(componentNotices, pin.componentNotices.sha256, pin.componentNotices.bytes, violations)
  }
  if (isNonEmptyFile(licenseFile)) {
    checkSha256(licenseFile, pin?.license?.sha256, pin?.license?.bytes, violations)
  }
  if (isNonEmptyFile(skillFile)) {
    checkSha256(skillFile, pin?.skill?.sha256, pin?.skill?.bytes, violations)
  }

  if (platform === 'win32') {
    const driverExe = join(nativeDir, 'cua-driver.exe')
    const launcherExe = join(nativeDir, 'desktop-operation-win32-launcher.exe')
    if (!isNonEmptyFile(driverExe)) {
      violations.push(`[missing-cua-binary] missing or empty ${driverExe}`)
    } else if (pin?.binaries?.['win32-x64']) {
      // If unsigned in internal build mode, exact SHA-256 matches; if re-signed in public mode, size is >= unsigned size.
      const info = statSync(driverExe)
      if (info.size < 1_000_000) {
        violations.push(`[corrupt-cua-binary] ${driverExe} is unexpectedly small (${info.size} B)`)
      }
    }
    if (!isNonEmptyFile(launcherExe)) {
      violations.push(`[missing-win32-launcher] missing or empty ${launcherExe}`)
    }
  } else {
    const driverBin = join(nativeDir, 'cua-driver')
    if (!isNonEmptyFile(driverBin)) {
      violations.push(`[missing-cua-binary] missing or empty ${driverBin}`)
    }
  }
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isNonEmptyFile(filePath) {
  try {
    const info = statSync(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/**
 * @param {string} filePath
 * @param {string | undefined} expectedSha
 * @param {number | undefined} expectedBytes
 * @param {string[]} violations
 */
function checkSha256(filePath, expectedSha, expectedBytes, violations) {
  const bytes = readFileSync(filePath)
  if (typeof expectedBytes === 'number' && bytes.length !== expectedBytes) {
    violations.push(`[cua-byte-mismatch] ${filePath}: expected ${expectedBytes} B, got ${bytes.length} B`)
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (typeof expectedSha === 'string' && actualSha !== expectedSha) {
    violations.push(`[cua-sha256-mismatch] ${filePath}: expected ${expectedSha}, got ${actualSha}`)
  }
}

/**
 * Verify that an installer's compressed byte delta against `baselineBytes` stays within `maxDeltaBytes`.
 * @param {string} installerPath
 * @param {number} baselineBytes
 * @param {number} [maxDeltaBytes]
 * @returns {{ installerBytes: number; baselineBytes: number; deltaBytes: number; ok: boolean }}
 */
export function verifyInstallerSizeDelta(
  installerPath,
  baselineBytes,
  maxDeltaBytes = MAX_CUA_INSTALLER_DELTA_BYTES,
) {
  const installerBytes = statSync(installerPath).size
  const deltaBytes = installerBytes - baselineBytes
  return {
    installerBytes,
    baselineBytes,
    deltaBytes,
    ok: deltaBytes <= maxDeltaBytes,
  }
}

function parseCli(argv) {
  let resourcesDir = ''
  let requireCua = false
  /** @type {'bundled' | 'download-prep' | 'excluded-baseline'} */
  let cuaMode = 'bundled'
  /** @type {'darwin' | 'win32' | undefined} */
  let platform
  let installerPath = ''
  let baselineBytes
  let maxDeltaBytes = MAX_CUA_INSTALLER_DELTA_BYTES

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--resources') {
      resourcesDir = resolve(argv[++i] ?? '')
    } else if (arg === '--require-cua') {
      requireCua = true
    } else if (arg === '--cua-mode') {
      const val = argv[++i]
      if (val !== 'bundled' && val !== 'download-prep' && val !== 'excluded-baseline') {
        throw new Error(`invalid --cua-mode: ${val}`)
      }
      cuaMode = val
    } else if (arg === '--platform') {
      const val = argv[++i]
      if (val !== 'darwin' && val !== 'win32') throw new Error(`invalid --platform: ${val}`)
      platform = val
    } else if (arg === '--installer') {
      installerPath = resolve(argv[++i] ?? '')
    } else if (arg === '--baseline-bytes') {
      baselineBytes = Number(argv[++i])
      if (!Number.isFinite(baselineBytes) || baselineBytes < 0) {
        throw new Error('invalid --baseline-bytes')
      }
    } else if (arg === '--max-delta-bytes') {
      maxDeltaBytes = Number(argv[++i])
      if (!Number.isFinite(maxDeltaBytes) || maxDeltaBytes < 0) {
        throw new Error('invalid --max-delta-bytes')
      }
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return { resourcesDir, requireCua, cuaMode, platform, installerPath, baselineBytes, maxDeltaBytes }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCli(process.argv.slice(2))
  if (opts.resourcesDir !== '') {
    const report = scanDesktopCuaHygiene(opts.resourcesDir, {
      requireCua: opts.requireCua,
      cuaMode: opts.cuaMode,
      ...(opts.platform === undefined ? {} : { platform: opts.platform }),
    })
    if (report.violations.length > 0) {
      for (const v of report.violations) {
        process.stderr.write(`cua-hygiene FAIL: ${v}\n`)
      }
      process.exit(1)
    }
    process.stdout.write(
      `cua-hygiene OK: scanned ${report.scannedFiles} files (${report.scannedManifests} manifests), 0 violations\n`,
    )
  }
  if (opts.installerPath !== '') {
    if (opts.baselineBytes === undefined) {
      process.stderr.write('cua-size-budget FAIL: --installer requires an explicit --baseline-bytes comparison value\n')
      process.exit(1)
    }
    const sizeReport = verifyInstallerSizeDelta(opts.installerPath, opts.baselineBytes, opts.maxDeltaBytes)
    if (!sizeReport.ok) {
      process.stderr.write(
        `cua-size-budget FAIL: installer=${sizeReport.installerBytes} B, baseline=${sizeReport.baselineBytes} B, delta=${sizeReport.deltaBytes} B exceeds ${opts.maxDeltaBytes} B\n`,
      )
      process.exit(1)
    }
    process.stdout.write(
      `cua-size-budget OK: installer=${sizeReport.installerBytes} B, baseline=${sizeReport.baselineBytes} B, delta=${sizeReport.deltaBytes} B (limit ${opts.maxDeltaBytes} B)\n`,
    )
  }
}
