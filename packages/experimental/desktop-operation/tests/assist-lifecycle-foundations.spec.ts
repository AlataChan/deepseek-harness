/**
 * Supplemental lifecycle and foundation coverage for desktop-operation:
 * - plugin-wired DesktopAssistService default platform/arch/env/dshHome hooks (`src/index.ts`)
 * - multi-override lease rollback and idempotent release (`src/lease.ts`)
 * - canonical vs legacy override lock path resolution and relative-path rejection (`src/state-directory.ts`)
 * - legacy override lock path validation in `startSupervisor` (`src/supervisor.ts`)
 */
import { spawnSync, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { apply as applyDesktopOperation, Config as DesktopOperationConfig } from '../src/index.ts'
import {
  acquireDesktopLease,
  acquireDesktopLeaseSet,
  DesktopLeaseBusyError,
  type DesktopLease,
  type DesktopLeaseSet,
} from '../src/lease.ts'
import {
  resolveCanonicalAndLegacyLockPaths,
  resolveCanonicalAssistAppDataDirectory,
} from '../src/state-directory.ts'
import { startSupervisor } from '../src/supervisor.ts'

const childGuard = vi.hoisted(() => ({
  spawnedChildren: [] as ChildProcess[],
  rejectedSpawnSyncCalls: [] as Array<{ readonly command: string; readonly args: readonly string[] }>,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawnSync: ((command: string, args?: readonly string[]) => {
      const argList: string[] = args === undefined ? [] : [...args]
      childGuard.rejectedSpawnSyncCalls.push({ command, args: argList })
      throw new Error(`assist-lifecycle-foundations safety guard: unexpected spawnSync(${command})`)
    }) as never,
    spawn: ((command: string, ...rest: unknown[]) => {
      const last = rest.at(-1)
      if (typeof last === 'object' && last !== null && 'detached' in last && (last as { detached?: boolean }).detached === true) {
        throw new Error(`assist-lifecycle-foundations safety guard: detached spawn(${command}) is forbidden`)
      }
      const child = (actual.spawn as (...args: unknown[]) => ChildProcess)(command, ...rest)
      childGuard.spawnedChildren.push(child)
      return child
    }) as typeof actual.spawn,
  }
})

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

beforeEach(() => {
  childGuard.spawnedChildren.length = 0
  childGuard.rejectedSpawnSyncCalls.length = 0
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-lifecycle-foundations safety guard: real process.kill is forbidden in this suite')
  })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  try {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    for (const child of childGuard.spawnedChildren) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await new Promise<void>((resolve) => { child.once('exit', () => { resolve() }) })
      }
      if (child.pid !== undefined) {
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
      }
    }
    expect(processKillSpy).not.toHaveBeenCalled()
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('desktop-operation plugin-wired assist host defaults', () => {
  it('mounts DesktopAssistService with a private scripted agent-desktop status fixture, rejects unexpected OS probes, and remains default-off', async () => {
    const tempRoot = await makeTempDir('assist-foundations-index-')
    const appData = join(tempRoot, 'app-data')
    const dshHome = join(tempRoot, 'dsh-home')
    const assetDir = join(tempRoot, 'private-assets')
    const invocationLog = join(tempRoot, 'agent-desktop-status.log')
    const fakeAgentDesktop = join(assetDir, 'agent-desktop')
    await mkdir(assetDir, { recursive: true })
    const statusPayload = '{"permissions":{"accessibility":"granted","screenRecording":"granted"}}'
    await writeFile(
      fakeAgentDesktop,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${JSON.stringify(invocationLog)}`,
        `printf '%s\\n' '${statusPayload}'`,
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    )
    await chmod(fakeAgentDesktop, 0o755)

    vi.stubEnv('OCTOPUS_APP_DATA', appData)
    vi.stubEnv('DSH_HOME', dshHome)

    // Guard must refuse unexpected OS probes prior to spawning.
    expect(() => spawnSync('/bin/ps', ['-axo', 'pid,pgid'])).toThrow(/unexpected spawnSync\(\/bin\/ps\)/)
    expect(() => spawnSync('/usr/sbin/lsof', ['-F', 'pni'])).toThrow(/unexpected spawnSync\(\/usr\/sbin\/lsof\)/)
    expect(childGuard.rejectedSpawnSyncCalls).toHaveLength(2)

    const ctx = new Context()
    ctx.baseUrl = import.meta.url
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(Loader)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentPresetRegistry, { default: 'standard' })

    const config = DesktopOperationConfig({
      appDataDirectory: appData,
      assetDirectory: assetDir,
      statusTimeoutMs: 5000,
    })
    await applyDesktopOperation(ctx, config)

    // On macOS, agent-desktop status must have invoked our private scripted fixture rather than any ambient path.
    if (process.platform === 'darwin') {
      expect(await readFile(invocationLog, 'utf8')).toBe('status\n')
      expect(childGuard.spawnedChildren).toHaveLength(1)
    }

    const assist = ctx.get('desktopAssist')
    expect(assist).toBeDefined()
    expect(assist!.policy.guideEnabled).toBe(false)
    expect(assist!.policy.editEnabled).toBe(false)
    expect(assist!.policy.imageAssistEnabled).toBe(false)

    // Evaluating carrier readiness and cold history invokes the wired platform(), arch(), env(), execPath(), and dshHome() hooks.
    const readiness = assist!.inspectCarrierReadiness()
    expect(readiness.canLaunchGuide).toBe(false)
    expect(readiness.canLaunchEdit).toBe(false)
    expect(readiness.platformSupported).toBe(process.platform === 'darwin' && process.arch === 'arm64')
    const overview = await assist!.readColdHistoryOverview()
    expect(overview.status).toBe('empty-first-use')
    if (overview.status !== 'unavailable') {
      expect(overview.tasks).toEqual([])
    }
    expect(childGuard.rejectedSpawnSyncCalls).toHaveLength(2)
  })
})

describe('desktop lease-set rollback and idempotent release', () => {
  it('rolls back previously acquired override and canonical locks when a later override lock is busy', async () => {
    const dir = await makeTempDir('assist-foundations-lease-')
    const canonicalLock = join(dir, 'canonical', 'agent-desktop.lock')
    const overrideOne = join(dir, 'override-1', 'agent-desktop.lock')
    const overrideTwo = join(dir, 'override-2', 'agent-desktop.lock')

    const blocker: DesktopLease = await acquireDesktopLease(overrideTwo)
    cleanups.push(() => blocker.release())

    await expect(
      acquireDesktopLeaseSet(canonicalLock, [overrideOne, overrideTwo]),
    ).rejects.toBeInstanceOf(DesktopLeaseBusyError)

    // Both canonicalLock and overrideOne must have been released during rollback.
    const verifyCanonical = await acquireDesktopLease(canonicalLock)
    cleanups.push(() => verifyCanonical.release())
    const verifyOverrideOne = await acquireDesktopLease(overrideOne)
    cleanups.push(() => verifyOverrideOne.release())
  })

  it('releases lease sets idempotently when release() is called multiple times', async () => {
    const dir = await makeTempDir('assist-foundations-lease-idempotent-')
    const canonicalLock = join(dir, 'canonical', 'agent-desktop.lock')
    const overrideOne = join(dir, 'override-1', 'agent-desktop.lock')

    const leaseSet: DesktopLeaseSet = await acquireDesktopLeaseSet(canonicalLock, [
      '',
      canonicalLock,
      overrideOne,
      overrideOne,
    ])
    cleanups.push(() => leaseSet.release())

    expect(leaseSet.legacyOverrides).toHaveLength(1)
    expect(leaseSet.fds).toHaveLength(2)

    await leaseSet.release()
    await leaseSet.release()

    const reacquired = await acquireDesktopLeaseSet(canonicalLock, [overrideOne])
    cleanups.push(() => reacquired.release())
    expect(reacquired.fds).toHaveLength(2)
  })
})

describe('canonical and legacy override state-directory path validation', () => {
  it('rejects relative OCTOPUS_APP_DATA in resolveCanonicalAssistAppDataDirectory and accepts absolute or unset', () => {
    expect(resolveCanonicalAssistAppDataDirectory({})).toBeUndefined()
    expect(resolveCanonicalAssistAppDataDirectory({ OCTOPUS_APP_DATA: '   ' })).toBeUndefined()
    expect(resolveCanonicalAssistAppDataDirectory({ OCTOPUS_APP_DATA: '/opt/octopus-data' })).toBe('/opt/octopus-data')
    expect(resolveCanonicalAssistAppDataDirectory({ OCTOPUS_APP_DATA: 'C:\\octopus-data' })).toBe('C:\\octopus-data')
    expect(() => resolveCanonicalAssistAppDataDirectory({ OCTOPUS_APP_DATA: 'relative/app-data' })).toThrow(
      'desktop-operation: OCTOPUS_APP_DATA must be absolute',
    )
  })

  it('rejects relative OCTOPUS_APP_DATA in resolveCanonicalAndLegacyLockPaths even when configuredAppData is absolute', () => {
    expect(resolveCanonicalAndLegacyLockPaths('', {})).toBeUndefined()
    expect(() => resolveCanonicalAndLegacyLockPaths('/abs/override', { OCTOPUS_APP_DATA: 'relative/canonical' })).toThrow(
      'desktop-operation: OCTOPUS_APP_DATA must be absolute',
    )
    expect(resolveCanonicalAndLegacyLockPaths('/abs/override', {})).toEqual({
      canonicalLockPath: join('/abs/override', 'agent-desktop.lock'),
      legacyOverrideLockPaths: [],
    })
    expect(resolveCanonicalAndLegacyLockPaths('/abs/same', { OCTOPUS_APP_DATA: '/abs/same' })).toEqual({
      canonicalLockPath: join('/abs/same', 'agent-desktop.lock'),
      legacyOverrideLockPaths: [],
    })
    expect(resolveCanonicalAndLegacyLockPaths('/abs/override', { OCTOPUS_APP_DATA: '/abs/canonical' })).toEqual({
      canonicalLockPath: join('/abs/canonical', 'agent-desktop.lock'),
      legacyOverrideLockPaths: [join('/abs/override', 'agent-desktop.lock')],
    })
    expect(resolveCanonicalAndLegacyLockPaths('/abs/override', { OCTOPUS_APP_DATA: 'C:\\canonical' })).toEqual({
      canonicalLockPath: join('C:\\canonical', 'agent-desktop.lock'),
      legacyOverrideLockPaths: [join('/abs/override', 'agent-desktop.lock')],
    })
  })
})

describe('supervisor legacy override lock path validation', () => {
  it('exits with code 1 without spawning when any legacyLockPaths entry is empty or relative', async () => {
    const dir = await makeTempDir('assist-foundations-supervisor-')
    const lockPath = join(dir, 'agent-desktop.lock')

    const emptyLegacy = await startSupervisor({
      platform: 'darwin',
      arch: 'arm64',
      home: join(dir, 'home'),
      lockPath,
      legacyLockPaths: ['   '],
      binary: process.execPath,
      helper: join(dir, 'helper'),
      args: ['-e', 'process.exit(99)'],
      stdio: 'ignore',
    })
    expect(await emptyLegacy.exited).toBe(1)

    const relativeLegacy = await startSupervisor({
      platform: 'darwin',
      arch: 'arm64',
      home: join(dir, 'home'),
      lockPath,
      legacyLockPaths: ['relative/agent-desktop.lock'],
      binary: process.execPath,
      helper: join(dir, 'helper'),
      args: ['-e', 'process.exit(99)'],
      stdio: 'ignore',
    })
    expect(await relativeLegacy.exited).toBe(1)

    // Lock must never have been acquired or left held by either rejected call, and zero children spawned.
    expect(childGuard.spawnedChildren).toHaveLength(0)
    const verifyLease = await acquireDesktopLease(lockPath)
    cleanups.push(() => verifyLease.release())
  })
})
