/** Regression tests for sealed private desktop-assistance ESM resolution and manifest alignment. */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DESKTOP_OPERATION_PACKAGE,
  REQUIRED_ASSIST_MANIFEST_KEYS,
  REQUIRED_CLI_PRODUCTION_DEPS,
  REQUIRED_SQLITE_PACKAGE,
  verifyAssistInstalledResolution,
  verifyAssistManifestDeclarations,
  verifyAssistManifestDigests,
  verifyRepoSourceManifestDeclarations,
  verifySingleBundledHelper,
} from './verify-assist-installed-resolution.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const COLLECTOR_PATH = join(REPO_ROOT, 'scripts/collect-runtime-deps.mjs')

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

interface SyntheticBundleOptions {
  readonly workerExtraImport?: string
  readonly omitWorkerDepFromCliProd?: boolean
}

function createSyntheticAssistApp(root: string, options: SyntheticBundleOptions = {}): string {
  const appDir = join(root, 'octopus_DSH.app')
  const helpersDir = join(appDir, 'Contents/Helpers')
  const resourcesDir = join(appDir, 'Contents/Resources/resources')
  const assistDir = join(resourcesDir, 'assist')
  const harnessDir = join(resourcesDir, 'harness')
  const nodeModulesDir = join(harnessDir, 'node_modules')
  mkdirSync(helpersDir, { recursive: true })
  mkdirSync(join(assistDir, 'locales'), { recursive: true })
  mkdirSync(nodeModulesDir, { recursive: true })

  const helperBin = join(helpersDir, 'octopus-assist-helper')
  const diagBin = join(helpersDir, 'octopus-assist-diagnostic-fixture')
  writeFileSync(helperBin, '#!/bin/sh\nexit 0\n# unique-helper-fixture-bytes\n', 'utf8')
  writeFileSync(diagBin, '#!/bin/sh\nexit 0\n# unique-diagnostic-fixture-bytes\n', 'utf8')
  chmodSync(helperBin, 0o755)
  chmodSync(diagBin, 0o755)

  // Workspace packages inside sealed harness/node_modules.
  const cordisDir = join(nodeModulesDir, '@deepseek-ai/cordis')
  writeJson(join(cordisDir, 'package.json'), {
    name: '@deepseek-ai/cordis',
    version: '1.0.0',
    type: 'module',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(cordisDir, 'lib'), { recursive: true })
  writeFileSync(join(cordisDir, 'lib/index.js'), 'export class Context {}\n', 'utf8')

  const sqliteDir = join(nodeModulesDir, REQUIRED_SQLITE_PACKAGE)
  writeJson(join(sqliteDir, 'package.json'), {
    name: REQUIRED_SQLITE_PACKAGE,
    version: '1.0.0',
    type: 'module',
    main: 'lib/index.js',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(sqliteDir, 'lib'), { recursive: true })
  writeFileSync(join(sqliteDir, 'lib/index.js'), 'export const sqliteMarker = "sealed-sqlite"\n', 'utf8')

  const attachmentDir = join(nodeModulesDir, '@deepseek-ai/dsh-attachment')
  writeJson(join(attachmentDir, 'package.json'), {
    name: '@deepseek-ai/dsh-attachment',
    version: '1.0.0',
    type: 'module',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(attachmentDir, 'lib'), { recursive: true })
  writeFileSync(join(attachmentDir, 'lib/index.js'), 'export const attachmentMarker = "sealed-attachment"\n', 'utf8')

  const attachmentLocalDir = join(nodeModulesDir, '@deepseek-ai/dsh-attachment-local')
  writeJson(join(attachmentLocalDir, 'package.json'), {
    name: '@deepseek-ai/dsh-attachment-local',
    version: '1.0.0',
    type: 'module',
    dependencies: { 'closed-exports-helper': '1.0.0' },
    peerDependencies: { '@deepseek-ai/dsh-attachment': 'workspace:*' },
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(attachmentLocalDir, 'lib'), { recursive: true })
  writeFileSync(join(attachmentLocalDir, 'lib/index.js'), 'export const attachmentLocalMarker = "sealed-attachment-local"\n', 'utf8')

  // Store-only third-party package that hides ./package.json and has no root export.
  const closedExportsDir = join(nodeModulesDir, 'closed-exports-helper')
  writeJson(join(closedExportsDir, 'package.json'), {
    name: 'closed-exports-helper',
    version: '1.0.0',
    type: 'module',
    exports: { './entry': './index.js' },
  })
  writeFileSync(join(closedExportsDir, 'index.js'), 'export const closed = true\n', 'utf8')

  // Native addon package exporting only ./flock (matches @deepseek-ai/node-addon-system).
  const addonDir = join(nodeModulesDir, '@deepseek-ai/node-addon-system')
  writeJson(join(addonDir, 'package.json'), {
    name: '@deepseek-ai/node-addon-system',
    version: '1.0.0',
    type: 'module',
    exports: { './flock': './lib/flock.js', './package.json': './package.json' },
  })
  mkdirSync(join(addonDir, 'lib'), { recursive: true })
  writeFileSync(join(addonDir, 'lib/flock.js'), 'export function flock() { return 0 }\n', 'utf8')

  // Transitive IM graph reached only through session-decisions (must be excluded by fresh collection).
  const imDingtalkDir = join(nodeModulesDir, '@deepseek-ai/dsh-experimental-im-dingtalk')
  writeJson(join(imDingtalkDir, 'package.json'), {
    name: '@deepseek-ai/dsh-experimental-im-dingtalk',
    version: '1.0.0',
    type: 'module',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(imDingtalkDir, 'lib'), { recursive: true })
  writeFileSync(join(imDingtalkDir, 'lib/index.js'), 'export const imDingtalk = true\n', 'utf8')

  const imFeishuDir = join(nodeModulesDir, '@deepseek-ai/dsh-experimental-im-feishu')
  writeJson(join(imFeishuDir, 'package.json'), {
    name: '@deepseek-ai/dsh-experimental-im-feishu',
    version: '1.0.0',
    type: 'module',
    dependencies: { '@deepseek-ai/dsh-experimental-im-dingtalk': 'workspace:*' },
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(imFeishuDir, 'lib'), { recursive: true })
  writeFileSync(join(imFeishuDir, 'lib/index.js'), 'export const imFeishu = true\n', 'utf8')

  const decisionsDir = join(nodeModulesDir, '@deepseek-ai/dsh-experimental-session-decisions')
  writeJson(join(decisionsDir, 'package.json'), {
    name: '@deepseek-ai/dsh-experimental-session-decisions',
    version: '1.0.0',
    type: 'module',
    dependencies: { '@deepseek-ai/dsh-experimental-im-feishu': 'workspace:*' },
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(decisionsDir, 'lib'), { recursive: true })
  writeFileSync(join(decisionsDir, 'lib/index.js'), 'export const decisions = true\n', 'utf8')

  // Dev-only package that must be dropped when devDependencies are excluded.
  const devOnlyDir = join(nodeModulesDir, '@deepseek-ai/dsh-dev-only-fixture')
  writeJson(join(devOnlyDir, 'package.json'), {
    name: '@deepseek-ai/dsh-dev-only-fixture',
    version: '1.0.0',
    type: 'module',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(devOnlyDir, 'lib'), { recursive: true })
  writeFileSync(join(devOnlyDir, 'lib/index.js'), 'export const devOnly = true\n', 'utf8')

  // Desktop-operation package owning private entries assist-supervisor.js and assist-worker.js.
  const opDir = join(nodeModulesDir, DESKTOP_OPERATION_PACKAGE)
  writeJson(join(opDir, 'package.json'), {
    name: DESKTOP_OPERATION_PACKAGE,
    version: '1.0.0',
    type: 'module',
    dependencies: {
      [REQUIRED_SQLITE_PACKAGE]: 'workspace:*',
      '@deepseek-ai/node-addon-system': 'workspace:~',
    },
    peerDependencies: {
      '@deepseek-ai/cordis': 'workspace:~',
    },
    exports: { '.': './lib/index.js', './package.json': './package.json' },
  })
  mkdirSync(join(opDir, 'lib'), { recursive: true })
  writeFileSync(join(opDir, 'lib/index.js'), 'export const desktopOperation = true\n', 'utf8')
  const supervisorJs = join(opDir, 'lib/assist-supervisor.js')
  const workerJs = join(opDir, 'lib/assist-worker.js')
  writeFileSync(
    supervisorJs,
    'export async function executeAssistSupervisorCli() { return 0 }\n',
    'utf8',
  )
  const extraImportLine = options.workerExtraImport ? `${options.workerExtraImport}\n` : ''
  writeFileSync(
    workerJs,
    [
      'import { Context } from "@deepseek-ai/cordis"',
      `import { sqliteMarker } from "${REQUIRED_SQLITE_PACKAGE}"`,
      extraImportLine,
      'export async function runSealedAssistWorkerSession() { return [Context, sqliteMarker] }',
      '',
    ].join('\n'),
    'utf8',
  )

  // CLI manifest stored in harness/package.json.
  const cliDeps: Record<string, string> = {
    '@deepseek-ai/cordis': 'workspace:~',
    [DESKTOP_OPERATION_PACKAGE]: 'workspace:*',
    '@deepseek-ai/dsh-experimental-session-decisions': 'workspace:*',
    '@deepseek-ai/dsh-attachment': 'workspace:*',
    '@deepseek-ai/dsh-attachment-local': 'workspace:*',
  }
  const cliDevDeps: Record<string, string> = {
    '@deepseek-ai/dsh-dev-only-fixture': 'workspace:*',
  }
  if (options.omitWorkerDepFromCliProd) {
    cliDevDeps[REQUIRED_SQLITE_PACKAGE] = 'workspace:*'
  } else {
    cliDeps[REQUIRED_SQLITE_PACKAGE] = 'workspace:*'
  }
  writeJson(join(harnessDir, 'package.json'), {
    name: '@deepseek-ai/dsh',
    version: '1.0.0',
    type: 'module',
    dependencies: cliDeps,
    devDependencies: cliDevDeps,
  })
  writeJson(join(nodeModulesDir, '.collect-manifest.json'), {
    packages: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-attachment',
      '@deepseek-ai/dsh-attachment-local',
      '@deepseek-ai/dsh-dev-only-fixture',
      DESKTOP_OPERATION_PACKAGE,
      '@deepseek-ai/dsh-experimental-im-dingtalk',
      '@deepseek-ai/dsh-experimental-im-feishu',
      '@deepseek-ai/dsh-experimental-session-decisions',
      REQUIRED_SQLITE_PACKAGE,
      '@deepseek-ai/node-addon-system',
      'closed-exports-helper',
    ],
    unresolved: [],
  })

  // Sealed locales and assist/manifest.json.
  const enJson = join(assistDir, 'locales/en.json')
  const zhJson = join(assistDir, 'locales/zh.json')
  writeJson(enJson, { start: 'Start' })
  writeJson(zhJson, { start: '开始' })
  writeJson(join(assistDir, 'manifest.json'), {
    version: 1,
    files: {
      'locales/en.json': sha256(enJson),
      'locales/zh.json': sha256(zhJson),
      [`../harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-supervisor.js`]: sha256(supervisorJs),
      [`../harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-worker.js`]: sha256(workerJs),
    },
  })

  return appDir
}

describe('verify-assist-installed-resolution', () => {
  const tempRoots: string[] = []
  afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies real repository CLI production dependencies declare every static assist worker import and image roots', () => {
    const result = verifyRepoSourceManifestDeclarations(REPO_ROOT)
    expect(result.workerImports).toContain(REQUIRED_SQLITE_PACKAGE)
    expect(result.workerImports).toContain('@deepseek-ai/dsh-agent')
    expect(result.workerImports).toContain('@deepseek-ai/dsh-agent-loop')
    expect(result.workerImports).toContain('@deepseek-ai/dsh-llm-deepseek')
    expect(result.workerImports.length).toBeGreaterThanOrEqual(14)
    expect(result.checkedRequiredCliDeps).toEqual([...REQUIRED_CLI_PRODUCTION_DEPS].sort())
  })

  it('rejects a CLI manifest that leaves a worker static import or attachment root in devDependencies only', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-assist-manifest-neg-'))
    tempRoots.push(root)
    const cliCopy = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/cli/package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    delete cliCopy.dependencies['@deepseek-ai/dsh-agent-loop']
    cliCopy.devDependencies['@deepseek-ai/dsh-agent-loop'] = 'workspace:*'
    const brokenCliPath = join(root, 'cli-package.json')
    writeJson(brokenCliPath, cliCopy)

    expect(() =>
      verifyAssistManifestDeclarations({
        cliManifestPath: brokenCliPath,
        desktopOperationManifestPath: join(REPO_ROOT, 'packages/experimental/desktop-operation/package.json'),
        workerEntryPath: join(REPO_ROOT, 'packages/experimental/desktop-operation/src/assist-worker.ts'),
        supervisorEntryPath: join(REPO_ROOT, 'packages/experimental/desktop-operation/src/assist-supervisor.ts'),
      }),
    ).toThrow(/@deepseek-ai\/dsh-agent-loop/)
  })

  it('verifies sealed ESM resolution, IM-excluded fresh collection, negative storage-sqlite control + restore, and byte preservation', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-assist-bundle-pos-'))
    tempRoots.push(root)
    const appDir = createSyntheticAssistApp(root)

    const trackedFiles = [
      join(appDir, 'Contents/Helpers/octopus-assist-helper'),
      join(appDir, 'Contents/Resources/resources/assist/manifest.json'),
      join(appDir, `Contents/Resources/resources/harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-worker.js`),
      join(appDir, `Contents/Resources/resources/harness/node_modules/${REQUIRED_SQLITE_PACKAGE}/lib/index.js`),
    ]
    const beforeDigests = trackedFiles.map(sha256)

    const result = verifyAssistInstalledResolution({
      appPath: appDir,
      nodeBin: process.execPath,
      collectorPath: COLLECTOR_PATH,
    })

    expect(result.helper?.helperCount).toBe(1)
    expect(result.helper?.helperDigestMatches).toBe(1)
    expect(result.helper?.diagnosticCount).toBe(1)
    expect(result.manifestDigests.verifiedFiles).toBe(4)
    expect(result.originalProbe.directDepsCount).toBe(2)
    expect(result.originalProbe.peerDepsCount).toBe(1)
    expect(result.originalProbe.workerDirectImports).toEqual(['@deepseek-ai/cordis', REQUIRED_SQLITE_PACKAGE])
    expect(result.freshCollection.removedRoots).toEqual(['@deepseek-ai/dsh-experimental-session-decisions'])
    expect(result.freshCollection.additionalUnresolvedCount).toBe(0)
    expect(result.freshCollection.edgesMatchOriginal).toBe(true)
    expect(result.freshCollection.collectedPackagesCount).toBe(7)
    expect(result.negativeControl).toEqual({
      cjsSiblingResolved: true,
      rawEsmExitCode: 1,
      hookedMissingCode: 'ERR_MODULE_NOT_FOUND',
      failingSpecifier: REQUIRED_SQLITE_PACKAGE,
      failingOwnerVerified: true,
      restoredExitCode: 0,
    })

    const afterDigests = trackedFiles.map(sha256)
    expect(afterDigests).toEqual(beforeDigests)
  })

  it('rejects duplicate helper copies, tampered manifest hashes, missing CLI production roots, and outside-harness escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-assist-bundle-neg-'))
    tempRoots.push(root)

    // 1. Duplicate helper digest under profile-plugins fails closed.
    const dupApp = createSyntheticAssistApp(join(root, 'dup'))
    const dupCopy = join(dupApp, 'Contents/Resources/resources/profile-plugins/copied-helper')
    mkdirSync(dirname(dupCopy), { recursive: true })
    writeFileSync(dupCopy, readFileSync(join(dupApp, 'Contents/Helpers/octopus-assist-helper')))
    expect(() => verifySingleBundledHelper(dupApp)).toThrow(/duplicate binary matching octopus-assist-helper/i)

    // 2. Tampered assist-worker.js fails manifest digest check.
    const tamperApp = createSyntheticAssistApp(join(root, 'tamper'))
    const workerPath = join(
      tamperApp,
      `Contents/Resources/resources/harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-worker.js`,
    )
    writeFileSync(workerPath, `${readFileSync(workerPath, 'utf8')}// tampered\n`, 'utf8')
    expect(() => verifyAssistManifestDigests(join(tamperApp, 'Contents/Resources/resources'))).toThrow(/SHA-256 mismatch/)

    // 3. Worker static import left in CLI devDependencies fails artifact gate.
    const devOnlyApp = createSyntheticAssistApp(join(root, 'devonly'), { omitWorkerDepFromCliProd: true })
    expect(() =>
      verifyAssistInstalledResolution({
        appPath: devOnlyApp,
        nodeBin: process.execPath,
        collectorPath: COLLECTOR_PATH,
      }),
    ).toThrow(/@deepseek-ai\/dsh-storage-sqlite/)

    // 4. Transitive dependency importing a file URL outside harness/node_modules fails sealed resolution hook.
    const escapeRoot = join(root, 'escape')
    const externalFile = join(escapeRoot, 'external-module.js')
    mkdirSync(escapeRoot, { recursive: true })
    writeFileSync(externalFile, 'export const leaked = true\n', 'utf8')
    const escapeApp = createSyntheticAssistApp(escapeRoot)
    const cordisEntry = join(
      escapeApp,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/cordis/lib/index.js',
    )
    writeFileSync(
      cordisEntry,
      `import ${JSON.stringify(pathToFileURL(externalFile).href)}\nexport class Context {}\n`,
      'utf8',
    )
    expect(() =>
      verifyAssistInstalledResolution({
        appPath: escapeApp,
        nodeBin: process.execPath,
        collectorPath: COLLECTOR_PATH,
      }),
    ).toThrow(/External resolution outside sealed harness/i)
  })

  it('rejects unusable lazy ESM condition targets, prior-unresolved required roots, wrong SQLite negative owners, and incomplete manifests', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-assist-audit44-neg-'))
    tempRoots.push(root)

    // 1. Lazy ESM subpath with valid CJS `require` target but missing ESM `import` target must fail.
    const lazyFlockApp = createSyntheticAssistApp(join(root, 'lazy-flock'))
    const lazyRes = join(lazyFlockApp, 'Contents/Resources/resources')
    const lazyNm = join(lazyRes, 'harness/node_modules')
    const addonManifestPath = join(lazyNm, '@deepseek-ai/node-addon-system/package.json')
    const addonManifest = JSON.parse(readFileSync(addonManifestPath, 'utf8')) as {
      exports: Record<string, unknown>
    }
    addonManifest.exports['./flock'] = { require: './lib/flock.js', import: './lib/esm/flock.js' }
    writeJson(addonManifestPath, addonManifest)
    const lazySupPath = join(lazyNm, DESKTOP_OPERATION_PACKAGE, 'lib/assist-supervisor.js')
    writeFileSync(
      lazySupPath,
      'export async function executeAssistSupervisorCli() { return await import("@deepseek-ai/node-addon-system/flock") }\n',
      'utf8',
    )
    const lazyManifestPath = join(lazyRes, 'assist/manifest.json')
    const lazyManifest = JSON.parse(readFileSync(lazyManifestPath, 'utf8')) as {
      version: number
      files: Record<string, string>
    }
    lazyManifest.files[`../harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-supervisor.js`] = sha256(lazySupPath)
    writeJson(lazyManifestPath, lazyManifest)
    expect(() =>
      verifyAssistInstalledResolution({
        appPath: lazyFlockApp,
        nodeBin: process.execPath,
        collectorPath: COLLECTOR_PATH,
      }),
    ).toThrow(/ENOENT|ERR_MODULE_NOT_FOUND|flock\.js/)

    // 2. Required root missing even when already listed in original `.collect-manifest.json` unresolved must fail.
    const priorUnresolvedApp = createSyntheticAssistApp(join(root, 'prior-unresolved'))
    const priorNm = join(priorUnresolvedApp, 'Contents/Resources/resources/harness/node_modules')
    const attachmentLocal = '@deepseek-ai/dsh-attachment-local'
    rmSync(join(priorNm, attachmentLocal), { recursive: true, force: true })
    const collectManifestPath = join(priorNm, '.collect-manifest.json')
    const collectManifest = JSON.parse(readFileSync(collectManifestPath, 'utf8')) as {
      packages: string[]
      unresolved: string[]
    }
    writeJson(collectManifestPath, {
      ...collectManifest,
      unresolved: [`${attachmentLocal} (from /tmp/build/apps/cli/package.json)`],
    })
    expect(() =>
      verifyAssistInstalledResolution({
        appPath: priorUnresolvedApp,
        nodeBin: process.execPath,
        collectorPath: COLLECTOR_PATH,
      }),
    ).toThrow(/@deepseek-ai\/dsh-attachment-local/)

    // 3. Negative SQLite removal failing from a helper module (`lib/store.js`) rather than `assist-worker.js` must fail.
    const wrongOwnerApp = createSyntheticAssistApp(join(root, 'wrong-owner'))
    const wrongRes = join(wrongOwnerApp, 'Contents/Resources/resources')
    const wrongOpDir = join(wrongRes, 'harness/node_modules', DESKTOP_OPERATION_PACKAGE)
    writeFileSync(
      join(wrongOpDir, 'lib/store.js'),
      `export { sqliteMarker } from "${REQUIRED_SQLITE_PACKAGE}"\n`,
      'utf8',
    )
    const wrongWorkerPath = join(wrongOpDir, 'lib/assist-worker.js')
    writeFileSync(
      wrongWorkerPath,
      [
        'import { sqliteMarker } from "./store.js"',
        'import { Context } from "@deepseek-ai/cordis"',
        `const db = await import("${REQUIRED_SQLITE_PACKAGE}")`,
        'export async function runSealedAssistWorkerSession() { return [db, Context, sqliteMarker] }',
        '',
      ].join('\n'),
      'utf8',
    )
    const wrongManifestPath = join(wrongRes, 'assist/manifest.json')
    const wrongManifest = JSON.parse(readFileSync(wrongManifestPath, 'utf8')) as {
      version: number
      files: Record<string, string>
    }
    wrongManifest.files[`../harness/node_modules/${DESKTOP_OPERATION_PACKAGE}/lib/assist-worker.js`] = sha256(wrongWorkerPath)
    writeJson(wrongManifestPath, wrongManifest)

    let wrongOwnerRestored = false
    let wrongOwnerSiblingRemoved = false
    let wrongOwnerHomeRemoved = false
    expect(() =>
      verifyAssistInstalledResolution({
        appPath: wrongOwnerApp,
        nodeBin: process.execPath,
        collectorPath: COLLECTOR_PATH,
        onBeforeCleanup(scratchRoot) {
          wrongOwnerRestored = existsSync(join(scratchRoot, 'fresh/harness/node_modules', REQUIRED_SQLITE_PACKAGE))
          wrongOwnerSiblingRemoved = !existsSync(join(scratchRoot, 'fresh/profile-plugins/node_modules', REQUIRED_SQLITE_PACKAGE))
          wrongOwnerHomeRemoved = !existsSync(join(scratchRoot, 'dsh-home/profile-plugins/node_modules', REQUIRED_SQLITE_PACKAGE))
        },
      }),
    ).toThrow(/owned by .*assist-worker\.js/)
    expect(wrongOwnerRestored).toBe(true)
    expect(wrongOwnerSiblingRemoved).toBe(true)
    expect(wrongOwnerHomeRemoved).toBe(true)

    // 4. Error during CJS negative control restores sealed SQLite and removes sibling/home copies before scratch disposal.
    const cjsFaultApp = createSyntheticAssistApp(join(root, 'cjs-fault'))
    const cjsSqlitePkgPath = join(
      cjsFaultApp,
      'Contents/Resources/resources/harness/node_modules',
      REQUIRED_SQLITE_PACKAGE,
      'package.json',
    )
    const cjsSqlitePkg = JSON.parse(readFileSync(cjsSqlitePkgPath, 'utf8')) as {
      exports: Record<string, unknown>
    }
    // Expose ESM `import` only so positive probes pass while CJS `require.resolve` fails in negative control.
    cjsSqlitePkg.exports = { '.': { import: './lib/index.js' }, './package.json': './package.json' }
    writeJson(cjsSqlitePkgPath, cjsSqlitePkg)

    let cjsFaultRestored = false
    let cjsFaultSiblingRemoved = false
    let cjsFaultHomeRemoved = false
    expect(() =>
      verifyAssistInstalledResolution({
        appPath: cjsFaultApp,
        nodeBin: process.execPath,
        collectorPath: COLLECTOR_PATH,
        onBeforeCleanup(scratchRoot) {
          cjsFaultRestored = existsSync(join(scratchRoot, 'fresh/harness/node_modules', REQUIRED_SQLITE_PACKAGE))
          cjsFaultSiblingRemoved = !existsSync(join(scratchRoot, 'fresh/profile-plugins/node_modules', REQUIRED_SQLITE_PACKAGE))
          cjsFaultHomeRemoved = !existsSync(join(scratchRoot, 'dsh-home/profile-plugins/node_modules', REQUIRED_SQLITE_PACKAGE))
        },
      }),
    ).toThrow(/ERR_PACKAGE_PATH_NOT_EXPORTED|Child Node exited/)
    expect(cjsFaultRestored).toBe(true)
    expect(cjsFaultSiblingRemoved).toBe(true)
    expect(cjsFaultHomeRemoved).toBe(true)

    // 5. Incomplete assist/manifest.json missing any of the 4 required keys fails closed.
    const missingDigestApp = createSyntheticAssistApp(join(root, 'missing-digest'))
    const missingManifestPath = join(missingDigestApp, 'Contents/Resources/resources/assist/manifest.json')
    const missingManifest = JSON.parse(readFileSync(missingManifestPath, 'utf8')) as {
      version: number
      files: Record<string, string>
    }
    const workerKey = REQUIRED_ASSIST_MANIFEST_KEYS[3]
    const trimmedFiles = Object.fromEntries(
      Object.entries(missingManifest.files).filter(([key]) => key !== workerKey),
    )
    writeJson(missingManifestPath, { ...missingManifest, files: trimmedFiles })
    expect(() =>
      verifyAssistManifestDigests(join(missingDigestApp, 'Contents/Resources/resources')),
    ).toThrow(/Incomplete assist manifest.*assist-worker\.js/)
  })
})
