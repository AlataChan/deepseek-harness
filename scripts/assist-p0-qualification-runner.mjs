/**
 * Focused operator-supervised P0 qualification runner for Octopus Desktop Assistance.
 *
 * Strictly pins all live qualification launches to the isolated, signed disposable two-window
 * fixture application (`dev.octopus.assist.two-window-fixture` v1.0) and routes every task
 * through the installed `.app`'s seeded Host (`DesktopAssistService.launchTask`), signed
 * supervisor/helper/native confirmation bar, and sealed worker.
 *
 * Invariants:
 * - Never accepts synthetic pass flags, static event files, arbitrary fixture targets/args,
 *   or `--allow-test-harness` builds.
 * - Never automates TCC permission changes, never sends raw PID or process-group signals,
 *   and always joins/reaps owned fixture descendants on every exit path.
 * - Unattended `--assist-only` runs gracefully skip all 6 interactive scenarios with nonzero
 *   verifier status; explicit `--assist-qualify` runs real precondition probes and invokes the
 *   seeded Host consumer only when genuine interactive + sealed readiness prerequisites hold.
 */

import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TWO_WINDOW_FIXTURE_SWIFT = join(
  REPO_ROOT,
  'packages/experimental/desktop-operation/tests/p0/two-window-fixture.swift',
)

/** Exact immutable disposable two-window fixture identity. */
export const QUALIFICATION_FIXTURE_BUNDLE_ID = 'dev.octopus.assist.two-window-fixture'
export const QUALIFICATION_FIXTURE_APP_NAME = 'OctopusTwoWindowFixture'
export const QUALIFICATION_FIXTURE_VERSION = '1.0'
export const QUALIFICATION_FIXTURE_DOCUMENTS = Object.freeze([
  'file:///private/tmp/octopus-fixture/form.draft',
  'file:///private/tmp/octopus-fixture/contact.draft',
])

/** Exact 6 interactive/hardware line-266 case IDs. */
export const QUALIFICATION_SCENARIO_IDS = Object.freeze([
  'line266-human-origin-native-start-and-two-window-edit',
  'line266-human-origin-guide-next-and-takeover-resume',
  'line266-tcc-permission-permutations-and-revocation',
  'line266-dual-display-and-two-session-isolation',
  'line266-tauri-shell-hang-and-crash-recovery',
  'line266-delayed-setter-and-user-interference',
])

/**
 * Parse and strictly validate CLI arguments for `scripts/verify-desktop-operation-macos-installed.mjs`.
 * Rejects unknown options, incompatible mode combinations, and any arbitrary fixture or mock flags.
 * @param {readonly string[]} argv
 * @returns {{
 *   mode: 'cua' | 'assist-smoke' | 'assist-only' | 'assist-qualify'
 *   appTarget: string
 *   scenarioId?: string
 *   fixtureSigningTeam: string
 * }}
 */
export function parseAssistVerifyCliArgs(argv) {
  let assistOnly = false
  let assistSmoke = false
  let assistQualify = false
  let scenarioId
  let fixtureSigningTeam = 'adhoc'
  const positional = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--assist-only') {
      assistOnly = true
    } else if (arg === '--assist-smoke') {
      assistSmoke = true
    } else if (arg === '--assist-qualify') {
      assistQualify = true
    } else if (arg === '--scenario') {
      const val = argv[++i]
      if (typeof val !== 'string' || !QUALIFICATION_SCENARIO_IDS.includes(val)) {
        throw new Error(
          `Invalid --scenario value ${JSON.stringify(val ?? '')}; expected one of: ${QUALIFICATION_SCENARIO_IDS.join(', ')}`,
        )
      }
      scenarioId = val
    } else if (arg === '--fixture-signing-team') {
      const val = String(argv[++i] ?? '').trim()
      if (val.length === 0) {
        throw new Error('--fixture-signing-team requires a non-empty value')
      }
      fixtureSigningTeam = val
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown or unsupported option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  const activeModes = [assistSmoke, assistOnly, assistQualify].filter(Boolean).length
  if (activeModes > 1) {
    throw new Error('Incompatible flags: choose at most one of --assist-smoke, --assist-only, or --assist-qualify')
  }
  if ((scenarioId !== undefined || fixtureSigningTeam !== 'adhoc') && !assistQualify) {
    throw new Error('--scenario and --fixture-signing-team are only valid with --assist-qualify')
  }
  const appTarget = positional[0]
  if (!appTarget || positional.length > 1) {
    throw new Error(
      'Usage: node scripts/verify-desktop-operation-macos-installed.mjs [--assist-smoke|--assist-only|--assist-qualify [--scenario <id>] [--fixture-signing-team <team>]] <path/to/octopus_DSH.app>',
    )
  }

  const mode = assistSmoke
    ? 'assist-smoke'
    : assistOnly
      ? 'assist-only'
      : assistQualify
        ? 'assist-qualify'
        : 'cua'

  return {
    mode,
    appTarget,
    ...(scenarioId === undefined ? {} : { scenarioId }),
    fixtureSigningTeam,
  }
}

