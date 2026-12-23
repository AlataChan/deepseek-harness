/**
 * Register the desktop-operation preset across `agent-desktop` and `cua-driver` backends.
 * The shared preset tree does not start the MCP server. Each matching Agent starts its own.
 * This plugin does not insert an MCP client at the profile root.
 * @module @deepseek-ai/dsh-experimental-desktop-operation
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { resolveBackend, type BackendSpec } from './assets.ts'
import {
  ASSIST_READINESS_DIAGNOSTIC_PROFILE,
  DEFAULT_ASSIST_POLICY_CONFIG,
  loadSealedDiagnosticProfile,
  type DesktopAssistPolicyConfig,
} from './assist-config.ts'
import {
  createDarwinAxCarrierLivenessChannel,
  DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  verifyDarwinCarrierAncestry,
} from './assist-host.ts'
import { DesktopAssistRemote } from './assist-remote.ts'
import { mountReadinessQualificationHook } from './assist-qualification-runtime.ts'
import { acquireDesktopLeaseSet, DesktopLeaseBusyError } from './lease.ts'
import { assertNeverBackend, type DesktopOperationBackend } from './platform.ts'
import {
  compositionPath,
  composePresetPlugins,
  desktopMcpLaunch,
  DESKTOP_OPERATION_PRESET_ID,
  type DesktopMcpLaunch,
  installDesktopOperationPreset,
  readComposition,
  readPresetMetadata,
  refreshInstalledPresetSkills,
  supervisorProgram,
} from './preset.ts'
import {
  classifyCuaPermissionResult,
  desktopOperationDescription,
  statusProbe,
  type PermissionProbeOutcome,
} from './refusal.ts'
import { buildSupervisorChildEnv, openStopChannel, type StopChannel } from './supervisor.ts'

/** Loader-facing plugin name. */
export const name = 'desktop-operation'

/** Roster registration needs the preset registry. */
export const inject = ['agentPresets']

/** Validated plugin configuration. */
export interface Config {
  /** Supervised out-of-process MCP backend (`'agent-desktop'` by default so macOS migration stays reversible). */
  backend?: DesktopOperationBackend
  /** Absolute app-data directory. Empty uses `OCTOPUS_APP_DATA` when that value is absolute. */
  appDataDirectory: string
  /** Absolute native asset directory. Empty uses `../native` beside this plugin. */
  assetDirectory: string
  /** How long to wait for the startup permission probe before publishing the unavailable sentence. */
  statusTimeoutMs: number
  /** Optional Octopus Desktop Assistance P0 policy (both modes remain default-off unless explicitly configured). */
  assist?: Partial<DesktopAssistPolicyConfig>
}

/** Largest delay `setTimeout` accepts without overflowing a 32-bit signed integer. */
const MAX_STATUS_TIMEOUT_MS = 2_147_483_647

const lastKnownPermissions = new Map<string, 'ready' | 'denied'>()

/**
 * Clear cached startup permission probe states (used by isolated test suites).
 */
export function clearPermissionProbeCache(): void {
  lastKnownPermissions.clear()
}

/**
 * Reject a timeout `setTimeout` would clamp, overflow, or fire immediately.
 * @param timeoutMs - candidate `statusTimeoutMs`.
 * @throws {Error} when the value is not an integer from 1 through {@link MAX_STATUS_TIMEOUT_MS}.
 */
export function assertStatusTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_STATUS_TIMEOUT_MS) {
    throw new Error(`desktop-operation: statusTimeoutMs must be an integer from 1 to ${MAX_STATUS_TIMEOUT_MS}`)
  }
}

/** Plugin configuration. Empty strings select the runtime defaults; `backend` defaults to `'agent-desktop'`. */
export const Config: z<Config> = z.object({
  backend: z.union([z.const('agent-desktop'), z.const('cua-driver')]).default('agent-desktop'),
  appDataDirectory: z.string().default(''),
  assetDirectory: z.string().default(''),
  statusTimeoutMs: z.number().step(1).min(1).max(MAX_STATUS_TIMEOUT_MS).default(5000),
  assist: z.any().default({}),
})

