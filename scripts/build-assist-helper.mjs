#!/usr/bin/env node
/**
 * Build and validate the Octopus macOS native assistance helper (`octopus-assist-helper`)
 * and diagnostic test fixture (`octopus-assist-diagnostic-fixture`), check sealed i18n
 * dictionaries (`en`/`zh` parity and zero hardcoded SwiftUI user-visible literals), and
 * emit the pre-signing SHA-256 `manifest.json` for the sealed assistance closure.
 *
 * Production builds omit `-DOCTOPUS_ALLOW_TEST_HARNESS` so test confirmation/ancestry overrides
 * are compiled out, and omit `sealedDiagnosticProfile` / `sealedPolicy` so Guide, Edit, and
 * image assistance remain disabled by default.
 * Only explicit `--readiness-diagnostic-sealed-policy` builds (strictly forbidden alongside
 * `--allow-test-harness`) embed the immutable pinned disposable-fixture policy in `manifest.json`.
 *
 * Usage:
 *   node scripts/build-assist-helper.mjs --out <binDir> [--resources-out <resDir>] [--include-js <rel:abs> ...] [--allow-test-harness] [--readiness-diagnostic-sealed-policy] [--fixture-signing-team <team>]
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NATIVE_ASSIST_DIR = join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist')
const TWO_WINDOW_FIXTURE_SWIFT = join(
  REPO_ROOT,
  'packages/experimental/desktop-operation/tests/p0/two-window-fixture.swift',
)

/**
 * Validate `locales/en.json` and `locales/zh.json` key parity, non-empty values,
 * and verify `AssistUI.swift` contains no hardcoded user-visible SwiftUI string literals.
 * @param {string} nativeAssistDir
 */
export function validateSealedI18n(nativeAssistDir = NATIVE_ASSIST_DIR) {
  const enPath = join(nativeAssistDir, 'locales/en.json')
  const zhPath = join(nativeAssistDir, 'locales/zh.json')
  const en = JSON.parse(readFileSync(enPath, 'utf8'))
  const zh = JSON.parse(readFileSync(zhPath, 'utf8'))

  const enKeys = Object.keys(en).sort()
  const zhKeys = Object.keys(zh).sort()
  const missingInZh = enKeys.filter(k => !Object.hasOwn(zh, k))
  const missingInEn = zhKeys.filter(k => !Object.hasOwn(en, k))
  if (missingInZh.length > 0 || missingInEn.length > 0) {
    throw new Error(
      `Sealed i18n parity failure: missingInZh=[${missingInZh.join(',')}], missingInEn=[${missingInEn.join(',')}]`,
    )
  }
  for (const key of enKeys) {
    if (typeof en[key] !== 'string' || en[key].trim() === '') {
      throw new Error(`Sealed i18n en.json has empty value for key: ${key}`)
    }
    if (typeof zh[key] !== 'string' || zh[key].trim() === '') {
      throw new Error(`Sealed i18n zh.json has empty value for key: ${key}`)
    }
  }

  const uiSwift = readFileSync(join(nativeAssistDir, 'swift/AssistUI.swift'), 'utf8')
  const hardcodedLiteral = /\b(?:Text|Button|Toggle|DisclosureGroup)\(\s*"[^"]+"\s*[,)]/g
  const matches = [...uiSwift.matchAll(hardcodedLiteral)].map(m => m[0])
  if (matches.length > 0) {
    throw new Error(`Hardcoded user-visible native SwiftUI literal(s) found in AssistUI.swift: ${matches.join('; ')}`)
  }

  const keyRefRe = /i18n\.text\(\s*"([^"]+)"\s*\)/g
  const unknownKeys = []
  for (const match of uiSwift.matchAll(keyRefRe)) {
    const key = match[1]
    if (!Object.hasOwn(en, key) || !Object.hasOwn(zh, key)) {
      unknownKeys.push(key)
    }
  }
  if (unknownKeys.length > 0) {
    throw new Error(`AssistUI.swift references missing sealed i18n key(s): ${unknownKeys.join(', ')}`)
  }

  return { keyCount: enKeys.length }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function runTool(cmd, args, label) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' })
  if (res.status !== 0) {
    throw new Error(`${label} failed (exit ${res.status}):\n${res.stderr || res.stdout}`)
  }
}