/**
 * Parse `system_profiler SPDisplaysDataType -json` output into distinct physical display records.
 * @param {string} rawJson
 * @returns {Array<{ displayId: string; width: number; height: number }>}
 */
export function parseDisplayTopologyJson(rawJson) {
  try {
    const parsed = JSON.parse(rawJson)
    const gpus = Array.isArray(parsed?.SPDisplaysDataType) ? parsed.SPDisplaysDataType : []
    const displays = []
    let idx = 0
    for (const gpu of gpus) {
      const ndrvs = Array.isArray(gpu?.spdisplays_ndrvs) ? gpu.spdisplays_ndrvs : []
      for (const d of ndrvs) {
        idx += 1
        const rawId = typeof d?._spdisplays_displayID === 'string' && d._spdisplays_displayID.trim().length > 0
          ? d._spdisplays_displayID.trim()
          : typeof d?._name === 'string' && d._name.trim().length > 0
            ? `${d._name.trim()}#${String(idx)}`
            : `display-${String(idx)}`
        const resStr = String(d?._spdisplays_pixels ?? d?._spdisplays_resolution ?? '')
        const m = /(\d+)\s*x\s*(\d+)/i.exec(resStr)
        displays.push({
          displayId: rawId,
          width: m ? Number(m[1]) : 0,
          height: m ? Number(m[2]) : 0,
        })
      }
    }
    return displays
  } catch (_parseErr) {
    /* Malformed display JSON degrades to an empty topology rather than manufacturing displays. */
    return []
  }
}

/**
 * Probe physical display topology on macOS without mutating system state.
 * @param {(cmd: string, args: string[], opts: object) => { status: number | null; stdout: string }} [runSync]
 * @returns {Array<{ displayId: string; width: number; height: number }>}
 */
