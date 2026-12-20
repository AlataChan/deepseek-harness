/**
 * Deterministic Docker orchestration fixture tests for Linux release bundle step 3c
 * staged ESM import verification (`verifyStagedReleaseImports`).
 */

import { describe, expect, it } from 'vitest'
import {
  IMPORT_CHECK_REQUIRED_SPECIFIERS,
  IMPORT_CHECK_TIMEOUTS_MS,
  computeImportCheckContainerLifetimeSeconds,
  verifyStagedReleaseImports,
} from '../linux-release/build-linux-release-bundle.mjs'

interface RecordedDockerCall {
  readonly bin: string
  readonly args: readonly string[]
  readonly timeout: number | undefined
}

interface SimulatedContainer {
  readonly id: string
  readonly name: string
  readonly startedAtSec: number
  readonly sleepSeconds: number
  readonly copiedPaths: string[]
  alive: boolean
  removed: boolean
}

function createFakeDockerHarness(options: {
  readonly stepDurationsSec?: {
    readonly mkdir?: number
    readonly cpBin?: number
    readonly cpNodeModules?: number
    readonly execImport?: number
  }
  readonly failOn?: 'start' | 'cpNodeModules' | 'execImport' | 'cleanup'
  readonly execOutputOverride?: string
}) {
  const calls: RecordedDockerCall[] = []
  let nowSec = 1_797_774_160
  let container: SimulatedContainer | null = null
  const durations = {
    mkdir: options.stepDurationsSec?.mkdir ?? 1,
    cpBin: options.stepDurationsSec?.cpBin ?? 22,
    cpNodeModules: options.stepDurationsSec?.cpNodeModules ?? 158,
    execImport: options.stepDurationsSec?.execImport ?? 12,
  }

  const isContainerExpired = (c: SimulatedContainer): boolean => (
    !c.alive || nowSec >= c.startedAtSec + c.sleepSeconds
  )

  const runCommand = async (
    bin: string,
    args: readonly string[],
    timeout?: number,
  ): Promise<string> => {
    calls.push({ bin, args: [...args], timeout })
    if (bin !== 'docker') throw new Error(`Unexpected binary: ${bin}`)
    const contextIdx = args.indexOf('--context')
    const subcommand = contextIdx >= 0 ? args[contextIdx + 2] : args[0]

    if (subcommand === 'run') {
      const nameIdx = args.indexOf('--name')
      const name = nameIdx >= 0 ? (args[nameIdx + 1] ?? 'unknown') : 'unknown'
      const sleepIdx = args.indexOf('sleep')
      const sleepSeconds = sleepIdx >= 0 ? Number(args[sleepIdx + 1]) : 0
      container = {
        id: '758a6c2a36f88afd07079c6bf2c2e4eaa7e289bb7aba6de314be50fa1f9e6e3a',
        name,
        startedAtSec: nowSec,
        sleepSeconds,
        copiedPaths: [],
        alive: true,
        removed: false,
      }
      if (options.failOn === 'start') {
        throw new Error('Command timed out during docker run -d after daemon created container')
      }
      return container.id
    }

    if (subcommand === 'exec') {
      if (container === null || container.removed) {
        throw new Error('Error response from daemon: No such container')
      }
      const target = args[contextIdx + 3]
      if (target !== container.id) throw new Error(`Unexpected container id: ${String(target)}`)
      const cmd = args[contextIdx + 4]
      if (cmd === 'mkdir') {
        nowSec += durations.mkdir
        if (isContainerExpired(container)) {
          container.alive = false
          throw new Error('Error response from daemon: No such exec instance: fake-mkdir')
        }
        return ''
      }
      if (cmd === '/verify-release/bin/node') {
        if (options.failOn === 'execImport') {
          throw new Error('Cannot find package @deepseek-ai/dsh-experimental-im-feishu')
        }
        nowSec += durations.execImport
        if (isContainerExpired(container)) {
          container.alive = false
          throw new Error('Error response from daemon: No such exec instance: fake-import')
        }
        if (options.execOutputOverride !== undefined) {
          return options.execOutputOverride
        }
        const script = args[args.length - 1] ?? ''
        const checked = IMPORT_CHECK_REQUIRED_SPECIFIERS
          .filter(spec => script.includes(spec))
          .map(spec => ({ spec, exports: 3 }))
        return JSON.stringify({ ok: true, checked })
      }
      throw new Error(`Unexpected exec cmd: ${String(cmd)}`)
    }

    if (subcommand === 'cp') {
      if (container === null || container.removed) {
        throw new Error('Error response from daemon: No such container')
      }
      const dst = args[contextIdx + 4] ?? ''
      container.copiedPaths.push(dst)
      if (dst.endsWith(':/verify-release/bin')) {
        nowSec += durations.cpBin
      } else if (dst.endsWith(':/verify-release/node_modules')) {
        if (options.failOn === 'cpNodeModules') {
          throw new Error('Command timed out during docker cp node_modules')
        }
        nowSec += durations.cpNodeModules
      }
      return ''
    }

    if (subcommand === 'rm') {
      if (options.failOn === 'cleanup') {
        throw new Error('Transient docker rm error')
      }
      const target = args[args.length - 1]
      if (container !== null && (target === container.id || target === container.name)) {
        container.alive = false
        container.removed = true
      }
      return target ?? ''
    }

    throw new Error(`Unexpected docker subcommand: ${String(subcommand)}`)
  }

  return {
    calls,
    getContainer: () => container,
    runCommand,
  }
}