/**
 * Install/refresh the preset and register it on the roster.
 * A supported host runs one non-prompting startup permission probe. An unsupported host spawns nothing.
 * @param ctx - host context holding the preset roster.
 * @param config - backend selection, app-data directory, asset directory, and probe timeout.
 * @returns when the roster entry is registered.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const backend: DesktopOperationBackend = config.backend ?? 'agent-desktop'
  assertStatusTimeoutMs(config.statusTimeoutMs)
  const spec = resolveBackend({
    backend,
    assetDirectory: config.assetDirectory,
    appDataDirectory: config.appDataDirectory,
    platform: process.platform,
    arch: process.arch,
    moduleUrl: import.meta.url,
    env: process.env,
  })
  const target = dshHomePath('.agent-presets', DESKTOP_OPERATION_PRESET_ID)
  await installDesktopOperationPreset(import.meta.url, target)
  await refreshInstalledPresetSkills(target, spec.agentDesktopPin)
  const metadata = await readPresetMetadata(`${target}/preset.yml`)
  const rows = readComposition(await readFile(compositionPath(target), 'utf8'))
  const cacheKey = `${spec.backend}:${spec.lockPath}`
  const lastKnownProbe = lastKnownPermissions.get(cacheKey)
  const probe = await probeBackendPermissions(spec, config.statusTimeoutMs)
  if (probe === 'ready' || probe === 'denied') {
    lastKnownPermissions.set(cacheKey, probe)
  }
  const fallback = metadata.description ?? ''
  const description = desktopOperationDescription({
    platform: spec.platform,
    arch: spec.arch,
    backend: spec.backend,
    fallback,
    probe,
    ...(lastKnownProbe === undefined ? {} : { lastKnownProbe }),
  })
  const launchInput = {
    platform: spec.platform,
    arch: spec.arch,
    backend: spec.backend,
    home: spec.stateHome,
    lockPath: spec.lockPath,
    legacyLockPaths: spec.legacyOverrideLockPaths,
    binary: spec.binary,
    helper: spec.helper,
    win32Launcher: spec.win32Launcher,
    mcpArgs: spec.mcpArgs,
    childEnv: spec.childEnv,
    supervisor: supervisorProgram(import.meta.url),
    node: process.execPath,
  }
  const plugins = composePresetPlugins(rows, {
    backendSkillDirectory: spec.skillDirectory,
    userSkillDirectory: join(target, 'skills'),
  })
  bindDesktopAgents(ctx, desktopMcpLaunch(launchInput, rows))
  const unregister = await ctx.agentPresets.register({
    id: DESKTOP_OPERATION_PRESET_ID,
    name: metadata.name ?? '桌面操作',
    ...description === '' ? {} : { description },
    order: metadata.order ?? 40,
    listed: true,
    plugins,
  })
  ctx.effect(() => unregister, 'desktop-operation.definition')

  const sharedHostOps = {
    execPath: () => process.execPath,
    env: () => process.env,
    dshHome: () => dshHomePath(),
    platform: () => process.platform,
    arch: () => process.arch,
    teardownOps: DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
    verifyCarrierAncestry: verifyDarwinCarrierAncestry,
    resolveAxCarrierLiveness: createDarwinAxCarrierLivenessChannel,
  }
  const sealedPaths = deriveSealedAppBundlePaths(process.execPath)
  const isReadinessDiagnosticBuild = loadSealedDiagnosticProfile(sealedPaths?.manifestPath) === ASSIST_READINESS_DIAGNOSTIC_PROFILE

  /* Public ctx.desktopAssist stays strictly default-off on readiness diagnostic builds too so ordinary
     14-case checks pass on both artifacts and ordinary launchTask never widens to readiness authority. */
  const assistService = new DesktopAssistService(
    config.assist ?? {},
    spec.legacyOverrideLockPaths,
    isReadinessDiagnosticBuild
      ? { ...sharedHostOps, sealedPolicy: DEFAULT_ASSIST_POLICY_CONFIG }
      : sharedHostOps,
  )
  ctx.provide('desktopAssist', assistService)
  assistService.mountOnContext(ctx)
  ctx.plugin(DesktopAssistRemote, { service: assistService })

  /* Complete no-op on ordinary production builds; on readiness diagnostic builds, isolate readiness
     authority in a private fixture-pinned service exposed ONLY via /assist-p0-qualify. */
  if (isReadinessDiagnosticBuild) {
    const privateReadinessService = new DesktopAssistService(
      {},
      spec.legacyOverrideLockPaths,
      sharedHostOps,
    )
    mountReadinessQualificationHook(ctx, privateReadinessService, {
      execPath: process.execPath,
      dshHome: () => dshHomePath(),
    })
  }
}