export function probeMacosDisplayTopology(runSync = spawnSync) {
  const res = runSync('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (res.status !== 0) return []
  return parseDisplayTopologyJson(res.stdout ?? '')
}

/**
 * Extract exact app version, helper CDHash, seal status, and readiness profile marker from an
 * installed `.app` bundle using real OS probes (`Info.plist`, `codesign`, `helper --verify-seal`).
 * @param {{
 *   appPath: string
 *   helperBin: string
 *   manifestPath: string
 *   signingMode: 'internal-adhoc' | 'public-developer-id'
 *   teamId?: string
 *   runSync?: typeof spawnSync
 *   readText?: (path: string) => string
 * }} input
 */
export function inspectInstalledBuildIdentity(input) {
  const runSync = input.runSync ?? spawnSync
  const readText = input.readText ?? (p => readFileSync(p, 'utf8'))

  let appVersion = ''
  const plistPath = join(input.appPath, 'Contents/Info.plist')
  if (existsSync(plistPath) || input.readText !== undefined) {
    try {
      const plist = readText(plistPath)
      const shortMatch = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)
      const bundleMatch = /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)
      const shortVer = shortMatch?.[1]?.trim() ?? ''
      const bundleVer = bundleMatch?.[1]?.trim() ?? ''
      appVersion = shortVer && bundleVer && shortVer !== bundleVer
        ? `${shortVer} (${bundleVer})`
        : (shortVer || bundleVer)
    } catch (_plistErr) {
      /* Missing or unreadable Info.plist fails closed with empty appVersion. */
    }
  }

  let helperCdHash = ''
  const csRes = runSync('/usr/bin/codesign', ['--display', '--verbose=4', input.helperBin], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (csRes.status === 0) {
    const combined = `${csRes.stdout ?? ''}\n${csRes.stderr ?? ''}`
    const cdMatch = /^CDHash=([0-9a-f]{40,})/im.exec(combined)
    if (cdMatch) helperCdHash = cdMatch[1].toLowerCase()
  }

  const teamArgs = input.teamId === undefined ? [] : ['--team-id', input.teamId]
  const sealRes = runSync(
    input.helperBin,
    ['--verify-seal', '--signing-mode', input.signingMode, ...teamArgs, '--require-js-closure', '--manifest', input.manifestPath],
    { encoding: 'utf8', timeout: 10_000, env: {} },
  )
  let manifestVerified = false
  let allowTestHarness = true
  if (sealRes.status === 0) {
    try {
      const parsed = JSON.parse(sealRes.stdout ?? '')
      manifestVerified = parsed.ok === true && parsed.manifestOk === true
      allowTestHarness = parsed.allowTestHarness !== false
    } catch (_sealErr) {
      /* Malformed JSON from helper fails closed. */
    }
  }

  let readinessProfilePresent = false
  try {
    const manifestObj = JSON.parse(readText(input.manifestPath))
    readinessProfilePresent = manifestObj?.sealedDiagnosticProfile === 'p0-two-window-fixture-v1'
  } catch (_manErr) {
    /* Absent or malformed manifest keeps readinessProfilePresent=false. */
  }

  return {
    appVersion,
    signingMode: input.signingMode,
    ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
    helperCdHash,
    allowTestHarness,
    manifestVerified,
    readinessProfilePresent,
  }
}

function parseCodesignFixtureIdentity(output) {
  let bundleId = ''
  let signingTeam = ''
  const idMatch = /^Identifier=(.+)$/m.exec(output)
  if (idMatch) bundleId = idMatch[1].trim()
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(output)
  if (teamMatch) {
    const raw = teamMatch[1].trim()
    signingTeam = raw === 'not set' ? 'adhoc' : raw
  }
  return { bundleId, signingTeam }
}

function parseFixtureStateSnapshot(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (
      typeof parsed !== 'object'
      || parsed === null
      || typeof parsed.pid !== 'number'
      || typeof parsed.secureReadCounter !== 'number'
      || typeof parsed.deptValue !== 'string'
      || typeof parsed.contactValue !== 'string'
      || !Array.isArray(parsed.documents)
      || !parsed.documents.every(d => typeof d === 'string')
    ) {
      return undefined
    }
    return {
      pid: parsed.pid,
      secureReadCounter: parsed.secureReadCounter,
      deptValue: parsed.deptValue,
      contactValue: parsed.contactValue,
      documents: parsed.documents,
    }
  } catch (_parseErr) {
    /* Missing or malformed fixture state.json fails closed as undefined. */
    return undefined
  }
}

/**
 * Spawn the isolated, signed arm64 disposable `OctopusTwoWindowFixture.app` (preferring an
 * explicit sealed `fixtureAppPath` when provided, otherwise compiling and ad-hoc signing inside
 * a private scratch directory) with strictly bounded safe arguments (never arbitrary args).
 * Parses complete newline-terminated `READY <pid>` lines matching `child.pid`, verifies real
 * `lipo -archs` (`arm64`) and `codesign --display` identity (never trusting caller-supplied team
 * strings), and returns an owned handle whose `terminateAndJoin` ALWAYS joins/reaps the child
 * process without raw `process.kill(pid)` or process-group signals.
 * @param {{
 *   delayedAxMs?: number
 *   fixtureAppPath?: string
 *   spawnFn?: typeof spawn
 *   spawnSyncFn?: typeof spawnSync
 * }} [options]
 */
