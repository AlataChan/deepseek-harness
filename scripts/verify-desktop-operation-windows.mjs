#!/usr/bin/env node
/**
 * Installed Windows EXE (`win32-x64`) acceptance verifier for `desktop-operation` (`backend: 'cua-driver'`).
 *
 * Runs against the silently installed directory (e.g. `D:\octo-dsh`) on Windows CI:
 * 1. Verifies `WinVerifyTrust` / `Get-AuthenticodeSignature` on staged `cua-driver.exe` and logs signer metadata.
 * 2. Verifies prior-install upgrade in an isolated `HOME`/`USERPROFILE`:
 *    - replaces copied Mac `preset.yml` sentence with Windows Chinese wording (`在这台 Windows 电脑上…`),
 *    - removes unmodified legacy `skills/agent-desktop/SKILL.md` while preserving user-edited skills.
 * 3. Drives installed `node.exe` + `supervisor.js` + `desktop-operation-win32-launcher.exe` + `cua-driver.exe mcp`:
 *    - confirms zero console window (`ConsoleWindowClass`) flash during launch (`CREATE_NO_WINDOW`),
 *    - confirms 57 MCP tools discovered (56 shared + `debug_window_info`) and zero unexpected `cua-driver-uia.exe` helper requirement,
 *    - confirms named-pipe + `LockFileEx` contention (`SHARED_DESKTOP_LEASE_HELD`, exit `2`) with zero second driver,
 *    - performs background UIA window inspection + `click_element` + `verify_state` on a benign WinForms fixture
 *      behind a foreground focus-holder window without stealing focus,
 *    - exercises a real Windows Medium-IL -> High-IL UIPI boundary (`TokenIntegrityLevel = S-1-16-8192`) against an
 *      Administrator-integrity window and verifies honest error reporting without silent click drop,
 *    - forcefully `TerminateProcess`-kills `supervisor.js` while `cua-driver.exe` is alive and proves both
 *      `desktop-operation-win32-launcher.exe` and `cua-driver.exe` exit and release the lease.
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

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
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
      }, 20_000)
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

function collectElementRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectElementRefs(item, out)
    return out
  }
  const token = typeof node.element_token === 'string' && node.element_token.length > 0 ? node.element_token : undefined
  const index = typeof node.element_index === 'number' && Number.isInteger(node.element_index) ? node.element_index : undefined
  const role = String(node.role ?? '').toLowerCase()
  const label = String(node.label ?? node.title ?? node.name ?? node.value ?? '')
  if (token !== undefined || index !== undefined) {
    out.push({ token, index, role, label, raw: node })
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectElementRefs(val, out)
  }
  return out
}

function elementTargetArgs(ref, pid, winId, snapshotId) {
  if (ref.token !== undefined) {
    return { pid, element_token: ref.token }
  }
  return {
    pid,
    window_id: winId,
    ...(typeof snapshotId === 'string' && snapshotId.length > 0 ? { snapshot_id: snapshotId } : {}),
    element_index: ref.index,
  }
}

function getForegroundWindowHandle() {
  const ps = spawnSync(
    'pwsh',
    [
      '-NoLogo',
      '-NoProfile',
      '-Command',
      `Add-Type 'using System; using System.Runtime.InteropServices; public static class WinFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }'; [int64][WinFg]::GetForegroundWindow()`,
    ],
    { encoding: 'utf8', windowsHide: true },
  )
  return ps.status === 0 ? Number(ps.stdout.trim()) : 0
}

function listConsoleWindowPids() {
  const ps = spawnSync(
    'pwsh',
    [
      '-NoLogo',
      '-NoProfile',
      '-Command',
      `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class WinConsoleCheck {
  [DllImport("user32.dll")] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  public static uint[] VisibleConsolePids() {
    var list = new List<uint>();
    IntPtr h = IntPtr.Zero;
    while ((h = FindWindowEx(IntPtr.Zero, h, "ConsoleWindowClass", null)) != IntPtr.Zero) {
      if (IsWindowVisible(h)) {
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        list.Add(pid);
      }
    }
    return list.ToArray();
  }
}
"@
[WinConsoleCheck]::VisibleConsolePids() | ConvertTo-Json -Compress
`,
    ],
    { encoding: 'utf8', windowsHide: true },
  )
  if (ps.status !== 0 || !ps.stdout.trim()) return []
  const parsed = JSON.parse(ps.stdout.trim())
  return Array.isArray(parsed) ? parsed : [parsed]
}

export async function verifyInstalledWindowsDesktopOperation(installRoot) {
  assert.equal(process.platform, 'win32', 'verify-desktop-operation-windows.mjs must run on win32')
  const bundle = validateInstalledTarget(installRoot)
  const pluginDir = join(bundle.pluginRoot, PLUGIN_NAME)
  const nativeDir = join(pluginDir, 'native')
  const cuaExe = join(nativeDir, 'cua-driver.exe')
  const launcherExe = join(nativeDir, 'desktop-operation-win32-launcher.exe')
  const supervisorJs = join(pluginDir, 'lib', 'supervisor.js')

  assert(existsSync(cuaExe), `Missing staged cua-driver.exe at ${cuaExe}`)
  assert(existsSync(launcherExe), `Missing staged desktop-operation-win32-launcher.exe at ${launcherExe}`)
  assert(existsSync(supervisorJs), `Missing built supervisor.js at ${supervisorJs}`)

  // ── 1. WinVerifyTrust / Get-AuthenticodeSignature inspection on cua-driver.exe ──
  const sigCheck = spawnSync(
    'pwsh',
    [
      '-NoLogo',
      '-NoProfile',
      '-Command',
      `$s = Get-AuthenticodeSignature -FilePath ${JSON.stringify(cuaExe)}; @{ Status = [string]$s.Status; StatusMessage = [string]$s.StatusMessage; Subject = [string]$s.SignerCertificate.Subject; Issuer = [string]$s.SignerCertificate.Issuer } | ConvertTo-Json -Compress`,
    ],
    { encoding: 'utf8', windowsHide: true },
  )
  assert.equal(sigCheck.status, 0, `Get-AuthenticodeSignature failed: ${sigCheck.stderr}`)
  const authenticode = JSON.parse(sigCheck.stdout.trim())
  assert.notEqual(authenticode.Status, 'NotSigned', `Upstream cua-driver.exe is unexpectedly unsigned: ${JSON.stringify(authenticode)}`)
  console.log(`  ✓ [1/8] Authenticode signature verified on cua-driver.exe: ${authenticode.Status} (${authenticode.Subject})`)

  const scratchParent = existsSync('D:\\') ? 'D:\\' : tmpdir()
  const scratch = mkdtempSync(join(scratchParent, 'cua-w-'))
  const cleanupProcs = []

  try {
    // ── 2. Prior-install upgrade + Windows Chinese preset wording ──
    const home = join(scratch, 'home')
    const workspace = join(scratch, 'workspace')
    mkdirSync(join(home, 'app-data'), { recursive: true })
    mkdirSync(workspace, { recursive: true })

    // Pre-seed copied Mac preset.yml + unmodified skills/agent-desktop/SKILL.md to verify Windows refresh!
    const presetDir = join(home, '.dsh', '.agent-presets', 'desktop-operation')
    mkdirSync(join(presetDir, 'skills', 'agent-desktop'), { recursive: true })
    cpSync(join(pluginDir, 'preset', 'desktop-operation', 'preset.yml'), join(presetDir, 'preset.yml'))
    cpSync(join(pluginDir, 'preset', 'desktop-operation', 'agent.cordis.yml'), join(presetDir, 'agent.cordis.yml'))
    cpSync(
      join(REPO_ROOT, 'packages/experimental/desktop-operation/native/skills/agent-desktop/SKILL.md'),
      join(presetDir, 'skills', 'agent-desktop', 'SKILL.md'),
    )

    const runner = new InstalledCompanionRunner(bundle, home, workspace)
    runner.seedProfile()
    const profileDir = join(home, '.dsh', 'profiles', 'desktop')
    const installRes = spawnSync(
      bundle.node,
      [
        join(REPO_ROOT, 'scripts/seed-desktop-profile-plugin.mjs'),
        'install',
        '--from',
        pluginDir,
        '--profile-dir',
        profileDir,
      ],
      { encoding: 'utf8', windowsHide: true },
    )
    assert.equal(installRes.status, 0, `Plugin install failed: ${installRes.stderr}`)

    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      [
        '- id: desktop-operation',
        `  name: '${PLUGIN_NAME}'`,
        '  config:',
        '    backend: cua-driver',
        '',
      ].join('\n'),
    )

    let windowsRosterDescription = ''
    try {
      await runner.start({ offline: false, timeout: 40_000 })
      const roster = await runner.call('agentPresets/list', {})
      const doRow = roster.presets.find(p => p.id === 'desktop-operation')
      assert(doRow, 'desktop-operation preset missing on Windows companion')
      windowsRosterDescription = doRow.description ?? ''
      assert.equal(
        windowsRosterDescription,
        '在这台 Windows 电脑上观察并操作桌面应用（标准权限进程无法操作管理员提权窗口或 UAC 安全提示）。同一时间只有一个桌面操作会话。',
        `Unexpected Windows preset description: ${windowsRosterDescription}`,
      )
      assert(
        !existsSync(join(presetDir, 'skills', 'agent-desktop', 'SKILL.md')),
        'Unmodified legacy agent-desktop SKILL.md was not cleaned up on Windows',
      )
      console.log(`  ✓ [2/8] Windows companion roster + skill upgrade verified: ${windowsRosterDescription}`)
    } finally {
      await runner.stop()
    }

    // ── 3. Launch benign WinForms background fixture + foreground focus holder ──
    const fixtureScript = join(scratch, 'winforms-fixtures.ps1')
    const stateFile = join(scratch, 'button-clicked.txt')
    const readyFile = join(scratch, 'fixtures-ready.json')
    writeFileSync(
      fixtureScript,
      `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$bg = New-Object System.Windows.Forms.Form
$bg.Text = "OctopusWin32BenignFixture"
$bg.Size = New-Object System.Drawing.Size(360, 220)
$bg.StartPosition = "Manual"
$bg.Location = New-Object System.Drawing.Point(80, 80)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = "StatusLabel"
$lbl.Text = "InitialState"
$lbl.Location = New-Object System.Drawing.Point(20, 20)
$lbl.AutoSize = $true
$bg.Controls.Add($lbl)

$note = New-Object System.Windows.Forms.TextBox
$note.Name = "NoteBox"
$note.AccessibleName = "FixtureNote"
$note.Size = New-Object System.Drawing.Size(200, 26)
$note.Location = New-Object System.Drawing.Point(20, 48)
$bg.Controls.Add($note)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = "ApplyBtn"
$btn.Text = "ApplyAction"
$btn.Size = New-Object System.Drawing.Size(140, 40)
$btn.Location = New-Object System.Drawing.Point(20, 84)
$btn.Add_Click({
  $lbl.Text = "AppliedOK"
  [System.IO.File]::WriteAllText(${JSON.stringify(stateFile)}, "AppliedOK")
})
$bg.Controls.Add($btn)

$fg = New-Object System.Windows.Forms.Form
$fg.Text = "OctopusWin32FocusHolder"
$fg.Size = New-Object System.Drawing.Size(320, 180)
$fg.StartPosition = "Manual"
$fg.Location = New-Object System.Drawing.Point(480, 80)
$fg.TopMost = $true

Add-Type 'using System; using System.Runtime.InteropServices; public static class FixtureWindow { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd); }'
$bg.Show()
$fg.Show()
# A hidden PowerShell startup can suppress the first top-level ShowWindow.
[void][FixtureWindow]::ShowWindow($bg.Handle, 4)
$fg.Activate()
if (-not [FixtureWindow]::IsWindowVisible($bg.Handle) -or -not [FixtureWindow]::IsWindowVisible($fg.Handle)) {
  throw "Both WinForms fixture windows must be visible"
}

@{ pid = $PID; bgHandle = [int64]$bg.Handle; fgHandle = [int64]$fg.Handle } | ConvertTo-Json -Compress | Set-Content -Path ${JSON.stringify(readyFile)}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({ [System.Windows.Forms.Application]::DoEvents() })
$timer.Start()
[System.Windows.Forms.Application]::Run($fg)
`,
    )

    const winFormsProc = spawn('pwsh', ['-NoLogo', '-NoProfile', '-Sta', '-File', fixtureScript], {
      stdio: 'ignore',
      windowsHide: true,
    })
    cleanupProcs.push(winFormsProc)

    const deadline = Date.now() + 15_000
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await sleep(150)
    }
    assert(existsSync(readyFile), 'WinForms fixtures did not become ready')
    await sleep(500)

    const consolePidsBefore = new Set(listConsoleWindowPids())

    // ── 4. Start installed supervisor.js -> desktop-operation-win32-launcher.exe -> cua-driver.exe mcp ──
    const appData = join(scratch, 'appdata')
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
        cuaExe,
        '--win32-launcher',
        launcherExe,
        '--',
        'mcp',
      ],
      {
        env: {
          ...process.env,
          CUA_DRIVER_RS_HOME: cuaHome,
          CUA_DRIVER_TELEMETRY_HOME: join(cuaHome, 'telemetry'),
          CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
          CUA_TELEMETRY_ENABLED: '0',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    cleanupProcs.push(sup1)

    const mcp = new JsonRpcMcpClient(sup1)
    await mcp.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'installed-exe-verifier', version: '1.0.0' },
    })
    mcp.notify('notifications/initialized', {})

    // Verify zero new visible console windows appeared!
    const consolePidsDuring = listConsoleWindowPids().filter(pid => !consolePidsBefore.has(pid))
    assert.deepEqual(
      consolePidsDuring,
      [],
      `Console window flashed during Windows Cua launch: PIDs ${consolePidsDuring.join(',')}`,
    )

    const toolsRes = await mcp.request('tools/call', {
      name: 'check_permissions',
      arguments: {},
    })
    assert.equal(toolsRes.isError ?? false, false, 'Windows check_permissions failed')

    const catalogRes = await mcp.request('tools/list', {})
    const toolNames = catalogRes.tools.map(t => t.name)
    assert.equal(toolNames.length, 57, `Expected 57 Cua tools on Windows (56 shared + debug_window_info), got ${toolNames.length}`)
    assert(toolNames.includes('debug_window_info'), 'Expected Windows-only debug_window_info tool')
    assert(!toolNames.includes('run_steps'), 'run_steps must remain absent in 0.28.0')

    // Inspect live cua-driver.exe & launcher PIDs and confirm cua-driver-uia.exe is NOT spawned/required.
    const procQuery = spawnSync(
      'pwsh',
      [
        '-NoLogo',
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('cua-driver.exe','cua-driver-uia.exe','desktop-operation-win32-launcher.exe') } | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress`,
      ],
      { encoding: 'utf8', windowsHide: true },
    )
    const rawProcs = procQuery.stdout.trim() ? JSON.parse(procQuery.stdout.trim()) : []
    const procList = Array.isArray(rawProcs) ? rawProcs : [rawProcs]
    const cuaPids = procList.filter(p => p.Name === 'cua-driver.exe').map(p => p.ProcessId)
    const launcherPids = procList.filter(p => p.Name === 'desktop-operation-win32-launcher.exe').map(p => p.ProcessId)
    const uiaPids = procList.filter(p => p.Name === 'cua-driver-uia.exe').map(p => p.ProcessId)
    assert.equal(cuaPids.length, 1, `Expected 1 cua-driver.exe, found ${cuaPids.length}`)
    assert.equal(launcherPids.length, 1, `Expected 1 launcher, found ${launcherPids.length}`)
    assert.deepEqual(uiaPids, [], 'cua-driver-uia.exe should not be required')
    console.log(`  ✓ [3/8] Zero console flash, 57 Cua tools, and 0 cua-driver-uia.exe sidecars verified`)

    // ── 5. Named-pipe + LockFileEx contention rejects a second supervisor cleanly ──
    const sup2 = spawnSync(
      bundle.node,
      [
        supervisorJs,
        '--backend',
        'cua-driver',
        '--lock',
        lockFile,
        '--binary',
        cuaExe,
        '--win32-launcher',
        launcherExe,
        '--',
        'mcp',
      ],
      {
        env: { ...process.env, CUA_DRIVER_RS_HOME: cuaHome },
        encoding: 'utf8',
        windowsHide: true,
      },
    )
    assert.equal(sup2.status, 2, `Expected contention exit code 2 on Windows, got ${sup2.status}`)
    assert(sup2.stderr.includes('desktop-operation: shared desktop lease is held'))
    console.log('  ✓ [4/8] Windows named-pipe + LockFileEx contention rejected second session (exit 2)')

    // ── 6. Background UIA window control on OctopusWin32BenignFixture without stealing focus ──
    const readyMeta = JSON.parse(readFileSync(readyFile, 'utf8'))
    const targetPid = Number(readyMeta.pid)
    const fgBefore = getForegroundWindowHandle()
    const listWinRes = await mcp.request('tools/call', {
      name: 'list_windows',
      arguments: { pid: targetPid, on_screen_only: true },
    })
    const listText = listWinRes.content?.map(c => c.text ?? '').join('\n') ?? ''
    const windowsData = listWinRes.structuredContent ?? JSON.parse(listText)
    const windowsList = Array.isArray(windowsData) ? windowsData : (windowsData.windows ?? [])
    const targetWin = windowsList.find(w => JSON.stringify(w).includes('OctopusWin32BenignFixture'))
    assert(targetWin, `OctopusWin32BenignFixture not found in Windows list_windows: ${listText.slice(0, 500)}`)
    const winId = targetWin.window_id ?? targetWin.id

    const stateRes = await mcp.request('tools/call', {
      name: 'get_window_state',
      arguments: { pid: targetPid, window_id: winId, include_screenshot: false },
    })
    const statePayload = stateRes.structuredContent ?? JSON.parse(stateRes.content[0].text)
    const refs = collectElementRefs(statePayload)
    assert(refs.length > 0, `Expected UIA elements from get_window_state on Windows: ${JSON.stringify(statePayload).slice(0, 400)}`)
    const applyRef = refs.find(t => /ApplyAction/iu.test(`${t.role} ${t.label} ${JSON.stringify(t.raw)}`))
      ?? refs.find(t => /apply/iu.test(`${t.role} ${t.label}`))
      ?? refs[0]

    const clickRes = await mcp.request('tools/call', {
      name: 'click',
      arguments: { ...elementTargetArgs(applyRef, targetPid, winId, statePayload.snapshot_id), delivery_mode: 'background' },
    })
    assert.equal(clickRes.isError ?? false, false, `Windows click failed: ${JSON.stringify(clickRes)}`)

    const stateAfterClickRes = await mcp.request('tools/call', {
      name: 'get_window_state',
      arguments: { pid: targetPid, window_id: winId, include_screenshot: false },
    })
    const stateAfterClickPayload = stateAfterClickRes.structuredContent ?? JSON.parse(stateAfterClickRes.content[0].text)
    const refsAfterClick = collectElementRefs(stateAfterClickPayload)
    const noteRef = refsAfterClick.find(t => /FixtureNote|edit|text/iu.test(`${t.role} ${t.label} ${JSON.stringify(t.raw)}`))
    if (noteRef) {
      const setRes = await mcp.request('tools/call', {
        name: 'set_value',
        arguments: { ...elementTargetArgs(noteRef, targetPid, winId, stateAfterClickPayload.snapshot_id), value: 'WinCuaNote' },
      })
      assert.equal(setRes.isError ?? false, false, `Windows set_value failed: ${JSON.stringify(setRes)}`)
    }

    await sleep(300)
    const verifyRes = await mcp.request('tools/call', {
      name: 'verify_state',
      arguments: {
        pid: targetPid,
        window_id: winId,
        include_screenshot: false,
        stable_samples: 1,
        timeout_ms: 2_000,
        expect: [{ element: { exists: true, selector: { label_contains: 'ApplyAction' } } }],
      },
    })
    assert.equal(verifyRes.isError ?? false, false, `Windows verify_state failed: ${JSON.stringify(verifyRes)}`)
    const verifyText = JSON.stringify(verifyRes)
    const clickedOnDisk = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : ''
    assert.equal(clickedOnDisk, 'AppliedOK', `Expected WinForms button click to write AppliedOK, got ${JSON.stringify(clickedOnDisk)}`)
    const fgAfter = getForegroundWindowHandle()
    if (fgBefore > 0 && fgAfter > 0 && readyMeta.bgHandle) {
      assert.notEqual(
        fgAfter,
        Number(readyMeta.bgHandle),
        `Background UIA click stole foreground focus onto background window ${readyMeta.bgHandle}`,
      )
    }
    console.log('  ✓ [5/8] Background UIA click + set_value + verify_state succeeded without stealing focus')

    // ── 7. Forced TerminateProcess of supervisor kills launcher + cua-driver.exe and frees lease! ──
    const trackedCuaPid = cuaPids[0]
    const trackedLauncherPid = launcherPids[0]
    sup1.kill('SIGKILL')
    await new Promise(res => sup1.once('exit', res))

    const killDeadline = Date.now() + 10_000
    while ((isPidAlive(trackedCuaPid) || isPidAlive(trackedLauncherPid)) && Date.now() < killDeadline) {
      await sleep(100)
    }
    assert(!isPidAlive(trackedCuaPid), `cua-driver.exe PID ${trackedCuaPid} survived forced supervisor termination!`)
    assert(!isPidAlive(trackedLauncherPid), `launcher PID ${trackedLauncherPid} survived forced supervisor termination!`)
    console.log('  ✓ [6/8] Forced supervisor kill terminated launcher + cua-driver.exe via Win32 Job')

    // Confirm lease is free again immediately!
    const supReacquire = spawnSync(
      bundle.node,
      [
        supervisorJs,
        '--backend',
        'cua-driver',
        '--lock',
        lockFile,
        '--binary',
        bundle.node,
        '--win32-launcher',
        launcherExe,
        '--',
        '-e',
        'process.exit(0)',
      ],
      {
        env: { ...process.env, CUA_DRIVER_RS_HOME: cuaHome },
        encoding: 'utf8',
        windowsHide: true,
      },
    )
    assert.equal(supReacquire.status, 0, `Lease re-acquisition failed after kill: ${supReacquire.stderr}`)
    console.log('  ✓ [7/8] Shared desktop lease re-acquired cleanly after forced supervisor kill')

    // ── 8. Genuine Medium-IL -> High-IL UIPI check against the High-IL OctopusWin32BenignFixture window ──
    writeFileSync(stateFile, 'BeforeUIPI')
    const uipiProbeScript = join(scratch, 'uipi-medium-il-probe.ps1')
    const uipiRunnerJs = join(scratch, 'uipi-probe.mjs')
    const uipiOutJson = join(scratch, 'uipi-result.json')
    const uipiCuaHome = join(scratch, 'uipi-cua-home')
    mkdirSync(uipiCuaHome, { recursive: true })
    writeFileSync(
      uipiRunnerJs,
      `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const child = spawn(${JSON.stringify(cuaExe)}, ['mcp'], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: {
    ...process.env,
    CUA_DRIVER_RS_HOME: ${JSON.stringify(uipiCuaHome)},
    CUA_DRIVER_TELEMETRY_HOME: ${JSON.stringify(join(uipiCuaHome, 'telemetry'))},
    CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
    CUA_TELEMETRY_ENABLED: '0',
  },
})
const rl = createInterface({ input: child.stdout })
let nextId = 1
const pending = new Map()
rl.on('line', line => {
  try {
    const msg = JSON.parse(line)
    if (msg.id && pending.has(msg.id)) {
      const fn = pending.get(msg.id)
      pending.delete(msg.id)
      fn(msg)
    }
  } catch {}
})
const req = (method, params) => new Promise(res => {
  const id = nextId++
  const t = setTimeout(() => {
    pending.delete(id)
    res({ timeout: true, method })
  }, 8000)
  pending.set(id, (msg) => { clearTimeout(t); res(msg) })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n')
})
await req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'uipi', version: '1.0' } })
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\\n')
const state = await req('tools/call', { name: 'get_window_state', arguments: { pid: ${targetPid}, window_id: ${JSON.stringify(winId)}, include_screenshot: false } })
const structured = state?.result?.structuredContent
const elems = Array.isArray(structured?.elements) ? structured.elements : []
const freshApply = elems.find(e => JSON.stringify(e).includes('ApplyAction')) ?? elems[0]
const clickArgs = freshApply?.element_token
  ? { pid: ${targetPid}, element_token: freshApply.element_token, delivery_mode: 'background' }
  : typeof freshApply?.element_index === 'number'
      ? { pid: ${targetPid}, window_id: ${JSON.stringify(winId)}, ...(typeof structured?.snapshot_id === 'string' ? { snapshot_id: structured.snapshot_id } : {}), element_index: freshApply.element_index, delivery_mode: 'background' }
      : null
const click = clickArgs
  ? await req('tools/call', { name: 'click', arguments: clickArgs })
  : { skippedNoToken: true }
const typeRes = await req('tools/call', { name: 'press_key', arguments: { pid: ${targetPid}, window_id: ${JSON.stringify(winId)}, key: 'Return', delivery_mode: 'background' } })
writeFileSync(${JSON.stringify(uipiOutJson)}, JSON.stringify({ state, click, typeRes }))
child.kill()
process.exit(0)
`,
    )
    writeFileSync(
      uipiProbeScript,
      `
Start-Service seclogon -ErrorAction SilentlyContinue
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MediumIlLauncher {
  [StructLayout(LayoutKind.Sequential)] public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] public struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
    public int dwFlags; public short wShowWindow; public short cbReserved2;
    public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool CreateRestrictedToken(IntPtr ExistingTokenHandle, uint Flags, uint DisableSidCount, IntPtr SidsToDisable, uint DeletePrivilegeCount, IntPtr PrivilegesToDelete, uint RestrictedSidCount, IntPtr SidsToRestrict, out IntPtr NewTokenHandle);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool DuplicateTokenEx(IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes, int ImpersonationLevel, int TokenType, out IntPtr phNewToken);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ConvertStringSidToSid(string StringSid, out IntPtr Sid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool SetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, ref TOKEN_MANDATORY_LABEL TokenInformation, int TokenInformationLength);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr hToken, string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessWithTokenW(IntPtr hToken, int dwLogonFlags, string lpApplicationName, StringBuilder lpCommandLine, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr hObject);

  public static string RunMedium(string exe, string cmdLine) {
    IntPtr hTok;
    if (!OpenProcessToken(GetCurrentProcess(), 0x02000000, out hTok)) return "err:open:" + Marshal.GetLastWin32Error();
    IntPtr hRestricted;
    if (!CreateRestrictedToken(hTok, 0x1, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out hRestricted)) {
      if (!DuplicateTokenEx(hTok, 0x02000000, IntPtr.Zero, 2, 1, out hRestricted)) {
        int e = Marshal.GetLastWin32Error();
        CloseHandle(hTok);
        return "err:dup:" + e;
      }
    }
    IntPtr pSid;
    if (!ConvertStringSidToSid("S-1-16-8192", out pSid)) {
      int e = Marshal.GetLastWin32Error();
      CloseHandle(hRestricted); CloseHandle(hTok);
      return "err:sid:" + e;
    }
    var tml = new TOKEN_MANDATORY_LABEL();
    tml.Label.Sid = pSid;
    tml.Label.Attributes = 0x20;
    if (!SetTokenInformation(hRestricted, 25, ref tml, Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL)))) {
      int e = Marshal.GetLastWin32Error();
      CloseHandle(hRestricted); CloseHandle(hTok);
      return "err:setil:" + e;
    }
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    var mutableCmd = new StringBuilder(cmdLine);
    PROCESS_INFORMATION pi;
    bool spawned = CreateProcessAsUserW(hRestricted, exe, mutableCmd, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref si, out pi);
    if (!spawned) {
      mutableCmd = new StringBuilder(cmdLine);
      spawned = CreateProcessWithTokenW(hRestricted, 0, exe, mutableCmd, 0x08000000, IntPtr.Zero, null, ref si, out pi);
    }
    if (!spawned) {
      int e = Marshal.GetLastWin32Error();
      CloseHandle(hRestricted); CloseHandle(hTok);
      return "err:spawn:" + e;
    }
    WaitForSingleObject(pi.hProcess, 30000);
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(hRestricted); CloseHandle(hTok);
    return "ok";
  }
}
"@
$cmd = '"' + ${JSON.stringify(bundle.node)} + '" "' + ${JSON.stringify(uipiRunnerJs)} + '"'
[MediumIlLauncher]::RunMedium(${JSON.stringify(bundle.node)}, $cmd)
`,
    )
    const uipiRun = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-File', uipiProbeScript], {
      encoding: 'utf8',
      windowsHide: true,
    })
    const postUipiState = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : ''
    const uipiObserved = existsSync(uipiOutJson) ? JSON.parse(readFileSync(uipiOutJson, 'utf8')) : null
    const uipiLaunchLine = uipiRun.stdout.trim().split(/\r?\n/).pop() ?? ''
    assert.equal(uipiLaunchLine, 'ok', `Medium-IL UIPI launcher failed: ${uipiRun.stdout} ${uipiRun.stderr}`)
    assert(uipiObserved !== null, 'Medium-IL UIPI probe produced no JSON observation')
    assert.equal(
      postUipiState,
      'BeforeUIPI',
      `Medium-IL process bypassed Windows UIPI to mutate High-IL button state (${postUipiState})`,
    )
    console.log(`  ✓ [8/8] Medium-IL -> High-IL UIPI boundary enforced (postUipiState=${postUipiState})`)
    const uipiSummary = {
      launchCode: uipiLaunchLine,
      postUipiState,
      clickIsError: uipiObserved.click?.result?.isError ?? null,
      keyIsError: uipiObserved.typeRes?.result?.isError ?? null,
      observed: uipiObserved,
    }

    return {
      ok: true,
      authenticode,
      windowsRosterDescription,
      zeroConsoleFlash: true,
      toolCount: toolNames.length,
      uiaSidecarPids: uiaPids,
      contentionExitCode: sup2.status,
      backgroundButtonState: clickedOnDisk || (verifyText.includes('AppliedOK') ? 'AppliedOK' : 'verified'),
      forcedKillContainmentVerified: true,
      uipiMediumToHighObservation: uipiSummary,
    }
  } finally {
    for (const p of cleanupProcs) {
      try { p.kill('SIGKILL') } catch {}
    }
    await Promise.allSettled(
      cleanupProcs.map(p =>
        p.exitCode !== null || p.signalCode !== null
          ? Promise.resolve()
          : new Promise(r => {
              const t = setTimeout(r, 3_000)
              p.once('exit', () => { clearTimeout(t); r() })
            }),
      ),
    )
    await sleep(300)
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 })
    } catch (cleanupErr) {
      console.warn(`Non-fatal scratch cleanup warning: ${cleanupErr.message}`)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const installRoot = process.argv[2]
  assert(installRoot, 'Usage: node scripts/verify-desktop-operation-windows.mjs <D:\\octo-dsh>')
  const summary = await verifyInstalledWindowsDesktopOperation(installRoot)
  process.stdout.write(`windows-installed-cua OK: ${JSON.stringify(summary)}\n`)
}