export {
  createDarwinAxCarrierLivenessChannel,
  DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
  DesktopAssistService,
  inferQuickAppTargetFromTask,
  parseCodesignDisplayIdentity,
  verifyDarwinCarrierAncestry,
} from './assist-host.ts'
export { DesktopAssistRemote, type DesktopAssistRemoteConfig } from './assist-remote.ts'
export { DESKTOP_ASSIST_TOOL_WIRE_NAMES } from './assist-remote-types.ts'
export type {
  DesktopAssistActiveRunView,
  DesktopAssistApprovedRouteView,
  DesktopAssistCompletedRunView,
  DesktopAssistPermissionState,
  DesktopAssistPrepareQuickAppResult,
  DesktopAssistPrivacyPane,
  DesktopAssistQuickAppTarget,
  DesktopAssistResponsibleBuildInfo,
  DesktopAssistRunningAppCandidate,
  DesktopAssistSetupSnapshot,
  DesktopAssistSimpleActionResult,
  DesktopAssistStartTaskInput,
  DesktopAssistStartTaskResult,
  DesktopAssistToolPresentationMeta,
  DesktopAssistWindowBounds,
  DesktopAssistWindowCandidate,
} from './assist-remote-types.ts'
export {
  createPinnedReadinessHostService,
  createQualificationSessionAccumulator,
  createReadinessDiagnosticSealedPolicy,
  decodeQualificationControlHostEvent,
  decodeQualificationTelemetryHostEvent,
  DesktopAssistQualificationController,
  evaluateQualificationEvidence,
  isSealedReadinessDiagnosticPolicy,
  MAX_QUALIFICATION_DELAYED_AX_MS,
  MIN_DELAYED_SETTER_TRIALS,
  parseCanonicalUint64Decimal,
  parseFixtureEventLog,
  parseQualificationScenarioId,
  parseWorkerSessionJsonl,
  QUALIFICATION_FIXTURE_APP_NAME,
  QUALIFICATION_FIXTURE_BUNDLE_ID,
  QUALIFICATION_FIXTURE_CONTROLS,
  QUALIFICATION_FIXTURE_DOCUMENTS,
  QUALIFICATION_FIXTURE_VERSION,
  QUALIFICATION_SCENARIO_IDS,
  QUALIFICATION_SCENARIO_SPECS,
  REQUIRED_INITIAL_FIXTURE_DOCUMENTS,
  REQUIRED_TCC_PERMUTATIONS,
  verifyDisposableFixtureProcess,
} from './assist-qualification.ts'
export {
  ASSIST_QUALIFY_COMMAND_DEFINITION_ID,
  createDarwinQualificationRuntimeOps,
  createDefaultQualificationOsEdge,
  createReadinessQualificationController,
  inspectSealedBuildIdentity,
  mountReadinessQualificationHook,
  parseDisposableFixtureStateJson,
  parseQualificationDisplayTopologyJson,
  SEALED_FIXTURE_APP_REL_PATH,
  SEALED_FIXTURE_EXE_REL_PATH,
  SEALED_FIXTURE_PLIST_REL_PATH,
  verifySealedFixtureApp,
} from './assist-qualification-runtime.ts'
export type {
  DecodedQualificationControlHostEvent,
  DecodedQualificationTelemetryHostEvent,
  DelayedSetterMatrixObservation,
  DelayedSetterTrialRecord,
  DisposableFixtureProcessProbe,
  DisposableFixtureStateSnapshot,
  DualDisplayIsolationObservation,
  FixtureEventRecord,
  NativeBarTransitionObservation,
  OwnedDisposableFixtureHandle,
  OwnedDisposableFixtureReapResult,
  ParsedFixtureEventLog,
  ParsedWorkerSessionLog,
  QualificationAggregateSummary,
  QualificationBuildIdentity,
  QualificationControlAction,
  QualificationControllerOptions,
  QualificationDisplayInfo,
  QualificationEvidenceBundle,
  QualificationFocusCheckResult,
  QualificationHostService,
  QualificationMonotonicNs,
  QualificationPermissionProbe,
  QualificationRuntimeOps,
  QualificationRunObservation,
  QualificationScenarioId,
  QualificationScenarioResult,
  QualificationScenarioSpec,
  QualificationSessionAccumulator,
  TauriShellStallObservation,
  TccPermutationId,
  TccPermutationObservation,
  WindowDisplayBinding,
} from './assist-qualification.ts'
export type {
  QualificationOsEdge,
  QualificationOwnedChildProcess,
  QualificationSyncExecResult,
  VerifiedSealedFixtureArtifact,
} from './assist-qualification-runtime.ts'
export type {
  AssistLaunchRefusalCode,
  CarrierShellLivenessChannel,
  DesktopAssistCarrierReadiness,
  DesktopAssistControlAction,
  DesktopAssistHostEvent,
  DesktopAssistHostOps,
  DesktopAssistLaunchOutcome,
  DesktopAssistLaunchRequest,
  DesktopAssistRecoveryActionOutcome,
  DesktopAssistRecoveryActionsRequest,
  DesktopAssistRecoveryActionsResult,
  DesktopAssistRecoveryActionSummary,
  DesktopAssistRecoveryCheckRequest,
  DesktopAssistRecoveryCheckResult,
  DesktopAssistShellLivenessKind,
  DesktopAssistTelemetryEnvelope,
  SealedAssistBundlePaths,
} from './assist-host.ts'