export async function launchOwnedDisposableTwoWindowFixture(options = {}) {
  const delayedAxMs = options.delayedAxMs ?? 0
  if (!Number.isInteger(delayedAxMs) || delayedAxMs < 0 || delayedAxMs > 5000) {
    throw new Error(`Invalid delayedAxMs=${String(delayedAxMs)} (expected integer 0..5000)`)
  }
  const runSync = options.spawnSyncFn ?? spawnSync
  const spawnChild = options.spawnFn ?? spawn
  const scratch = mkdtempSync(join(tmpdir(), 'octopus-p0-fixture-'))
  let child
  let exitedPromise

  const cleanupScratch = () => {
    try {
      rmSync(scratch, { recursive: true, force: true })
    } catch (_rmErr) {
      /* Best-effort scratch cleanup after child exit. */
    }
  }

  try {
    let appDir
    let exePath
    if (options.fixtureAppPath !== undefined) {
      appDir = options.fixtureAppPath
      exePath = join(appDir, 'Contents/MacOS', QUALIFICATION_FIXTURE_APP_NAME)
    } else {
      const compiledBin = join(scratch, QUALIFICATION_FIXTURE_APP_NAME)
      const compileRes = runSync('swiftc', ['-O', TWO_WINDOW_FIXTURE_SWIFT, '-o', compiledBin], {
        encoding: 'utf8',
        timeout: 60_000,
      })
      if (compileRes.status !== 0) {
        throw new Error(`swiftc failed for two-window-fixture.swift: ${compileRes.stderr || compileRes.stdout}`)
      }

      appDir = join(scratch, `${QUALIFICATION_FIXTURE_APP_NAME}.app`)
      const macosDir = join(appDir, 'Contents/MacOS')
      mkdirSync(macosDir, { recursive: true })
      exePath = join(macosDir, QUALIFICATION_FIXTURE_APP_NAME)
      cpSync(compiledBin, exePath)
      runSync('chmod', ['755', exePath], { encoding: 'utf8' })
      writeFileSync(
        join(appDir, 'Contents/Info.plist'),
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
          '<plist version="1.0"><dict>',
          `  <key>CFBundleExecutable</key><string>${QUALIFICATION_FIXTURE_APP_NAME}</string>`,
          `  <key>CFBundleIdentifier</key><string>${QUALIFICATION_FIXTURE_BUNDLE_ID}</string>`,
          `  <key>CFBundleName</key><string>${QUALIFICATION_FIXTURE_APP_NAME}</string>`,
          '  <key>CFBundlePackageType</key><string>APPL</string>',
          `  <key>CFBundleShortVersionString</key><string>${QUALIFICATION_FIXTURE_VERSION}</string>`,
          `  <key>CFBundleVersion</key><string>${QUALIFICATION_FIXTURE_VERSION}</string>`,
          '</dict></plist>',
          '',
        ].join('\n'),
      )

      const signRes = runSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', appDir], {
        encoding: 'utf8',
        timeout: 15_000,
      })
      if (signRes.status !== 0) {
        throw new Error(`codesign failed for disposable fixture: ${signRes.stderr || signRes.stdout}`)
      }
    }

    const lipoRes = runSync('/usr/bin/lipo', ['-archs', exePath], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    const archTokens = lipoRes.status === 0 ? (lipoRes.stdout ?? '').trim().split(/\s+/).filter(Boolean) : []
    const arch = archTokens.length === 1 && archTokens[0] === 'arm64' ? 'arm64' : (archTokens.join(',') || 'unknown')

    const verifySignRes = runSync('/usr/bin/codesign', ['--verify', '--strict', appDir], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    const displaySignRes = runSync('/usr/bin/codesign', ['--display', '--verbose=4', appDir], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    const parsedCs = displaySignRes.status === 0
      ? parseCodesignFixtureIdentity(`${displaySignRes.stdout ?? ''}\n${displaySignRes.stderr ?? ''}`)
      : { bundleId: '', signingTeam: '' }

    const eventLogPath = join(scratch, 'events.jsonl')
    const stateFilePath = join(scratch, 'state.json')
    const fixedArgs = [
      '--event-log',
      eventLogPath,
      '--state-file',
      stateFilePath,
      ...(delayedAxMs > 0 ? ['--delayed-ax-ms', String(delayedAxMs)] : []),
    ]

    child = spawnChild(exePath, fixedArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
    exitedPromise = new Promise((resolveExit) => {
      child.once('error', () => resolveExit())
      child.once('exit', () => resolveExit())
    })

    const readyPid = await new Promise((resolveReady, rejectReady) => {
      let buf = ''
      let settled = false
      const finishOk = (pid) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveReady(pid)
      }
      const finishErr = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectReady(err)
      }
      const timer = setTimeout(() => finishErr(new Error('disposable two-window fixture READY timeout')), 10_000)
      child.stdout?.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, '')
          buf = buf.slice(nl + 1)
          const m = /^READY (\d+)$/.exec(line)
          if (m) {
            const parsedPid = Number(m[1])
            if (typeof child.pid === 'number' && parsedPid !== child.pid) {
              finishErr(new Error(`disposable fixture READY PID ${String(parsedPid)} does not match child.pid ${String(child.pid)}`))
              return
            }
            finishOk(parsedPid)
            return
          }
          nl = buf.indexOf('\n')
        }
      })
      child.once('error', (err) => finishErr(err))
      child.once('exit', (code) => finishErr(new Error(`disposable two-window fixture exited early (${String(code)})`)))
    })

    const psRes = runSync('/bin/ps', ['-o', 'lstart=', '-p', String(readyPid)], {
      encoding: 'utf8',
      timeout: 3_000,
    })
    const startTime = psRes.status === 0 ? (psRes.stdout ?? '').trim() : ''

    const readState = () => {
      if (!existsSync(stateFilePath)) return undefined
      try {
        return parseFixtureStateSnapshot(readFileSync(stateFilePath, 'utf8'))
      } catch (_readErr) {
        return undefined
      }
    }
    const initialState = readState()

    return {
      pid: readyPid,
      eventLogPath,
      stateFilePath,
      probe: {
        pid: readyPid,
        startTime,
        executablePath: exePath,
        arch,
        bundleId: parsedCs.bundleId,
        signingTeam: parsedCs.signingTeam,
        version: QUALIFICATION_FIXTURE_VERSION,
        codeSignValid: verifySignRes.status === 0,
        documents: initialState === undefined ? [] : [...initialState.documents],
      },
      async readEventLog() {
        return existsSync(eventLogPath) ? readFileSync(eventLogPath, 'utf8') : ''
      },
      async readState() {
        return readState()
      },
      async terminateAndJoin(graceMs = 1500) {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGTERM')
            const killTimer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL')
              }
            }, Math.max(50, graceMs))
            killTimer.unref?.()
            try {
              await exitedPromise
            } finally {
              clearTimeout(killTimer)
            }
          }
        } finally {
          cleanupScratch()
        }
      },
    }
  } catch (err) {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch (_killErr) { /* child already exited */ }
      if (exitedPromise !== undefined) await exitedPromise
    }
    cleanupScratch()
    throw err
  }
}

