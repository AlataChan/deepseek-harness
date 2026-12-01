#!/usr/bin/env node
/**
 * Explicit real-byte qualifier for the pinned `dsh-open-artifact@0.17.0` tarball.
 *
 * Unlike source-plane unit tests, this qualifier requires a real tarball via
 * `--tarball <path>` or `DSH_OPEN_ARTIFACT_TARBALL` and fails loud whenever the
 * artifact is omitted, missing, corrupt, or fails runtime/seeding checks.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import {
  fetchPlugin,
  installPluginIntoProfile,
  readPinFile,
} from '../seed-desktop-profile-plugin.mjs'
import {
  OPEN_ARTIFACT_CLIENT_SHA256,
  OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
  adaptOpenArtifact,
  verifyAdaptedOpenArtifact,
} from './open-artifact.mjs'

const SHIPPED = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-desktop-app',
]

/**
 * Compute hex SHA-256 of UTF-8 text.
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Assert a condition, throwing a descriptive error on failure.
 * @param {unknown} condition
 * @param {string} message
 */
function assert(condition, message) {
  if (!condition) throw new Error(`open-artifact qualifier failed: ${message}`)
}

/**
 * Resolve the explicit tarball path from CLI args or environment, failing loud if absent.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveExplicitTarballPath(argv, env = process.env) {
  let flagPath
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tarball') {
      flagPath = argv[i + 1]
      i += 1
    } else if (argv[i]?.startsWith('--tarball=')) {
      flagPath = argv[i].slice('--tarball='.length)
    }
  }
  const candidate = flagPath ?? env['DSH_OPEN_ARTIFACT_TARBALL']
  if (!candidate || candidate.trim().length === 0) {
    throw new Error(
      'open-artifact qualifier requires --tarball <path> or DSH_OPEN_ARTIFACT_TARBALL',
    )
  }
  const absolute = resolve(candidate)
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new Error(`open-artifact qualifier tarball not found: ${absolute}`)
  }
  return absolute
}

/**
 * Load an Open Artifact client bundle and run its `apply` with native desktop carrier
 * semantics: `__TAURI_INTERNALS__` is defined and `new EventSource(url)` throws a
 * synchronous `SecurityError`, as WebKit does for a URL outside the desktop CSP `connect-src`.
 * @param {string} source - `lib/client.js` contents.
 * @returns {{ error?: string, eventSourceConstructions: number, panelRegistered: boolean }}
 */