/**
 * Build immutable readiness-diagnostic sealed manifest metadata pinned strictly to the
 * disposable two-window fixture (`dev.octopus.assist.two-window-fixture` v1.0) with image
 * assistance disabled and only the canonical HTTPS DeepSeek route admitted.
 * @param {string} [fixtureSigningTeam]
 */
export function createReadinessManifestMetadata(fixtureSigningTeam = 'adhoc') {
  const team = String(fixtureSigningTeam ?? '').trim()
  if (team.length === 0) {
    throw new Error('fixtureSigningTeam must be a non-empty string')
  }
  return {
    sealedDiagnosticProfile: 'p0-two-window-fixture-v1',
    sealedPolicy: {
      guideEnabled: true,
      editEnabled: true,
      imageAssistEnabled: false,
      editAllowlist: [
        'fixture-dept-field',
        'fixture-contact-field',
        'fixture-notes-field',
      ].map(controlIdentifier => ({
        bundleId: 'dev.octopus.assist.two-window-fixture',
        signingTeam: team,
        minVersion: '1.0',
        maxVersion: '1.0',
        controlRole: 'AXTextField',
        controlIdentifier,
      })),
      approvedRoutes: [
        {
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
          adapterId: 'llm-deepseek',
          credentialRef: 'DEEPSEEK_API_KEY',
          allowLoopbackHttp: false,
        },
      ],
    },
  }
}

/**
 * Build immutable pre-release pilot sealed manifest metadata enabling Guide me and
 * background Do it for me strictly on qualified local disposable targets (`dev.octopus.assist.two-window-fixture`
 * plus plain-text TextEdit draft `AXTextArea` with explicit `controlIdentifier`) over canonical HTTPS DeepSeek.
 * Never used by default production builds (which omit `sealedPolicy` and stay default-off).
 * @param {string} [fixtureSigningTeam]
 */