async function probeBackendPermissions(
  spec: BackendSpec,
  timeoutMs: number,
): Promise<PermissionProbeOutcome> {
  if (!spec.supported) return 'ready'
  if (spec.appData === undefined) return 'unavailable'
  switch (spec.backend) {
    case 'agent-desktop':
      return probeDesktopStatus(spec.binary, spec.stateHome, spec.helper, timeoutMs)
    case 'cua-driver':
      return probeCuaPermissions({
        platform: spec.platform,
        binary: spec.binary,
        mcpArgs: spec.mcpArgs,
        home: spec.stateHome,
        lockPath: spec.lockPath,
        legacyLockPaths: spec.legacyOverrideLockPaths,
        win32Launcher: spec.win32Launcher,
        timeoutMs,
      })
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNeverBackend(spec.backend)
  }
}

/**
 * Start one MCP client when an Agent selects this preset.
 * The listener and the clients it starts are effects of `ctx`. Unloading `ctx`
 * disposes every client still recorded for this call, including one whose
 * startup has not finished. Process and lock release finish inside that
 * disposal. A later disposal of an older Agent removes only the client this
 * call recorded for that Agent.
 * @param ctx - host context that receives `agent/created`.
 * @param launch - per-Agent stdio launch, or undefined on an unsupported host.
 * @returns nothing. The registration stays until `ctx` unloads.
 */
export function bindDesktopAgents(ctx: Context, launch: DesktopMcpLaunch | undefined): void {
  ctx.effect(() => {
    const clients = new Map<Agent, { dispose(): void | Promise<void> }>()
    const stop = ctx.on('agent/created', async ({ agent }) => {
      if (launch === undefined) return
      if (ctx.agentPresets.composedPreset(agent.ctx) !== DESKTOP_OPERATION_PRESET_ID) return
      const fiber = agent.ctx.plugin(McpClient, McpClient.Config({
        transport: launch.transport,
        serverName: launch.serverName,
        command: launch.command,
        args: [...launch.args],
        env: { ...launch.env },
        cwd: launch.cwd,
        ...launch.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: launch.toolCallTimeoutMs },
        failOnStartupError: launch.failOnStartupError,
        reconnect: { enabled: false },
      }))
      clients.set(agent, fiber)
      agent.ctx.effect(() => () => {
        if (clients.get(agent) === fiber) clients.delete(agent)
      })
      await fiber
    })
    return async () => {
      stop()
      const pending = [...clients.values()]
      clients.clear()
      await Promise.all(pending.map(client => Promise.resolve(client.dispose())))
    }
  }, 'desktop-operation.agents')
}

/**
 * Run `agent-desktop status` and classify the payload.
 * A missing binary, empty output, corrupt JSON, or timeout is `unavailable`.
 * @param binary - pinned executable.
 * @param home - absolute `AGENT_DESKTOP_HOME`.
 * @param helper - pinned helper.
 * @param timeoutMs - validated `statusTimeoutMs`.
 * @returns the probe the roster description uses.
 */