describe('Linux release bundle step 3c staged ESM import verification', () => {
  it('computes a container lifetime strictly exceeding the sum of all post-start step timeouts', () => {
    const additiveStepSeconds = Math.ceil(
      (IMPORT_CHECK_TIMEOUTS_MS.mkdir
        + IMPORT_CHECK_TIMEOUTS_MS.cpBin
        + IMPORT_CHECK_TIMEOUTS_MS.cpNodeModules
        + IMPORT_CHECK_TIMEOUTS_MS.execImport) / 1000,
    )
    const computed = computeImportCheckContainerLifetimeSeconds()
    expect(additiveStepSeconds).toBe(450)
    expect(computed).toBeGreaterThan(additiveStepSeconds)
    expect(computed).toBe(570)
  })

  it('survives slow x64 QEMU docker cp exceeding 180s and worst-case additive durations while preserving portable cp, required imports, and cleanup', async () => {
    // 1. Reproduces the exact observed x64 QEMU timing (1s + 22s + 158s + 12s = 193s > old sleep 180).
    const x64Slow = createFakeDockerHarness({
      stepDurationsSec: { mkdir: 1, cpBin: 22, cpNodeModules: 158, execImport: 12 },
    })
    const result = await verifyStagedReleaseImports({
      dockerContext: 'octopus-workspace-9nqcsw5l',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-x64test',
      runCommand: x64Slow.runCommand,
    })
    expect(result.ok).toBe(true)
    expect(result.checked.map(item => item.spec)).toEqual([...IMPORT_CHECK_REQUIRED_SPECIFIERS])
    expect(x64Slow.getContainer()?.removed).toBe(true)

    // Verify exact unchanged deadlines, remote context, platform, network isolation, and zero host bind mounts.
    const runCall = x64Slow.calls[0]!
    expect(runCall.args).toEqual([
      '--context', 'octopus-workspace-9nqcsw5l',
      'run', '-d', '--name', 'octopus-import-check-x64test',
      '--platform', 'linux/amd64',
      '--network', 'none',
      'dsh-im-linux-qualification-pinned:latest',
      'sleep', '570',
    ])
    expect(runCall.args).not.toContain('-v')
    expect(runCall.args).not.toContain('--mount')
    expect(runCall.timeout).toBe(60_000)
    expect(x64Slow.calls[1]!.timeout).toBe(30_000)
    expect(x64Slow.calls[2]!.args).toContain('/tmp/stage/release/bin')
    expect(x64Slow.calls[2]!.timeout).toBe(120_000)
    expect(x64Slow.calls[3]!.args).toContain('/tmp/stage/release/node_modules')
    expect(x64Slow.calls[3]!.timeout).toBe(180_000)
    expect(x64Slow.calls[4]!.timeout).toBe(120_000)
    expect(x64Slow.calls[5]!.args).toEqual([
      '--context', 'octopus-workspace-9nqcsw5l',
      'rm', '-f', x64Slow.getContainer()!.id,
    ])
    expect(x64Slow.calls[5]!.timeout).toBe(30_000)

    // 2. Worst-case near-timeout additive run (29s + 119s + 179s + 119s = 446s) also completes cleanly.
    const worstCase = createFakeDockerHarness({
      stepDurationsSec: { mkdir: 29, cpBin: 119, cpNodeModules: 179, execImport: 119 },
    })
    const worstRes = await verifyStagedReleaseImports({
      dockerContext: 'desktop-linux',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'arm64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-arm64',
      runCommand: worstCase.runCommand,
    })
    expect(worstRes.ok).toBe(true)
    expect(worstCase.calls[0]!.args).toContain('linux/arm64')
    expect(worstCase.getContainer()?.removed).toBe(true)
  })

  it('reproduces No such exec instance when lifetime is shorter than elapsed copy+exec and always cleans up on every failure mode', async () => {
    // 1. Short lifetime reproduces the exact daemon error and cleans up the container.
    const shortHarness = createFakeDockerHarness({
      stepDurationsSec: { mkdir: 1, cpBin: 22, cpNodeModules: 158, execImport: 12 },
    })
    await expect(verifyStagedReleaseImports({
      dockerContext: 'octopus-workspace-9nqcsw5l',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-short',
      timeouts: {
        ...IMPORT_CHECK_TIMEOUTS_MS,
        mkdir: 10_000,
        cpBin: 50_000,
        cpNodeModules: 60_000,
        execImport: 50_000,
        lifetimeBuffer: 10_000, // 180s total -> expires before 193s
      },
      runCommand: shortHarness.runCommand,
    })).rejects.toMatchObject({
      code: 'RELEASE_IMPORT_CHECK_FAILED',
      message: /No such exec instance/,
    })
    expect(shortHarness.getContainer()?.removed).toBe(true)

    // 2. Timeout during `docker run -d` still removes the named container on the daemon.
    const startFail = createFakeDockerHarness({ failOn: 'start' })
    await expect(verifyStagedReleaseImports({
      dockerContext: 'octopus-workspace-9nqcsw5l',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-startfail',
      runCommand: startFail.runCommand,
    })).rejects.toMatchObject({ code: 'RELEASE_IMPORT_CHECK_FAILED' })
    expect(startFail.getContainer()?.removed).toBe(true)
    expect(startFail.calls.at(-1)?.args).toEqual([
      '--context', 'octopus-workspace-9nqcsw5l',
      'rm', '-f', 'octopus-import-check-startfail',
    ])

    // 3. Failure during `docker cp node_modules` cleans up the container.
    const cpFail = createFakeDockerHarness({ failOn: 'cpNodeModules' })
    await expect(verifyStagedReleaseImports({
      dockerContext: 'desktop-linux',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-cpfail',
      runCommand: cpFail.runCommand,
    })).rejects.toMatchObject({ code: 'RELEASE_IMPORT_CHECK_FAILED' })
    expect(cpFail.getContainer()?.removed).toBe(true)

    // 4. Failure during `exec` import check preserves error and cleans up; cleanup error never masks primary error.
    const execFail = createFakeDockerHarness({ failOn: 'execImport' })
    await expect(verifyStagedReleaseImports({
      dockerContext: 'desktop-linux',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-execfail',
      runCommand: execFail.runCommand,
    })).rejects.toMatchObject({
      code: 'RELEASE_IMPORT_CHECK_FAILED',
      message: /dsh-experimental-im-feishu/,
    })
    expect(execFail.getContainer()?.removed).toBe(true)

    const cleanupFail = createFakeDockerHarness({ failOn: 'cleanup' })
    const cleanupFailRes = await verifyStagedReleaseImports({
      dockerContext: 'desktop-linux',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-cleanupfail',
      runCommand: cleanupFail.runCommand,
    })
    expect(cleanupFailRes.ok).toBe(true)

    // 5. Partial/missing specifier list or malformed JSON output is rejected as RELEASE_IMPORT_CHECK_FAILED.
    const missingSpec = createFakeDockerHarness({
      execOutputOverride: JSON.stringify({
        ok: true,
        checked: [{ spec: IMPORT_CHECK_REQUIRED_SPECIFIERS[0], exports: 2 }],
      }),
    })
    await expect(verifyStagedReleaseImports({
      dockerContext: 'desktop-linux',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-partial',
      runCommand: missingSpec.runCommand,
    })).rejects.toMatchObject({
      code: 'RELEASE_IMPORT_CHECK_FAILED',
      message: /missing:/,
    })
    expect(missingSpec.getContainer()?.removed).toBe(true)

    const badJson = createFakeDockerHarness({ execOutputOverride: 'not-json' })
    await expect(verifyStagedReleaseImports({
      dockerContext: 'desktop-linux',
      dockerImage: 'dsh-im-linux-qualification-pinned:latest',
      arch: 'x64',
      releaseDir: '/tmp/stage/release',
      containerName: 'octopus-import-check-badjson',
      runCommand: badJson.runCommand,
    })).rejects.toMatchObject({ code: 'RELEASE_IMPORT_CHECK_FAILED' })
    expect(badJson.getContainer()?.removed).toBe(true)
  })
})
