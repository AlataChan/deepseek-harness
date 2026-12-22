/**
 * Focused offline tests for the prepared `download-prep` Cua handoff in
 * `scripts/verify-desktop-operation-macos-installed.mjs` and
 * `scripts/verify-desktop-operation-prepared-cua.mjs`.
 *
 * Exercises plain Node CLI parsing/refusals, strict path/ownership/symlink guards,
 * pre-execution `CUA_PIN.json` + Mach-O + Apple Developer ID (`YCK386LBJ7`) revalidation,
 * synthetic controlled installed-app qualification (real MCP JSON-RPC over pipes, real
 * `cordis.patch.yml` generation, offline runner confirmation, non-mutation of caller
 * `appDataDir`, owned scratch cleanup, and non-echo failure checks), plus real static
 * offline signature checks on the read-only pinned `0.28.0` archive.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareVerifiedCuaDriver } from './prepare-cua-driver-macos.ts'
import { validateInstalledDownloadPrepCuaOutput } from './verify-desktop-macos-gates.ts'
import {
  CUA_UPSTREAM_AUTHORITY,
  CUA_UPSTREAM_IDENTIFIER,
  CUA_UPSTREAM_TEAM_ID,
  assertPreparedCuaHostSupported,
  parsePreparedCuaCliArgs,
  revalidatePreparedCuaAssetRoot,
  resolvePreparedCuaOptions,
  terminateOwnedHandlesBounded,
  type PreparedCodesignSpawnLike,
} from './verify-desktop-operation-prepared-cua.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INSTALLED_SCRIPT = join(REPO_ROOT, 'scripts/verify-desktop-operation-macos-installed.mjs')
const PLUGIN_NAME = '@deepseek-ai/dsh-experimental-desktop-operation'
const REAL_OFFLINE_ARCHIVE = process.env.CUA_DRIVER_ARCHIVE?.trim() ?? ''
const REQUIRE_REAL_ARCHIVE_TEST = process.env.DSH_REQUIRE_REAL_CUA_ARCHIVE_TEST === '1'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function sha256Buf(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeMachOThinStub(cpu: 'arm64' | 'x86_64'): Buffer {
  const header = Buffer.alloc(16)
  header.writeUInt32BE(0xcffaedfe, 0)
  header.writeUInt32LE(cpu === 'arm64' ? 0x0100000c : 0x01000007, 4)
  return Buffer.concat([header, Buffer.from(`prepared-stub-${cpu}`)])
}

function createSyntheticPreparedFixtures(root: string): {
  readonly appDir: string
  readonly pluginDir: string
  readonly repoNativeDir: string
  readonly appDataDir: string
  readonly assetDir: string
  readonly arm64Sha256: string
  readonly mockCodesign: PreparedCodesignSpawnLike
} {
  const appDir = join(root, 'octopus_DSH.app')
  const resources = join(appDir, 'Contents/Resources/resources')
  const pluginDir = join(resources, 'profile-plugins', PLUGIN_NAME)
  mkdirSync(join(pluginDir, 'lib'), { recursive: true })
  mkdirSync(join(pluginDir, 'native/skills/agent-desktop'), { recursive: true })
  mkdirSync(join(pluginDir, 'preset/desktop-operation'), { recursive: true })
  writeFileSync(join(pluginDir, 'lib/supervisor.js'), '// synthetic supervisor\n')
  writeFileSync(join(pluginDir, 'preset/desktop-operation/preset.yml'), 'id: desktop-operation\n')
  writeFileSync(join(pluginDir, 'preset/desktop-operation/agent.cordis.yml'), '[]\n')
  writeFileSync(join(pluginDir, 'native/skills/agent-desktop/SKILL.md'), 'legacy-unmodified-skill\n')

  const repoNativeDir = join(root, 'repo-native')
  mkdirSync(join(repoNativeDir, 'skills/cua-driver'), { recursive: true })
  const licenseText = 'MIT Prepared Cua License\n'
  const noticesText = 'Prepared Cua Notices\n'
  const skillText = '---\nname: cua-driver\n---\nPrepared skill.\n'
  const arm64Bytes = makeMachOThinStub('arm64')
  const x64Bytes = makeMachOThinStub('x86_64')
  const arm64Sha256 = sha256Buf(arm64Bytes)
  const pinJson = {
    version: '0.28.0',
    license: { bytes: Buffer.byteLength(licenseText), sha256: sha256Buf(licenseText) },
    componentNotices: { bytes: Buffer.byteLength(noticesText), sha256: sha256Buf(noticesText) },
    skill: { bytes: Buffer.byteLength(skillText), sha256: sha256Buf(skillText) },
    binaries: {
      'darwin-arm64': { filename: 'cua-driver', bytes: arm64Bytes.length, sha256: arm64Sha256 },
      'darwin-x64': { filename: 'cua-driver', bytes: x64Bytes.length, sha256: sha256Buf(x64Bytes) },
    },
  }
  const pinContent = `${JSON.stringify(pinJson, null, 2)}\n`
  writeFileSync(join(repoNativeDir, 'CUA_LICENSE'), licenseText)
  writeFileSync(join(repoNativeDir, 'CUA_COMPONENT_NOTICES'), noticesText)
  writeFileSync(join(repoNativeDir, 'skills/cua-driver/SKILL.md'), skillText)
  writeFileSync(join(repoNativeDir, 'CUA_PIN.json'), pinContent)

  const appDataDir = join(root, 'caller-app-data')
  const assetDir = join(appDataDir, 'runtimes', 'desktop-operation')
  mkdirSync(join(assetDir, 'skills/cua-driver'), { recursive: true })
  writeFileSync(join(assetDir, 'CUA_LICENSE'), licenseText)
  writeFileSync(join(assetDir, 'CUA_COMPONENT_NOTICES'), noticesText)
  writeFileSync(join(assetDir, 'skills/cua-driver/SKILL.md'), skillText)
  writeFileSync(join(assetDir, 'CUA_PIN.json'), pinContent)
  writeFileSync(join(assetDir, 'cua-driver'), arm64Bytes, { mode: 0o755 })

  const mockCodesign: PreparedCodesignSpawnLike = (cmd, args) => {
    if (cmd === '/usr/bin/codesign') {
      if (args.includes('--verify')) {
        return { status: 0, stdout: '', stderr: 'valid on disk\n' }
      }
      const target = args[args.length - 1] ?? ''
      const cdHash = sha256Buf(existsSync(target) ? readFileSync(target) : '').slice(0, 40)
      return {
        status: 0,
        stdout: '',
        stderr: [
          `Executable=${target}`,
          `Identifier=${CUA_UPSTREAM_IDENTIFIER}`,
          'Format=Mach-O thin (arm64)',
          `CDHash=${cdHash}`,
          'CodeDirectory v=20500 size=100 flags=0x10000(runtime) hashes=1+2',
          `Authority=${CUA_UPSTREAM_AUTHORITY}`,
          'Authority=Developer ID Certification Authority',
          'Authority=Apple Root CA',
          'Timestamp=Sep 11, 2026 at 10:00:00 AM',
          `TeamIdentifier=${CUA_UPSTREAM_TEAM_ID}`,
          '',
        ].join('\n'),
      }
    }
    return { status: 1, stdout: '', stderr: `unexpected cmd ${cmd}` }
  }

  return { appDir, pluginDir, repoNativeDir, appDataDir, assetDir, arm64Sha256, mockCodesign }
}

function createFakeMcpSupervisor(toolCount: number): {
  readonly child: EventEmitter & { readonly stdin: PassThrough; readonly stdout: PassThrough; readonly kill: (sig?: string) => boolean }
  readonly killedSignals: string[]
} {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    kill: (sig?: string) => boolean
  }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const killedSignals: string[] = []
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as { id?: number; method: string }
      if (msg.id === undefined) continue
      if (msg.method === 'initialize') {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } })}\n`)
      } else if (msg.method === 'tools/list') {
        const tools = Array.from({ length: toolCount }, (_, i) => ({ name: `cua_tool_${String(i)}` }))
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } })}\n`)
      } else if (msg.method === 'tools/call') {
        stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: false,
            structuredContent: { accessibility: false, screen_recording: false },
          },
        })}\n`)
      }
    }
  })
  child.stdin = stdin
  child.stdout = stdout
  child.kill = (sig = 'SIGTERM') => {
    killedSignals.push(sig)
    if (sig === 'SIGTERM') {
      queueMicrotask(() => { child.emit('exit', 0) })
    }
    return true
  }
  return { child, killedSignals }
}

describe('prepared Cua CLI parsing, plain Node compatibility, and path/signature guards', () => {
  it('returns null when ordinary or assist CLI args have no prepared-Cua flags, and rejects partial/relative/mixed/duplicate flags', () => {
    expect(parsePreparedCuaCliArgs(['/Applications/octopus_DSH.app'])).toBeNull()
    expect(parsePreparedCuaCliArgs(['--assist-only', '/Applications/octopus_DSH.app'])).toBeNull()
    expect(parsePreparedCuaCliArgs(['--assist-smoke', '/Applications/octopus_DSH.app'])).toBeNull()

    expect(parsePreparedCuaCliArgs([
      '--cua-asset-dir', '/tmp/a/runtimes/desktop-operation',
      '--app-data-dir', '/tmp/a',
      '--offline',
      '/tmp/octopus_DSH.app',
    ])).toEqual({
      cuaAssetDir: '/tmp/a/runtimes/desktop-operation',
      appDataDir: '/tmp/a',
      offline: true,
      appTarget: '/tmp/octopus_DSH.app',
    })

    for (const bad of [
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '/tmp/app'],
      ['--app-data-dir', '/tmp/a', '--offline', '/tmp/app'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', '/tmp/a', '/tmp/app'],
      ['--cua-asset-dir', 'relative/path', '--app-data-dir', '/tmp/a', '--offline', '/tmp/app'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', 'relative', '--offline', '/tmp/app'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', '/tmp/a', '--offline', '--assist-only', '/tmp/app'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', '/tmp/a', '--offline', '--assist-smoke', '/tmp/app'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', '/tmp/a', '--offline', '--offline', '/tmp/app'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', '/tmp/a', '--offline', '--unknown', '/tmp/app'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', '/tmp/a', '--offline'],
      ['--cua-asset-dir', '/tmp/a/runtimes/desktop-operation', '--app-data-dir', '/tmp/a', '--offline', '/tmp/a.app', '/tmp/b.app'],
    ]) {
      expect(() => parsePreparedCuaCliArgs(bad), `expected refusal for ${bad.join(' ')}`).toThrow()
    }
  })

  it('loads under plain Node without tsx and rejects invalid prepared CLI invocations before launching anything', () => {
    const syntax = spawnSync(process.execPath, ['--check', INSTALLED_SCRIPT], { encoding: 'utf8' })
    expect(syntax.status, syntax.stderr).toBe(0)

    const partial = spawnSync(
      process.execPath,
      [INSTALLED_SCRIPT, '--cua-asset-dir', '/tmp/nonexistent/runtimes/desktop-operation', '/tmp/app.app'],
      { encoding: 'utf8' },
    )
    expect(partial.status).not.toBe(0)
    expect(partial.stderr).toContain('requires all of --cua-asset-dir')

    const mixed = spawnSync(
      process.execPath,
      [
        INSTALLED_SCRIPT,
        '--cua-asset-dir', '/tmp/nonexistent/runtimes/desktop-operation',
        '--app-data-dir', '/tmp/nonexistent',
        '--offline',
        '--assist-only',
        '/tmp/app.app',
      ],
      { encoding: 'utf8' },
    )
    expect(mixed.status).not.toBe(0)
    expect(mixed.stderr).toContain('Unsupported or conflicting option')
  })

  it('enforces runtime subpath binding, symlink refusal, bundled cua absence, and strict pre-execution pin/codesign revalidation', () => {
    const root = makeTempDir('prepared-cua-guards-')
    const fx = createSyntheticPreparedFixtures(root)

    /* Valid prepared setup resolves cleanly. */
    const resolved = resolvePreparedCuaOptions(fx.appDir, fx.pluginDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: { platform: 'darwin', arch: 'arm64', repoNativeDir: fx.repoNativeDir, runCodesignSpawn: fx.mockCodesign },
    })
    expect(resolved?.assetDirectory).toBe(fx.assetDir)
    expect(resolved?.binaryPath).toBe(join(fx.assetDir, 'cua-driver'))
    expect(resolved?.revalidated.binarySha256).toBe(fx.arm64Sha256)

    /* Unsupported host platform/arch MUST fail BEFORE any filesystem/bundle checks. */
    expect(() => { assertPreparedCuaHostSupported('darwin', 'x64') }).toThrow(/requires darwin-arm64 host/)
    expect(() => { assertPreparedCuaHostSupported('linux', 'arm64') }).toThrow(/requires darwin-arm64 host/)
    expect(() => resolvePreparedCuaOptions(fx.appDir, fx.pluginDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: { platform: 'darwin', arch: 'x64', repoNativeDir: fx.repoNativeDir, runCodesignSpawn: fx.mockCodesign },
    })).toThrow(/requires darwin-arm64 host/)

    /* Wrong subpath under appDataDir MUST fail. */
    const wrongSub = join(fx.appDataDir, 'other')
    mkdirSync(wrongSub, { recursive: true })
    expect(() => resolvePreparedCuaOptions(fx.appDir, fx.pluginDir, {
      cuaAssetDir: wrongSub,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: { platform: 'darwin', arch: 'arm64', repoNativeDir: fx.repoNativeDir, runCodesignSpawn: fx.mockCodesign },
    })).toThrow(/must equal <appDataDir>\/runtimes\/desktop-operation/)

    /* offline: false MUST fail. */
    expect(() => resolvePreparedCuaOptions(fx.appDir, fx.pluginDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: false,
      testHooks: { platform: 'darwin', arch: 'arm64', repoNativeDir: fx.repoNativeDir, runCodesignSpawn: fx.mockCodesign },
    })).toThrow(/requires offline: true/)

    /* Symlinked appDataDir MUST fail. */
    const linkedAppData = join(root, 'linked-app-data')
    symlinkSync(fx.appDataDir, linkedAppData)
    expect(() => resolvePreparedCuaOptions(fx.appDir, fx.pluginDir, {
      cuaAssetDir: join(linkedAppData, 'runtimes', 'desktop-operation'),
      appDataDir: linkedAppData,
      offline: true,
      testHooks: { platform: 'darwin', arch: 'arm64', repoNativeDir: fx.repoNativeDir, runCodesignSpawn: fx.mockCodesign },
    })).toThrow(/physical directory, not a symlink/)

    /* Bundled cua-driver inside download-prep app MUST fail. */
    const bundledCua = join(fx.pluginDir, 'native', 'cua-driver')
    writeFileSync(bundledCua, 'stale-bundled')
    expect(() => resolvePreparedCuaOptions(fx.appDir, fx.pluginDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: { platform: 'darwin', arch: 'arm64', repoNativeDir: fx.repoNativeDir, runCodesignSpawn: fx.mockCodesign },
    })).toThrow(/must not contain bundled cua-driver/)
    rmSync(bundledCua)

    /* Extra stale file inside prepared dir MUST fail revalidation. */
    const staleFile = join(fx.assetDir, 'unverified.tmp')
    writeFileSync(staleFile, 'stale')
    expect(() => revalidatePreparedCuaAssetRoot(fx.assetDir, {
      platform: 'darwin',
      arch: 'arm64',
      repoNativeDir: fx.repoNativeDir,
      runSpawn: fx.mockCodesign,
    })).toThrow(/Unexpected or stale unverified file/)
    rmSync(staleFile)

    /* Ad-hoc signature MUST fail pre-execution revalidation. */
    const adhocCodesign: PreparedCodesignSpawnLike = (cmd, args, opts) => {
      const res = fx.mockCodesign(cmd, args, opts)
      if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
        return { ...res, stderr: res.stderr.replace('flags=0x10000(runtime)', 'flags=0x2(adhoc)') }
      }
      return res
    }
    expect(() => revalidatePreparedCuaAssetRoot(fx.assetDir, {
      platform: 'darwin',
      arch: 'arm64',
      repoNativeDir: fx.repoNativeDir,
      runSpawn: adhocCodesign,
    })).toThrow(/must not be ad-hoc signed/)

    /* darwin-x64 live runtime qualification MUST be refused. */
    expect(() => revalidatePreparedCuaAssetRoot(fx.assetDir, {
      platform: 'darwin',
      arch: 'x64',
      repoNativeDir: fx.repoNativeDir,
      runSpawn: fx.mockCodesign,
    })).toThrow(/requires darwin-arm64 host/)
  })

  it('exercises full installed prepared-Cua handoff with inert stubs, proving offline launch, assetDirectory patch, non-echo, and cleanup', async () => {
    const { verifyInstalledMacosDesktopOperation } = await import('./verify-desktop-operation-macos-installed.mjs')
    const root = makeTempDir('prepared-handoff-e2e-')
    const fx = createSyntheticPreparedFixtures(root)

    const beforeAppDataSnapshot = readdirSync(fx.assetDir).sort()
    const startedOfflineFlags: boolean[] = []
    const observedPatches: string[] = []
    let observedSupOffline = false
    let observedSupBinary = ''
    let observedScratch = ''
    const deniedDesc = '桌面操作缺少系统权限：请在「系统设置 → 隐私与安全性」中开启「辅助功能」与「屏幕录制」（授予「屏幕录制」后需重启应用）。本应用不会更改系统权限。'

    const scratchParent = join(root, 'owned-scratch-parent')
    mkdirSync(scratchParent, { recursive: true })

    const makeFixtureHandle = (refuseClose: boolean) => {
      const h = new EventEmitter() as EventEmitter & { kill: (sig?: string) => boolean }
      h.kill = () => {
        if (refuseClose) return false
        queueMicrotask(() => { h.emit('exit', 0) })
        return true
      }
      return h
    }

    const makeHooks = (overrides: {
      toolCount?: number
      contentionStatus?: number
      leaseExit?: number
      platform?: string
      arch?: string
      refuseFixtureClose?: boolean
    } = {}) => {
      const fakeSup = createFakeMcpSupervisor(overrides.toolCount ?? 56)
      return {
        fakeSup,
        testHooks: {
          platform: overrides.platform ?? 'darwin',
          arch: overrides.arch ?? 'arm64',
          cleanupTimeoutMs: 60,
          scratchParent,
          repoNativeDir: fx.repoNativeDir,
          runCodesignSpawn: fx.mockCodesign,
          validateTarget: () => ({
            resources: join(fx.appDir, 'Contents/Resources/resources'),
            node: process.execPath,
            companion: join(fx.appDir, 'Contents/Resources/resources/harness/lib/desktop-companion.js'),
            pluginRoot: join(fx.appDir, 'Contents/Resources/resources/profile-plugins'),
          }),
          installPlugin: () => {},
          createRunner: (_bundle: unknown, home: string) => ({
            seedProfile: () => {
              mkdirSync(join(home, '.dsh/profiles/desktop'), { recursive: true })
            },
            start: async (opts: { offline?: boolean }) => {
              startedOfflineFlags.push(opts.offline === true)
              const patchPath = join(home, '.dsh/profiles/desktop/cordis.patch.yml')
              observedPatches.push(readFileSync(patchPath, 'utf8'))
              /* Simulate Companion removing unmodified legacy SKILL.md on home-unmodified. */
              const skillPath = join(home, '.dsh/.agent-presets/desktop-operation/skills/agent-desktop/SKILL.md')
              if (existsSync(skillPath) && readFileSync(skillPath, 'utf8') === 'legacy-unmodified-skill\n') {
                rmSync(skillPath)
              }
            },
            call: async () => ({
              presets: [{ id: 'desktop-operation', description: deniedDesc }],
            }),
            stop: async () => {},
          }),
          launchFixtures: async (scratch: string, cleanupProcs: unknown[]) => {
            observedScratch = scratch
            cleanupProcs.push(makeFixtureHandle(overrides.refuseFixtureClose === true))
            cleanupProcs.push(makeFixtureHandle(overrides.refuseFixtureClose === true))
            return {
              controlsApp: { pid: 1 },
              controlsStateFile: join(scratch, 'controls-state.json'),
              focusPidBefore: -1,
            }
          },
          spawnSupervisor: (input: { args: readonly string[]; offline: boolean }) => {
            observedSupOffline = input.offline
            const binIdx = input.args.indexOf('--binary')
            observedSupBinary = binIdx !== -1 ? (input.args[binIdx + 1] ?? '') : ''
            return fakeSup.child
          },
          checkDriverCount: (binPath: string) => {
            expect(binPath).toBe(join(fx.assetDir, 'cua-driver'))
            return ['99999']
          },
          runContentionCheck: (input: { offline: boolean }) => {
            expect(input.offline).toBe(true)
            return {
              status: overrides.contentionStatus ?? 2,
              stdout: '',
              stderr: 'desktop-operation: shared desktop lease is held',
            }
          },
          runLeaseReleaseCheck: async (input: { offline: boolean }) => {
            expect(input.offline).toBe(true)
            return overrides.leaseExit ?? 0
          },
        },
      }
    }

    const okRun = makeHooks()
    const summary = await verifyInstalledMacosDesktopOperation(fx.appDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: okRun.testHooks,
    })

    /* Verify real observed outputs and exact compatibility with packaging gate parser. */
    expect(startedOfflineFlags).toEqual([true, true])
    expect(observedSupOffline).toBe(true)
    expect(observedSupBinary).toBe(join(fx.assetDir, 'cua-driver'))
    expect(observedPatches).toHaveLength(2)
    for (const patch of observedPatches) {
      expect(patch).toContain('backend: cua-driver')
      expect(patch).toContain(`assetDirectory: ${JSON.stringify(fx.assetDir)}`)
    }
    expect(okRun.fakeSup.killedSignals).toContain('SIGTERM')
    expect(existsSync(observedScratch)).toBe(false)
    expect(readdirSync(fx.assetDir).sort()).toEqual(beforeAppDataSnapshot)
    expect(readdirSync(fx.appDataDir)).toEqual(['runtimes'])

    const validated = validateInstalledDownloadPrepCuaOutput(
      0,
      `macos-installed-cua OK: ${JSON.stringify(summary)}\n`,
      '',
      fx.assetDir,
      fx.arm64Sha256,
    )
    expect(validated.ok).toBe(true)
    expect(validated.codesignTeamId).toBe(CUA_UPSTREAM_TEAM_ID)
    expect(validated.binarySha256).toBe(fx.arm64Sha256)

    /* Non-echo checks: wrong tool count, wrong contention exit code, or failed lease release MUST fail! */
    await expect(verifyInstalledMacosDesktopOperation(fx.appDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: makeHooks({ toolCount: 55 }).testHooks,
    })).rejects.toThrow(/Expected 56 Cua tools, got 55/)

    await expect(verifyInstalledMacosDesktopOperation(fx.appDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: makeHooks({ contentionStatus: 0 }).testHooks,
    })).rejects.toThrow(/Expected contention exit code 2, got 0/)

    await expect(verifyInstalledMacosDesktopOperation(fx.appDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: makeHooks({ leaseExit: 1 }).testHooks,
    })).rejects.toThrow(/Post-close lease re-acquisition failed/)

    /* Finding #3: unsupported host (darwin-x64 / linux-arm64) MUST refuse BEFORE any side effects or fixture launch! */
    let sideEffectCalls = 0
    for (const badHost of [{ platform: 'darwin', arch: 'x64' }, { platform: 'linux', arch: 'arm64' }]) {
      sideEffectCalls = 0
      await expect(verifyInstalledMacosDesktopOperation(fx.appDir, {
        cuaAssetDir: fx.assetDir,
        appDataDir: fx.appDataDir,
        offline: true,
        testHooks: {
          ...makeHooks(badHost).testHooks,
          validateTarget: () => {
            sideEffectCalls += 1
            throw new Error('must not run validateTarget on unsupported host')
          },
        },
      })).rejects.toThrow(/requires darwin-arm64 host/)
      expect(sideEffectCalls).toBe(0)
    }

    /* Direct plain-Node CLI with simulated process.arch='x64' MUST refuse before any effects. */
    const simX64 = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `Object.defineProperty(process, 'arch', { value: 'x64' });
process.argv = [process.execPath, ${JSON.stringify(INSTALLED_SCRIPT)}, '--cua-asset-dir', ${JSON.stringify(fx.assetDir)}, '--app-data-dir', ${JSON.stringify(fx.appDataDir)}, '--offline', ${JSON.stringify(fx.appDir)}];
await import(${JSON.stringify(INSTALLED_SCRIPT)});`,
      ],
      { encoding: 'utf8' },
    )
    expect(simX64.status).not.toBe(0)
    expect(simX64.stderr).toContain('requires darwin-arm64 host')

    /* Finding #4: unresolved fixture handles returning false on kill and never exiting MUST fail before success or scratch removal! */
    const stuckRun = makeHooks({ refuseFixtureClose: true })
    await expect(verifyInstalledMacosDesktopOperation(fx.appDir, {
      cuaAssetDir: fx.assetDir,
      appDataDir: fx.appDataDir,
      offline: true,
      testHooks: stuckRun.testHooks,
    })).rejects.toThrow(/Unresolved owned handle cleanup/)
    expect(existsSync(observedScratch)).toBe(true)

    /* Direct bounded terminator rejects unresolved stub handle and accepts clean exit handle. */
    await expect(terminateOwnedHandlesBounded([makeFixtureHandle(true)], 40)).rejects.toThrow(/Unresolved owned handle cleanup/)
    await expect(terminateOwnedHandlesBounded([makeFixtureHandle(false)], 100)).resolves.toBeUndefined()
  })

  const realArchiveIt = REQUIRE_REAL_ARCHIVE_TEST
    ? it
    : it.runIf(process.platform === 'darwin' && REAL_OFFLINE_ARCHIVE !== '' && existsSync(REAL_OFFLINE_ARCHIVE))

  realArchiveIt(
    'revalidates real pinned 0.28.0 darwin-arm64 asset root under plain Node and rejects ad-hoc re-sign without executing driver',
    async () => {
      expect(process.platform).toBe('darwin')
      expect(
        REAL_OFFLINE_ARCHIVE !== '' && existsSync(REAL_OFFLINE_ARCHIVE),
        'DSH_REQUIRE_REAL_CUA_ARCHIVE_TEST=1 requires an existing CUA_DRIVER_ARCHIVE path',
      ).toBe(true)
      const root = makeTempDir('prepared-cua-real-reval-')
      const appDataDir = join(root, 'app-data')
      const prepared = await prepareVerifiedCuaDriver({
        appDataDirectory: appDataDir,
        arch: 'arm64',
        archivePath: REAL_OFFLINE_ARCHIVE,
      })

      /* Run plain Node directly against revalidatePreparedCuaAssetRoot (zero tsx, zero driver launch). */
      const plainCheck = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { revalidatePreparedCuaAssetRoot } from ${JSON.stringify(join(REPO_ROOT, 'scripts/verify-desktop-operation-prepared-cua.mjs'))};
const res = revalidatePreparedCuaAssetRoot(process.argv[1]);
process.stdout.write(JSON.stringify(res));`,
          prepared.assetRoot,
        ],
        { encoding: 'utf8' },
      )
      if (process.arch === 'arm64') {
        expect(plainCheck.status, plainCheck.stderr).toBe(0)
        const parsed = JSON.parse(plainCheck.stdout) as { binarySha256: string; codesign: { teamId: string } }
        expect(parsed.binarySha256).toBe(prepared.binarySha256)
        expect(parsed.codesign.teamId).toBe(CUA_UPSTREAM_TEAM_ID)

        /* Re-signing the scratch copy with ad-hoc signature MUST fail plain Node revalidation. */
        const resign = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', prepared.binaryPath], {
          encoding: 'utf8',
        })
        expect(resign.status, resign.stderr).toBe(0)
        expect(() => revalidatePreparedCuaAssetRoot(prepared.assetRoot)).toThrow(/mismatch|Apple anchor|ad-hoc/)
      } else {
        /* On Intel macOS runners, default host revalidation MUST refuse non-arm64 host cleanly. */
        expect(plainCheck.status).not.toBe(0)
        expect(plainCheck.stderr).toContain('requires darwin-arm64 host')
      }
    },
    30_000,
  )
})