export function createPilotManifestMetadata(fixtureSigningTeam = 'adhoc') {
  const team = String(fixtureSigningTeam ?? '').trim()
  if (team.length === 0) {
    throw new Error('fixtureSigningTeam must be a non-empty string')
  }
  return {
    sealedPilotProfile: 'p2-internal-pilot-v1',
    sealedPolicy: {
      guideEnabled: true,
      editEnabled: true,
      imageAssistEnabled: false,
      voiceInputEnabled: true,
      globalPttHotkeyEnabled: true,
      spokenFeedbackEnabled: true,
      multiTurnEnabled: true,
      uiActionsEnabled: true,
      uiActionAllowlist: [
        {
          bundleId: 'dev.octopus.assist.two-window-fixture',
          signingTeam: team,
          minVersion: '1.0',
          maxVersion: '1.0',
          action: 'toggle',
          controlRole: 'AXCheckBox',
          match: { controlIdentifier: 'fixture-optin-checkbox' },
        },
        {
          bundleId: 'dev.octopus.assist.two-window-fixture',
          signingTeam: team,
          minVersion: '1.0',
          maxVersion: '1.0',
          action: 'press',
          controlRole: 'AXDisclosureTriangle',
          expectedEffect: 'disclosure-expanded-flip',
          match: { controlIdentifier: 'fixture-details-disclosure' },
        },
        {
          bundleId: 'dev.octopus.assist.two-window-fixture',
          signingTeam: team,
          minVersion: '1.0',
          maxVersion: '1.0',
          action: 'select',
          controlRole: 'AXRow',
          match: { controlIdentifier: 'fixture-item-row-0' },
        },
        {
          bundleId: 'com.apple.TextEdit',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '99.99',
          action: 'toggle',
          controlRole: 'AXCheckBox',
          match: { exactStaticLabels: ['Wrap to Page', '自动换行到页面'] },
        },
        {
          bundleId: 'com.apple.Notes',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '99.99',
          action: 'press',
          controlRole: 'AXButton',
          expectedEffect: 'in-scope-window-opened',
          match: { controlIdentifier: 'NewNoteButton' },
        },
        {
          bundleId: 'com.apple.Notes',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '9999.99',
          action: 'press',
          controlRole: 'AXMenuItem',
          expectedEffect: 'in-window-item-created',
          expectedTargetIdentifier: 'Note Body Text View',
          match: {
            exactStaticLabels: [
              'File > New Note',
              '文件 > 新建备忘录',
            ],
          },
        },
        {
          bundleId: 'com.apple.Notes',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '99.99',
          action: 'press',
          controlRole: 'AXDisclosureTriangle',
          expectedEffect: 'disclosure-expanded-flip',
          match: { controlIdentifier: 'FolderDisclosureTriangle' },
        },
        {
          bundleId: 'com.kingsoft.wpsoffice.mac',
          signingTeam: 'YK4WKE5WAM',
          minVersion: '1.0',
          maxVersion: '9999.99',
          action: 'press',
          controlRole: 'AXMenuItem',
          expectedEffect: 'in-scope-window-opened',
          match: {
            exactStaticLabels: [
              'Slide Show > Play',
              'Slide Show > Play from Start',
              'Slide Show > Play from Current Slide',
              '幻灯片放映 > 播放',
              '幻灯片放映 > 从头开始',
              '幻灯片放映 > 从当前幻灯片开始',
            ],
          },
        },
        {
          bundleId: 'com.apple.iWork.Keynote',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '9999.99',
          action: 'press',
          controlRole: 'AXButton',
          expectedEffect: 'in-scope-window-opened',
          match: { exactStaticLabels: ['Play', '播放'] },
        },
        {
          bundleId: 'com.apple.iWork.Keynote',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '9999.99',
          action: 'press',
          controlRole: 'AXMenuItem',
          expectedEffect: 'in-scope-window-opened',
          match: { exactStaticLabels: ['Play > Play Slideshow', '播放 > 播放幻灯片'] },
        },
        {
          bundleId: 'com.microsoft.Powerpoint',
          signingTeam: 'UBF8T346G9',
          minVersion: '1.0',
          maxVersion: '9999.99',
          action: 'press',
          controlRole: 'AXButton',
          expectedEffect: 'in-scope-window-opened',
          match: { exactStaticLabels: ['Play from Start', 'Slide Show', '从头开始', '幻灯片放映'] },
        },
        {
          bundleId: 'com.microsoft.Powerpoint',
          signingTeam: 'UBF8T346G9',
          minVersion: '1.0',
          maxVersion: '9999.99',
          action: 'press',
          controlRole: 'AXMenuItem',
          expectedEffect: 'in-scope-window-opened',
          match: {
            exactStaticLabels: [
              'Slide Show > Play from Start',
              'Slide Show > Play from Current Slide',
              '幻灯片放映 > 从头开始',
              '幻灯片放映 > 从当前幻灯片开始',
            ],
          },
        },
      ],
      editAllowlist: [
        ...[
          'fixture-dept-field',
          'fixture-contact-field',
          'fixture-notes-field',
        ].map(controlIdentifier => ({
          bundleId: 'dev.octopus.assist.two-window-fixture',
          signingTeam: team,
          minVersion: '1.0',
          maxVersion: '1.0',
          controlRole: 'AXTextField',
          controlIdentifier,
        })),
        {
          bundleId: 'com.apple.TextEdit',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '99.99',
          controlRole: 'AXTextArea',
        },
        {
          bundleId: 'com.apple.TextEdit',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '99.99',
          controlRole: 'AXTextField',
        },
        {
          bundleId: 'com.apple.Notes',
          signingTeam: 'apple',
          minVersion: '1.0',
          maxVersion: '99.99',
          controlRole: 'AXTextArea',
        },
        {
          bundleId: '*',
          signingTeam: '*',
          minVersion: '0.0',
          maxVersion: '9999.99',
          controlRole: 'AXTextArea',
        },
        {
          bundleId: '*',
          signingTeam: '*',
          minVersion: '0.0',
          maxVersion: '9999.99',
          controlRole: 'AXTextField',
        },
      ],
      approvedRoutes: [
        {
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
          adapterId: 'llm-deepseek',
          credentialRef: 'DEEPSEEK_API_KEY',
          allowLoopbackHttp: false,
        },
      ],
    },
  }
}

