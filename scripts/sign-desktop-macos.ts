/** Sign every embedded Mach-O file before sealing the enclosing application. */
import { createHash } from 'node:crypto'
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * Find native code by file header, including extensionless helpers and universal binaries.
 * @param root - physical application contents directory.
 * @returns native regular files, without following framework aliases.
 */
export function machOFiles(root: string): string[] {
  const files: string[] = []
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) visit(path)
      else if (stat.isFile()) {
        const fd = openSync(path, 'r')
        const header = Buffer.alloc(8)
        let size: number
        try { size = readSync(fd, header, 0, 8, 0) } finally { closeSync(fd) }
        if (size < 4) continue
        const magic = header.readUInt32BE(0)
        const thin = [0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe].includes(magic)
        const universal = [0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(magic)
        const count = size === 8 ? ([0xbebafeca, 0xbfbafeca].includes(magic) ? header.readUInt32LE(4) : header.readUInt32BE(4)) : 0
        if (thin || (universal && count > 0 && count <= 32)) files.push(path)
      }
    }
  }
  visit(root)
  return files
}

/**
 * Find nested code bundles in signing order without following aliases.
 * @param root - physical contents directory.
 * @returns inner bundles before their containers.
 */
export function nestedCodeBundles(root: string): string[] {
  const bundles: string[] = []
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      if (!lstatSync(path).isDirectory()) continue
      visit(path)
      if (/\.(app|framework|xpc|appex)$/.test(name)) bundles.push(path)
    }
  }
  visit(root)
  return bundles
}

/**
 * Prepare all embedded native code for readiness without importing signing credentials.
 * The downloaded Node executable retains its verified signature until public signing.
 * @param app - assembled application directory.
 */
export function prepareDesktopMachO(app: string): void {
  const node = join(app, 'Contents/Resources/resources/node')
  const verifiedNode = spawnSync('/usr/bin/codesign', ['--verify', '--strict', node], { encoding: 'utf8' })
  if (verifiedNode.status !== 0) throw new Error(`Cannot verify downloaded Node: ${verifiedNode.stderr}`)
  const contents = join(app, 'Contents')
  for (const path of [...machOFiles(contents), ...nestedCodeBundles(contents)]) {
    if (path === node) continue
    const signed = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', path], { encoding: 'utf8' })
    if (signed.status !== 0) throw new Error(`Cannot prepare native code: ${path}: ${signed.stderr}`)
    const verified = spawnSync('/usr/bin/codesign', ['--verify', '--strict', path], { encoding: 'utf8' })
    if (verified.status !== 0) throw new Error(`Cannot verify prepared native code: ${path}: ${verified.stderr}`)
  }
}

/**
 * Sign native leaves with hardened runtime and verify the expected Developer ID team.
 * @param app - assembled application directory.
 * @param identity - explicitly selected Developer ID identity.
 * @param team - expected Developer ID team.
 * @param entitlements - entitlements for the embedded Node runtime.
 */
export function signDesktopMachO(app: string, identity: string, team: string, entitlements: string): void {
  if (!identity || !team) throw new Error('Developer ID identity and team are required')
  const node = join(app, 'Contents/Resources/resources/node')
  const contents = join(app, 'Contents')
  for (const path of [...machOFiles(contents), ...nestedCodeBundles(contents)]) {
    const args = ['--force', '--sign', identity, '--options', 'runtime', '--timestamp']
    if (path === node) args.push('--entitlements', entitlements)
    const signed = spawnSync('/usr/bin/codesign', [...args, path], { encoding: 'utf8' })
    if (signed.status !== 0) throw new Error(`Signing native code failed: ${path}: ${signed.stderr}`)
    const verified = spawnSync('/usr/bin/codesign', ['--verify', '--strict', path], { encoding: 'utf8' })
    const detail = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', path], { encoding: 'utf8' })
    if (verified.status !== 0 || detail.status !== 0 || !detail.stderr.split('\n').includes(`TeamIdentifier=${team}`)
      || !/flags=.*runtime/.test(detail.stderr) || !/^Timestamp=/m.test(detail.stderr)) {
      throw new Error(`Native code lacks the required Developer ID, runtime or timestamp: ${path}`)
    }
  }
}
/** Post-seal verification result for the bundled Octopus desktop assistance helper. */
export interface AssistSealVerification {
  readonly helperPath: string
  readonly helperIdentifier: string
  readonly helperCdHash: string
  readonly diagnosticPath: string
  readonly nodeVerified: boolean
}

