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
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { evaluateInteractiveAssistScenarios, parseAssistVerifyCliArgs } from './assist-p0-qualification-runner.mjs'
import { InstalledCompanionRunner, validateInstalledTarget } from './verify-dsh-context-installed-flows.mjs'
import {
  PREPARED_OFFLINE_POLICY,
  assertPreparedCuaHostSupported,
  parsePreparedCuaCliArgs,
  resolvePreparedCuaOptions,
  terminateOwnedHandlesBounded,
  trackOwnedHandle,
} from './verify-desktop-operation-prepared-cua.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_NAME = '@deepseek-ai/dsh-experimental-desktop-operation'
const BENIGN_FIXTURE_SWIFT = join(
  REPO_ROOT,
  'packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift',
)

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function installDesktopOperationIntoProfile(bundle, home, backend = 'cua-driver', assetDirectory = '', testHooks = undefined) {
  const workspace = join(home, 'workspace')
  const runner = testHooks?.createRunner
    ? testHooks.createRunner(bundle, home, workspace)
    : new InstalledCompanionRunner(bundle, home, workspace)
  mkdirSync(workspace, { recursive: true })
  runner.seedProfile()
  const profileDir = join(home, '.dsh', 'profiles', 'desktop')
  const pluginSrc = join(bundle.pluginRoot, PLUGIN_NAME)
  if (testHooks?.installPlugin) {
    testHooks.installPlugin(bundle, pluginSrc, profileDir)
  } else {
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
  }

  const patchPath = join(profileDir, 'cordis.patch.yml')
  const configLines = [
    '- id: desktop-operation',
    `  name: '${PLUGIN_NAME}'`,
    '  config:',
    `    backend: ${backend}`,
  ]
  if (assetDirectory) {
    configLines.push(`    assetDirectory: ${JSON.stringify(assetDirectory)}`)
  }
  configLines.push('')
  writeFileSync(patchPath, configLines.join('\n'))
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

  close() {
    this.rl.close()
    if (this.child.stdin && typeof this.child.stdin.end === 'function') {
      try { this.child.stdin.end() } catch {}
    }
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

export async function verifyInstalledMacosDesktopOperation(appTarget, options = {}) {
  const testHooks = options?.testHooks
  const isPreparedRequest =
    options?.cuaAssetDir !== undefined || options?.appDataDir !== undefined || options?.offline !== undefined
  if (isPreparedRequest) {
    assertPreparedCuaHostSupported(testHooks?.platform ?? process.platform, testHooks?.arch ?? process.arch)
  }
  if (!testHooks?.validateTarget) {
    const coldNode = join(resolve(appTarget), 'Contents/Resources/resources/node')
    if (existsSync(coldNode)) {
      // Warm macOS syspolicyd/amfid vnode hash cache on newly mounted or copied 75 MB Node binaries
      // before validateInstalledTarget's 5s --version check.
      spawnSync(coldNode, ['--version'], { encoding: 'utf8', timeout: 30_000, env: {} })
    }
  }
  const bundle = testHooks?.validateTarget ? testHooks.validateTarget(appTarget) : validateInstalledTarget(appTarget)
  const pluginDir = join(bundle.pluginRoot, PLUGIN_NAME)
  const nativeDir = join(pluginDir, 'native')
  const supervisorJs = join(pluginDir, 'lib', 'supervisor.js')
  assert(existsSync(supervisorJs), `Missing built supervisor.js at ${supervisorJs}`)

  const prepared = resolvePreparedCuaOptions(appTarget, pluginDir, options)
  const offlineMode = prepared !== null
  const assetDirForPatch = prepared ? prepared.assetDirectory : ''
  const cuaBin = prepared ? prepared.binaryPath : join(nativeDir, 'cua-driver')
  if (!prepared) {
    assert(existsSync(cuaBin), `Missing staged cua-driver at ${cuaBin}`)
    assert(existsSync(join(nativeDir, 'CUA_LICENSE')), 'Missing staged CUA_LICENSE')
    assert(existsSync(join(nativeDir, 'CUA_PIN.json')), 'Missing staged CUA_PIN.json')
    assert(existsSync(join(nativeDir, 'skills/cua-driver/SKILL.md')), 'Missing staged cua-driver SKILL.md')
  }

  const scratchParent = testHooks?.scratchParent ?? tmpdir()
  const scratch = mkdtempSync(join(scratchParent, 'dsh-cua-macos-installed-'))
  const cleanupProcs = []
  let primaryError
  let mcpClient

  try {
    // ── 1. Prior-install upgrade: unmodified skills/agent-desktop/SKILL.md is deleted ──
    const home1 = join(scratch, 'home-unmodified')
    const preset1 = join(home1, '.dsh/.agent-presets/desktop-operation')
    mkdirSync(join(preset1, 'skills/agent-desktop'), { recursive: true })
    cpSync(join(pluginDir, 'preset/desktop-operation/preset.yml'), join(preset1, 'preset.yml'))
    cpSync(join(pluginDir, 'preset/desktop-operation/agent.cordis.yml'), join(preset1, 'agent.cordis.yml'))
    cpSync(join(nativeDir, 'skills/agent-desktop/SKILL.md'), join(preset1, 'skills/agent-desktop/SKILL.md'))

    let rosterDescription1 = ''
    let priorSkillRemoved = false
    const runner1 = installDesktopOperationIntoProfile(bundle, home1, 'cua-driver', assetDirForPatch, testHooks)
    try {
      await runner1.start({ offline: offlineMode, timeout: 30_000 })
      const roster1 = await runner1.call('agentPresets/list', {})
      const doRow1 = roster1.presets.find(p => p.id === 'desktop-operation')
      assert(doRow1, 'desktop-operation preset missing from companion roster')
      rosterDescription1 = String(doRow1.description ?? '')
      assert(
        rosterDescription1.length > 0,
        'desktop-operation description must be non-empty',
      )
      priorSkillRemoved = !existsSync(join(preset1, 'skills/agent-desktop/SKILL.md'))
      assert(
        priorSkillRemoved,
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

    let userEditedSkillPreserved = false
    const runner2 = installDesktopOperationIntoProfile(bundle, home2, 'cua-driver', assetDirForPatch, testHooks)
    try {
      await runner2.start({ offline: offlineMode, timeout: 30_000 })
      assert.equal(
        readFileSync(join(preset2, 'skills/agent-desktop/SKILL.md'), 'utf8'),
        '# User Edited Skill\n',
        'User-edited SKILL.md must be preserved',
      )
      assert(
        existsSync(join(preset2, 'skills/user-custom/SKILL.md')),
        'Custom user skill must be preserved',
      )
      userEditedSkillPreserved = true
    } finally {
      await runner2.stop()
    }

    // ── 3. Real installed cua-driver supervised MCP, background fixture, contention, teardown ──
    let controlsApp
    let controlsStateFile = join(scratch, 'controls-state.json')
    let focusPidBefore = -1
    if (testHooks?.launchFixtures) {
      const fx = await testHooks.launchFixtures(scratch, cleanupProcs)
      controlsApp = fx.controlsApp
      controlsStateFile = fx.controlsStateFile
      focusPidBefore = fx.focusPidBefore
    } else {
      const binDir = join(scratch, 'fixture-bins')
      mkdirSync(binDir, { recursive: true })
      const fixtureBin = join(binDir, 'OctopusStage0Fixture')
      compileSwiftFixture(BENIGN_FIXTURE_SWIFT, fixtureBin)
      const controlsExe = createFixtureAppBundle(binDir, fixtureBin, 'OctopusStage0Controls', 'dev.octopus.dmg.controls')
      const holderExe = createFixtureAppBundle(binDir, fixtureBin, 'OctopusStage0FocusHolder', 'dev.octopus.dmg.holder')

      const focusStateFile = join(scratch, 'focus-state.json')
      controlsApp = await launchFixtureApp(controlsExe, 'native-controls', controlsStateFile, true, cleanupProcs)
      await launchFixtureApp(holderExe, 'focus-holder', focusStateFile, true, cleanupProcs)
      focusPidBefore = getFrontmostPid()
    }
    for (const handle of cleanupProcs) trackOwnedHandle(handle)

    const appData = join(scratch, 'live-appdata')
    mkdirSync(appData, { recursive: true })
    const lockFile = join(appData, 'agent-desktop.lock')
    const cuaHome = join(appData, 'cua-driver')
    const offlineEnv = offlineMode
      ? {
          HTTP_PROXY: 'http://127.0.0.1:0',
          HTTPS_PROXY: 'http://127.0.0.1:0',
          ALL_PROXY: 'http://127.0.0.1:0',
          NO_PROXY: 'none',
        }
      : {}
    const supArgs = [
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
    ]
    const sup1Env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: join(scratch, 'live-home'),
      CUA_DRIVER_RS_HOME: cuaHome,
      CUA_DRIVER_TELEMETRY_HOME: join(cuaHome, 'telemetry'),
      CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
      CUA_TELEMETRY_ENABLED: '0',
      ...offlineEnv,
    }
    const sup1 = testHooks?.spawnSupervisor
      ? testHooks.spawnSupervisor({ node: bundle.node, args: supArgs, env: sup1Env, offline: offlineMode })
      : offlineMode && process.platform === 'darwin'
        ? spawn('/usr/bin/sandbox-exec', ['-p', PREPARED_OFFLINE_POLICY, bundle.node, ...supArgs], {
            env: sup1Env,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        : spawn(bundle.node, supArgs, {
            env: sup1Env,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
    cleanupProcs.push(sup1)
    trackOwnedHandle(sup1)

    const mcp = new JsonRpcMcpClient(sup1)
    mcpClient = mcp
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

    const runtimeArch = testHooks?.arch ?? process.arch
    const expectedRosterDescription = !prepared && runtimeArch !== 'arm64'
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
    const driverCountDuring = testHooks?.checkDriverCount
      ? testHooks.checkDriverCount(cuaBin)
      : spawnSync('pgrep', ['-f', `${cuaBin} mcp --direct`], { encoding: 'utf8' })
          .stdout.trim().split('\n').filter(Boolean)
    assert.equal(driverCountDuring.length, 1, `Expected 1 cua-driver process, saw ${driverCountDuring.length}`)

    const sup2Env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      CUA_DRIVER_RS_HOME: cuaHome,
      ...offlineEnv,
    }
    const sup2 = testHooks?.runContentionCheck
      ? testHooks.runContentionCheck({ node: bundle.node, args: supArgs, env: sup2Env, offline: offlineMode })
      : offlineMode && process.platform === 'darwin'
        ? spawnSync('/usr/bin/sandbox-exec', ['-p', PREPARED_OFFLINE_POLICY, bundle.node, ...supArgs], {
            env: sup2Env,
            encoding: 'utf8',
          })
        : spawnSync(bundle.node, supArgs, {
            env: sup2Env,
            encoding: 'utf8',
          })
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
    mcp.close()
    if (prepared) {
      await terminateOwnedHandlesBounded([sup1], testHooks?.cleanupTimeoutMs ?? 5_000)
    } else {
      sup1.kill('SIGTERM')
      await new Promise(res => sup1.once('exit', res))
    }

    const sup3Args = [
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
    ]
    const sup3Exit = testHooks?.runLeaseReleaseCheck
      ? await testHooks.runLeaseReleaseCheck({ node: bundle.node, args: sup3Args, lockFile, offline: offlineMode })
      : await new Promise((res) => {
          const sup3 = spawn(bundle.node, sup3Args, {
            env: { PATH: '/usr/bin:/bin', CUA_DRIVER_RS_HOME: cuaHome, ...offlineEnv },
            stdio: 'ignore',
          })
          sup3.once('exit', code => res(code))
        })
    assert.equal(sup3Exit, 0, `Post-close lease re-acquisition failed with exit ${sup3Exit}`)

    const baseSummary = {
      ok: true,
      toolCount: toolNames.length,
      permissions: permStruct,
      rosterDescription: rosterDescription1,
      priorSkillRemoved,
      userEditedSkillPreserved,
      contentionExitCode: sup2.status,
      leaseReleasedOnClose: sup3Exit === 0,
    }
    if (prepared) {
      for (const handle of cleanupProcs) trackOwnedHandle(handle)
      await terminateOwnedHandlesBounded(cleanupProcs, testHooks?.cleanupTimeoutMs ?? 5_000)
      rmSync(scratch, { recursive: true, force: true })
      return {
        ...baseSummary,
        offline: true,
        backend: 'cua-driver',
        assetDirectory: prepared.assetDirectory,
        resolvedBinaryPath: cuaBin,
        codesignTeamId: prepared.revalidated.codesign.teamId,
        binarySha256: prepared.revalidated.binarySha256,
      }
    }
    return baseSummary
  } catch (err) {
    primaryError = err
    throw err
  } finally {
    if (mcpClient) {
      try { mcpClient.close() } catch {}
    }
    if (prepared) {
      if (primaryError !== undefined) {
        try {
          for (const handle of cleanupProcs) trackOwnedHandle(handle)
          await terminateOwnedHandlesBounded(cleanupProcs, testHooks?.cleanupTimeoutMs ?? 5_000)
          if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true })
        } catch {
          /* Do not delete scratch while owned handles remain unresolved; preserve primaryError. */
        }
      }
    } else {
      for (const p of cleanupProcs) {
        try { p.kill('SIGKILL') } catch {}
      }
      rmSync(scratch, { recursive: true, force: true })
    }
  }
}

/** Exact 15 deterministic noninteractive case IDs enforced by `--assist-smoke`. */
export const NONINTERACTIVE_ASSIST_CASE_IDS = Object.freeze([
  'seal-and-production-manifest',
  'sealed-harness-esm-import',
  'untrusted-direct-entry-refusal',
  'capture-mask-geometry-selftest',
  'diagnostic-attribution-suite',
  'permission-probe',
  'app-wide-single-helper-closure',
  'seeded-host-default-off-and-cold-history',
  'seeded-offline-companion-roster',
  'single-home-companion-worker-cold-restart',
  'sealed-cordis-worker-e2e-and-jsonl-readback',
  'supervisor-corrupt-teardown-refusal',
  'supervisor-untrusted-helper-path-refusal',
  'setpgid-exec-negative-fd-and-path-refusal',
  'seeded-speech-sensevoice-resolution-and-coexistence',
])

/** Exact 6 interactive/hardware line-266 case IDs added by full `--assist-only`. */
export const INTERACTIVE_ASSIST_CASE_IDS = Object.freeze([
  'line266-human-origin-native-start-and-two-window-edit',
  'line266-human-origin-guide-next-and-takeover-resume',
  'line266-tcc-permission-permutations-and-revocation',
  'line266-dual-display-and-two-session-isolation',
  'line266-tauri-shell-hang-and-crash-recovery',
  'line266-delayed-setter-and-user-interference',
])

/**
 * Resolve trusted CI build/signing mode strictly from process environment (`DSH_DESKTOP_BUILD_MODE`
 * and `DSH_MAC_TEAM_ID`), never from mounted `.app` metadata.
 */
export function resolveAssistVerificationSigningConfig(env = process.env) {
  const rawMode = (env.DSH_DESKTOP_BUILD_MODE ?? '').trim()
  const buildMode = rawMode === '' ? 'internal' : rawMode
  if (buildMode !== 'internal' && buildMode !== 'public') {
    throw new Error(`Unsupported DSH_DESKTOP_BUILD_MODE=${JSON.stringify(rawMode)} (expected "internal" or "public")`)
  }
  if (buildMode === 'public') {
    const teamId = (env.DSH_MAC_TEAM_ID ?? '').trim()
    if (teamId === '') {
      throw new Error('DSH_DESKTOP_BUILD_MODE=public requires non-empty DSH_MAC_TEAM_ID')
    }
    return { buildMode, signingMode: 'public-developer-id', teamId }
  }
  return { buildMode: 'internal', signingMode: 'internal-adhoc', teamId: undefined }
}

/**
 * Installed macOS `.app` P0 verifier for Octopus Desktop Assistance.
 * - `options.smokeOnly === true` (`--assist-smoke`): executes ONLY the exact 14 noninteractive checks.
 * - `options.smokeOnly !== true` (`--assist-only`): executes all 20 checks (14 noninteractive + 6 line-266).
 * Reports exact `executed`, `passed`, `failed`, `skipped`, `requiredSkipped`, and `cases` without
 * duplicate or missing IDs, and fails closed whenever any required scenario fails or skips.
 */
export async function verifyInstalledMacosDesktopAssist(appTarget, options = {}) {
  const smokeOnly = options.smokeOnly === true
  const signingCfg = options.signingConfig ?? resolveAssistVerificationSigningConfig(process.env)
  const { signingMode, teamId } = signingCfg
  const teamArgs = teamId === undefined ? [] : ['--team-id', teamId]
  const expectedIds = smokeOnly
    ? NONINTERACTIVE_ASSIST_CASE_IDS
    : options.operatorQualification === true && options.scenarioId !== undefined
      ? [...NONINTERACTIVE_ASSIST_CASE_IDS, options.scenarioId]
      : [...NONINTERACTIVE_ASSIST_CASE_IDS, ...INTERACTIVE_ASSIST_CASE_IDS]

  const app = existsSync(appTarget) ? realpathSync(appTarget) : resolve(appTarget)
  const helperBin = join(app, 'Contents/Helpers/octopus-assist-helper')
  const diagBin = join(app, 'Contents/Helpers/octopus-assist-diagnostic-fixture')
  const assistRes = join(app, 'Contents/Resources/resources/assist')
  const manifestPath = join(assistRes, 'manifest.json')
  const nodeBin = join(app, 'Contents/Resources/resources/node')
  const harnessAssistPkg = join(
    app,
    'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation',
  )
  const harnessAssistLib = join(harnessAssistPkg, 'lib')
  const supervisorJs = join(harnessAssistLib, 'assist-supervisor.js')
  const workerJs = join(harnessAssistLib, 'assist-worker.js')
  const hasBundledCuaDriver = existsSync(join(harnessAssistPkg, 'native/cua-driver'))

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
    ['--verify-seal', '--signing-mode', signingMode, ...teamArgs, '--require-js-closure', '--manifest', manifestPath],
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

  /* 5. Non-prompting OS permission-only preflight (zero window enumeration / GUI data) — MUST verify probe.ok === true! */
  const probeRes = spawnSync(helperBin, ['--probe-permissions'], { encoding: 'utf8', env: {} })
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

  /* 6. App-wide duplicate helper check (must be exact 2 binaries, only inside Contents/Helpers/). */
  const foundAssistBins = []
  const walkApp = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const st = lstatSync(full)
      if (st.isDirectory()) walkApp(full)
      else if (entry === 'octopus-assist-helper' || entry === 'octopus-assist-diagnostic-fixture') {
        foundAssistBins.push(full)
      }
    }
  }
  walkApp(app)
  recordCase(
    'app-wide-single-helper-closure',
    true,
    foundAssistBins.length === 2 ? 'passed' : 'failed',
    foundAssistBins.length === 2
      ? 'exact 2 native assist binaries located solely in Contents/Helpers/'
      : `found ${String(foundAssistBins.length)} assist binaries: ${foundAssistBins.join(', ')}`,
  )

  /* 7. Noninteractive seeded Host, default-off policy, reserved preset guard, live cold history, and fail-closed carrier refusal
        executed inside the installed .app's own bundled Node against its sealed harness/node_modules closure! */
  const harnessNm = join(app, 'Contents/Resources/resources/harness/node_modules')
  const scratchRoot = mkdtempSync(join(tmpdir(), 'octopus-installed-assist-'))
  try {
    const seededHostHome = join(scratchRoot, 'seeded-home')
    const seededAppData = join(scratchRoot, 'seeded-app-data')
    mkdirSync(seededHostHome, { recursive: true, mode: 0o700 })
    mkdirSync(seededAppData, { recursive: true, mode: 0o700 })
    const seededScript = join(scratchRoot, 'run-seeded-host.mjs')
    writeFileSync(
      seededScript,
      `
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const harnessNm = process.argv[2]
const home = process.argv[3]
const appData = process.argv[4]
const manifestPath = process.argv[6] || ''
let isPilotManifest = false
if (manifestPath) {
  try {
    const parsedManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    isPilotManifest = parsedManifest && (
      parsedManifest.sealedPilotProfile === 'p1-internal-pilot-v1'
      || parsedManifest.sealedPilotProfile === 'p2-internal-pilot-v1'
    )
  } catch { /* fallback to strict default-off assertions */ }
}
const req = createRequire(join(harnessNm, '_anchor.cjs'))
const importPkg = (name) => import(pathToFileURL(req.resolve(name)).href)

const { Context } = await importPkg('@deepseek-ai/cordis')
const { default: Loader } = await importPkg('@deepseek-ai/cordis-plugin-loader')
const { default: AgentRegistry } = await importPkg('@deepseek-ai/dsh-agent')
const { default: AgentPresetRegistry } = await importPkg('@deepseek-ai/dsh-agent-preset-registry')
const { SessionId } = await importPkg('@deepseek-ai/dsh-session')
const { default: SessionProjectionRegistry } = await importPkg('@deepseek-ai/dsh-session-projection')
const desktopOp = await import(pathToFileURL(join(harnessNm, '@deepseek-ai/dsh-experimental-desktop-operation/lib/index.js')).href)

const ctx = new Context()
ctx.baseUrl = pathToFileURL(join(harnessNm, '_anchor.mjs')).href
await ctx.plugin(Loader)
await ctx.plugin(SessionProjectionRegistry)
await ctx.plugin(AgentRegistry)
await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
const fiber = ctx.plugin({
  name: 'desktop-operation',
  inject: ['agentPresets'],
  apply: desktopOp.apply,
}, desktopOp.Config({
  appDataDirectory: appData,
  assetDirectory: join(home, 'missing-assets'),
  statusTimeoutMs: 500,
  /* Attempt to widen default-off policy from writable profile config; sealed ceiling MUST hold! */
  assist: {
    guideEnabled: true,
    editEnabled: true,
    imageAssistEnabled: true,
    editAllowlist: [{
      bundleId: 'dev.octopus.two-window',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      controlRole: 'AXTextField',
    }],
  },
}))
await fiber

const roster = await ctx.agentPresets.list()
assert.equal(roster.some(r => r.id === 'desktop-operation'), true, 'legacy desktop-operation preset must stay listed')
assert.equal(roster.some(r => r.id === 'desktop-assist'), false, 'desktop-assist must stay unlisted')
if (isPilotManifest) {
  assert.equal(ctx.desktopAssist.policy.guideEnabled, true, 'pilot sealed bundle should enable guideEnabled')
  assert.equal(ctx.desktopAssist.policy.imageAssistEnabled, false, 'writable profile must NOT widen pilot imageAssistEnabled')
  assert.equal(ctx.desktopAssist.policy.editAllowlist.length, 0, 'writable unapproved editAllowlist must intersect to empty')
  assert.equal(ctx.desktopAssist.policy.editEnabled, false, 'empty intersected editAllowlist must fail closed editEnabled=false')

  const ctxPilotDefault = new Context()
  ctxPilotDefault.baseUrl = pathToFileURL(join(harnessNm, '_anchor.mjs')).href
  await ctxPilotDefault.plugin(Loader)
  await ctxPilotDefault.plugin(SessionProjectionRegistry)
  await ctxPilotDefault.plugin(AgentRegistry)
  await ctxPilotDefault.plugin(AgentPresetRegistry, { default: 'standard' })
  const pilotDefaultFiber = ctxPilotDefault.plugin({
    name: 'desktop-operation',
    inject: ['agentPresets'],
    apply: desktopOp.apply,
  }, desktopOp.Config({
    appDataDirectory: appData,
    assetDirectory: join(home, 'missing-assets'),
    statusTimeoutMs: 500,
  }))
  await pilotDefaultFiber
  assert.equal(ctxPilotDefault.desktopAssist.policy.guideEnabled, true, 'default pilot policy should enable guideEnabled')
  assert.equal(ctxPilotDefault.desktopAssist.policy.editEnabled, true, 'default pilot policy should enable editEnabled')
  assert.equal(ctxPilotDefault.desktopAssist.policy.imageAssistEnabled, false, 'default pilot policy must keep imageAssistEnabled=false')
  assert.equal(
    ctxPilotDefault.desktopAssist.policy.editAllowlist.some(e => e.bundleId === 'com.apple.TextEdit'),
    true,
    'default pilot policy should include com.apple.TextEdit in editAllowlist',
  )
  await pilotDefaultFiber.dispose()
  await ctxPilotDefault.fiber.dispose()
} else {
  assert.equal(ctx.desktopAssist.policy.guideEnabled, false, 'writable profile must NOT widen guideEnabled')
  assert.equal(ctx.desktopAssist.policy.editEnabled, false, 'writable profile must NOT widen editEnabled')
  assert.equal(ctx.desktopAssist.policy.imageAssistEnabled, false, 'writable profile must NOT widen imageAssistEnabled')
  assert.equal(ctx.desktopAssist.policy.editAllowlist.length, 0, 'writable profile must NOT widen editAllowlist')
}

let reservedRejected = false
try { await ctx.agentPresets.resolve('desktop-assist') } catch { reservedRejected = true }
assert.equal(reservedRejected, true, 'generic resolve(desktop-assist) must fail')

const emptyOverview = await ctx.desktopAssist.readColdHistoryOverview()
assert.equal(emptyOverview.status, 'empty-first-use', 'clean first use must report empty-first-use without creating DB')

const policy = ctx.agentPresets.readOnlyHistoryPolicyFor('desktop-assist')
assert.ok(policy, 'readOnlyHistoryPolicyFor(desktop-assist) must be registered')
assert.equal(typeof policy.prepareOperation, 'function', 'non-blocking prepareOperation must be present')
const emptyEval = await policy.prepareOperation()
assert.equal(emptyEval.evaluateHeader({ version: 4, id: SessionId('s-none'), createdAt: 1, isSeeded: false, agentPreset: 'desktop-assist' }).visible, false)

const diagRes = ctx.desktopAssist.runInstalledDiagnostic(process.argv[5] || 'internal-adhoc')
assert.equal(diagRes.ok, true, 'seeded Host runInstalledDiagnostic must pass: ' + JSON.stringify(diagRes))
assert.ok(diagRes.diagnostic && diagRes.diagnostic.executed > 0 && diagRes.diagnostic.failed === 0)

const orphanedRec = await ctx.desktopAssist.readRecoveryActions({ kind: 'orphaned' })
assert.equal(orphanedRec.status, 'ok', 'clean first-use readRecoveryActions(orphaned) must return ok')
assert.equal(orphanedRec.actions.length, 0, 'clean first-use readRecoveryActions(orphaned) must be empty')
const unavailRec = await ctx.desktopAssist.runRecoveryCheck({ sessionId: SessionId('s-none'), actionId: 'act-none' })
assert.equal(unavailRec.status, 'unavailable', 'runRecoveryCheck without carrier ancestry must fail closed as unavailable')

const refusal = await ctx.desktopAssist.launchTask({
  mode: 'guide',
  taskText: 'Check fields',
  targetPid: process.pid,
  targetBundleId: 'dev.octopus.two-window',
  targetSigningTeam: 'adhoc',
  targetVersion: '1.0',
  appDisplayName: 'Fixture',
  allowedDocuments: ['file:///tmp/octopus-fixture/form.draft'],
})
assert.equal(refusal.ok, false)
if (isPilotManifest) {
  assert.notEqual(refusal.code, 'POLICY_DISABLED', 'pilot bundle should fail closed at carrier check rather than POLICY_DISABLED')
} else {
  assert.equal(refusal.code, 'POLICY_DISABLED')
}

const readiness = ctx.desktopAssist.inspectCarrierReadiness()
assert.equal(readiness.sealedBundleDetected, true, 'installed bundled Node must detect sealed .app bundle')
assert.equal(readiness.shellLivenessChannelAttached, false, 'must fail closed without authentic Tauri shell liveness')

await fiber.dispose()
assert.equal(ctx.agentPresets.readOnlyHistoryPolicyFor('desktop-assist'), undefined, 'disposal must unregister policy')
await ctx.fiber.dispose()
process.stdout.write(JSON.stringify({ ok: true, sealedBundleDetected: readiness.sealedBundleDetected }) + '\\n')
`,
    )
    const seededRes = spawnSync(
      nodeBin,
      [seededScript, harnessNm, seededHostHome, seededAppData, signingMode, manifestPath],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: { DSH_HOME: seededHostHome, OCTOPUS_APP_DATA: seededAppData, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      },
    )
    let seededOk = false
    if (seededRes.status === 0) {
      try {
        seededOk = JSON.parse(seededRes.stdout.trim()).ok === true
      } catch { /* invalid JSON */ }
    }
    recordCase(
      'seeded-host-default-off-and-cold-history',
      true,
      seededOk ? 'passed' : 'failed',
      seededOk
        ? 'installed plugin mounted default-off DesktopAssistService, reserved guard, live cold history, and fail-closed carrier checks'
        : `seeded host failed (status=${String(seededRes.status)}): ${seededRes.stderr || seededRes.stdout}`,
    )

    /* 7b. Real seeded offline InstalledCompanionRunner check + single-home DEEPSEEK_API_KEY compatibility +
           restricted worker + cold read-only history restart in ONE unchanged synthetic home! */
    let seededOfflineOk = false
    let seededOfflineDetail = ''
    let singleHomeOk = false
    let singleHomeDetail = ''
    try {
      const offlineBundle = validateInstalledTarget(app)
      const sharedHome = join(scratchRoot, 'seeded-single-home')
      const sharedDshHome = join(sharedHome, '.dsh')
      mkdirSync(sharedDshHome, { recursive: true, mode: 0o700 })
      writeFileSync(
        join(sharedDshHome, '.credentials.yaml'),
        'version: 1\nrefs:\n  DEEPSEEK_API_KEY: installed-single-home-key\n',
        { mode: 0o600 },
      )
      writeFileSync(join(sharedDshHome, '.anonymous-user-id'), '12345678-1234-4123-8123-123456789abc\n')

      const formatRpcErr = (err) => {
        const cap = (text, maxLen = 200) => {
          const clean = String(text ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
          return clean.length > maxLen ? `${clean.slice(0, maxLen)}…[truncated]` : clean
        }
        if (err instanceof Error) {
          const code = typeof err.code === 'string' ? cap(err.code, 64) : undefined
          return JSON.stringify({ ...(code ? { code } : {}), message: cap(err.message, 200) })
        }
        if (typeof err === 'object' && err !== null) {
          /* Emit ONLY safe bounded fields (`code`, `message`); strip unknown/oversized payload properties! */
          const safe = {}
          if (typeof err.code === 'string') safe.code = cap(err.code, 64)
          if (typeof err.message === 'string') safe.message = cap(err.message, 200)
          if (Object.keys(safe).length > 0) return JSON.stringify(safe)
          return '{"message":"[redacted structured error]"}'
        }
        return cap(err, 200)
      }

      const isReservedPresetRefusal = (err) => {
        if (typeof err !== 'object' || err === null) return false
        const code = typeof err.code === 'string' ? err.code : ''
        const message = typeof err.message === 'string' ? err.message : ''
        if (code === 'gateway/not-found'
          || code === 'gateway/arguments-invalid'
          || code === 'gateway/bad-request'
          || code === 'gateway/method-not-found') {
          return false
        }
        /* Match either ReservedPresetError or SessionController's pre-mkdir ApiSessionReadOnly refusal (never trips on UUIDs or import errors). */
        return /preset\s+"desktop-assist"\s+is\s+reserved\s+for\s+sealed\s+desktop\s+assistance/i.test(message)
          || (code === 'session/agent-busy' && /^session\s+"[^"]+"\s+is\s+read-only(?:\s+desktop\s+assistance\s+history)?$/i.test(message))
      }

      const openFollowOpeningSnapshot = (runner, sessionId, timeoutMs = 15_000) => new Promise((resolveSnap, rejectSnap) => {
        const streamId = `assist-follow-${String(Date.now())}`
        let buf = ''
        let settled = false
        const cleanup = () => {
          clearTimeout(timer)
          runner.child?.stdout?.off('data', onData)
          try { runner.send({ type: 'stream/close', streamId }) } catch { /* closing */ }
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          rejectSnap(new Error(`session/follow opening snapshot timed out for ${sessionId}`))
        }, timeoutMs)
        const onData = (chunk) => {
          buf += chunk.toString('utf8')
          for (let idx; (idx = buf.indexOf('\n')) >= 0;) {
            const line = buf.slice(0, idx)
            buf = buf.slice(idx + 1)
            let wire
            try { wire = JSON.parse(line) } catch { continue }
            if (wire.type !== 'wire/message') continue
            let frame
            try { frame = JSON.parse(wire.encoded) } catch { continue }
            if (frame.streamId !== streamId) continue
            if (frame.type === 'stream/frame' && frame.value?.type === 'snapshot') {
              if (!settled) {
                settled = true
                cleanup()
                resolveSnap(frame.value)
              }
              return
            }
            if (frame.type === 'stream/error') {
              if (!settled) {
                settled = true
                cleanup()
                rejectSnap(new Error(`session/follow stream/error: ${String(frame.message ?? '')}`))
              }
              return
            }
          }
        }
        runner.child?.stdout?.on('data', onData)
        runner.send({
          type: 'stream/open',
          streamId,
          endpoint: 'session/follow',
          payload: {
            args: {
              request: {
                address: { kind: 'session', sessionId },
                maxMessages: 50,
              },
            },
          },
        })
      })

      const offlineBackend = hasBundledCuaDriver ? 'cua-driver' : 'agent-desktop'
      const offlineRunner = installDesktopOperationIntoProfile(offlineBundle, sharedHome, offlineBackend)
      try {
        await offlineRunner.start({ offline: true, timeout: 30_000 })
        const roster = await offlineRunner.call('agentPresets/list', {})
        const presets = Array.isArray(roster?.presets) ? roster.presets : []
        const defaultIds = presets.filter(p => p.isDefault === true).map(p => p.id)
        const hasLegacy = presets.some(p => p.id === 'desktop-operation' && p.isDefault !== true)
        const hasStandard = presets.some(p => p.id === 'standard')
        const hasAssist = presets.some(p => p.id === 'desktop-assist')
        let reservedCreateRefused = false
        let reservedCreateErr = ''
        try {
          await offlineRunner.call('session/create', {
            request: { cwd: join(sharedHome, 'workspace'), agentPreset: 'desktop-assist' },
          })
        } catch (err) {
          reservedCreateErr = formatRpcErr(err)
          reservedCreateRefused = isReservedPresetRefusal(err)
        }
        const logs = typeof offlineRunner.stderr === 'string' ? offlineRunner.stderr : ''
        const hasImportErr = /failed to import|TypeError:/i.test(logs)
        seededOfflineOk = defaultIds.length === 1
          && defaultIds[0] === 'standard'
          && hasLegacy
          && hasStandard
          && !hasAssist
          && reservedCreateRefused
          && !hasImportErr
        seededOfflineDetail = seededOfflineOk
          ? 'seeded offline Companion loaded DEEPSEEK_API_KEY cleanly, kept standard as sole default, listed desktop-operation, hid desktop-assist, and refused typed session/create(desktop-assist) with policy error'
          : `offline Companion roster mismatch: defaultIds=${JSON.stringify(defaultIds)} hasLegacy=${String(hasLegacy)} hasAssist=${String(hasAssist)} refused=${String(reservedCreateRefused)} err=${reservedCreateErr} importErr=${String(hasImportErr)}`
      } finally {
        await offlineRunner.stop()
      }

      /* Run sealed installed worker against the EXACT SAME synthetic home (sharedDshHome), then confirm teardown
         as Host owner and reopen through a fresh offline Companion restart! */
      const sharedWorkerScript = join(scratchRoot, 'run-single-home-worker.mjs')
      writeFileSync(
        sharedWorkerScript,
        `
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const workerJs = process.argv[2]
const home = process.argv[3]
const workerMod = await import(pathToFileURL(workerJs).href)

let turn = 0
const srv = createServer((reqHttp, res) => {
  const chunks = []
  reqHttp.on('data', c => chunks.push(c))
  reqHttp.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    const refMatch = /controlRef\\\\*":\\\\*"(ctrl_[0-9a-f]+)/.exec(body)
    const ref = refMatch ? refMatch[1] : 'ctrl_missing'
    turn += 1
    res.setHeader('content-type', 'text/event-stream')
    const send = (evs) => {
      for (const e of evs) res.write('event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n')
      res.end()
    }
    if (turn === 1) {
      send([
        { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tc1', name: 'propose_edit', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: ref, requestedValue: 'SingleHomeDept' }) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
        { type: 'message_stop' },
      ])
    } else {
      send([
        { type: 'message_start', message: { id: 'm2', usage: { input_tokens: 12 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Single-home edit verified.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } },
        { type: 'message_stop' },
      ])
    }
  })
})
srv.listen(0, '127.0.0.1')
await once(srv, 'listening')
const addr = srv.address()
const endpoint = 'http://127.0.0.1:' + String(addr.port) + '/anthropic/v1/messages'
const routeDigest = createHash('sha256').update(JSON.stringify([
  'deepseek-official',
  'deepseek-flash',
  endpoint,
  'llm-deepseek',
  'DEEPSEEK_API_KEY',
]), 'utf8').digest('hex')
const taskText = 'Fill SingleHomeDept'
const taskTextDigest = createHash('sha256').update(taskText, 'utf8').digest('hex')
const result = await workerMod.runSealedAssistWorkerSession({
  dshHome: home,
  sessionId: 'sess-single-home-1',
  deferTeardownConfirmationToOwner: true,
  policy: {
    guideEnabled: true,
    editEnabled: true,
    imageAssistEnabled: false,
    editAllowlist: [{
      bundleId: 'dev.octopus.two-window',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      controlRole: 'AXTextField',
      controlIdentifier: 'dept-field',
    }],
    confirmationTimeoutMs: 5000,
    launchTicketTtlMs: 10000,
    pausedLeaseTimeoutMs: 10000,
    inputQuietMs: 100,
    axMessagingTimeoutMs: 500,
    readbackTimeoutMs: 500,
    actionBusyTimeoutMs: 100,
    helperHandshakeTimeoutMs: 2000,
    helperHeartbeatMs: 750,
    helperHeartbeatMissLimit: 3,
    helperShutdownGraceMs: 1500,
    replacementReconcileAttemptMs: 1000,
    maxObservationNodes: 100,
    maxObservationBytes: 32768,
    maxCropPixels: 1048576,
    maxCropBytes: 524288,
    approvedRoutes: [{
      providerId: 'deepseek-official',
      modelId: 'deepseek-flash',
      endpointUrl: endpoint,
      adapterId: 'llm-deepseek',
      credentialRef: 'DEEPSEEK_API_KEY',
      allowLoopbackHttp: true,
    }],
  },
  ticket: {
    ticketId: 'tick-single-home-1',
    issuedAtMs: Date.now(),
    taskText,
    taskTextDigest,
    targetPid: process.pid,
    targetStartTimeMs: 1000,
    targetBundleId: 'dev.octopus.two-window',
    targetSigningTeam: 'adhoc',
    targetVersion: '1.0',
    appDisplayName: 'Single Home Fixture',
    mode: 'edit',
    imagePolicy: 'text-only',
    allowedDocuments: ['file:///tmp/octopus-fixture/form.draft'],
    route: {
      providerId: 'deepseek-official',
      modelId: 'deepseek-flash',
      canonicalEndpointUrl: endpoint,
      adapterId: 'llm-deepseek',
      credentialRef: 'DEEPSEEK_API_KEY',
      isLoopbackHttp: true,
      routeDigest,
    },
    observerHealthy: true,
    channelAuthDigest: 'single-home-auth',
  },
  helper: {
    async observeApp() {
      return {
        ok: true,
        revocationSeq: 1,
        secureReadsAttempted: 0,
        windows: [{
          windowIndex: 0,
          title: 'Form Window',
          document: 'file:///tmp/octopus-fixture/form.draft',
          controls: [{
            windowIndex: 0,
            role: 'AXTextField',
            identifier: 'dept-field',
            staticLabel: '部门',
            enabled: true,
            focused: false,
            editable: true,
            isEmpty: true,
            localValueSha256: createHash('sha256').update('').digest('hex'),
            editRevision: '1:0',
          }],
        }],
      }
    },
    async pointToControl() { return { ok: true, fallbackToText: true, detail: 'ok' } },
    async proposeEdit() { return { outcome: 'verified', detail: 'verified' } },
  },
})
srv.close()
assert.equal(result.ok, true, 'single-home worker failed: ' + String(result.error ?? ''))
assert.equal(result.verifiedEdits, 1)
const ownerWriter = await workerMod.AssistActionsWriter.open(join(home, 'desktop-assist-actions.sqlite'), 100)
try {
  ownerWriter.markTaskTeardownConfirmed('sess-single-home-1', 100, { requireExistingRow: true })
} finally {
  ownerWriter.close()
}
process.stdout.write(JSON.stringify({ ok: true }) + '\\n')
`,
      )
      const sharedWorkerRes = spawnSync(
        nodeBin,
        [sharedWorkerScript, workerJs, sharedDshHome],
        { encoding: 'utf8', timeout: 20_000, env: { DSH_HOME: sharedDshHome, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } },
      )
      let sharedWorkerOk = false
      if (sharedWorkerRes.status === 0) {
        try {
          sharedWorkerOk = JSON.parse(sharedWorkerRes.stdout.trim()).ok === true
        } catch { /* invalid JSON */ }
      }
      if (!sharedWorkerOk) {
        singleHomeOk = false
        singleHomeDetail = `single-home worker failed (status=${String(sharedWorkerRes.status)}): ${sharedWorkerRes.stderr || sharedWorkerRes.stdout}`
      } else {
        const reopenRunner = new InstalledCompanionRunner(offlineBundle, sharedHome, join(sharedHome, 'workspace'))
        try {
          await reopenRunner.start({ offline: true, timeout: 30_000 })
          /* Generated session/list RPC parameter name is `_request` (packages/api/session-controller/src/index.ts). */
          const listed = await reopenRunner.call('session/list', { _request: {} })
          const listItems = Array.isArray(listed?.items) ? listed.items : []
          const assistSummary = listItems.find(item => item.sessionId === 'sess-single-home-1')
          const listReadOnlyOk = assistSummary?.readOnly === true && assistSummary?.agentAvailable === false
          /* Obtain the real opening cursor via session/follow before requesting session/page! */
          const followSnapshot = await openFollowOpeningSnapshot(reopenRunner, 'sess-single-home-1')
          const followReadOnlyOk = followSnapshot?.header?.readOnly === true
            && typeof followSnapshot?.cursor === 'number'
            && followSnapshot.cursor >= 0
          const page = await reopenRunner.call('session/page', {
            request: {
              address: { kind: 'session', sessionId: 'sess-single-home-1' },
              throughSeq: followSnapshot.cursor,
              maxMessages: 50,
            },
          })
          const pageRecords = Array.isArray(page?.records) ? page.records : []
          let genericCreateRefused = false
          let genericCreateErr = ''
          try {
            await reopenRunner.call('session/create', {
              request: { cwd: join(sharedHome, 'workspace'), agentPreset: 'desktop-assist' },
            })
          } catch (err) {
            genericCreateErr = formatRpcErr(err)
            genericCreateRefused = isReservedPresetRefusal(err)
          }
          singleHomeOk = pageRecords.length > 0 && listReadOnlyOk && followReadOnlyOk && genericCreateRefused
          singleHomeDetail = singleHomeOk
            ? `single synthetic home reopened cold read-only history (${String(pageRecords.length)} records through cursor ${String(followSnapshot.cursor)}, readOnly=true, agentAvailable=false) across Companion -> worker -> restart with DEEPSEEK_API_KEY and refused typed session/create`
            : `single-home cold reopen mismatch: records=${String(pageRecords.length)} listReadOnly=${String(listReadOnlyOk)} followReadOnly=${String(followReadOnlyOk)} cursor=${String(followSnapshot?.cursor)} createRefused=${String(genericCreateRefused)} err=${genericCreateErr}`
        } finally {
          await reopenRunner.stop()
        }
      }
    } catch (err) {
      const errDetail = formatRpcErr(err)
      if (!seededOfflineOk) {
        seededOfflineDetail = `seeded offline Companion failed: ${errDetail}`
      }
      singleHomeOk = false
      singleHomeDetail = `single-home round-trip failed: ${errDetail}`
    }
    recordCase(
      'seeded-offline-companion-roster',
      true,
      seededOfflineOk ? 'passed' : 'failed',
      seededOfflineDetail,
    )
    recordCase(
      'single-home-companion-worker-cold-restart',
      true,
      singleHomeOk ? 'passed' : 'failed',
      singleHomeDetail,
    )

    /* 8. Real sealed Cordis AgentLoop + JsonlSessionPersistence (_no-cwd) E2E inside installed bundled Node! */
    const workerHome = join(scratchRoot, 'worker-home')
    mkdirSync(workerHome, { recursive: true, mode: 0o700 })
    const workerE2eScript = join(scratchRoot, 'run-installed-worker-e2e.mjs')
    writeFileSync(
      workerE2eScript,
      `
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const harnessNm = process.argv[2]
const workerJs = process.argv[3]
const home = process.argv[4]
const req = createRequire(join(harnessNm, '_anchor.cjs'))
const importPkg = (name) => import(pathToFileURL(req.resolve(name)).href)

const { Context } = await importPkg('@deepseek-ai/cordis')
const { SessionId } = await importPkg('@deepseek-ai/dsh-session')
const { default: JsonlSessionPersistence } = await importPkg('@deepseek-ai/dsh-session-persistence-jsonl')
const workerMod = await import(pathToFileURL(workerJs).href)

writeFileSync(join(home, '.credentials.yaml'), 'version: 1\\nrefs:\\n  DEEPSEEK_API_KEY: installed-e2e-key\\n', { mode: 0o600 })
writeFileSync(join(home, '.anonymous-user-id'), '12345678-1234-4123-8123-123456789abc\\n')

let turn = 0
const srv = createServer((reqHttp, res) => {
  const chunks = []
  reqHttp.on('data', c => chunks.push(c))
  reqHttp.on('end', () => {
    turn += 1
    res.setHeader('content-type', 'text/event-stream')
    const send = (evts) => res.end(evts.map(e => 'event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n').join(''))
    if (turn === 1) {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      const refMatch = /controlRef\\\\*":\\\\*"(ctrl_[0-9a-f]+)/.exec(bodyStr)
      assert.ok(refMatch && refMatch[1], 'expected opaque controlRef in initial observation')
      send([
        { type: 'message_start', message: { id: 'm1', model: 'deepseek-flash', usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'propose_edit', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ controlRef: refMatch[1], requestedValue: 'DeptA' }) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ])
    } else {
      send([
        { type: 'message_start', message: { id: 'm2', model: 'deepseek-flash', usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Installed worker edit verified.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ])
    }
  })
})
srv.listen(0, '127.0.0.1')
await once(srv, 'listening')
const port = srv.address().port
const endpoint = 'http://127.0.0.1:' + String(port) + '/anthropic/v1/messages'
/* Canonical 5-element array digest matching computeCanonicalRouteDigest in assist-config.ts! */
const routeDigest = createHash('sha256').update(JSON.stringify([
  'deepseek-official',
  'deepseek-flash',
  endpoint,
  'llm-deepseek',
  'DEEPSEEK_API_KEY',
]), 'utf8').digest('hex')
const taskText = 'Fill DeptA in Window 1'
const taskTextDigest = createHash('sha256').update(taskText, 'utf8').digest('hex')

const helper = {
  async observeApp() {
    return {
      ok: true,
      revocationSeq: 1,
      secureReadsAttempted: 0,
      windows: [{
        windowIndex: 0,
        title: '报名表草稿',
        document: 'form.draft',
        controls: [{
          windowIndex: 0,
          role: 'AXTextField',
          identifier: 'fixture-dept-field',
          staticLabel: '部门',
          enabled: true,
          focused: false,
          editable: true,
          isEmpty: true,
          localValueSha256: createHash('sha256').update('').digest('hex'),
        }],
      }],
    }
  },
  async pointToControl() { return { ok: true, fallbackToText: true, detail: 'text' } },
  async proposeEdit(input) {
    assert.equal(input.expectedWindowTitle, '报名表草稿')
    assert.equal(input.expectedDocument, 'form.draft')
    return { outcome: 'verified', detail: 'matched' }
  },
}

const result = await workerMod.runSealedAssistWorkerSession({
  dshHome: home,
  sessionId: 'sess-installed-1',
  policy: {
    guideEnabled: true,
    editEnabled: true,
    imageAssistEnabled: false,
    launchTicketTtlMs: 30000,
    confirmationTimeoutMs: 60000,
    helperHandshakeTimeoutMs: 2500,
    helperHeartbeatMs: 750,
    helperHeartbeatMissLimit: 3,
    helperShutdownGraceMs: 1500,
    axMessagingTimeoutMs: 1000,
    readbackTimeoutMs: 2000,
    inputQuietMs: 1000,
    maxObservationNodes: 150,
    maxObservationBytes: 24576,
    maxCropPixels: 1048576,
    maxCropBytes: 1048576,
    actionBusyTimeoutMs: 100,
    replacementReconcileAttemptMs: 1000,
    editAllowlist: [{
      bundleId: 'dev.octopus.two-window',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      controlRole: 'AXTextField',
    }],
    approvedRoutes: [{
      providerId: 'deepseek-official',
      modelId: 'deepseek-flash',
      endpointUrl: endpoint,
      adapterId: 'llm-deepseek',
      credentialRef: 'DEEPSEEK_API_KEY',
      allowLoopbackHttp: true,
    }],
  },
  ticket: {
    ticketId: 't-inst-1',
    issuedAtMs: Date.now(),
    taskText,
    taskTextDigest,
    targetPid: 4242,
    targetStartTimeMs: 1000,
    targetBundleId: 'dev.octopus.two-window',
    targetSigningTeam: 'adhoc',
    targetVersion: '1.0',
    appDisplayName: 'Two Window Fixture',
    mode: 'edit',
    imagePolicy: 'text-only',
    route: {
      providerId: 'deepseek-official',
      modelId: 'deepseek-flash',
      canonicalEndpointUrl: endpoint,
      adapterId: 'llm-deepseek',
      credentialRef: 'DEEPSEEK_API_KEY',
      isLoopbackHttp: true,
      routeDigest,
    },
    observerHealthy: true,
    channelAuthDigest: 'digest',
  },
  helper,
})
srv.close()
assert.equal(result.ok, true, 'worker session must succeed: ' + String(result.error ?? ''))
assert.equal(result.verifiedEdits, 1)
assert.equal(result.text, 'Installed worker edit verified.')

const readerCtx = new Context()
await readerCtx.plugin(JsonlSessionPersistence, { root: join(home, 'sessions') })
const listed = await readerCtx.sessionPersistence.list()
assert.equal(listed.some(e => e.header.id === 'sess-installed-1'), true)
const h = await readerCtx.sessionPersistence.open(SessionId('sess-installed-1'), 'read')
const { events } = await h.read()
assert.equal(h.header.agentPreset, 'desktop-assist')
assert.equal(h.header.cwd, undefined)
assert.equal(events.some(e => e.type === 'tool/result'), true)
await h.close()
await readerCtx.fiber.dispose()
process.stdout.write(JSON.stringify({ ok: true, verifiedEdits: result.verifiedEdits, eventCount: events.length }) + '\\n')
`,
    )
    const wrkE2eRes = spawnSync(
      nodeBin,
      [workerE2eScript, harnessNm, workerJs, workerHome],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: { DSH_HOME: workerHome, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      },
    )
    let wrkE2eOk = false
    if (wrkE2eRes.status === 0) {
      try {
        wrkE2eOk = JSON.parse(wrkE2eRes.stdout.trim()).ok === true
      } catch { /* invalid JSON */ }
    }
    recordCase(
      'sealed-cordis-worker-e2e-and-jsonl-readback',
      true,
      wrkE2eOk ? 'passed' : 'failed',
      wrkE2eOk
        ? 'installed bundled Node ran real Cordis AgentLoop edit + verified _no-cwd JsonlSessionPersistence readback'
        : `installed worker E2E failed (status=${String(wrkE2eRes.status)}): ${wrkE2eRes.stderr || wrkE2eRes.stdout}`,
    )

    /* 9. Real supervisor CLI enforcement in installed bundled Node (independent isolated negative cases)! */
    const supAppDataCorrupt = join(scratchRoot, 'sup-app-data-corrupt')
    const supAppDataClean = join(scratchRoot, 'sup-app-data-clean')
    mkdirSync(join(supAppDataCorrupt, 'assist-runs'), { recursive: true, mode: 0o700 })
    mkdirSync(join(supAppDataClean, 'assist-runs'), { recursive: true, mode: 0o700 })
    writeFileSync(join(supAppDataCorrupt, 'assist-runs/active-teardown.json'), '{corrupt-json')
    const supDriver = join(scratchRoot, 'run-sup-neg.mjs')
    writeFileSync(
      supDriver,
      `
import { spawn } from 'node:child_process'
import { once } from 'node:events'

const nodeBin = process.argv[2]
const supJs = process.argv[3]
const helperBin = process.argv[4]
const appDataCorrupt = process.argv[5]
const appDataClean = process.argv[6]

const runLaunch = async (appDataDir, payload) => {
  const child = spawn(nodeBin, [supJs, '--supervised-control-fd', '3'], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: { OCTOPUS_APP_DATA: appDataDir, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d.toString('utf8') })
  child.stdio[3].end(JSON.stringify(payload) + '\\n')
  const [code] = await once(child, 'exit')
  return { code, stderr }
}

const corruptRes = await runLaunch(appDataCorrupt, {
  type: 'launch',
  helperPath: helperBin,
  helperArgs: ['--probe'],
  signingMode: 'internal-adhoc',
  canonicalAppDataDir: appDataCorrupt,
  policy: { guideEnabled: true },
})
const mismatchRes = await runLaunch(appDataClean, {
  type: 'launch',
  helperPath: '/tmp/untrusted-helper',
  helperArgs: ['--probe'],
  signingMode: 'internal-adhoc',
  canonicalAppDataDir: appDataClean,
  policy: { guideEnabled: true },
})
process.stdout.write(JSON.stringify({
  corruptOk: corruptRes.code === 1 && /active-teardown\\.json is corrupt/i.test(corruptRes.stderr),
  corruptStderr: corruptRes.stderr.trim(),
  mismatchOk: mismatchRes.code === 1 && /does not match sealed \\.app helper/i.test(mismatchRes.stderr),
  mismatchStderr: mismatchRes.stderr.trim(),
}) + '\\n')
`,
    )
    const supNegRes = spawnSync(
      nodeBin,
      [supDriver, nodeBin, supervisorJs, helperBin, supAppDataCorrupt, supAppDataClean],
      { encoding: 'utf8', timeout: 15_000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } },
    )
    let corruptOk = false
    let corruptDetail = `status=${String(supNegRes.status)}: ${supNegRes.stderr || supNegRes.stdout}`
    let mismatchOk = false
    let mismatchDetail = `status=${String(supNegRes.status)}: ${supNegRes.stderr || supNegRes.stdout}`
    if (supNegRes.status === 0) {
      try {
        const parsed = JSON.parse(supNegRes.stdout.trim())
        corruptOk = parsed.corruptOk === true
        corruptDetail = corruptOk
          ? 'installed assist-supervisor.js rejected corrupt active-teardown.json with exact diagnostic'
          : `unexpected corrupt teardown output: ${String(parsed.corruptStderr ?? '')}`
        mismatchOk = parsed.mismatchOk === true
        mismatchDetail = mismatchOk
          ? 'installed assist-supervisor.js rejected untrusted helperPath outside sealed .app'
          : `unexpected helperPath mismatch output: ${String(parsed.mismatchStderr ?? '')}`
      } catch { /* invalid JSON */ }
    }
    recordCase('supervisor-corrupt-teardown-refusal', true, corruptOk ? 'passed' : 'failed', corruptDetail)
    recordCase('supervisor-untrusted-helper-path-refusal', true, mismatchOk ? 'passed' : 'failed', mismatchDetail)

    /* 10. Real --setpgid-exec PGID isolation check inside installed .app (no detached/setsid, rejects invalid FD & bad path)! */
    const setpgidRes = spawnSync(
      helperBin,
      ['--setpgid-exec', '--signing-mode', signingMode, ...teamArgs, '--keep-fd', '9001', '--', nodeBin, supervisorJs],
      { encoding: 'utf8', timeout: 10_000 },
    )
    const setpgidBadPathRes = spawnSync(
      helperBin,
      ['--setpgid-exec', '--signing-mode', signingMode, ...teamArgs, '--', '/bin/sh', '-c', 'echo bad'],
      { encoding: 'utf8', timeout: 10_000 },
    )
    const setpgidOk = setpgidRes.status === 6 && setpgidBadPathRes.status === 6
    recordCase(
      'setpgid-exec-negative-fd-and-path-refusal',
      true,
      setpgidOk ? 'passed' : 'failed',
      setpgidOk
        ? 'installed helper --setpgid-exec rejected nonexistent keep-fd and non-supervisor exec targets with exit 6'
        : `unexpected --setpgid-exec statuses: badFd=${String(setpgidRes.status)} badPath=${String(setpgidBadPathRes.status)}`,
    )

    /* 10b. Verify offline resolution of speech-to-text, speech-to-text-sensevoice (SenseVoiceWorker),
            and sherpa-onnx-node from installed harness/node_modules plus collision-free coexistence
            between desktop-operation's DesktopAssistService and voice-input-bundle's ctx.speechToText. */
    const speechCoexistDriver = join(scratchRoot, 'speech-coexist-driver.mjs')
    const speechHome = join(scratchRoot, 'speech-home')
    mkdirSync(speechHome, { recursive: true })
    writeFileSync(
      speechCoexistDriver,
      `
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const [harnessNm, homeDir] = process.argv.slice(2)
const req = createRequire(join(harnessNm, 'package.json'))
const sherpaPath = req.resolve('sherpa-onnx-node')
const sttMod = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-experimental-speech-to-text')).href)
const svMod = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-experimental-speech-to-text-sensevoice')).href)
const cordisMod = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href)
const opMod = await import(pathToFileURL(join(harnessNm, '@deepseek-ai/dsh-experimental-desktop-operation/lib/index.js')).href)
const hostMod = await import(pathToFileURL(join(harnessNm, '@deepseek-ai/dsh-experimental-desktop-operation/lib/types/assist-host.js')).href)
const cfgMod = await import(pathToFileURL(join(harnessNm, '@deepseek-ai/dsh-experimental-desktop-operation/lib/types/assist-config.js')).href)
const tdMod = await import(pathToFileURL(join(harnessNm, '@deepseek-ai/dsh-experimental-desktop-operation/lib/types/assist-teardown.js')).href)

const hasWorker = typeof svMod.SenseVoiceWorker === 'function'
const ctx = new cordisMod.Context()
ctx.provide('agentPresets', {
  registerReservedPresetGuard: () => () => {},
  registerReadOnlyHistoryPolicy: () => () => {},
})
ctx.provide('subprocess', { spawn: () => { throw new Error('offline-no-spawn') } })
ctx.provide('speechToText', {
  snapshot: () => ({
    providers: [{
      id: 'sensevoice-local',
      name: 'SenseVoiceSmall (INT8)',
      location: 'host-local',
      languages: ['auto'],
      downloadSources: ['https://hf-mirror.com'],
      preparation: { phase: 'unprepared' },
    }],
    selection: { providerId: 'sensevoice-local', language: 'auto' },
  }),
  prepare: () => {},
  cancelPreparation: async () => {},
  resolve: (r) => ({ audio: r.audio, language: r.language ?? 'auto', provider: { info: { id: 'sensevoice-local', name: 'SenseVoice', location: 'host-local', languages: ['auto'] }, transcribe: async () => ({ text: '', audioSeconds: 0, inferenceSeconds: 0 }) } }),
  transcribe: async () => ({ text: '', audioSeconds: 0, inferenceSeconds: 0 }),
})
const svc = new hostMod.DesktopAssistService({}, [], {
  execPath: () => process.execPath,
  env: () => ({}),
  dshHome: () => homeDir,
  platform: () => 'darwin',
  arch: () => 'arm64',
  teardownOps: tdMod.posixFsTeardownOps,
  verifyCarrierAncestry: () => true,
  sealedPolicy: cfgMod.resolveAssistPolicyConfig({ voiceInputEnabled: true }),
})
svc.mountOnContext(ctx)
const status = svc.getVoiceStatus()
await ctx.fiber.dispose()
process.stdout.write(JSON.stringify({
  ok: Boolean(sherpaPath) && Boolean(sttMod) && hasWorker && Boolean(opMod) && status.providerSource === 'shared-speech-service',
  hasWorker,
  providerSource: status.providerSource,
  phase: status.phase,
}) + '\\n')
`,
    )
    const speechRes = spawnSync(
      nodeBin,
      [speechCoexistDriver, harnessNm, speechHome],
      { encoding: 'utf8', timeout: 15_000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } },
    )
    let speechOk = false
    let speechDetail = `status=${String(speechRes.status)}: ${speechRes.stderr || speechRes.stdout}`
    if (speechRes.status === 0) {
      try {
        const parsed = JSON.parse(speechRes.stdout.trim())
        speechOk = parsed.ok === true
        speechDetail = speechOk
          ? `installed harness resolved speech-to-text, SenseVoiceWorker, and sherpa-onnx-node offline with providerSource=${String(parsed.providerSource)}`
          : `speech coexistence probe returned unexpected payload: ${speechRes.stdout.trim()}`
      } catch { /* invalid JSON */ }
    }
    recordCase(
      'seeded-speech-sensevoice-resolution-and-coexistence',
      true,
      speechOk ? 'passed' : 'failed',
      speechDetail,
    )
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true })
  }

  /* 11. In full `--assist-only` or `--assist-qualify` mode, evaluate the 6 line-266 interactive/hardware cases
         fail-closed via `assist-p0-qualification-runner.mjs`. In `--assist-smoke` mode (`smokeOnly === true`),
         stop after the exact 14 noninteractive checks. NEVER sends raw PID signals, NEVER accepts a synthetic
         PASS flag or static event file, and NEVER credits unattributed fixture output or a liveness ping alone. */
  if (!smokeOnly) {
    const interactiveResults = await evaluateInteractiveAssistScenarios({
      app,
      helperBin,
      manifestPath,
      harnessNm,
      signingMode,
      ...(teamId === undefined ? {} : { teamId }),
      probe,
      operatorQualification: options.operatorQualification === true,
      ...(options.scenarioId === undefined ? {} : { scenarioId: options.scenarioId }),
      ...(options.fixtureSigningTeam === undefined ? {} : { fixtureSigningTeam: options.fixtureSigningTeam }),
      ...(options.interactiveRunnerOptions ?? {}),
    })
    for (const row of interactiveResults) {
      recordCase(row.id, row.required, row.status, row.detail)
    }
  }

  const seenIds = new Set()
  const duplicateIds = []
  for (const c of cases) {
    if (seenIds.has(c.id)) duplicateIds.push(c.id)
    seenIds.add(c.id)
  }
  const missingIds = expectedIds.filter(id => !seenIds.has(id))
  const unexpectedIds = [...seenIds].filter(id => !expectedIds.includes(id))
  if (duplicateIds.length > 0) blockers.push(`duplicate case IDs: ${duplicateIds.join(', ')}`)
  if (missingIds.length > 0) blockers.push(`missing expected case IDs: ${missingIds.join(', ')}`)
  if (unexpectedIds.length > 0) blockers.push(`unexpected case IDs: ${unexpectedIds.join(', ')}`)

  const executed = cases.filter(c => c.status === 'passed' || c.status === 'failed').length
  const passed = cases.filter(c => c.status === 'passed').length
  const failed = cases.filter(c => c.status === 'failed').length
  const skipped = cases.filter(c => c.status === 'skipped').length
  const requiredSkipped = cases.filter(c => c.required && c.status === 'skipped').length

  const exactSuiteComplete = duplicateIds.length === 0
    && missingIds.length === 0
    && unexpectedIds.length === 0
    && cases.length === expectedIds.length
    && executed === expectedIds.length
    && passed === expectedIds.length

  return {
    ok: failed === 0 && skipped === 0 && requiredSkipped === 0 && exactSuiteComplete,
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
  const preparedCli = parsePreparedCuaCliArgs(args)
  if (preparedCli !== null) {
    assertPreparedCuaHostSupported()
    const summary = await verifyInstalledMacosDesktopOperation(preparedCli.appTarget, {
      cuaAssetDir: preparedCli.cuaAssetDir,
      appDataDir: preparedCli.appDataDir,
      offline: preparedCli.offline,
    })
    process.stdout.write(`macos-installed-cua OK: ${JSON.stringify(summary)}\n`)
  } else {
    let cli
    try {
      cli = parseAssistVerifyCliArgs(args)
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
    if (cli.mode === 'assist-smoke') {
      const smokeSummary = await verifyInstalledMacosDesktopAssist(cli.appTarget, { smokeOnly: true })
      process.stdout.write(`macos-installed-assist-smoke: ${JSON.stringify(smokeSummary)}\n`)
      if (!smokeSummary.ok) process.exit(1)
    } else if (cli.mode === 'assist-only') {
      const assistSummary = await verifyInstalledMacosDesktopAssist(cli.appTarget, { smokeOnly: false })
      process.stdout.write(`macos-installed-assist: ${JSON.stringify(assistSummary)}\n`)
      if (!assistSummary.ok) process.exit(1)
    } else if (cli.mode === 'assist-qualify') {
      const qualifySummary = await verifyInstalledMacosDesktopAssist(cli.appTarget, {
        smokeOnly: false,
        operatorQualification: true,
        ...(cli.scenarioId === undefined ? {} : { scenarioId: cli.scenarioId }),
        fixtureSigningTeam: cli.fixtureSigningTeam,
      })
      if (cli.scenarioId === undefined) {
        /* Full 20-case operator qualification emits the canonical gate prefix consumed by verify-desktop-macos-gates. */
        process.stdout.write(`macos-installed-assist: ${JSON.stringify(qualifySummary)}\n`)
      } else {
        /* Single-scenario diagnostic runs use a distinct prefix and explicit flag so they can never pass full qualification. */
        process.stdout.write(`macos-installed-assist-scenario: ${JSON.stringify({ ...qualifySummary, fullQualificationEligible: false })}\n`)
      }
      if (!qualifySummary.ok) process.exit(1)
    } else {
      const summary = await verifyInstalledMacosDesktopOperation(cli.appTarget)
      process.stdout.write(`macos-installed-cua OK: ${JSON.stringify(summary)}\n`)
    }
  }
}
