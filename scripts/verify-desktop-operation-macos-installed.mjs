#!/usr/bin/env node
/**
 * Installed macOS `.app` acceptance verifier for `desktop-operation` (`backend: 'cua-driver'`).
 *
 * Operates strictly inside isolated temporary `HOME` / `DSH_HOME` / `OCTOPUS_APP_DATA` directories
 * (never touches `/Applications/octopus_DSH.app`, personal `~/.dsh`, or OS TCC permissions):
 * 1. Upgrades over a simulated prior Octopus install with unmodified `skills/agent-desktop/SKILL.md`:
 *    verifies `InstalledCompanionRunner` registers `desktop-operation` with truthful Chinese status
 *    and deletes the unmodified legacy `agent-desktop` skill copy.
 * 2. Upgrades over a second isolated profile with user-edited `skills/agent-desktop/SKILL.md` + custom skill:
 *    verifies both user files remain intact.
 * 3. Drives the installed `node` + `supervisor.js` + `native/cua-driver` (`mcp --direct`) against
 *    benign Swift background/foreground fixtures (`OctopusStage0Controls` behind `OctopusStage0FocusHolder`),
 *    verifying 56-tool discovery, leased non-prompting `check_permissions({ prompt: false })`,
 *    second-session `SHARED_DESKTOP_LEASE_HELD` rejection with zero second driver process,
 *    background `get_window_state` + sequential `element_token` click + `verify_state` with zero focus steal,
 *    and clean lease release on close.
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { InstalledCompanionRunner, validateInstalledTarget } from './verify-dsh-context-installed-flows.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_NAME = '@deepseek-ai/dsh-experimental-desktop-operation'
const BENIGN_FIXTURE_SWIFT = join(
  REPO_ROOT,
  'packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift',
)

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function installDesktopOperationIntoProfile(bundle, home, backend = 'cua-driver') {
  const runner = new InstalledCompanionRunner(bundle, home, join(home, 'workspace'))
  mkdirSync(join(home, 'workspace'), { recursive: true })
  runner.seedProfile()
  const profileDir = join(home, '.dsh', 'profiles', 'desktop')
  const pluginSrc = join(bundle.pluginRoot, PLUGIN_NAME)
  const installRes = spawnSync(
    bundle.node,
    [
      join(REPO_ROOT, 'scripts/seed-desktop-profile-plugin.mjs'),
      'install',
      '--from',
      pluginSrc,
      '--profile-dir',
      profileDir,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(installRes.status, 0, `Failed to install ${PLUGIN_NAME}: ${installRes.stderr}`)

  const patchPath = join(profileDir, 'cordis.patch.yml')
  writeFileSync(
    patchPath,
    [
      '- id: desktop-operation',
      `  name: '${PLUGIN_NAME}'`,
      '  config:',
      `    backend: ${backend}`,
      '',
    ].join('\n'),
  )
  return runner
}

class JsonRpcMcpClient {
  constructor(child) {
    this.child = child
    this.nextId = 1
    this.pending = new Map()
    this.rl = createInterface({ input: child.stdout })
    this.rl.on('line', (line) => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) rej(new Error(JSON.stringify(msg.error)))
        else res(msg.result)
      }
    })
  }

  request(method, params = {}) {
    const id = this.nextId++
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rej(new Error(`MCP timeout waiting for ${method}`))
      }, 15_000)
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); res(val) },
        reject: (err) => { clearTimeout(timer); rej(err) },
      })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
}

function compileSwiftFixture(swiftFile, outBin) {
  const res = spawnSync('swiftc', ['-O', swiftFile, '-o', outBin], { encoding: 'utf8' })
  assert.equal(res.status, 0, `swiftc failed for ${swiftFile}: ${res.stderr}`)
}

function createFixtureAppBundle(root, compiledBin, appName, bundleId) {
  const macosDir = join(root, `${appName}.app`, 'Contents', 'MacOS')
  mkdirSync(macosDir, { recursive: true })
  const exe = join(macosDir, appName)
  cpSync(compiledBin, exe)
  spawnSync('chmod', ['755', exe])
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>CFBundleExecutable</key><string>${appName}</string>`,
    `  <key>CFBundleIdentifier</key><string>${bundleId}</string>`,
    `  <key>CFBundleName</key><string>${appName}</string>`,
    '  <key>CFBundlePackageType</key><string>APPL</string>',
    '  <key>CFBundleVersion</key><string>1.0</string>',
    '</dict></plist>',
    '',
  ].join('\n')
  writeFileSync(join(root, `${appName}.app`, 'Contents', 'Info.plist'), plist)
  return exe
}

async function launchFixtureApp(exe, mode, stateFile, activate, cleanupProcs) {
  const args = ['--mode', mode, '--state-file', stateFile, ...(activate ? ['--activate'] : [])]
  const proc = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  cleanupProcs.push(proc)
  const pid = await new Promise((res, rej) => {
    let out = ''
    const timer = setTimeout(() => rej(new Error(`Fixture ${mode} READY timeout`)), 10_000)
    proc.stdout.on('data', chunk => {
      out += chunk.toString('utf8')
      const m = /READY (\d+)/.exec(out)
      if (m) {
        clearTimeout(timer)
        res(Number(m[1]))
      }
    })
    proc.once('exit', code => {
      clearTimeout(timer)
      rej(new Error(`Fixture ${mode} exited early (${code})`))
    })
  })
  await sleep(600)
  return { proc, pid }
}

function getFrontmostPid() {
  const res = spawnSync(
    'osascript',
    ['-e', 'tell application "System Events" to get unix id of first application process whose frontmost is true'],
    { encoding: 'utf8' },
  )
  return res.status === 0 ? Number(res.stdout.trim()) : -1
}

function collectElementTokens(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectElementTokens(item, out)
    return out
  }
  const token = node.element_token ?? node.token ?? node.id
  const role = String(node.role ?? '').toLowerCase()
  const label = String(node.label ?? node.title ?? node.name ?? node.value ?? '')
  if (typeof token === 'string' && token.length > 0) {
    out.push({ token, role, label, raw: node })
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectElementTokens(val, out)
  }
  return out
}

export async function verifyInstalledMacosDesktopOperation(appTarget) {
  const coldNode = join(resolve(appTarget), 'Contents/Resources/resources/node')
  if (existsSync(coldNode)) {
    // Warm macOS syspolicyd/amfid vnode hash cache on newly mounted or copied 75 MB Node binaries
    // before validateInstalledTarget's 5s --version check.
    spawnSync(coldNode, ['--version'], { encoding: 'utf8', timeout: 30_000, env: {} })
  }
  const bundle = validateInstalledTarget(appTarget)
  const pluginDir = join(bundle.pluginRoot, PLUGIN_NAME)
  const nativeDir = join(pluginDir, 'native')
  const cuaBin = join(nativeDir, 'cua-driver')
  const supervisorJs = join(pluginDir, 'lib', 'supervisor.js')

  assert(existsSync(cuaBin), `Missing staged cua-driver at ${cuaBin}`)
  assert(existsSync(supervisorJs), `Missing built supervisor.js at ${supervisorJs}`)
  assert(existsSync(join(nativeDir, 'CUA_LICENSE')), 'Missing staged CUA_LICENSE')
  assert(existsSync(join(nativeDir, 'CUA_PIN.json')), 'Missing staged CUA_PIN.json')
  assert(existsSync(join(nativeDir, 'skills/cua-driver/SKILL.md')), 'Missing staged cua-driver SKILL.md')

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-cua-macos-installed-'))
  const cleanupProcs = []

  try {
    // ── 1. Prior-install upgrade: unmodified skills/agent-desktop/SKILL.md is deleted ──
    const home1 = join(scratch, 'home-unmodified')
    const preset1 = join(home1, '.dsh/.agent-presets/desktop-operation')
    mkdirSync(join(preset1, 'skills/agent-desktop'), { recursive: true })
    cpSync(join(pluginDir, 'preset/desktop-operation/preset.yml'), join(preset1, 'preset.yml'))
    cpSync(join(pluginDir, 'preset/desktop-operation/agent.cordis.yml'), join(preset1, 'agent.cordis.yml'))
    cpSync(join(nativeDir, 'skills/agent-desktop/SKILL.md'), join(preset1, 'skills/agent-desktop/SKILL.md'))

    let rosterDescription1 = ''
    const runner1 = installDesktopOperationIntoProfile(bundle, home1, 'cua-driver')
    try {
      await runner1.start({ offline: false, timeout: 30_000 })
      const roster1 = await runner1.call('agentPresets/list', {})
      const doRow1 = roster1.presets.find(p => p.id === 'desktop-operation')
      assert(doRow1, 'desktop-operation preset missing from companion roster')
      rosterDescription1 = String(doRow1.description ?? '')
      assert(
        rosterDescription1.length > 0,
        'desktop-operation description must be non-empty',
      )
      assert(
        !existsSync(join(preset1, 'skills/agent-desktop/SKILL.md')),
        'Unmodified legacy skills/agent-desktop/SKILL.md should have been removed during upgrade',
      )
    } finally {
      await runner1.stop()
    }

    // ── 2. Prior-install upgrade: user-edited SKILL.md and custom skills stay intact ──
    const home2 = join(scratch, 'home-edited')
    const preset2 = join(home2, '.dsh/.agent-presets/desktop-operation')
    mkdirSync(join(preset2, 'skills/agent-desktop'), { recursive: true })
    mkdirSync(join(preset2, 'skills/user-custom'), { recursive: true })
    cpSync(join(pluginDir, 'preset/desktop-operation/preset.yml'), join(preset2, 'preset.yml'))
    cpSync(join(pluginDir, 'preset/desktop-operation/agent.cordis.yml'), join(preset2, 'agent.cordis.yml'))
    writeFileSync(join(preset2, 'skills/agent-desktop/SKILL.md'), '# User Edited Skill\n')
    writeFileSync(join(preset2, 'skills/user-custom/SKILL.md'), '---\nname: user-custom\ndescription: Custom\n---\nBody\n')

    const runner2 = installDesktopOperationIntoProfile(bundle, home2, 'cua-driver')
    try {
      await runner2.start({ offline: false, timeout: 30_000 })
      assert.equal(
        readFileSync(join(preset2, 'skills/agent-desktop/SKILL.md'), 'utf8'),
        '# User Edited Skill\n',
        'User-edited SKILL.md must be preserved',
      )
      assert(
        existsSync(join(preset2, 'skills/user-custom/SKILL.md')),
        'Custom user skill must be preserved',
      )
    } finally {
      await runner2.stop()
    }

    // ── 3. Real installed cua-driver supervised MCP, background fixture, contention, teardown ──
    const binDir = join(scratch, 'fixture-bins')
    mkdirSync(binDir, { recursive: true })
    const fixtureBin = join(binDir, 'OctopusStage0Fixture')
    compileSwiftFixture(BENIGN_FIXTURE_SWIFT, fixtureBin)
    const controlsExe = createFixtureAppBundle(binDir, fixtureBin, 'OctopusStage0Controls', 'dev.octopus.dmg.controls')
    const holderExe = createFixtureAppBundle(binDir, fixtureBin, 'OctopusStage0FocusHolder', 'dev.octopus.dmg.holder')

    const controlsStateFile = join(scratch, 'controls-state.json')
    const focusStateFile = join(scratch, 'focus-state.json')
    const controlsApp = await launchFixtureApp(controlsExe, 'native-controls', controlsStateFile, true, cleanupProcs)
    await launchFixtureApp(holderExe, 'focus-holder', focusStateFile, true, cleanupProcs)

    const focusPidBefore = getFrontmostPid()

    const appData = join(scratch, 'live-appdata')
    mkdirSync(appData, { recursive: true })
    const lockFile = join(appData, 'agent-desktop.lock')
    const cuaHome = join(appData, 'cua-driver')

    const sup1 = spawn(
      bundle.node,
      [
        supervisorJs,
        '--backend',
        'cua-driver',
        '--lock',
        lockFile,
        '--binary',
        cuaBin,
        '--',
        'mcp',
        '--direct',
      ],
      {
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: join(scratch, 'live-home'),
          CUA_DRIVER_RS_HOME: cuaHome,
          CUA_DRIVER_TELEMETRY_HOME: join(cuaHome, 'telemetry'),
          CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
          CUA_TELEMETRY_ENABLED: '0',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    cleanupProcs.push(sup1)

    const mcp = new JsonRpcMcpClient(sup1)
    await mcp.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'installed-dmg-verifier', version: '1.0.0' },
    })
    mcp.notify('notifications/initialized', {})

    const toolsRes = await mcp.request('tools/list', {})
    const toolNames = toolsRes.tools.map(t => t.name)
    assert.equal(toolNames.length, 56, `Expected 56 Cua tools, got ${toolNames.length}`)
    assert(!toolNames.includes('run_steps'), 'run_steps must remain absent in 0.28.0')

    const permRes = await mcp.request('tools/call', {
      name: 'check_permissions',
      arguments: { prompt: false },
    })
    assert.equal(permRes.isError ?? false, false, 'check_permissions returned error')
    const permStruct = permRes.structuredContent ?? JSON.parse(permRes.content[0].text)
    assert.equal(typeof permStruct.accessibility, 'boolean')
    assert.equal(typeof permStruct.screen_recording, 'boolean')

    const expectedRosterDescription = process.arch !== 'arm64'
      ? '桌面操作（Cua Driver）仅支持搭载 Apple 芯片的 macOS 与 64 位 Windows。'
      : permStruct.accessibility && permStruct.screen_recording
          ? '在这台 Mac 上观察并操作桌面应用。同一时间只有一个桌面操作会话。'
          : '桌面操作缺少系统权限：请在「系统设置 → 隐私与安全性」中开启「辅助功能」与「屏幕录制」（授予「屏幕录制」后需重启应用）。本应用不会更改系统权限。'
    assert.equal(
      rosterDescription1,
      expectedRosterDescription,
      `Companion roster description did not match host TCC permissions (${JSON.stringify(permStruct)}): got ${rosterDescription1}`,
    )

    // Second concurrent supervisor MUST exit 2 with SHARED_DESKTOP_LEASE_HELD and spawn zero second cua-driver!
    const driverCountDuring = spawnSync('pgrep', ['-f', `${cuaBin} mcp --direct`], { encoding: 'utf8' })
      .stdout.trim().split('\n').filter(Boolean)
    assert.equal(driverCountDuring.length, 1, `Expected 1 cua-driver process, saw ${driverCountDuring.length}`)

    const sup2 = spawnSync(
      bundle.node,
      [
        supervisorJs,
        '--backend',
        'cua-driver',
        '--lock',
        lockFile,
        '--binary',
        cuaBin,
        '--',
        'mcp',
        '--direct',
      ],
      {
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          CUA_DRIVER_RS_HOME: cuaHome,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(sup2.status, 2, `Expected contention exit code 2, got ${sup2.status}`)
    assert(sup2.stderr.includes('desktop-operation: shared desktop lease is held'))

    // Background window discovery + sequential element_token click/set_value + verify_state without focus steal!
    if (permStruct.accessibility === true) {
      const listWinRes = await mcp.request('tools/call', {
        name: 'list_windows',
        arguments: { pid: controlsApp.pid, on_screen_only: true },
      })
      const listText = listWinRes.content?.map(c => c.text ?? '').join('\n') ?? ''
      const windowsData = listWinRes.structuredContent ?? JSON.parse(listText)
      const windowsList = Array.isArray(windowsData) ? windowsData : (windowsData.windows ?? [])
      const targetWin = windowsList.find(w =>
        JSON.stringify(w).includes('Octopus Stage0 Controls'),
      ) ?? windowsList[0]
      assert(targetWin, 'Octopus Stage0 Controls background window was not discovered by list_windows')
      const winId = targetWin.window_id ?? targetWin.id

      const stateRes = await mcp.request('tools/call', {
        name: 'get_window_state',
        arguments: { pid: controlsApp.pid, window_id: winId, include_screenshot: false },
      })
      const statePayload = stateRes.structuredContent ?? JSON.parse(stateRes.content[0].text)
      const tokens = collectElementTokens(statePayload)
      assert(tokens.length > 0, 'Expected accessibility element_tokens from get_window_state')

      const incButton = tokens.find(t => t.role === 'axbutton' && /Increment Counter/iu.test(`${t.label} ${JSON.stringify(t.raw)}`))
      const noteField = tokens.find(t => t.role === 'axtextfield' && /Fixture Note/iu.test(`${t.label} ${JSON.stringify(t.raw)}`))
      assert(incButton, 'Increment Counter AXButton missing from get_window_state')
      assert(noteField, 'Fixture Note AXTextField missing from get_window_state')

      const clickRes = await mcp.request('tools/call', {
        name: 'click',
        arguments: { pid: controlsApp.pid, element_token: incButton.token, delivery_mode: 'background' },
      })
      assert.equal(clickRes.isError ?? false, false, 'Background click failed')

      const setValRes = await mcp.request('tools/call', {
        name: 'set_value',
        arguments: { pid: controlsApp.pid, element_token: noteField.token, value: 'DMG-Cua' },
      })
      assert.equal(setValRes.isError ?? false, false, 'Background set_value failed')

      const verifyRes = await mcp.request('tools/call', {
        name: 'verify_state',
        arguments: {
          pid: controlsApp.pid,
          window_id: winId,
          include_screenshot: false,
          stable_samples: 1,
          timeout_ms: 2_000,
          expect: [{ element: { selector: { role: 'AXTextField', label_contains: 'Fixture Note' }, value_equals: 'DMG-Cua' } }],
        },
      })
      assert.equal(verifyRes.isError ?? false, false, 'verify_state failed')
      assert.equal(verifyRes.structuredContent?.status, 'satisfied', 'verify_state status was not satisfied')

      await sleep(250)
      const controlsState = JSON.parse(readFileSync(controlsStateFile, 'utf8'))
      assert.equal(
        controlsState.counter,
        1,
        `Expected Increment Counter click to advance counter to 1, got ${JSON.stringify(controlsState)}`,
      )

      const focusPidAfter = getFrontmostPid()
      if (focusPidBefore > 0 && focusPidAfter > 0) {
        assert.equal(
          focusPidAfter,
          focusPidBefore,
          `Focus was stolen from PID ${focusPidBefore} to PID ${focusPidAfter}`,
        )
      }
    }

    // Close session 1 -> lease must be released and re-acquirable!
    sup1.kill('SIGTERM')
    await new Promise(res => sup1.once('exit', res))

    const sup3 = spawn(
      bundle.node,
      [
        supervisorJs,
        '--backend',
        'cua-driver',
        '--lock',
        lockFile,
        '--binary',
        bundle.node,
        '--',
        '-e',
        'process.exit(0)',
      ],
      {
        env: { PATH: '/usr/bin:/bin', CUA_DRIVER_RS_HOME: cuaHome },
        stdio: 'ignore',
      },
    )
    const sup3Exit = await new Promise(res => sup3.once('exit', code => res(code)))
    assert.equal(sup3Exit, 0, `Post-close lease re-acquisition failed with exit ${sup3Exit}`)

    return {
      ok: true,
      toolCount: toolNames.length,
      permissions: permStruct,
      rosterDescription: rosterDescription1,
      priorSkillRemoved: true,
      userEditedSkillPreserved: true,
      contentionExitCode: sup2.status,
      leaseReleasedOnClose: true,
    }
  } finally {
    for (const p of cleanupProcs) {
      try { p.kill('SIGKILL') } catch {}
    }
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Installed macOS `.app` P0 verifier for Octopus Desktop Assistance.
 * Runs helper seal, manifest, mask-alignment, diagnostic, supervisor direct-refusal, and
 * permission-gated live checks; reports exact executed, skipped, and requiredSkipped counts
 * and fails closed whenever any required scenario skips or fails.
 */