/**
 * Evaluate the 6 interactive/hardware line-266 scenarios for `verifyInstalledMacosDesktopAssist`.
 * - When `operatorQualification !== true` (unattended `--assist-only`), performs ONLY safe OS
 *   precondition probes and gracefully skips all 6 scenarios with exact truthful details.
 * - When `operatorQualification === true` (`--assist-qualify`), inspects the installed build
 *   identity (`allowTestHarness === false`, `helperCdHash`, `appVersion`, `readinessProfilePresent`),
 *   verifies interactive operator TTY, and runs the seeded Host qualification controller whenever
 *   genuine sealed readiness + carrier prerequisites are present — failing closed on invalid build
 *   or evidence and never bypassing Tauri ancestry or default-off policy.
 * @param {{
 *   app: string
 *   helperBin: string
 *   manifestPath: string
 *   harnessNm: string
 *   signingMode: 'internal-adhoc' | 'public-developer-id'
 *   teamId?: string
 *   probe: { ok?: boolean; permissions?: { accessibility?: boolean; inputMonitoring?: boolean; screenRecording?: boolean } }
 *   operatorQualification?: boolean
 *   scenarioId?: string
 *   fixtureSigningTeam?: string
 *   isInteractiveTty?: boolean
 *   inspectBuild?: typeof inspectInstalledBuildIdentity
 *   probeDisplays?: typeof probeMacosDisplayTopology
 *   runController?: (input: {
 *     scenarioIds: readonly string[]
 *     buildIdentity: ReturnType<typeof inspectInstalledBuildIdentity>
 *     permissions: { accessibility: boolean; inputMonitoring: boolean; screenRecording: boolean }
 *     displays: Array<{ displayId: string; width: number; height: number }>
 *     fixtureSigningTeam: string
 *   }) => Promise<Array<{ id: string; required: true; status: 'passed' | 'failed' | 'skipped'; detail: string }>>
 * }} context
 * @returns {Promise<Array<{ id: string; required: true; status: 'passed' | 'failed' | 'skipped'; detail: string }>>}
 */