export async function probeDesktopStatus(binary: string, home: string, helper: string, timeoutMs: number): Promise<'ready' | 'denied' | 'unavailable'> {
  assertStatusTimeoutMs(timeoutMs)
  return statusProbe(await readStatus(binary, home, helper, timeoutMs))
}

/** Options for {@link probeCuaPermissions}. */
export interface CuaPermissionProbeOptions {
  /** Host platform (`process.platform` or test platform). */
  readonly platform: NodeJS.Platform
  /** Pinned `cua-driver` executable path. */
  readonly binary: string
  /** MCP launch arguments (`['mcp', '--direct']` on macOS, `['mcp']` on Windows). */
  readonly mcpArgs: readonly string[]
  /** Absolute `CUA_DRIVER_RS_HOME` directory. */
  readonly home: string
  /** Shared desktop lock path (`<appData>/agent-desktop.lock`). */
  readonly lockPath: string
  /** Distinct legacy override lock paths held alongside `lockPath`. */
  readonly legacyLockPaths?: readonly string[]
  /** Windows native Job-containment launcher path (`win32` only). */
  readonly win32Launcher?: string
  /** Validated probe timeout in milliseconds. */
  readonly timeoutMs: number
  /** Optional Windows lease pipe override for cross-platform tests. */
  readonly windowsEndpointOverride?: string
  /** Optional Windows stop pipe override for cross-platform tests. */
  readonly windowsStopEndpointOverride?: string
}

/**
 * Probe Cua Driver permissions over one leased, non-prompting (`prompt: false`) MCP session.
 * Acquires the shared nonblocking desktop lease before spawning any process and holds it until
 * the child process has exited. When an active Agent already holds the lease, returns `'busy'`
 * immediately without spawning a child process.
 * @param options - binary, MCP arguments, state home, shared lock path, and timeout.
 * @returns `'ready'`, `'denied'`, `'unavailable'`, or `'busy'`.
 */
export async function probeCuaPermissions(options: CuaPermissionProbeOptions): Promise<PermissionProbeOutcome> {
  assertStatusTimeoutMs(options.timeoutMs)
  let lease
  try {
    lease = await acquireDesktopLeaseSet(options.lockPath, options.legacyLockPaths ?? [], {
      platform: options.platform,
      ...(options.windowsEndpointOverride === undefined ? {} : { windowsEndpointOverride: options.windowsEndpointOverride }),
    })
  } catch (error: unknown) {
    if (error instanceof DesktopLeaseBusyError) return 'busy'
    return 'unavailable'
  }

  let stopChannel: StopChannel | undefined
  try {
    const childEnv = buildSupervisorChildEnv(process.env, 'cua-driver', options.home, '')
    let child: ChildProcess
    if (options.platform === 'win32') {
      const launcher = options.win32Launcher?.trim() ?? ''
      if (launcher === '' || !await stat(launcher).then(info => info.isFile(), () => false)) {
        return 'unavailable'
      }
      await mkdir(options.home, { recursive: true, mode: 0o700 })
      await mkdir(join(options.home, 'telemetry'), { recursive: true, mode: 0o700 })
      const stopEndpoint = options.windowsStopEndpointOverride ?? `\\\\.\\pipe\\octopus-do-probe-stop-${randomUUID()}`
      stopChannel = await openStopChannel(stopEndpoint)
      child = spawn(
        launcher,
        [
          '--parent-pid',
          String(process.pid),
          '--lock-file',
          options.lockPath,
          '--stop-pipe',
          stopChannel.endpoint,
          '--',
          options.binary,
          ...options.mcpArgs,
        ],
        {
          stdio: ['pipe', 'pipe', 'ignore'],
          env: childEnv,
          windowsHide: true,
        },
      )
    } else {
      await mkdir(options.home, { recursive: true, mode: 0o700 })
      await mkdir(join(options.home, 'telemetry'), { recursive: true, mode: 0o700 })
      child = spawn(options.binary, [...options.mcpArgs], {
        stdio: ['pipe', 'pipe', 'ignore', ...lease.fds],
        env: childEnv,
      })
    }

    return await runMcpPermissionSession(child, options.platform, stopChannel, options.timeoutMs)
  } catch (_probeError: unknown) {
    return 'unavailable'
  } finally {
    if (stopChannel !== undefined) {
      await stopChannel.signalAndClose()
    }
    await lease.release()
  }
}