export async function verifyInstalledMacosDesktopAssist(appTarget) {
  const app = resolve(appTarget)
  const helperBin = join(app, 'Contents/Helpers/octopus-assist-helper')
  const diagBin = join(app, 'Contents/Helpers/octopus-assist-diagnostic-fixture')
  const assistRes = join(app, 'Contents/Resources/resources/assist')
  const manifestPath = join(assistRes, 'manifest.json')
  const nodeBin = join(app, 'Contents/Resources/resources/node')
  const harnessAssistLib = join(
    app,
    'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib',
  )
  const supervisorJs = join(harnessAssistLib, 'assist-supervisor.js')
  const workerJs = join(harnessAssistLib, 'assist-worker.js')

  const cases = []
  const blockers = []

  const recordCase = (id, required, status, detail) => {
    cases.push({ id, required, status, detail })
    if (required && (status === 'skipped' || status === 'failed')) {
      blockers.push(`${id}: ${detail}`)
    }
  }

  const missingPayload = [helperBin, diagBin, manifestPath, supervisorJs, workerJs].filter(p => !existsSync(p))
  if (missingPayload.length > 0) {
    recordCase('payload-presence', true, 'failed', `missing installed assist payload files: ${missingPayload.join(', ')}`)
    const executed = cases.length
    return {
      ok: false,
      executed,
      passed: 0,
      failed: 1,
      skipped: 0,
      requiredSkipped: 0,
      permissions: null,
      cases,
      blockers,
    }
  }

  /* 1. Helper seal, production-build check (allowTestHarness === false), & complete JS+locale manifest check. */
  const sealRes = spawnSync(
    helperBin,
    ['--verify-seal', '--signing-mode', 'internal-adhoc', '--require-js-closure', '--manifest', manifestPath],
    { encoding: 'utf8', env: {} },
  )
  let sealOk = false
  if (sealRes.status === 0) {
    try {
      const parsed = JSON.parse(sealRes.stdout)
      sealOk = parsed.ok === true && parsed.manifestOk === true && parsed.allowTestHarness === false
    } catch { /* invalid JSON */ }
  }
  recordCase(
    'seal-and-production-manifest',
    true,
    sealOk ? 'passed' : 'failed',
    sealOk ? 'production helper verified with complete JS+locale manifest' : `seal failed: ${sealRes.stdout}\n${sealRes.stderr}`,
  )

  /* 2. Real ESM import resolution of both sealed entries under bundled Node (neutral argv[1]) + direct invocation exit 2. */
  const importRes = spawnSync(
    nodeBin,
    ['-e', 'await import(process.argv[2]); await import(process.argv[3]);', '--', 'verify-import', supervisorJs, workerJs],
    { encoding: 'utf8', env: {} },
  )
  recordCase(
    'sealed-harness-esm-import',
    true,
    importRes.status === 0 ? 'passed' : 'failed',
    importRes.status === 0 ? 'bundled Node resolved assist-supervisor.js and assist-worker.js' : `import failed: ${importRes.stderr}`,
  )

  const supDirect = spawnSync(nodeBin, [supervisorJs], { encoding: 'utf8', env: {} })
  const wrkDirect = spawnSync(nodeBin, [workerJs], { encoding: 'utf8', env: {} })
  const directRefused = supDirect.status === 2 && wrkDirect.status === 2
  recordCase(
    'untrusted-direct-entry-refusal',
    true,
    directRefused ? 'passed' : 'failed',
    directRefused ? 'both private entries exited 2 without inherited FDs' : `expected exit 2 (got sup=${supDirect.status}, wrk=${wrkDirect.status})`,
  )

  /* 3. Mask-alignment & geometry self-test. */
  const maskRes = spawnSync(helperBin, ['--self-test-capture-mask'], { encoding: 'utf8', env: {} })
  let maskOk = false
  if (maskRes.status === 0) {
    try {
      const parsed = JSON.parse(maskRes.stdout)
      maskOk = parsed.ok === true
    } catch { /* invalid JSON */ }
  }
  recordCase(
    'capture-mask-geometry-selftest',
    true,
    maskOk ? 'passed' : 'failed',
    maskOk ? 'built-in mask transforms verified' : `mask self-test failed: ${maskRes.stdout}`,
  )

  /* 4. Diagnostic attribution suite — MUST verify JSON ok === true, executed > 0, passed === executed, and failed === 0! */
  const diagRes = spawnSync(diagBin, [], { encoding: 'utf8', env: {} })
  let diagOk = false
  let diagDetail = `diagnostic exit ${String(diagRes.status)}: ${diagRes.stdout}`
  if (diagRes.status === 0) {
    try {
      const parsed = JSON.parse(diagRes.stdout)
      diagOk = parsed.ok === true
        && Number(parsed.executed) > 0
        && Number(parsed.passed) === Number(parsed.executed)
        && Number(parsed.failed) === 0
      diagDetail = `executed=${String(parsed.executed)} passed=${String(parsed.passed)} failed=${String(parsed.failed)}`
    } catch { /* invalid JSON */ }
  }
  recordCase('diagnostic-attribution-suite', true, diagOk ? 'passed' : 'failed', diagDetail)

  /* 5. Non-prompting OS permission probe — MUST verify probe.ok === true! */
  const probeRes = spawnSync(helperBin, ['--probe', '--pid', String(process.pid)], { encoding: 'utf8', env: {} })
  let probe = { ok: false, permissions: {} }
  let probeOk = false
  if (probeRes.status === 0) {
    try {
      probe = JSON.parse(probeRes.stdout)
      probeOk = probe.ok === true
    } catch { /* invalid JSON */ }
  }
  recordCase(
    'permission-probe',
    true,
    probeOk ? 'passed' : 'failed',
    probeOk ? JSON.stringify(probe.permissions ?? {}) : `probe failed: ${probeRes.stdout}\n${probeRes.stderr}`,
  )

  /* 6. Required Plan Line 266 interactive / live installed P0 scenarios — NEVER faked or silently passed! */
  const hasAx = probe.permissions?.accessibility === true
  const hasIm = probe.permissions?.inputMonitoring === true
  const hasSr = probe.permissions?.screenRecording === true

  recordCase(
    'line266-native-start-and-control-bar',
    true,
    'skipped',
    'interactive native Start modal (silence, close, text-only toggle) and floating control bar Stop/Take-over/Resume require isolated interactive GUI desktop session',
  )
  recordCase(
    'line266-two-window-live-sequential-edits',
    true,
    'skipped',
    hasAx && hasIm
      ? 'live two-window installed Companion+Agent+Helper run not yet executed in headless verifier'
      : `unavailable OS permissions (accessibility=${String(hasAx)}, inputMonitoring=${String(hasIm)})`,
  )
  recordCase(
    'line266-permission-revocation-matrix',
    true,
    'skipped',
    `installed permission revocation matrix (accessibility=${String(hasAx)}, inputMonitoring=${String(hasIm)}, screenRecording=${String(hasSr)}) requires isolated TCC environment`,
  )
  recordCase(
    'line266-hung-shell-and-crash-reconciliation',
    true,
    'skipped',
    'installed Companion hung-shell and replacement crash reconciliation requires full installed Tauri+Companion run',
  )
  recordCase(
    'line266-profile-isolation-and-cold-history',
    true,
    'skipped',
    'installed seeded-app writable-profile isolation and cold read-only history inspection require full installed Companion session',
  )

  const executed = cases.filter(c => c.status === 'passed' || c.status === 'failed').length
  const passed = cases.filter(c => c.status === 'passed').length
  const failed = cases.filter(c => c.status === 'failed').length
  const skipped = cases.filter(c => c.status === 'skipped').length
  const requiredSkipped = cases.filter(c => c.required && c.status === 'skipped').length

  return {
    ok: failed === 0 && requiredSkipped === 0,
    executed,
    passed,
    failed,
    skipped,
    requiredSkipped,
    permissions: probe.permissions,
    cases,
    blockers,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const assistOnly = args.includes('--assist-only')
  const appTarget = args.find(a => !a.startsWith('--'))
  assert(appTarget, 'Usage: node scripts/verify-desktop-operation-macos-installed.mjs [--assist-only] <path/to/octopus_DSH.app>')
  if (assistOnly) {
    const assistSummary = await verifyInstalledMacosDesktopAssist(appTarget)
    process.stdout.write(`macos-installed-assist: ${JSON.stringify(assistSummary)}\n`)
    if (!assistSummary.ok) process.exit(1)
  } else {
    const summary = await verifyInstalledMacosDesktopOperation(appTarget)
    process.stdout.write(`macos-installed-cua OK: ${JSON.stringify(summary)}\n`)
  }
}
