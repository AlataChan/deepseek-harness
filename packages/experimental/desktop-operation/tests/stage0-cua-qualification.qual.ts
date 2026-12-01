/**
 * Opt-in Stage 0 real out-of-process MCP qualification suite comparing
 * pinned `agent-desktop 1.2.0` and standalone `cua-driver 0.28.0` on darwin-arm64.
 *
 * Requires explicit binary paths via environment variables (no implicit `/tmp` fallback):
 *   DSH_STAGE0_AGENT_DESKTOP_DIR=/abs/path/to/extracted-agent-desktop
 *   DSH_STAGE0_CUA_DRIVER_BIN=/abs/path/to/cua-driver
 *   DSH_STAGE0_CUA_WIN64_DIR=/abs/path/to/extracted-cua-win64 (optional)
 *
 * Run with:
 *   pnpm exec vitest run --config packages/experimental/desktop-operation/vitest.qual.config.ts
 */
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SHARED_DESKTOP_LEASE_HELD } from '../src/lease.ts'
import { runStage0Qualification } from './stage0/stage0-harness.ts'

function requiredAbsoluteEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (value === undefined || value === '' || !isAbsolute(value)) {
    throw new Error(`${name} must be set to an explicit absolute path (no implicit /tmp fallback).`)
  }
  if (!existsSync(value)) {
    throw new Error(`${name} path does not exist: ${value}`)
  }
  return value
}

function optionalAbsoluteEnv(name: string): string | undefined {
  const value = process.env[name]?.trim()
  if (value === undefined || value === '') return undefined
  if (!isAbsolute(value) || !existsSync(value)) {
    throw new Error(`${name} must be an existing absolute path when provided: ${value}`)
  }
  return value
}