export async function evaluateInteractiveAssistScenarios(context) {
  const perms = {
    accessibility: context.probe?.permissions?.accessibility === true,
    inputMonitoring: context.probe?.permissions?.inputMonitoring === true,
    screenRecording: context.probe?.permissions?.screenRecording === true,
  }
  const displays = (context.probeDisplays ?? probeMacosDisplayTopology)()
  const detectedDisplays = Math.max(displays.length, 0)
  const tauriBin = join(context.app, 'Contents/MacOS/dsh-desktop')
  const tauriPresent = existsSync(tauriBin)
  const targetIds = context.scenarioId !== undefined
    ? [context.scenarioId]
    : [...QUALIFICATION_SCENARIO_IDS]

  const buildUnattendedSkip = (id) => {
    switch (id) {
      case 'line266-human-origin-native-start-and-two-window-edit':
        return {
          id,
          required: true,
          status: 'skipped',
          detail: `unattended run: pass --assist-qualify in an interactive readiness build to launch seeded Host + native Start + signed disposable two-window fixture with run-correlated field_write proof (ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, sr=${String(perms.screenRecording)})`,
        }
      case 'line266-human-origin-guide-next-and-takeover-resume':
        return {
          id,
          required: true,
          status: 'skipped',
          detail: `unattended run: pass --assist-qualify in an interactive readiness build to verify live human-origin Next / Take over / Resume on floating NativeControlBarView correlated to active run events (ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)})`,
        }
      case 'line266-tcc-permission-permutations-and-revocation':
        return {
          id,
          required: true,
          status: 'skipped',
          detail: `unattended run: requires isolated operator-managed TCC permission permutations and mid-task revocation without mutating host TCC (ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, sr=${String(perms.screenRecording)})`,
        }
      case 'line266-dual-display-and-two-session-isolation':
        return {
          id,
          required: true,
          status: 'skipped',
          detail: `unattended run: requires >= 2 physical displays + interactive --assist-qualify dual-session isolation run (detectedDisplays=${String(detectedDisplays)}, ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)})`,
        }
      case 'line266-tauri-shell-hang-and-crash-recovery':
        return {
          id,
          required: true,
          status: 'skipped',
          detail: `unattended run: requires isolated live signed Tauri shell hang + watchdog revocation/termination within monotonic bounds & replacement Companion SQLite recovery (ax=${String(perms.accessibility)}, tauriPresent=${String(tauriPresent)})`,
        }
      case 'line266-delayed-setter-and-user-interference':
        return {
          id,
          required: true,
          status: 'skipped',
          detail: `unattended run: requires interactive 100-trial live delayed-setter vs manual_user_edit matrix against signed disposable fixture with run-correlated conditional_refused/overwroteManualEdit=false proof (ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)})`,
        }
      default:
        return {
          id,
          required: true,
          status: 'failed',
          detail: `unknown qualification scenario id: ${id}`,
        }
    }
  }

  if (context.operatorQualification !== true) {
    return targetIds.map(buildUnattendedSkip)
  }

  const buildIdentity = (context.inspectBuild ?? inspectInstalledBuildIdentity)({
    appPath: context.app,
    helperBin: context.helperBin,
    manifestPath: context.manifestPath,
    signingMode: context.signingMode,
    ...(context.teamId === undefined ? {} : { teamId: context.teamId }),
  })

  if (buildIdentity.allowTestHarness || !buildIdentity.manifestVerified || buildIdentity.helperCdHash.length < 40 || buildIdentity.appVersion.length === 0) {
    const reason = buildIdentity.allowTestHarness
      ? 'refused qualification: installed helper was built with --allow-test-harness'
      : `refused qualification: invalid installed build identity (manifestVerified=${String(buildIdentity.manifestVerified)}, appVersion=${JSON.stringify(buildIdentity.appVersion)}, cdhashLen=${String(buildIdentity.helperCdHash.length)})`
    return targetIds.map(id => ({ id, required: true, status: 'failed', detail: reason }))
  }

  const interactiveTty = context.isInteractiveTty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)
  if (!interactiveTty) {
    return targetIds.map(id => ({
      id,
      required: true,
      status: 'skipped',
      detail: `operator qualification (--assist-qualify) requires an interactive TTY operator; unattended runs cannot manufacture physical passes (app=${buildIdentity.appVersion}, cdhash=${buildIdentity.helperCdHash.slice(0, 12)})`,
    }))
  }

  if (!buildIdentity.readinessProfilePresent) {
    return targetIds.map(id => ({
      id,
      required: true,
      status: 'skipped',
      detail: `installed .app (${buildIdentity.appVersion}, cdhash=${buildIdentity.helperCdHash.slice(0, 12)}) uses default-off production manifest (sealedDiagnosticProfile absent); rebuild internal-readiness artifact with build-assist-helper.mjs --readiness-diagnostic-sealed-policy rather than overriding policy via env or profile`,
    }))
  }

  if (context.runController !== undefined) {
    return context.runController({
      scenarioIds: targetIds,
      buildIdentity,
      permissions: perms,
      displays,
      fixtureSigningTeam: context.fixtureSigningTeam ?? 'adhoc',
    })
  }

  /* Default live controller path: instantiate the installed .app's REAL DesktopAssistService
     with real Darwin carrier ancestry + AX liveness + teardown ops and wire directly to
     createReadinessQualificationController. Standalone terminals without signed Tauri parent
     ancestry still fail closed / skip with CARRIER_ANCESTRY_UNVERIFIED rather than bypassing
     ancestry, while Tauri-parented processes execute the full live fixture + Host pipeline. */
  const desktopOpEntry = join(
    context.harnessNm,
    '@deepseek-ai/dsh-experimental-desktop-operation/lib/index.js',
  )
  if (!existsSync(desktopOpEntry)) {
    return targetIds.map(id => ({
      id,
      required: true,
      status: 'failed',
      detail: `missing sealed desktop-operation library at ${desktopOpEntry}`,
    }))
  }
  const desktopOp = await import(pathToFileURL(desktopOpEntry).href)
  const sealedNodePath = join(context.app, 'Contents/Resources/resources/node')
  const dshHome = () => process.env.DSH_HOME && process.env.DSH_HOME.startsWith('/')
    ? process.env.DSH_HOME
    : join(process.env.HOME ?? tmpdir(), '.dsh')
  const service = new desktopOp.DesktopAssistService(
    {},
    [],
    {
      execPath: () => sealedNodePath,
      env: () => process.env,
      dshHome,
      platform: () => process.platform,
      arch: () => process.arch,
      teardownOps: desktopOp.DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
      verifyCarrierAncestry: desktopOp.verifyDarwinCarrierAncestry,
      resolveAxCarrierLiveness: desktopOp.createDarwinAxCarrierLivenessChannel,
    },
  )
  const controller = desktopOp.createReadinessQualificationController(service, {
    execPath: sealedNodePath,
    dshHome,
    signingMode: buildIdentity.signingMode,
    ...(buildIdentity.teamId === undefined ? {} : { expectedTeamId: buildIdentity.teamId }),
    fixtureSigningTeam: context.fixtureSigningTeam ?? 'adhoc',
  })
  if (controller === undefined) {
    return targetIds.map(id => ({
      id,
      required: true,
      status: 'failed',
      detail: `installed .app at ${context.app} did not resolve a sealed readiness controller`,
    }))
  }
  const results = []
  for (const id of targetIds) {
    results.push(await controller.runScenario(id))
  }
  return results
}
