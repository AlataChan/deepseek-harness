/**
 * Unit and mock-MCP lifecycle coverage for `cua-driver` backend resolution,
 * cross-backend POSIX lease contention, cross-platform named-pipe/IPC leases,
 * Win32 supervisor & stop-channel lifecycle, permission probing, preset skill
 * refresh, crash isolation, and cancellation propagation.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { resolveBackend } from '../src/assets.ts'
import { desktopOperationCopy } from '../src/copy.ts'
import * as DesktopOperation from '../src/index.ts'
import {
  bindDesktopAgents,
  clearPermissionProbeCache,
  probeCuaPermissions,
} from '../src/index.ts'
import {
  acquireDesktopLease,
  acquireEndpointLease,
  DesktopLeaseBusyError,
  SHARED_DESKTOP_LEASE_HELD,
} from '../src/lease.ts'
import { isDesktopOperationPlatform } from '../src/platform.ts'
import {
  composePresetPlugins,
  desktopMcpLaunch,
  installDesktopOperationPreset,
  refreshInstalledPresetSkills,
} from '../src/preset.ts'
import {
  classifyCuaPermissionResult,
  desktopOperationDescription,
  publishedDescription,
} from '../src/refusal.ts'
import {
  lockFilePath,
  resolveAppDataDirectory,
  stateDirectory,
  windowsDesktopLeasePipePath,
} from '../src/state-directory.ts'
import {
  buildSupervisorChildEnv,
  executeSupervisorCli,
  openStopChannel,
  parseSupervisorArguments,
  startSupervisor,
} from '../src/supervisor.ts'

const moduleUrl = new URL('../src/index.ts', import.meta.url).href
const supervisorPath = fileURLToPath(new URL('../src/supervisor.ts', import.meta.url))
const cuaFixturePath = fileURLToPath(new URL('./fixtures/cua-mcp-fixture.mjs', import.meta.url))
const bundledPinPath = fileURLToPath(new URL('../native/PIN.json', import.meta.url))
const bundledAgentDesktopSkillPath = fileURLToPath(
  new URL('../native/skills/agent-desktop/SKILL.md', import.meta.url),
)

const tempDirs: string[] = []
const contexts: Context[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createMockExecutable(dir: string, name: string, scriptBody: string): Promise<string> {
  const filePath = join(dir, name)
  await writeFile(filePath, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o755 })
  await chmod(filePath, 0o755)
  return filePath
}

async function createWorld(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: 'standard' })
  return ctx
}

afterEach(async () => {
  clearPermissionProbeCache()
  for (const ctx of contexts.splice(0)) {
    await ctx.fiber.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('desktop-operation cua-driver platform, paths, and backend resolution', () => {
  it('gates platforms per backend while keeping default macOS-arm64 only', () => {
    expect(isDesktopOperationPlatform('darwin', 'arm64')).toBe(true)
    expect(isDesktopOperationPlatform('darwin', 'x64')).toBe(false)
    expect(isDesktopOperationPlatform('win32', 'x64')).toBe(false)

    expect(isDesktopOperationPlatform('darwin', 'arm64', 'cua-driver')).toBe(true)
    expect(isDesktopOperationPlatform('darwin', 'x64', 'cua-driver')).toBe(false)
    expect(isDesktopOperationPlatform('win32', 'x64', 'cua-driver')).toBe(true)
    expect(isDesktopOperationPlatform('win32', 'arm64', 'cua-driver')).toBe(false)
    expect(isDesktopOperationPlatform('linux', 'x64', 'cua-driver')).toBe(false)
  })

  it('derives backend state directories, shared lock file, and normalized Windows lease pipe', () => {
    expect(resolveAppDataDirectory('C:\\Users\\Alice\\AppData\\Roaming\\octopus', {})).toBe(
      'C:\\Users\\Alice\\AppData\\Roaming\\octopus',
    )
    expect(resolveAppDataDirectory('', { OCTOPUS_APP_DATA: 'D:\\OctopusData' })).toBe('D:\\OctopusData')
    expect(stateDirectory('/tmp/octo')).toBe('/tmp/octo/agent-desktop')
    expect(stateDirectory('/tmp/octo', 'cua-driver')).toBe('/tmp/octo/cua-driver')
    expect(lockFilePath('/tmp/octo')).toBe('/tmp/octo/agent-desktop.lock')

    const pipeA = windowsDesktopLeasePipePath('C:\\Users\\Alice\\Octopus\\')
    const pipeB = windowsDesktopLeasePipePath('c:/users/alice/octopus')
    expect(pipeA).toBe(pipeB)
    expect(pipeA.startsWith('\\\\.\\pipe\\octopus-desktop-operation-')).toBe(true)
  })

  it('resolves both backends without cross-backend environment leakage', async () => {
    const emptyAssetDir = await makeTempDir('cua-empty-assets-')
    const customAssetDir = await makeTempDir('cua-custom-assets-')
    await mkdir(join(customAssetDir, 'skills', 'cua-driver'), { recursive: true })
    await writeFile(join(customAssetDir, 'skills', 'cua-driver', 'SKILL.md'), '# custom\n')
    await writeFile(join(customAssetDir, 'PIN.json'), '{}\n')

    const adSpec = resolveBackend({
      backend: 'agent-desktop',
      assetDirectory: '',
      appDataDirectory: '/tmp/app-data',
      platform: 'darwin',
      arch: 'arm64',
      moduleUrl,
      env: {},
    })
    expect(adSpec.serverName).toBe('agent-desktop')
    expect(adSpec.mcpArgs).toEqual(['mcp'])
    expect(adSpec.win32Launcher).toBe('')
    expect(adSpec.childEnv).toEqual({
      AGENT_DESKTOP_HOME: '/tmp/app-data/agent-desktop',
      AGENT_DESKTOP_MACOS_HELPER_PATH: adSpec.helper,
    })

    const cuaMac = resolveBackend({
      backend: 'cua-driver',
      assetDirectory: emptyAssetDir,
      appDataDirectory: '/tmp/app-data',
      platform: 'darwin',
      arch: 'arm64',
      moduleUrl,
      env: {},
    })
    expect(cuaMac.supported).toBe(true)
    expect(cuaMac.serverName).toBe('cua-driver')
    expect(cuaMac.mcpArgs).toEqual(['mcp', '--direct'])
    expect(cuaMac.lockPath).toBe('/tmp/app-data/agent-desktop.lock')
    expect(cuaMac.skillDirectory).toContain(join('native', 'skills', 'cua-driver'))
    expect(cuaMac.agentDesktopPin).toBe(bundledPinPath)
    expect(Object.keys(cuaMac.childEnv).some(key => key.startsWith('AGENT_DESKTOP_'))).toBe(false)
    expect(cuaMac.childEnv).toEqual({
      CUA_DRIVER_RS_HOME: '/tmp/app-data/cua-driver',
      CUA_DRIVER_TELEMETRY_HOME: '/tmp/app-data/cua-driver/telemetry',
      CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
      CUA_TELEMETRY_ENABLED: '0',
      CUA_DRIVER_RS_UPDATE_CHECK: '0',
    })

    const cuaWin = resolveBackend({
      backend: 'cua-driver',
      assetDirectory: customAssetDir,
      appDataDirectory: '',
      platform: 'win32',
      arch: 'x64',
      moduleUrl,
      env: {},
    })
    expect(cuaWin.supported).toBe(true)
    expect(cuaWin.binary).toBe(join(customAssetDir, 'cua-driver.exe'))
    expect(cuaWin.win32Launcher).toBe(join(customAssetDir, 'desktop-operation-win32-launcher.exe'))
    expect(cuaWin.mcpArgs).toEqual(['mcp'])
    expect(cuaWin.stateHome).toBe('')
    expect(cuaWin.childEnv.CUA_DRIVER_TELEMETRY_HOME).toBe('')
    expect(cuaWin.skillDirectory).toBe(join(customAssetDir, 'skills', 'cua-driver'))
    expect(cuaWin.agentDesktopPin).toBe(join(customAssetDir, 'PIN.json'))
  })
})

describe('desktop-operation cross-platform lease and supervisor', () => {
  it('enforces exclusive IPC endpoint leases and handles client connections cleanly', async () => {
    const dir = await makeTempDir('cua-pipe-')
    const endpoint = join(dir, 'lease.sock')
    const lockPath = join(dir, 'agent-desktop.lock')

    const first = await acquireDesktopLease(lockPath, {
      platform: 'win32',
      windowsEndpointOverride: endpoint,
    })
    expect(first.pipePath).toBe(endpoint)
    expect(() => first.fd).toThrow('Windows named-pipe lease has no POSIX file descriptor')

    // Connect a stray client socket to verify the lease server destroys incoming sockets safely.
    await new Promise<void>((resolve) => {
      const sock = connect(endpoint)
      sock.once('close', () => { resolve() })
      sock.once('error', () => { resolve() })
    })

    await expect(
      acquireDesktopLease(lockPath, { platform: 'win32', windowsEndpointOverride: endpoint }),
    ).rejects.toBeInstanceOf(DesktopLeaseBusyError)

    await first.release()
    await first.release()

    const second = await acquireEndpointLease(endpoint)
    await second.release()

    // Non-contention listen error (UNIX domain socket path exceeding sun_path limit -> EINVAL) surfaces raw error.
    await expect(acquireEndpointLease(join(dir, `${'s'.repeat(130)}.sock`))).rejects.toThrow()

    // Exercise default windowsDesktopLeasePipePath branch inside temp cwd so no socket lands in repo root.
    const prevCwd = process.cwd()
    process.chdir(dir)
    try {
      const defaultWin = await acquireDesktopLease(lockPath, { platform: 'win32' })
      expect(defaultWin.pipePath).toContain('octopus-desktop-operation-')
      await defaultWin.release()
    } finally {
      process.chdir(prevCwd)
    }
  })

  it('prevents concurrent agent-desktop and cua-driver supervisors on the shared POSIX lock', async () => {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') return
    const dir = await makeTempDir('cua-cross-backend-lock-')
    const lock = join(dir, 'agent-desktop.lock')
    const first = await startSupervisor({
      platform: 'darwin',
      arch: 'arm64',
      backend: 'agent-desktop',
      home: join(dir, 'agent-desktop'),
      lockPath: lock,
      binary: process.execPath,
      helper: '',
      args: ['-e', 'setInterval(() => {}, 10000)'],
      stdio: 'ignore',
    })
    try {
      const stderrChunks: string[] = []
      const second = await startSupervisor({
        platform: 'darwin',
        arch: 'arm64',
        backend: 'cua-driver',
        home: join(dir, 'cua-driver'),
        lockPath: lock,
        binary: process.execPath,
        helper: '',
        args: ['-e', 'process.exit(0)'],
        stdio: 'ignore',
        stderr: { write: (chunk) => { stderrChunks.push(chunk) } },
      })
      expect(await second.exited).toBe(2)
      expect(stderrChunks.join('')).toBe(`${SHARED_DESKTOP_LEASE_HELD}\n`)
    } finally {
      await first.stop()
    }
  })

  it('scrubs credentials and isolates backend env vars in buildSupervisorChildEnv', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      EMPTY_OPTIONAL: undefined,
      DEEPSEEK_API_KEY: 'secret-key',
      FEISHU_APP_SECRET: 'secret-feishu',
      AGENT_DESKTOP_HOME: '/old/ad',
      CUA_DRIVER_RS_HOME: '/old/cua',
    }
    const cuaEnv = buildSupervisorChildEnv(baseEnv, 'cua-driver', '/app/cua', '/unused')
    expect(cuaEnv.PATH).toBe('/usr/bin')
    expect(cuaEnv.DEEPSEEK_API_KEY).toBeUndefined()
    expect(cuaEnv.FEISHU_APP_SECRET).toBeUndefined()
    expect(cuaEnv.AGENT_DESKTOP_HOME).toBeUndefined()
    expect(cuaEnv.CUA_DRIVER_RS_HOME).toBe('/app/cua')
    expect(cuaEnv.CUA_DRIVER_TELEMETRY_HOME).toBe(join('/app/cua', 'telemetry'))

    const adEnv = buildSupervisorChildEnv(baseEnv, 'agent-desktop', '/app/ad', '/bin/helper')
    expect(adEnv.CUA_DRIVER_RS_HOME).toBeUndefined()
    expect(adEnv.AGENT_DESKTOP_HOME).toBe('/app/ad')
    expect(adEnv.AGENT_DESKTOP_MACOS_HELPER_PATH).toBe('/bin/helper')
  })

  it('parses CLI flags and exercises Win32 supervisor validation, stop channel, and fallback kill', async () => {
    expect(
      parseSupervisorArguments([
        '--backend',
        'cua-driver',
        '--lock',
        '/tmp/lock',
        '--binary',
        '/tmp/cua',
        '--win32-launcher',
        'C:\\launcher.exe',
        '--',
        'mcp',
      ]),
    ).toEqual({
      backend: 'cua-driver',
      lock: '/tmp/lock',
      binary: '/tmp/cua',
      win32Launcher: 'C:\\launcher.exe',
      args: ['mcp'],
    })
    expect(
      parseSupervisorArguments(['--backend', 'invalid', '--lock', '/tmp/l', '--binary', '/tmp/b']),
    ).toBeUndefined()
    expect(
      parseSupervisorArguments(['--win32-launcher', '--bad', '--lock', '/tmp/l', '--binary', '/tmp/b']),
    ).toBeUndefined()

    const dir = await makeTempDir('cua-win32-sup-')
    const lock = join(dir, 'agent-desktop.lock')
    const home = join(dir, 'cua-driver')
    const leaseSock = join(dir, 'win-lease.sock')
    const stopSock = join(dir, 'win-stop.sock')

    // Relative lock path returns 1 before touching lock.
    const relLock = await startSupervisor({
      platform: 'win32',
      arch: 'x64',
      backend: 'cua-driver',
      home,
      lockPath: 'relative.lock',
      binary: 'C:\\cua.exe',
      helper: '',
      args: [],
    })
    expect(await relLock.exited).toBe(1)

    // Missing win32Launcher refuses execution before taking lease.
    const missingErr: string[] = []
    const noLauncher = await startSupervisor({
      platform: 'win32',
      arch: 'x64',
      backend: 'cua-driver',
      home,
      lockPath: lock,
      binary: 'C:\\cua.exe',
      helper: '',
      args: ['mcp'],
      stderr: { write: (c) => { missingErr.push(c) } },
    })
    expect(await noLauncher.exited).toBe(1)
    expect(missingErr.join('')).toContain('Job containment launcher is required')

    const absentErr: string[] = []
    const absentLauncher = await startSupervisor({
      platform: 'win32',
      arch: 'x64',
      backend: 'cua-driver',
      home,
      lockPath: lock,
      binary: 'C:\\cua.exe',
      helper: '',
      win32Launcher: join(dir, 'does-not-exist.exe'),
      args: ['mcp'],
      stderr: { write: (c) => { absentErr.push(c) } },
    })
    expect(await absentLauncher.exited).toBe(1)
    expect(absentErr.join('')).toContain('Job containment launcher is missing')

    // Test openStopChannel client connect, signal, error, and idempotent close.
    const manualStop = await openStopChannel(join(dir, 'manual-stop.sock'))
    const received = await new Promise<string>((resolve) => {
      const client = connect(manualStop.endpoint)
      const chunks: Buffer[] = []
      client.on('data', (chunk) => { chunks.push(chunk) })
      client.once('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
      client.once('connect', () => {
        manualStop.signal()
      })
    })
    expect(received).toBe('1')
    const errClient = connect(manualStop.endpoint)
    await new Promise<void>((resolve) => { errClient.once('connect', () => { resolve() }) })
    errClient.destroy()
    await manualStop.signalAndClose()
    await manualStop.signalAndClose()

    const launcherReadyFile = join(dir, 'launcher-connected.txt')
    // Mock win32 launcher that connects to --stop-pipe and exits 0 when signaled.
    const launcherScript = await createMockExecutable(
      dir,
      'mock-win32-launcher.mjs',
      `
import { writeFileSync } from 'node:fs'
import { connect } from 'node:net'
const idx = process.argv.indexOf('--stop-pipe')
const pipe = process.argv[idx + 1]
const sock = connect(pipe)
sock.once('connect', () => { writeFileSync(${JSON.stringify(launcherReadyFile)}, 'ok') })
sock.on('data', () => process.exit(0))
sock.on('end', () => process.exit(0))
sock.on('error', () => process.exit(0))
setInterval(() => {}, 10000)
`,
    )

    // Invalid stop endpoint releases the lease on openStopChannel error.
    await expect(
      startSupervisor({
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        home,
        lockPath: lock,
        binary: cuaFixturePath,
        helper: '',
        win32Launcher: launcherScript,
        args: ['mcp'],
        stdio: 'ignore',
        windowsEndpointOverride: leaseSock,
        windowsStopEndpointOverride: join(dir, 'missing-stop-dir', 'stop.sock'),
      }),
    ).rejects.toThrow()

    // Run win32 supervisor with stop-pipe graceful shutdown (stdio: 'ignore' and 'inherit').
    const winRun = await startSupervisor({
      platform: 'win32',
      arch: 'x64',
      backend: 'cua-driver',
      home,
      lockPath: lock,
      binary: cuaFixturePath,
      helper: '',
      win32Launcher: launcherScript,
      args: ['mcp'],
      stdio: 'ignore',
      windowsEndpointOverride: leaseSock,
      windowsStopEndpointOverride: stopSock,
    })
    expect(winRun.childPid()).toBeTypeOf('number')
    await expect.poll(
      async () => readFile(launcherReadyFile, 'utf8').catch(() => ''),
      { timeout: 5_000 },
    ).toBe('ok')
    await winRun.stop()
    expect(await winRun.exited).toBe(0)

    // Exercise default stop-pipe name generation inside temp cwd.
    const prevSupCwd = process.cwd()
    process.chdir(dir)
    try {
      const defaultStopRun = await startSupervisor({
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        home,
        lockPath: lock,
        binary: cuaFixturePath,
        helper: '',
        win32Launcher: launcherScript,
        args: ['mcp'],
        stdio: 'ignore',
        windowsEndpointOverride: join(dir, 'win-lease-defstop.sock'),
      })
      await defaultStopRun.stop()
      expect(await defaultStopRun.exited).toBe(0)
    } finally {
      process.chdir(prevSupCwd)
    }

    // Run win32 supervisor with a launcher that ignores stop-pipe so the 3s fallback kill fires.
    const stubbornLauncher = await createMockExecutable(
      dir,
      'stubborn-launcher.mjs',
      'setInterval(() => {}, 10000)',
    )
    const stubbornRun = await startSupervisor({
      platform: 'win32',
      arch: 'x64',
      backend: 'cua-driver',
      home,
      lockPath: lock,
      binary: cuaFixturePath,
      helper: '',
      win32Launcher: stubbornLauncher,
      args: ['mcp'],
      stdio: 'inherit',
      windowsEndpointOverride: join(dir, 'win-lease-2.sock'),
      windowsStopEndpointOverride: join(dir, 'win-stop-2.sock'),
    })
    await stubbornRun.stop()
    expect(await stubbornRun.exited).toBe(1)

    // Exercise executeSupervisorCli with --backend cua-driver on unsupported linux tuple (exits 0) and missing home (exits 1).
    const cliErr: string[] = []
    expect(
      await executeSupervisorCli(
        ['--backend', 'cua-driver', '--lock', lock, '--binary', process.execPath, '--win32-launcher', launcherScript, '--', 'mcp'],
        { platform: 'linux', arch: 'x64', env: {}, stderr: { write: (c) => { cliErr.push(c) } } },
      ),
    ).toBe(0)
    expect(
      await executeSupervisorCli(
        ['--backend', 'cua-driver', '--lock', lock, '--binary', process.execPath, '--', 'mcp'],
        { platform: 'darwin', arch: 'arm64', env: {}, stderr: { write: (c) => { cliErr.push(c) } } },
      ),
    ).toBe(1)
  }, 20_000)
})

describe('desktop-operation cua permission classification, preset refresh, and probe', () => {
  it('classifies Cua check_permissions payloads and platform-aware descriptions', () => {
    expect(classifyCuaPermissionResult(null)).toBe('unavailable')
    expect(classifyCuaPermissionResult({ isError: true, structuredContent: { accessibility: true } })).toBe('unavailable')
    expect(classifyCuaPermissionResult({ content: 'bad' })).toBe('unavailable')
    expect(classifyCuaPermissionResult({ content: [{ type: 'text', text: '{invalid-json' }] })).toBe('unavailable')
    expect(
      classifyCuaPermissionResult({
        content: [
          null,
          { type: 'image', data: 'abc' },
          { type: 'text', text: '{invalid-json' },
          { type: 'text', text: '[]' },
          { type: 'text', text: JSON.stringify({ accessibility: true, screen_recording: true, input_simulation: true }) },
        ],
      }),
    ).toBe('ready')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { accessibility: true, screen_recording: false },
      }),
    ).toBe('denied')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { accessibility: 'yes' },
      }),
    ).toBe('unavailable')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { accessibility: true, screen_recording: 'no' },
      }),
    ).toBe('unavailable')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { accessibility: true, input_simulation: 'no' },
      }),
    ).toBe('unavailable')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { elevated: false, integrity_level: 'Medium', uia: true, post_message: true },
      }),
    ).toBe('ready')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { elevated: false, integrity_level: 'Low', uia: false, post_message: true },
      }),
    ).toBe('denied')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { integrity_level: 'Medium' },
      }),
    ).toBe('ready')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { elevated: 'no' },
      }),
    ).toBe('unavailable')
    expect(
      classifyCuaPermissionResult({
        structuredContent: { integrity_level: 123 },
      }),
    ).toBe('unavailable')
    expect(
      classifyCuaPermissionResult({
        structuredContent: {},
      }),
    ).toBe('unavailable')

    expect(
      publishedDescription({
        supported: false,
        permissionDenied: false,
        fallback: 'fb',
        backend: 'cua-driver',
      }),
    ).toBe(desktopOperationCopy.zh.cuaPlatformUnsupported)
    expect(
      publishedDescription({
        supported: true,
        permissionDenied: true,
        fallback: 'fb',
        backend: 'cua-driver',
      }),
    ).toBe(desktopOperationCopy.zh.cuaPermissionDeniedMacos)

    // Windows replaces copied Mac packaged fallback with Windows wording, while keeping custom user wording.
    expect(
      desktopOperationDescription({
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        fallback: desktopOperationCopy.zh.readyMacos,
        probe: 'ready',
      }),
    ).toBe(desktopOperationCopy.zh.readyWindows)
    expect(
      desktopOperationDescription({
        platform: 'darwin',
        arch: 'arm64',
        backend: 'cua-driver',
        fallback: desktopOperationCopy.zh.readyWindows,
        probe: 'ready',
      }),
    ).toBe(desktopOperationCopy.zh.readyMacos)
    expect(
      desktopOperationDescription({
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        fallback: '自定义桌面说明',
        probe: 'ready',
      }),
    ).toBe('自定义桌面说明')

    // Lease busy retains lastKnownProbe when present, otherwise publishes leaseBusy.
    expect(
      desktopOperationDescription({
        platform: 'darwin',
        arch: 'arm64',
        backend: 'cua-driver',
        fallback: desktopOperationCopy.zh.readyMacos,
        probe: 'busy',
        lastKnownProbe: 'denied',
      }),
    ).toBe(desktopOperationCopy.zh.cuaPermissionDeniedMacos)
    expect(
      desktopOperationDescription({
        platform: 'darwin',
        arch: 'arm64',
        backend: 'cua-driver',
        fallback: desktopOperationCopy.zh.readyMacos,
        probe: 'busy',
      }),
    ).toBe(desktopOperationCopy.zh.leaseBusy)
    expect(
      desktopOperationDescription({
        platform: 'darwin',
        arch: 'arm64',
        backend: 'cua-driver',
        fallback: desktopOperationCopy.zh.readyMacos,
        probe: 'unavailable',
      }),
    ).toBe(desktopOperationCopy.zh.cuaStatusUnavailable)
    expect(
      desktopOperationDescription({
        platform: 'linux',
        arch: 'x64',
        backend: 'cua-driver',
        fallback: desktopOperationCopy.zh.readyMacos,
        probe: 'ready',
      }),
    ).toBe(desktopOperationCopy.zh.cuaPlatformUnsupported)
  })

  it('refreshes unmodified legacy agent-desktop skill while preserving user edits and custom skills', async () => {
    const dir = await makeTempDir('cua-preset-refresh-')
    const target = join(dir, 'desktop-operation')
    await installDesktopOperationPreset(moduleUrl, target)

    // Fresh install has no copied skills/agent-desktop/SKILL.md.
    expect(await refreshInstalledPresetSkills(target, bundledPinPath)).toBe('absent')

    // Seed exact legacy skill copy + a sibling custom file inside skills/agent-desktop to test ENOTEMPTY preservation.
    const legacyDir = join(target, 'skills', 'agent-desktop')
    await mkdir(legacyDir, { recursive: true })
    const exactSkill = await readFile(bundledAgentDesktopSkillPath)
    await writeFile(join(legacyDir, 'SKILL.md'), exactSkill)
    await writeFile(join(legacyDir, 'notes.txt'), 'keep me\n')
    expect(await refreshInstalledPresetSkills(target, bundledPinPath)).toBe('removed')
    await expect(readFile(join(legacyDir, 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(legacyDir, 'notes.txt'), 'utf8')).toBe('keep me\n')

    // Clean directory removal when no extra file is present.
    await rm(join(legacyDir, 'notes.txt'))
    await writeFile(join(legacyDir, 'SKILL.md'), exactSkill)
    expect(await refreshInstalledPresetSkills(target, bundledPinPath)).toBe('removed')

    // User-edited SKILL.md is preserved!
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, 'SKILL.md'), '# My Custom Desktop Rules\n')
    expect(await refreshInstalledPresetSkills(target, bundledPinPath)).toBe('preserved')
    expect(await readFile(join(legacyDir, 'SKILL.md'), 'utf8')).toBe('# My Custom Desktop Rules\n')

    // Missing / corrupt / malformed PIN.json preserves user skill safely.
    expect(await refreshInstalledPresetSkills(target, join(dir, 'missing-pin.json'))).toBe('preserved')
    const badJsonPin = join(dir, 'bad.json')
    await writeFile(badJsonPin, '{not-json')
    expect(await refreshInstalledPresetSkills(target, badJsonPin)).toBe('preserved')
    const nullPin = join(dir, 'null.json')
    await writeFile(nullPin, 'null')
    expect(await refreshInstalledPresetSkills(target, nullPin)).toBe('preserved')
    const noSkillPin = join(dir, 'noskill.json')
    await writeFile(noSkillPin, JSON.stringify({ skill: null }))
    expect(await refreshInstalledPresetSkills(target, noSkillPin)).toBe('preserved')
    const shortShaPin = join(dir, 'shortsha.json')
    await writeFile(shortShaPin, JSON.stringify({ skill: { sha256: '1234' } }))
    expect(await refreshInstalledPresetSkills(target, shortShaPin)).toBe('preserved')

    // Directory instead of file surfaces EISDIR read error on skill and pin.
    await expect(refreshInstalledPresetSkills(target, dir)).rejects.toThrow()
    await rm(join(legacyDir, 'SKILL.md'))
    await mkdir(join(legacyDir, 'SKILL.md'))
    await expect(refreshInstalledPresetSkills(target, bundledPinPath)).rejects.toThrow()
  })

  it('composes skill-filesystem directories and per-Agent cua-driver launches', () => {
    const composed = composePresetPlugins(
      [
        { name: '@deepseek-ai/dsh-persona' },
        { name: '@deepseek-ai/dsh-mcp-client', config: { toolCallTimeoutMs: 45_000 } },
        { name: '@deepseek-ai/dsh-skill-filesystem' },
      ],
      {
        userSkillDirectory: '/user/skills',
        backendSkillDirectory: '/pkg/native/skills/cua-driver',
      },
    )
    expect(composed).toEqual([
      { name: '@deepseek-ai/dsh-persona' },
      {
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { customSkillDirs: ['/user/skills', '/pkg/native/skills/cua-driver'] },
      },
    ])

    // Already-present backend dir is not duplicated; omitted userSkillDirectory works cleanly.
    const deduped = composePresetPlugins(
      [
        {
          name: '@deepseek-ai/dsh-skill-filesystem',
          config: { customSkillDirs: ['/pkg/native/skills/cua-driver'] },
        },
      ],
      { backendSkillDirectory: '/pkg/native/skills/cua-driver' },
    )
    expect(deduped).toEqual([
      {
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { customSkillDirs: ['/pkg/native/skills/cua-driver'] },
      },
    ])

    const macLaunch = desktopMcpLaunch(
      {
        platform: 'darwin',
        arch: 'arm64',
        backend: 'cua-driver',
        home: '/data/cua-driver',
        lockPath: '/data/agent-desktop.lock',
        binary: '/native/cua-driver',
        helper: '',
        supervisor: '/pkg/supervisor.js',
        node: '/bin/node',
      },
      [{ name: '@deepseek-ai/dsh-mcp-client', config: { toolCallTimeoutMs: 90_000 } }],
    )
    expect(macLaunch).toEqual({
      transport: 'stdio',
      serverName: 'cua-driver',
      command: '/bin/node',
      args: [
        '/pkg/supervisor.js',
        '--backend',
        'cua-driver',
        '--lock',
        '/data/agent-desktop.lock',
        '--binary',
        '/native/cua-driver',
        '--',
        'mcp',
        '--direct',
      ],
      env: {
        CUA_DRIVER_RS_HOME: '/data/cua-driver',
        CUA_DRIVER_TELEMETRY_HOME: join('/data/cua-driver', 'telemetry'),
        CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
        CUA_TELEMETRY_ENABLED: '0',
        CUA_DRIVER_RS_UPDATE_CHECK: '0',
      },
      cwd: '',
      toolCallTimeoutMs: 90_000,
      failOnStartupError: true,
      reconnect: { enabled: false },
    })

    const winLaunch = desktopMcpLaunch(
      {
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        home: '',
        lockPath: '',
        binary: 'C:\\native\\cua-driver.exe',
        helper: '',
        win32Launcher: 'C:\\native\\desktop-operation-win32-launcher.exe',
        supervisor: 'C:\\pkg\\supervisor.js',
        node: 'C:\\node.exe',
      },
      [],
    )
    expect(winLaunch?.args).toEqual([
      'C:\\pkg\\supervisor.js',
      '--backend',
      'cua-driver',
      '--lock',
      '',
      '--binary',
      'C:\\native\\cua-driver.exe',
      '--win32-launcher',
      'C:\\native\\desktop-operation-win32-launcher.exe',
      '--',
      'mcp',
    ])
    expect(winLaunch?.env.CUA_DRIVER_TELEMETRY_HOME).toBe('')

    const winLaunchNoLauncher = desktopMcpLaunch(
      {
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        home: '',
        lockPath: '',
        binary: 'C:\\native\\cua-driver.exe',
        helper: '',
        supervisor: 'C:\\pkg\\supervisor.js',
        node: 'C:\\node.exe',
      },
      [],
    )
    expect(winLaunchNoLauncher?.args).not.toContain('--win32-launcher')
  })

  it('probes Cua permissions under the shared lease, returns busy without spawning, and handles failure modes', async () => {
    const dir = await makeTempDir('cua-probe-')
    const lock = join(dir, 'agent-desktop.lock')
    const home = join(dir, 'cua-home')
    const logFile = join(dir, 'probe.ndjson')

    const makeProbeScript = async (mode: string, name: string): Promise<string> =>
      createMockExecutable(
        dir,
        name,
        `process.env.CUA_MOCK_MODE = ${JSON.stringify(mode)};\nprocess.env.CUA_MOCK_LOG = ${JSON.stringify(logFile)};\nawait import(${JSON.stringify(cuaFixturePath)});`,
      )

    const readyBin = await makeProbeScript('ready', 'cua-ready.mjs')
    expect(
      await probeCuaPermissions({
        platform: 'darwin',
        binary: readyBin,
        mcpArgs: ['mcp', '--direct'],
        home,
        lockPath: lock,
        timeoutMs: 5_000,
      }),
    ).toBe('ready')

    const deniedBin = await makeProbeScript('denied', 'cua-denied.mjs')
    expect(
      await probeCuaPermissions({
        platform: 'darwin',
        binary: deniedBin,
        mcpArgs: ['mcp', '--direct'],
        home,
        lockPath: lock,
        timeoutMs: 5_000,
      }),
    ).toBe('denied')

    // Hold lease externally -> probe returns 'busy' and spawns ZERO child processes!
    const beforeLog = await readFile(logFile, 'utf8')
    const heldLease = await acquireDesktopLease(lock, { platform: 'darwin' })
    try {
      expect(
        await probeCuaPermissions({
          platform: 'darwin',
          binary: readyBin,
          mcpArgs: ['mcp', '--direct'],
          home,
          lockPath: lock,
          timeoutMs: 5_000,
        }),
      ).toBe('busy')
      expect(await readFile(logFile, 'utf8')).toBe(beforeLog)
    } finally {
      await heldLease.release()
    }

    // Corrupt lines before valid response still succeed; init-error, rpc-error, exit-immediately, hang, ignore-eof, ENOENT -> unavailable.
    const corruptBin = await makeProbeScript('corrupt', 'cua-corrupt.mjs')
    expect(
      await probeCuaPermissions({
        platform: 'darwin',
        binary: corruptBin,
        mcpArgs: ['mcp', '--direct'],
        home,
        lockPath: lock,
        timeoutMs: 5_000,
      }),
    ).toBe('ready')

    for (const mode of ['init-error', 'perm-rpc-error', 'exit-immediately', 'hang', 'ignore-eof']) {
      const bin = await makeProbeScript(mode, `cua-${mode}.mjs`)
      const outcome = await probeCuaPermissions({
        platform: 'darwin',
        binary: bin,
        mcpArgs: ['mcp', '--direct'],
        home,
        lockPath: lock,
        timeoutMs: mode === 'hang' ? 200 : 5_000,
      })
      expect(outcome).toBe(mode === 'ignore-eof' ? 'ready' : 'unavailable')
    }

    expect(
      await probeCuaPermissions({
        platform: 'darwin',
        binary: join(dir, 'nonexistent-cua-binary'),
        mcpArgs: ['mcp', '--direct'],
        home,
        lockPath: lock,
        timeoutMs: 5_000,
      }),
    ).toBe('unavailable')

    // Invalid lock path (file in place of parent dir) -> acquireDesktopLease non-busy error -> unavailable.
    const blockingFile = join(dir, 'not-a-dir')
    await writeFile(blockingFile, 'x')
    expect(
      await probeCuaPermissions({
        platform: 'darwin',
        binary: readyBin,
        mcpArgs: ['mcp', '--direct'],
        home,
        lockPath: join(blockingFile, 'agent-desktop.lock'),
        timeoutMs: 5_000,
      }),
    ).toBe('unavailable')

    // Home path blocked by file -> catch(_probeError) -> unavailable.
    expect(
      await probeCuaPermissions({
        platform: 'darwin',
        binary: readyBin,
        mcpArgs: ['mcp', '--direct'],
        home: blockingFile,
        lockPath: lock,
        timeoutMs: 5_000,
      }),
    ).toBe('unavailable')

    // Win32 probe path: missing/absent launcher -> unavailable; mock launcher -> ready; hung win32 child -> unavailable.
    expect(
      await probeCuaPermissions({
        platform: 'win32',
        binary: readyBin,
        mcpArgs: ['mcp'],
        home,
        lockPath: lock,
        timeoutMs: 5_000,
        windowsEndpointOverride: join(dir, 'wprobe1.sock'),
      }),
    ).toBe('unavailable')
    expect(
      await probeCuaPermissions({
        platform: 'win32',
        binary: readyBin,
        mcpArgs: ['mcp'],
        home,
        lockPath: lock,
        win32Launcher: join(dir, 'absent-launcher.exe'),
        timeoutMs: 5_000,
        windowsEndpointOverride: join(dir, 'wprobe1b.sock'),
      }),
    ).toBe('unavailable')

    const winProbeLauncher = await createMockExecutable(
      dir,
      'win-probe-launcher.mjs',
      `
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
const stopIdx = process.argv.indexOf('--stop-pipe')
const stopPipe = process.argv[stopIdx + 1]
const sep = process.argv.indexOf('--')
const [bin, ...args] = process.argv.slice(sep + 1)
const child = spawn(bin, args, { stdio: 'inherit' })
const sock = connect(stopPipe)
sock.on('data', () => { child.kill(); process.exit(0) })
sock.on('error', () => { child.kill(); process.exit(0) })
child.on('exit', code => process.exit(code ?? 0))
`,
    )
    const prevProbeCwd = process.cwd()
    process.chdir(dir)
    try {
      expect(
        await probeCuaPermissions({
          platform: 'win32',
          binary: readyBin,
          mcpArgs: ['mcp'],
          home,
          lockPath: lock,
          win32Launcher: winProbeLauncher,
          timeoutMs: 5_000,
          windowsEndpointOverride: join(dir, 'wprobe2.sock'),
        }),
      ).toBe('ready')
    } finally {
      process.chdir(prevProbeCwd)
    }

    const winStubbornLauncher = await createMockExecutable(
      dir,
      'win-stubborn-probe.mjs',
      'setInterval(() => {}, 10000)',
    )
    expect(
      await probeCuaPermissions({
        platform: 'win32',
        binary: readyBin,
        mcpArgs: ['mcp'],
        home,
        lockPath: lock,
        win32Launcher: winStubbornLauncher,
        timeoutMs: 150,
        windowsEndpointOverride: join(dir, 'wprobe3.sock'),
        windowsStopEndpointOverride: join(dir, 'wstop3.sock'),
      }),
    ).toBe('unavailable')
  }, 30_000)

  it('retains lastKnownPermissions when apply() re-runs while an Agent holds the lease', async () => {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') return
    const dir = await makeTempDir('cua-apply-cache-')
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(dir, 'dsh-home')
    const assetDir = join(dir, 'assets')
    await mkdir(assetDir, { recursive: true })
    await createMockExecutable(
      assetDir,
      'cua-driver',
      `process.env.CUA_MOCK_MODE = 'denied';\nawait import(${JSON.stringify(cuaFixturePath)});`,
    )
    const appDataDir = join(dir, 'app-data')

    try {
      const ctx = await createWorld()
      const firstPlugin = await ctx.plugin(DesktopOperation, DesktopOperation.Config({
        backend: 'cua-driver',
        appDataDirectory: appDataDir,
        assetDirectory: assetDir,
        statusTimeoutMs: 5_000,
      }))
      const firstList = await ctx.agentPresets.list()
      const firstRow = firstList.find(item => item.id === 'desktop-operation')
      expect(firstRow?.description).toBe(desktopOperationCopy.zh.cuaPermissionDeniedMacos)
      await firstPlugin.dispose()

      // Hold the shared lease and re-apply: probe returns 'busy', description retains prior 'denied' state!
      const held = await acquireDesktopLease(join(appDataDir, 'agent-desktop.lock'))
      try {
        const secondPlugin = await ctx.plugin(DesktopOperation, DesktopOperation.Config({
          backend: 'cua-driver',
          appDataDirectory: appDataDir,
          assetDirectory: assetDir,
          statusTimeoutMs: 5_000,
        }))
        const secondList = await ctx.agentPresets.list()
        const secondRow = secondList.find(item => item.id === 'desktop-operation')
        expect(secondRow?.description).toBe(desktopOperationCopy.zh.cuaPermissionDeniedMacos)
        await secondPlugin.dispose()
      } finally {
        await held.release()
      }
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('survives child MCP crash without crashing the host and propagates cancellation on abort', async () => {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') return
    const dir = await makeTempDir('cua-crash-cancel-')
    const logFile = join(dir, 'events.ndjson')
    const lock = join(dir, 'agent-desktop.lock')
    const ctx = await createWorld()

    const mockCuaBin = await createMockExecutable(
      dir,
      'cua-driver',
      `process.env.CUA_MOCK_LOG = ${JSON.stringify(logFile)};\nawait import(${JSON.stringify(cuaFixturePath)});`,
    )

    await ctx.agentPresets.register({ id: 'desktop-operation', name: '桌面操作', listed: true, plugins: [] })
    await ctx.agentPresets.register({ id: 'standard', name: 'standard', listed: true, plugins: [] })

    const baseLaunch = desktopMcpLaunch(
      {
        platform: 'darwin',
        arch: 'arm64',
        backend: 'cua-driver',
        home: join(dir, 'cua-home'),
        lockPath: lock,
        binary: mockCuaBin,
        helper: '',
        supervisor: supervisorPath,
        node: process.execPath,
      },
      [],
    )!
    bindDesktopAgents(ctx, {
      ...baseLaunch,
      args: ['--import', 'tsx/esm', ...baseLaunch.args],
    })

    // 1. Standard preset remains untouched and spawns nothing.
    const stdHandle = await ctx.agents.create({
      sessionId: SessionId('std-1'),
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    expect(
      stdHandle.agent.ctx.tools.get('mcp__cua-driver__get_window_state', scopeOf(stdHandle.agent.ctx)),
    ).toBeUndefined()

    // 2. Cancellation propagation on slow_op.
    const firstHandle = await ctx.agents.create({
      sessionId: SessionId('cua-cancel-1'),
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'desktop-operation') },
    })
    const agentScope = scopeOf(firstHandle.agent.ctx)
    expect(firstHandle.agent.ctx.tools.get('mcp__cua-driver__slow_op', agentScope)).toBeDefined()
    const abortController = new AbortController()
    const slowPromise = ctx.tools.execute({
      name: 'mcp__cua-driver__slow_op',
      arguments: {},
      callId: ToolCallId('call-slow-1'),
      agent: firstHandle.agent,
      signal: abortController.signal,
    })
    setTimeout(() => { abortController.abort() }, 120)
    expect((await slowPromise).isError).toBe(true)
    await expect.poll(async () => {
      const text = await readFile(logFile, 'utf8').catch(() => '')
      return text.includes('"event":"cancelled"')
    }).toBe(true)

    // 3. Abrupt child crash fails tool call without crashing host, and disposal releases lease!
    const crashResult = await ctx.tools.execute({
      name: 'mcp__cua-driver__crash_now',
      arguments: {},
      callId: ToolCallId('call-crash-1'),
      agent: firstHandle.agent,
      signal: new AbortController().signal,
    })
    expect(crashResult.isError).toBe(true)

    await firstHandle.dispose()
    await stdHandle.dispose()

    // Lease is free again after crash + Agent disposal, and no AGENT_DESKTOP_* env leaked into Cua child!
    const freeLease = await acquireDesktopLease(lock)
    await freeLease.release()
    const logLines = (await readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(logLines.some(entry => entry.event === 'spawn' && entry.hasAgentDesktopEnv === false)).toBe(true)
  }, 30_000)

  it('uses Windows-specific permission denial copy without leaking macOS wording on win32', () => {
    const zhDenied = desktopOperationDescription({
      platform: 'win32',
      arch: 'x64',
      backend: 'cua-driver',
      probe: 'denied',
      fallback: 'fallback',
      locale: 'zh',
    })
    expect(zhDenied).toBe(desktopOperationCopy.zh.cuaPermissionDeniedWindows)
    expect(zhDenied).not.toContain('系统设置')
    expect(
      publishedDescription({
        supported: true,
        permissionDenied: true,
        fallback: 'fallback',
        locale: 'zh',
        backend: 'cua-driver',
        platform: 'win32',
      }),
    ).toBe(desktopOperationCopy.zh.cuaPermissionDeniedWindows)
    expect(
      publishedDescription({
        supported: true,
        permissionDenied: true,
        fallback: 'fallback',
        locale: 'en',
        backend: 'cua-driver',
        platform: 'darwin',
      }),
    ).toBe(desktopOperationCopy.en.cuaPermissionDeniedMacos)
  })
})