describe('Stage 0 real out-of-process MCP qualification (darwin-arm64)', () => {
  it('compares agent-desktop 1.2.0 and standalone cua-driver 0.28.0 end-to-end on benign dedicated fixtures', async () => {
    const agentDesktopDir = requiredAbsoluteEnv('DSH_STAGE0_AGENT_DESKTOP_DIR')
    const cuaDriverBin = requiredAbsoluteEnv('DSH_STAGE0_CUA_DRIVER_BIN')
    const cuaWin64Dir = optionalAbsoluteEnv('DSH_STAGE0_CUA_WIN64_DIR')

    const report = await runStage0Qualification({
      agentDesktopDir,
      cuaDriverBin,
      ...(cuaWin64Dir === undefined ? {} : { cuaWin64Dir }),
      coldStartRuns: 3,
    })

    // 1. Binary signing, thinning, and size budget assertions.
    expect(report.macBinaries.cuaDriver.codesignVerifyOk).toBe(true)
    expect(report.macBinaries.cuaDriver.codesignAuthority).toContain('Cua AI, Inc.')
    expect(report.macBinaries.cuaDriver.arm64Thin?.codesignVerifyBeforeResignOk).toBe(true)
    expect(report.macBinaries.cuaDriver.arm64Thin?.adHocHardenedResignRunsVersionOk).toBe(true)
    expect(report.macBinaries.cuaDriver.arm64Thin?.budgetDecimal15Mb.deliveryMode).toBe('offline-bundled')

    if (report.win64Artifacts !== undefined) {
      expect(report.win64Artifacts.driverExe.machine).toBe('x86_64')
      expect(report.win64Artifacts.driverExe.subsystem).toBe('WINDOWS_CUI')
      expect(report.win64Artifacts.driverExe.hasAuthenticodeTable).toBe(true)
      expect(report.win64Artifacts.driverExe.imports).not.toContain('cua_driver_sdk.dll')
      expect(report.win64Artifacts.driverExe.budgetGzipDecimal15Mb.deliveryMode).toBe('offline-bundled')
      expect(report.win64Artifacts.standaloneExeFindings).toEqual([])
      expect(report.win64Artifacts.compositeArchiveFindings).toEqual(
        expect.arrayContaining([{ entry: 'cua_driver_node_runtime.node', rule: 'mpl-node-runtime' }]),
      )
    }

    // 2. Real out-of-process MCP catalog & cold-start assertions.
    expect(report.mcpComparison.agentDesktop.catalog.toolCount).toBe(67)
    expect(report.mcpComparison.agentDesktop.catalog.hasDesktopBatch).toBe(true)
    expect(report.mcpComparison.agentDesktop.catalog.oversizedToolNames).toEqual([])

    expect(report.mcpComparison.cuaDriver.catalog.toolCount).toBe(56)
    expect(report.mcpComparison.cuaDriver.catalog.hasRunSteps).toBe(false)
    expect(report.mcpComparison.cuaDriver.catalog.oversizedToolNames).toEqual([])
    expect(report.mcpComparison.cuaDriver.catalog.schemaJsonBytes).toBeGreaterThan(
      report.mcpComparison.agentDesktop.catalog.schemaJsonBytes,
    )

    // 3. Side-effect-free permission probe under `--direct`.
    expect(report.mcpComparison.cuaDriver.permissions.ok).toBe(true)
    expect(report.mcpComparison.cuaDriver.permissions.attribution).toBe('host')
    expect(report.mcpComparison.cuaDriver.permissions.directRuntime).toBe(true)
    expect(report.mcpComparison.cuaDriver.permissions.driverChildPids).toEqual([])
    expect(report.mcpComparison.cuaDriver.permissions.promptTrueSideEffectFree).toBe(true)

    // 4. Benign dedicated test windows: background hit rate & no focus steal.
    const cuaFixtures = report.benignFixtures?.cuaDriver ?? []
    const adFixtures = report.benignFixtures?.agentDesktop ?? []
    expect(cuaFixtures).toHaveLength(3)
    expect(adFixtures).toHaveLength(3)

    for (const run of cuaFixtures) {
      expect(run.discovered).toBe(true)
      expect(run.actionsSucceeded).toBe(true)
      expect(run.noFocusSteal).toBe(true)
    }
    expect(cuaFixtures.find(run => run.fixture === 'native-controls')?.batchOrVerifyOk).toBe(true)

    for (const run of adFixtures) {
      expect(run.discovered).toBe(true)
      expect(run.noFocusSteal).toBe(true)
    }
    expect(adFixtures.find(run => run.fixture === 'native-controls')?.actionsSucceeded).toBe(true)
    expect(adFixtures.find(run => run.fixture === 'native-controls')?.batchOrVerifyOk).toBe(true)
    expect(adFixtures.find(run => run.fixture === 'native-editor')?.actionsSucceeded).toBe(true)

    // 5. DSH MCP bridge text-only vs image-capable modality routes.
    const modalities = report.modalityRoutes ?? []
    expect(modalities).toHaveLength(3)
    expect(modalities[0]).toMatchObject({
      model: 'DeepSeek-V4-Pro',
      includeScreenshot: false,
      hasImageBlock: false,
      hasAxText: true,
      hasUnavailableDiagnostic: false,
      leakedBase64Png: false,
    })
    expect(modalities[1]).toMatchObject({
      model: 'DeepSeek-V4-Pro',
      includeScreenshot: true,
      hasImageBlock: false,
      hasAxText: true,
      hasUnavailableDiagnostic: true,
      leakedBase64Png: false,
    })
    expect(modalities[2]).toMatchObject({
      model: 'DeepSeek-V4.1-Flash',
      includeScreenshot: true,
      hasImageBlock: true,
      hasAxText: true,
      hasUnavailableDiagnostic: false,
      leakedBase64Png: false,
    })

    // 6. Cross-backend POSIX flock exclusion and fd-3 retention after supervisor SIGKILL.
    expect(report.crossBackendLease.cuaBlockedByAgentDesktopExitCode).toBe(2)
    expect(report.crossBackendLease.cuaBlockedStderr).toContain(SHARED_DESKTOP_LEASE_HELD)
    expect(report.crossBackendLease.agentDesktopBlockedByCuaExitCode).toBe(2)
    expect(report.crossBackendLease.cuaRetainsFd3AfterSupervisorSigkill).toBe(true)
    expect(report.crossBackendLease.releasedAfterCuaSigkill).toBe(true)
  })
})