/**
 * Verify static post-seal signatures, embedded `Info.plist`, TeamIdentifier, hardened runtime,
 * timestamp, single-helper count across the entire `.app` tree, and sealed manifest SHA-256
 * hashes WITHOUT executing any bundled binary (safe while a signing keychain is live).
 * @param app - sealed `.app` bundle path.
 * @param mode - `'internal'` (ad-hoc) or `'public'` (Developer ID).
 * @param team - expected Developer ID TeamIdentifier when `mode === 'public'`.
 * @param options - set `allowBundledExecution: true` only outside live signing keychain phases.
 * @returns verified helper identity facts.
 */
export function verifyAssistHelperAfterSeal(
  app: string,
  mode: 'internal' | 'public',
  team?: string,
  options?: { readonly allowBundledExecution?: boolean },
): AssistSealVerification {
  const allowExecution = options?.allowBundledExecution ?? (mode === 'internal')
  const helpersDir = join(app, 'Contents/Helpers')
  const helperEntries = readdirSync(helpersDir).sort()
  if (helperEntries.length !== 2
    || helperEntries[0] !== 'octopus-assist-diagnostic-fixture'
    || helperEntries[1] !== 'octopus-assist-helper') {
    throw new Error(`Contents/Helpers must contain exactly octopus-assist-helper and octopus-assist-diagnostic-fixture (got [${helperEntries.join(', ')}])`)
  }

  /* Reject duplicate copies of assist helper or diagnostic fixture anywhere inside the entire .app tree! */
  const foundHelpers: string[] = []
  const scanForDuplicates = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const st = lstatSync(full)
      if (st.isDirectory()) {
        scanForDuplicates(full)
      } else if (name === 'octopus-assist-helper' || name === 'octopus-assist-diagnostic-fixture') {
        foundHelpers.push(full)
      }
    }
  }
  scanForDuplicates(app)
  if (foundHelpers.length !== 2) {
    throw new Error(`Duplicate assist helper/diagnostic binary found inside .app tree: [${foundHelpers.join(', ')}]`)
  }

  const helperPath = join(helpersDir, 'octopus-assist-helper')
  const diagnosticPath = join(helpersDir, 'octopus-assist-diagnostic-fixture')
  const nodePath = join(app, 'Contents/Resources/resources/node')
  const manifestPath = join(app, 'Contents/Resources/resources/assist/manifest.json')

  for (const bin of [helperPath, diagnosticPath, nodePath]) {
    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--strict', bin], { encoding: 'utf8' })
    if (verify.status !== 0) {
      throw new Error(`Post-seal codesign --verify --strict failed for ${bin}: ${verify.stderr}`)
    }
  }

  const checkSignedIdentity = (binPath: string, expectedId: string): string => {
    const display = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', binPath], { encoding: 'utf8' })
    if (display.status !== 0) {
      throw new Error(`Post-seal codesign --display failed for ${binPath}: ${display.stderr}`)
    }
    const detail = display.stderr
    if (!new RegExp(`^Identifier=${expectedId.replace(/\./g, '\\.')}$`, 'm').test(detail)) {
      throw new Error(`${binPath} lost Identifier=${expectedId} after outer seal:\n${detail}`)
    }
    if (!/^Info\.plist entries=/m.test(detail)) {
      throw new Error(`${binPath} lost embedded __TEXT,__info_plist after outer seal:\n${detail}`)
    }
    const cdhashMatch = /^CDHash=([0-9a-f]+)/m.exec(detail)
    const cdHash = cdhashMatch?.[1] ?? ''
    if (cdHash.length < 40) {
      throw new Error(`${binPath} missing CDHash after outer seal:\n${detail}`)
    }
    const req = spawnSync('/usr/bin/codesign', ['--display', '-r-', binPath], { encoding: 'utf8' })
    if (req.status !== 0 || !`${req.stdout}\n${req.stderr}`.includes('designated =>')) {
      throw new Error(`${binPath} missing designated requirement after outer seal: ${req.stderr}`)
    }
    if (mode === 'public') {
      if (!team || !detail.split('\n').includes(`TeamIdentifier=${team}`)
        || !/flags=.*runtime/.test(detail) || !/^Timestamp=/m.test(detail)) {
        throw new Error(`${binPath} lacks Developer ID TeamIdentifier, hardened runtime, or timestamp after outer seal:\n${detail}`)
      }
    }
    return cdHash
  }

  const helperCdHash = checkSignedIdentity(helperPath, 'com.octopus.dsh.assist-helper')
  checkSignedIdentity(diagnosticPath, 'com.octopus.dsh.assist-diagnostic-fixture')

  /* Static check of bundled Node codesign identity (zero execution of bundled code!). */
  const nodeDisplay = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', nodePath], { encoding: 'utf8' })
  if (nodeDisplay.status !== 0) {
    throw new Error(`Post-seal codesign --display failed for ${nodePath}: ${nodeDisplay.stderr}`)
  }
  if (/^Identifier=com\.octopus\.dsh\.assist-/m.test(nodeDisplay.stderr)) {
    throw new Error(`Bundled node at ${nodePath} was replaced with an assist helper/diagnostic binary`)
  }
  if (mode === 'public') {
    if (!team || !nodeDisplay.stderr.split('\n').includes(`TeamIdentifier=${team}`)
      || !/flags=.*runtime/.test(nodeDisplay.stderr) || !/^Timestamp=/m.test(nodeDisplay.stderr)) {
      throw new Error(`Bundled node at ${nodePath} lacks Developer ID TeamIdentifier, hardened runtime, or timestamp:\n${nodeDisplay.stderr}`)
    }
  }

  /* Static manifest SHA-256 verification of sealed locales and harness-lib JS entries (zero bundled code execution!). */
  const manifestDir = dirname(manifestPath)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    files?: Record<string, string> | null
  }
  const filesMap = manifest.files
  if (filesMap === undefined || filesMap === null || typeof filesMap !== 'object') {
    throw new Error(`Invalid assist manifest at ${manifestPath}: missing files map`)
  }
  const requiredEntries = [
    'locales/en.json',
    'locales/zh.json',
    '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js',
    '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js',
  ]
  for (const rel of requiredEntries) {
    const expectedSha = filesMap[rel]
    if (typeof expectedSha !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new Error(`Assist manifest missing valid SHA-256 entry for ${rel}`)
    }
    const targetPath = resolve(manifestDir, rel)
    const actualSha = createHash('sha256').update(readFileSync(targetPath)).digest('hex')
    if (actualSha !== expectedSha) {
      throw new Error(`Assist manifest SHA-256 mismatch for ${rel}: expected ${expectedSha}, got ${actualSha}`)
    }
  }

  if (allowExecution) {
    /* Verify bundled Node is genuinely Node (only outside live signing keychain phases!). */
    const nodeVer = spawnSync(nodePath, ['-v'], { encoding: 'utf8', env: {} })
    if (nodeVer.status !== 0 || !/^v\d+\.\d+\.\d+/.test(nodeVer.stdout.trim())) {
      throw new Error(`Bundled node at ${nodePath} failed identity version check: status=${String(nodeVer.status)} out=${nodeVer.stdout}`)
    }

    /* Verify helper is a production build (allowTestHarness === false) and complete sealed manifest matches! */
    const sealArgs = [
      '--verify-seal',
      '--signing-mode', mode === 'public' ? 'public-developer-id' : 'internal-adhoc',
      '--require-js-closure',
      '--manifest', manifestPath,
      ...(mode === 'public' && team ? ['--team-id', team] : []),
    ]
    const sealRes = spawnSync(helperPath, sealArgs, { encoding: 'utf8', env: {} })
    if (sealRes.status !== 0) {
      throw new Error(`Post-seal helper --verify-seal --require-js-closure failed: ${sealRes.stdout}\n${sealRes.stderr}`)
    }
    const sealParsed = JSON.parse(sealRes.stdout) as { ok?: boolean; allowTestHarness?: boolean; manifestOk?: boolean }
    if (sealParsed.ok !== true || sealParsed.manifestOk !== true || sealParsed.allowTestHarness !== false) {
      throw new Error(`Post-seal helper rejected (must be production build with complete manifest): ${sealRes.stdout}`)
    }
  }

  return {
    helperPath,
    helperIdentifier: 'com.octopus.dsh.assist-helper',
    helperCdHash,
    diagnosticPath,
    nodeVerified: true,
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [app, identity, team, entitlements] = process.argv.slice(2)
  if (app === '--prepare' && identity) prepareDesktopMachO(identity)
  else if (app === '--verify-assist-static' && identity && (team === 'internal' || team === 'public')) {
    const res = verifyAssistHelperAfterSeal(identity, team, entitlements, { allowBundledExecution: false })
    process.stdout.write(`verify-assist-seal-static OK: ${JSON.stringify(res)}\n`)
  } else if (app === '--verify-assist' && identity && (team === 'internal' || team === 'public')) {
    const res = verifyAssistHelperAfterSeal(identity, team, entitlements, { allowBundledExecution: true })
    process.stdout.write(`verify-assist-seal OK: ${JSON.stringify(res)}\n`)
  } else {
    if (!app || !identity || !team || !entitlements) throw new Error('Expected app, identity, team and Node entitlements')
    signDesktopMachO(app, identity, team, entitlements)
  }
}