async function runMcpPermissionSession(
  child: ChildProcess,
  platform: NodeJS.Platform,
  stopChannel: StopChannel | undefined,
  timeoutMs: number,
): Promise<'ready' | 'denied' | 'unavailable'> {
  const { stdin, stdout } = child
  /* v8 ignore next -- child is always spawned with piped stdin and stdout */
  if (stdin === null || stdout === null) return 'unavailable'
  let childExited = false
  /* v8 ignore next -- asynchronous EPIPE guard when child closes stdin mid-write */
  stdin.on('error', () => {})
  const exitedPromise = new Promise<void>((resolve) => {
    child.once('error', () => {
      childExited = true
      resolve()
    })
    child.once('exit', () => {
      childExited = true
      resolve()
    })
  })

  const terminateAndWait = async (): Promise<void> => {
    stdin.end()
    stopChannel?.signal()
    if (!childExited) {
      const killTimer = setTimeout(() => {
        if (platform === 'win32') child.kill()
        else child.kill('SIGKILL')
      }, 150)
      try {
        await exitedPromise
      } finally {
        clearTimeout(killTimer)
      }
    }
  }

  let outcome: 'ready' | 'denied' | 'unavailable' = 'unavailable'
  let timer!: ReturnType<typeof setTimeout>
  try {
    outcome = await new Promise<'ready' | 'denied' | 'unavailable'>((resolve) => {
      let settled = false
      const finish = (value: 'ready' | 'denied' | 'unavailable'): void => {
        if (settled) return
        settled = true
        resolve(value)
      }

      timer = setTimeout(() => {
        finish('unavailable')
      }, timeoutMs)

      const rl = createInterface({ input: stdout })
      let initialized = false

      const sendJsonRpc = (message: Record<string, unknown>): void => {
        stdin.write(`${JSON.stringify(message)}\n`)
      }

      rl.on('line', (line) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch (_parseErr: unknown) {
          return
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        const record = parsed as Record<string, unknown>
        if (record.id === 1 && !initialized) {
          if (record.error !== undefined) {
            rl.close()
            finish('unavailable')
            return
          }
          initialized = true
          sendJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
          sendJsonRpc({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'check_permissions',
              arguments: platform === 'win32' ? {} : { prompt: false },
            },
          })
          return
        }
        if (record.id === 2) {
          rl.close()
          if (record.error !== undefined) {
            finish('unavailable')
            return
          }
          finish(classifyCuaPermissionResult(record.result))
        }
      })

      child.once('error', () => {
        rl.close()
        finish('unavailable')
      })
      child.once('exit', () => {
        rl.close()
        finish('unavailable')
      })

      sendJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'octopus-desktop-operation-probe', version: '1.0.0' },
        },
      })
    })
  } finally {
    clearTimeout(timer)
    await terminateAndWait()
  }

  return outcome
}

/**
 * Run `agent-desktop status` and return stdout after the process has exited.
 * A timeout kills the child and waits for that exit before returning.
 * Spawn failure has no child to wait for.
 * @param binary - pinned executable.
 * @param home - absolute `AGENT_DESKTOP_HOME`.
 * @param helper - pinned helper.
 * @param timeoutMs - validated `statusTimeoutMs`.
 * @returns stdout, or undefined when status is missing, empty, or timed out.
 */
function readStatus(binary: string, home: string, helper: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(binary, ['status'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: buildSupervisorChildEnv(process.env, 'agent-desktop', home, helper),
    })
    const chunks: Buffer[] = []
    let settled = false
    let timedOut = false
    const onData = (chunk: Buffer): void => { chunks.push(chunk) }
    child.stdout.on('data', onData)
    const finish = (stdout: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('error', onError)
      child.off('exit', onExit)
      resolve(stdout)
    }
    const onError = (): void => { finish(undefined) }
    const onExit = (): void => {
      if (timedOut) { finish(undefined); return }
      const stdout = Buffer.concat(chunks).toString('utf8')
      finish(stdout.trim() === '' ? undefined : stdout)
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
      if (child.exitCode !== null || child.signalCode !== null) onExit()
    }, timeoutMs)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}