/**
 * Compile `octopus-assist-helper` and `octopus-assist-diagnostic-fixture` into `outDir`,
 * stage sealed `locales/{en,zh}.json` and `manifest.json` into `resourcesOutDir` (defaults to `outDir`).
 * Separating Mach-O binaries (`Contents/Helpers/`) from non-code JSON (`Contents/Resources/resources/assist/`)
 * is required by Apple TN2206 so outer bundle sealing passes `codesign --verify --deep --strict`.
 * @param {string} outDir
 * @param {Array<{ relPath: string; absPath: string }>} [extraManifestFiles]
 * @param {string} [resourcesOutDir]
 * @param {{ allowTestHarness?: boolean; readinessDiagnosticSealedPolicy?: boolean; pilotSealedPolicy?: boolean; fixtureSigningTeam?: string }} [options]
 */
export function buildAssistHelper(outDir, extraManifestFiles = [], resourcesOutDir = outDir, options = {}) {
  if (options.allowTestHarness === true && (options.readinessDiagnosticSealedPolicy === true || options.pilotSealedPolicy === true)) {
    throw new Error('Cannot combine sealed policy flags with --allow-test-harness')
  }
  if (options.readinessDiagnosticSealedPolicy === true && options.pilotSealedPolicy === true) {
    throw new Error('Cannot combine --readiness-diagnostic-sealed-policy with --pilot-sealed-policy')
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(`Octopus desktop assistance native helper targets darwin-arm64 (got ${process.platform}-${process.arch})`)
  }

  const i18nCheck = validateSealedI18n(NATIVE_ASSIST_DIR)
  mkdirSync(outDir, { recursive: true })
  mkdirSync(resourcesOutDir, { recursive: true })
  const objDir = mkdtempSync(join(tmpdir(), 'octopus-assist-build-'))

  try {
    const coreDir = join(NATIVE_ASSIST_DIR, 'core')
    const swiftDir = join(NATIVE_ASSIST_DIR, 'swift')
    const diagDir = join(NATIVE_ASSIST_DIR, 'diagnostic')
    const ipcObj = join(objDir, 'assist_ipc.o')
    const axObj = join(objDir, 'assist_ax.o')

    runTool(
      'clang',
      ['-O3', '-Wall', '-Wextra', '-arch', 'arm64', '-c', join(coreDir, 'assist_ipc.c'), '-o', ipcObj],
      'clang assist_ipc.c',
    )
    runTool(
      'clang',
      ['-O3', '-Wall', '-Wextra', '-fobjc-arc', '-arch', 'arm64', '-c', join(coreDir, 'assist_ax.m'), '-o', axObj],
      'clang assist_ax.m',
    )

    const helperOut = join(outDir, 'octopus-assist-helper')
    const swiftFlags = [
      '-O',
      '-target', 'arm64-apple-macosx13.0',
      ...(options.allowTestHarness === true ? ['-D', 'OCTOPUS_ALLOW_TEST_HARNESS'] : []),
      '-import-objc-header', join(coreDir, 'assist_core.h'),
      join(swiftDir, 'MacOSCompat.swift'),
      join(swiftDir, 'SealedI18n.swift'),
      join(swiftDir, 'DrawGeometry.swift'),
      join(swiftDir, 'CaptureMask.swift'),
      join(swiftDir, 'AssistUI.swift'),
      join(swiftDir, 'main.swift'),
      ipcObj,
      axObj,
      '-framework', 'AppKit',
      '-framework', 'SwiftUI',
      '-framework', 'ApplicationServices',
      '-framework', 'Security',
      '-framework', 'CoreGraphics',
      '-framework', 'ImageIO',
      '-framework', 'UniformTypeIdentifiers',
      '-framework', 'AVFoundation',
      '-framework', 'Carbon',
      '-Xlinker', '-weak_framework',
      '-Xlinker', 'ScreenCaptureKit',
      '-Xlinker', '-sectcreate',
      '-Xlinker', '__TEXT',
      '-Xlinker', '__info_plist',
      '-Xlinker', join(NATIVE_ASSIST_DIR, 'Info.plist'),
      '-o', helperOut,
    ]
    runTool('swiftc', swiftFlags, 'swiftc octopus-assist-helper')

    const diagOut = join(outDir, 'octopus-assist-diagnostic-fixture')
    runTool(
      'swiftc',
      [
        '-O',
        '-target', 'arm64-apple-macosx13.0',
        '-import-objc-header', join(coreDir, 'assist_core.h'),
        join(diagDir, 'main.swift'),
        ipcObj,
        axObj,
        '-framework', 'AppKit',
        '-framework', 'ApplicationServices',
        '-framework', 'Security',
        '-framework', 'CoreGraphics',
        '-Xlinker', '-sectcreate',
        '-Xlinker', '__TEXT',
        '-Xlinker', '__info_plist',
        '-Xlinker', join(NATIVE_ASSIST_DIR, 'DiagnosticInfo.plist'),
        '-o', diagOut,
      ],
      'swiftc octopus-assist-diagnostic-fixture',
    )

    const localesOut = join(resourcesOutDir, 'locales')
    mkdirSync(localesOut, { recursive: true })
    cpSync(join(NATIVE_ASSIST_DIR, 'locales/en.json'), join(localesOut, 'en.json'))
    cpSync(join(NATIVE_ASSIST_DIR, 'locales/zh.json'), join(localesOut, 'zh.json'))

    const manifestFiles = {
      'locales/en.json': sha256File(join(localesOut, 'en.json')),
      'locales/zh.json': sha256File(join(localesOut, 'zh.json')),
    }
    let fixtureAppPath
    if (options.readinessDiagnosticSealedPolicy === true) {
      if (!existsSync(TWO_WINDOW_FIXTURE_SWIFT)) {
        throw new Error(`Missing disposable two-window fixture source: ${TWO_WINDOW_FIXTURE_SWIFT}`)
      }
      const fixtureOutDir = join(resourcesOutDir, 'fixture')
      mkdirSync(fixtureOutDir, { recursive: true })
      const stagedFixtureSwift = join(fixtureOutDir, 'two-window-fixture.swift')
      cpSync(TWO_WINDOW_FIXTURE_SWIFT, stagedFixtureSwift)
      manifestFiles['fixture/two-window-fixture.swift'] = sha256File(stagedFixtureSwift)

      const appName = 'OctopusTwoWindowFixture'
      const bundleId = 'dev.octopus.assist.two-window-fixture'
      const appDir = join(fixtureOutDir, `${appName}.app`)
      const macosDir = join(appDir, 'Contents/MacOS')
      mkdirSync(macosDir, { recursive: true })
      const exePath = join(macosDir, appName)
      runTool(
        'swiftc',
        ['-O', '-target', 'arm64-apple-macosx13.0', TWO_WINDOW_FIXTURE_SWIFT, '-o', exePath],
        'swiftc OctopusTwoWindowFixture',
      )
      runTool('/bin/chmod', ['755', exePath], 'chmod OctopusTwoWindowFixture')
      const plistPath = join(appDir, 'Contents/Info.plist')
      writeFileSync(
        plistPath,
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
          '<plist version="1.0"><dict>',
          `  <key>CFBundleExecutable</key><string>${appName}</string>`,
          `  <key>CFBundleIdentifier</key><string>${bundleId}</string>`,
          `  <key>CFBundleName</key><string>${appName}</string>`,
          '  <key>CFBundlePackageType</key><string>APPL</string>',
          '  <key>CFBundleShortVersionString</key><string>1.0</string>',
          '  <key>CFBundleVersion</key><string>1.0</string>',
          '</dict></plist>',
          '',
        ].join('\n'),
      )
      runTool(
        '/usr/bin/codesign',
        ['--force', '--sign', '-', '--timestamp=none', appDir],
        'codesign OctopusTwoWindowFixture.app',
      )
      runTool(
        '/usr/bin/codesign',
        ['--verify', '--strict', appDir],
        'verify OctopusTwoWindowFixture.app',
      )
      manifestFiles['fixture/OctopusTwoWindowFixture.app/Contents/Info.plist'] = sha256File(plistPath)
      manifestFiles['fixture/OctopusTwoWindowFixture.app/Contents/MacOS/OctopusTwoWindowFixture'] = sha256File(exePath)
      fixtureAppPath = appDir
    }
    for (const extra of extraManifestFiles) {
      if (!existsSync(extra.absPath)) {
        throw new Error(`Missing manifest input file: ${extra.absPath}`)
      }
      manifestFiles[extra.relPath] = sha256File(extra.absPath)
    }

    const manifestPath = join(resourcesOutDir, 'manifest.json')
    const manifestPayload = options.readinessDiagnosticSealedPolicy === true
      ? {
        schemaVersion: 1,
        ...createReadinessManifestMetadata(options.fixtureSigningTeam ?? 'adhoc'),
        files: manifestFiles,
      }
      : options.pilotSealedPolicy === true
        ? {
          schemaVersion: 1,
          ...createPilotManifestMetadata(options.fixtureSigningTeam ?? 'adhoc'),
          files: manifestFiles,
        }
        : { schemaVersion: 1, files: manifestFiles }
    writeFileSync(
      manifestPath,
      `${JSON.stringify(manifestPayload, null, 2)}\n`,
    )

    return {
      helperPath: helperOut,
      diagnosticPath: diagOut,
      manifestPath,
      localesDir: localesOut,
      i18nKeyCount: i18nCheck.keyCount,
      allowTestHarness: options.allowTestHarness === true,
      readinessDiagnosticSealedPolicy: options.readinessDiagnosticSealedPolicy === true,
      pilotSealedPolicy: options.pilotSealedPolicy === true,
      ...(fixtureAppPath === undefined ? {} : { fixtureAppPath }),
      unsignedHelperSha256: sha256File(helperOut),
      unsignedDiagnosticSha256: sha256File(diagOut),
    }
  } finally {
    rmSync(objDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  let outDir = ''
  let resourcesOutDir = ''
  let allowTestHarness = false
  let readinessDiagnosticSealedPolicy = false
  let pilotSealedPolicy = false
  let fixtureSigningTeam = 'adhoc'
  const extra = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') {
      outDir = resolve(argv[++i] ?? '')
    } else if (argv[i] === '--resources-out') {
      resourcesOutDir = resolve(argv[++i] ?? '')
    } else if (argv[i] === '--allow-test-harness') {
      allowTestHarness = true
    } else if (argv[i] === '--readiness-diagnostic-sealed-policy') {
      readinessDiagnosticSealedPolicy = true
    } else if (argv[i] === '--pilot-sealed-policy') {
      pilotSealedPolicy = true
    } else if (argv[i] === '--fixture-signing-team') {
      fixtureSigningTeam = String(argv[++i] ?? '').trim()
      if (!fixtureSigningTeam) throw new Error('--fixture-signing-team requires a non-empty value')
    } else if (argv[i] === '--include-js') {
      const spec = argv[++i] ?? ''
      const sep = spec.indexOf(':')
      if (sep <= 0) throw new Error(`Invalid --include-js spec: ${spec}`)
      extra.push({ relPath: spec.slice(0, sep), absPath: resolve(spec.slice(sep + 1)) })
    } else if (argv[i] === '--validate-i18n-only') {
      const check = validateSealedI18n(NATIVE_ASSIST_DIR)
      process.stdout.write(`assist-i18n OK: ${check.keyCount} keys verified\n`)
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`)
    }
  }
  if (!outDir) {
    process.stderr.write('Usage: node scripts/build-assist-helper.mjs --out <binDir> [--resources-out <resDir>] [--include-js rel:abs] [--allow-test-harness] [--readiness-diagnostic-sealed-policy|--pilot-sealed-policy] [--fixture-signing-team <team>]\n')
    process.exit(1)
  }
  const summary = buildAssistHelper(outDir, extra, resourcesOutDir || outDir, {
    allowTestHarness,
    readinessDiagnosticSealedPolicy,
    pilotSealedPolicy,
    fixtureSigningTeam,
  })
  process.stdout.write(`build-assist-helper OK: ${JSON.stringify(summary)}\n`)
}