export function applyClientUnderNativeCarrier(source) {
  let eventSourceConstructions = 0
  let loadedModule
  let panelRegistered = false
  let updateTimersScheduled = 0
  let updateSlotsRegistered = 0
  const injectedStyles = []
  class CspBlockedEventSource {
    constructor() {
      eventSourceConstructions += 1
      const error = new Error('The operation is insecure.')
      error.name = 'SecurityError'
      throw error
    }
  }
  const fakeRequire = (id) => {
    if (id === 'react') {
      return {
        createContext: () => ({ Provider: () => null }), useContext: () => ({}), useEffect: () => {},
        useMemo: (fn) => fn(), useRef: (value) => ({ current: value }), useState: (value) => [value, () => {}],
        useCallback: (fn) => fn, useSyncExternalStore: () => ({}),
      }
    }
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
    return {}
  }
  const sandbox = {
    __ModuleLoader__: { load: (entry) => { loadedModule = entry.factory(fakeRequire) } },
    __TAURI_INTERNALS__: {},
    EventSource: CspBlockedEventSource,
    console: { ...console, warn: () => {}, error: () => {} },
    URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal, Blob, Uint8Array, Headers, Response,
    fetch: () => Promise.reject(new TypeError('Refused to connect: CSP connect-src')),
    setTimeout: () => { updateTimersScheduled += 1; return 0 }, clearTimeout: () => {},
    setInterval: () => { updateTimersScheduled += 1; return 0 }, clearInterval: () => {},
    location: new URL('tauri://localhost/'),
    navigator: { userAgent: 'dsh-native-carrier-qualifier' },
    document: {
      head: { appendChild: (el) => { if (el?.id) injectedStyles.push(el.id) } }, getElementById: () => null, querySelector: () => null,
      createElement: () => ({ id: '', dataset: {}, textContent: '', setAttribute: () => {}, remove: () => {} }),
    },
    addEventListener: () => {}, removeEventListener: () => {},
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  try {
    runInNewContext(source, sandbox)
    assert(loadedModule !== undefined, 'lib/client.js did not register via __ModuleLoader__.load')
    const ctx = {
      effect: (fn) => { fn() },
      inject: () => {},
      get: () => undefined,
      uiConversation: { events: { register: () => () => {} } },
      locale: { register: () => () => {}, bind: () => (key) => key },
      slots: {
        inject: (_slot, factory) => { factory() },
        register: (meta) => {
          if (meta.name === 'sidebar.panellist' && meta.id === 'open-artifact') panelRegistered = true
          if (meta.name === 'plugins.detail.actions' || meta.name === 'plugins.detail.badge') updateSlotsRegistered += 1
          return () => {}
        },
      },
    }
    loadedModule.apply(ctx)
    return { eventSourceConstructions, panelRegistered, updateTimersScheduled, updateSlotsRegistered }
  } catch (error) {
    return { error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`, eventSourceConstructions, panelRegistered, updateTimersScheduled, updateSlotsRegistered }
  }
}

/**
 * Run end-to-end real-byte qualification against a pinned `dsh-open-artifact@0.17.0` tarball:
 * single-run seeder adaptation, exact patched digest, live client bundle execution,
 * fresh opt-in vs existing enabled refresh seeding, and transactional tamper rejection.
 * @param {string} tarballPath - path to a real `dsh-open-artifact-0.17.0.tgz` archive.
 * @returns {{
 *   tarballPath: string,
 *   patchedSha256: string,
 *   panelId: string,
 *   zhPanel: string,
 *   zhTitle: string,
 *   enPanel: string,
 *   enTitle: string,
 *   transactionalPreserved: boolean,
 *   nativeCarrierPristineRejected: boolean,
 *   nativeCarrierAdaptedActive: boolean,
 * }}
 */
export function qualifyOpenArtifactTarball(tarballPath) {
  if (!tarballPath || !existsSync(tarballPath) || !statSync(tarballPath).isFile()) {
    throw new Error(`open-artifact qualifier tarball not found: ${tarballPath}`)
  }
  const pinFile = readPinFile()
  const pin = pinFile.plugins.find(entry => entry.name === 'dsh-open-artifact')
  assert(pin !== undefined, 'desktop-profile-plugins.json missing dsh-open-artifact pin')
  assert(pin.version === '0.17.0', `expected version 0.17.0, got ${pin.version}`)
  assert(pin.defaultEnabled === false, 'expected defaultEnabled: false on dsh-open-artifact pin')

  const root = mkdtempSync(join(tmpdir(), 'dsh-oa-qualify-'))
  try {
    const cacheDir = join(root, 'cache')
    const stageOut = join(root, 'staged')
    mkdirSync(cacheDir, { recursive: true })
    copyFileSync(tarballPath, join(cacheDir, 'dsh-open-artifact-0.17.0.tgz'))

    // 1. Real seeder fetch adapts pristine 0.17.0 bytes exactly once.
    const stagedDir = fetchPlugin(pin, stageOut, { cacheDir })
    const verified = verifyAdaptedOpenArtifact(stagedDir)
    assert(
      verified.patchedSha256 === OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
      `unexpected patched digest ${verified.patchedSha256}`,
    )
    assert(
      verified.patchedSha256 !== OPEN_ARTIFACT_CLIENT_SHA256,
      'patched digest unexpectedly matches unmodified source digest',
    )

    // Re-running the adapter on already-patched bytes must fail loud.
    let doublePatchFailed = false
    try {
      adaptOpenArtifact(stagedDir)
    } catch (error) {
      doublePatchFailed = /unmodified 0\.17\.0 client/.test(String(error))
    }
    assert(doublePatchFailed, 'adaptOpenArtifact did not reject already-patched bytes')

    // Packaged Motion runtime stays intact.
    assert(
      existsSync(join(stagedDir, 'vendor', 'artifact-types', 'motion', 'artifact-type.json')),
      'missing packaged vendor/artifact-types/motion/artifact-type.json',
    )
    assert(
      existsSync(join(stagedDir, 'vendor', 'type-server', 'editors', 'motion', 'index.html')),
      'missing packaged vendor/type-server/editors/motion/index.html',
    )

    // 2. Execute the real patched lib/client.js and verify live zh/en dictionaries and PANEL_ID.
    const patchedSource = readFileSync(verified.clientPath, 'utf8')
    const registeredLocales = new Map()
    const registeredSlots = []
    let loadedModule
    const fakeRequire = (id) => {
      if (id === 'react') {
        return {
          createContext: () => ({ Provider: () => null }),
          useContext: () => ({}),
          useEffect: () => {},
          useMemo: (fn) => fn(),
          useRef: (value) => ({ current: value }),
          useState: (value) => [value, () => {}],
          useCallback: (fn) => fn,
          useSyncExternalStore: () => ({}),
        }
      }
      if (id === 'react/jsx-runtime') {
        return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
      }
      return {}
    }
    const sandbox = {
      __ModuleLoader__: {
        load: (entry) => {
          assert(entry.id === 'dsh-open-artifact', `expected module id dsh-open-artifact, got ${entry.id}`)
          loadedModule = entry.factory(fakeRequire)
        },
      },
      console,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Blob,
      Uint8Array,
      Headers,
      Response,
      fetch: () => Promise.resolve(new Response('{}')),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      location: new URL('http://localhost:3000/'),
      navigator: { userAgent: 'dsh-qualifier' },
      document: {
        head: { appendChild: () => {} },
        getElementById: () => null,
        querySelector: () => null,
        createElement: () => ({ id: '', dataset: {}, textContent: '', setAttribute: () => {}, remove: () => {} }),
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    sandbox.window = sandbox
    sandbox.globalThis = sandbox
    runInNewContext(patchedSource, sandbox)
    assert(loadedModule !== undefined, 'lib/client.js did not register via __ModuleLoader__.load')
    assert(loadedModule.PANEL_ID === 'open-artifact', `expected PANEL_ID open-artifact, got ${loadedModule.PANEL_ID}`)

    let activeLocale = 'zh'
    const cleanups = []
    const fakeCtx = {
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
      inject: () => {},
      get: () => undefined,
      uiConversation: {
        events: { register: () => () => {} },
      },
      locale: {
        register: (ns, dicts) => {
          registeredLocales.set(ns, dicts)
          return () => {}
        },
        bind: (ns) => (key) => registeredLocales.get(ns)?.[activeLocale]?.[key] ?? key,
      },
      slots: {
        inject: (_slot, factory) => { factory() },
        register: (meta) => {
          registeredSlots.push(meta)
          return () => {}
        },
      },
    }
    loadedModule.apply(fakeCtx)

    const mainDict = registeredLocales.get('open-artifact')
    assert(mainDict !== undefined, 'open-artifact locale namespace was not registered')
    assert(mainDict.zh.panel === '产品库', `expected zh.panel 产品库, got ${mainDict.zh.panel}`)
    assert(mainDict.zh.title === '产品库', `expected zh.title 产品库, got ${mainDict.zh.title}`)
    assert(mainDict.zh.search === '搜索作品', `expected zh.search 搜索作品, got ${mainDict.zh.search}`)
    assert(mainDict.en.panel === 'Open Artifact', `expected en.panel Open Artifact, got ${mainDict.en.panel}`)
    assert(mainDict.en.title === 'Open Artifact', `expected en.title Open Artifact, got ${mainDict.en.title}`)
    assert(mainDict.en.search === 'Search artifacts', `expected en.search Search artifacts, got ${mainDict.en.search}`)

    const sidebarEntry = registeredSlots.find(slot => slot.name === 'sidebar.panellist')
    assert(sidebarEntry?.id === 'open-artifact', `expected sidebar.panellist id open-artifact, got ${sidebarEntry?.id}`)
    activeLocale = 'zh'
    assert(sidebarEntry?.label?.() === '产品库', `expected zh sidebar label 产品库, got ${sidebarEntry?.label?.()}`)
    activeLocale = 'en'
    assert(sidebarEntry?.label?.() === 'Open Artifact', `expected en sidebar label Open Artifact, got ${sidebarEntry?.label?.()}`)
    for (const cleanup of cleanups) cleanup()

    // 2b. Native desktop carrier (WebKit) semantics: CSP-blocked `new EventSource(url)` throws
    // synchronously. The pristine 0.17.0 bytes must fail `apply` (negative control) and the
    // adapted bytes must activate without constructing an EventSource.
    const pristineDir = join(root, 'pristine')
    mkdirSync(pristineDir, { recursive: true })
    execFileSync('tar', ['-xzf', tarballPath, '-C', pristineDir])
    const pristineSource = readFileSync(join(pristineDir, 'package', 'lib', 'client.js'), 'utf8')
    assert(sha256(pristineSource) === OPEN_ARTIFACT_CLIENT_SHA256, 'pristine tarball client digest mismatch')
    const pristineNative = applyClientUnderNativeCarrier(pristineSource)
    assert(
      pristineNative.error !== undefined && /SecurityError/.test(pristineNative.error),
      `pristine 0.17.0 client must fail apply under the native carrier CSP, got ${JSON.stringify(pristineNative)}`,
    )
    const adaptedNative = applyClientUnderNativeCarrier(patchedSource)
    assert(adaptedNative.error === undefined, `adapted client failed apply under the native carrier: ${adaptedNative.error}`)
    assert(adaptedNative.eventSourceConstructions === 0, 'adapted client constructed an EventSource under the native carrier')
    assert(adaptedNative.panelRegistered, 'adapted client did not register the open-artifact sidebar panel under the native carrier')
    assert(adaptedNative.updateTimersScheduled === 0, `adapted client scheduled ${adaptedNative.updateTimersScheduled} update timers under the native carrier`)
    assert(adaptedNative.updateSlotsRegistered === 0, `adapted client registered ${adaptedNative.updateSlotsRegistered} plugin update slots under the native carrier`)

    // 3. Brand-new profile: opt-in (installed with patched bytes, omitted from bundles).
    const freshProfile = join(root, 'fresh-profile')
    installPluginIntoProfile(stagedDir, freshProfile, SHIPPED, { defaultEnabled: false })
    const freshManifest = JSON.parse(readFileSync(join(freshProfile, 'package.json'), 'utf8'))
    assert(freshManifest.dependencies['dsh-open-artifact'] === '0.17.0', 'fresh profile missing dsh-open-artifact dependency')
    assert(
      JSON.stringify(freshManifest.dsh.profile.bundles) === JSON.stringify(SHIPPED),
      `fresh profile bundles unexpectedly enabled dsh-open-artifact: ${JSON.stringify(freshManifest.dsh.profile.bundles)}`,
    )
    assert(
      sha256(readFileSync(join(freshProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), 'utf8'))
        === OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
      'fresh profile lib/client.js digest mismatch',
    )

    // 4. Existing profile with dsh-open-artifact already enabled: stays enabled and refreshes to patched bytes.
    const enabledProfile = join(root, 'enabled-profile')
    mkdirSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib'), { recursive: true })
    writeFileSync(join(enabledProfile, 'package.json'), `${JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: { 'dsh-open-artifact': '0.17.0' },
      dsh: { profile: { bundles: [...SHIPPED, 'dsh-open-artifact'] } },
    }, undefined, 2)}\n`)
    writeFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'package.json'), '{"name":"dsh-open-artifact","version":"0.17.0"}\n')
    writeFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), '// unpatched older copy\n')

    const refreshed = installPluginIntoProfile(stagedDir, enabledProfile, SHIPPED, { defaultEnabled: false })
    assert(refreshed.firstInstall === false, 'existing enabled profile unexpectedly reported firstInstall: true')
    const enabledManifest = JSON.parse(readFileSync(join(enabledProfile, 'package.json'), 'utf8'))
    assert(
      JSON.stringify(enabledManifest.dsh.profile.bundles) === JSON.stringify([...SHIPPED, 'dsh-open-artifact']),
      'existing enabled profile dropped dsh-open-artifact from bundles',
    )
    assert(
      sha256(readFileSync(join(enabledProfile, 'node_modules', 'dsh-open-artifact', 'lib', 'client.js'), 'utf8'))
        === OPEN_ARTIFACT_PATCHED_CLIENT_SHA256,
      'existing enabled profile lib/client.js was not refreshed to patched digest',
    )

    // 5. Tampered tarball fails loud AND preserves the existing valid staged destination transactionally.
    const tamperedExtract = join(root, 'tampered-extract')
    mkdirSync(tamperedExtract, { recursive: true })
    execFileSync('tar', ['-xzf', tarballPath, '-C', tamperedExtract])
    const tamperedClient = join(tamperedExtract, 'package', 'lib', 'client.js')
    writeFileSync(tamperedClient, `${readFileSync(tamperedClient, 'utf8')}\n// tampered\n`)
    const tamperedCache = join(root, 'tampered-cache')
    mkdirSync(tamperedCache, { recursive: true })
    execFileSync('tar', ['-czf', join(tamperedCache, 'dsh-open-artifact-0.17.0.tgz'), '-C', tamperedExtract, 'package'])

    let tamperRejected = false
    try {
      fetchPlugin(pin, stageOut, { cacheDir: tamperedCache })
    } catch (error) {
      tamperRejected = /unmodified 0\.17\.0 client/.test(String(error))
    }
    assert(tamperRejected, 'fetchPlugin did not reject tampered tarball')
    verifyAdaptedOpenArtifact(stagedDir)

    return {
      tarballPath,
      patchedSha256: verified.patchedSha256,
      panelId: loadedModule.PANEL_ID,
      zhPanel: mainDict.zh.panel,
      zhTitle: mainDict.zh.title,
      enPanel: mainDict.en.panel,
      enTitle: mainDict.en.title,
      transactionalPreserved: true,
      nativeCarrierPristineRejected: true,
      nativeCarrierAdaptedActive: true,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args[0] === 'native-apply') {
      if (!args[1]) throw new Error('usage: qualify-open-artifact.mjs native-apply <client.js>')
      const result = applyClientUnderNativeCarrier(readFileSync(args[1], 'utf8'))
      console.log(JSON.stringify(result))
      if (
        result.error !== undefined
        || result.eventSourceConstructions !== 0
        || !result.panelRegistered
        || result.updateTimersScheduled !== 0
        || result.updateSlotsRegistered !== 0
      ) process.exit(1)
    } else {
      const tarballPath = resolveExplicitTarballPath(args)
      const result = qualifyOpenArtifactTarball(tarballPath)
      console.log(JSON.stringify(result, undefined, 2))
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
