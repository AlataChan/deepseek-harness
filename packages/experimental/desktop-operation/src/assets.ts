/**
 * Paths and resolved specifications of pinned native assets for each desktop-operation backend.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assets
 */

import { existsSync } from 'node:fs'
import { isAbsolute, join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNeverBackend, isDesktopOperationPlatform, type DesktopOperationBackend } from './platform.ts'
import { resolveAppDataDirectory, resolveCanonicalAndLegacyLockPaths, stateDirectory } from './state-directory.ts'

/** Absolute paths of one staged agent-desktop asset set. */
export interface NativeAssets {
  /** Pinned `agent-desktop` executable. */
  readonly binary: string
  /** Sibling macOS helper. */
  readonly helper: string
  /** Apache-2.0 license copied beside the binaries. */
  readonly license: string
  /** Digest record for the unsigned binaries and the text assets. */
  readonly pin: string
  /** Pinned skill markdown. */
  readonly skill: string
}

/** Fully resolved per-backend runtime, asset, skill, and environment specification. */
export interface BackendSpec {
  /** Selected backend identifier. */
  readonly backend: DesktopOperationBackend
  /** Host platform. */
  readonly platform: NodeJS.Platform
  /** Host architecture. */
  readonly arch: string
  /** Whether `platform` + `arch` is qualified for `backend`. */
  readonly supported: boolean
  /** MCP server namespace (`mcp__<serverName>__<tool>`). */
  readonly serverName: DesktopOperationBackend
  /** Resolved absolute app-data directory, when configured. */
  readonly appData: string | undefined
  /** Backend-specific state directory (`<appData>/agent-desktop` or `<appData>/cua-driver`), or empty when unset. */
  readonly stateHome: string
  /** Canonical shared desktop lock path (`<OCTOPUS_APP_DATA>/agent-desktop.lock`), or empty when unset. */
  readonly lockPath: string
  /** Distinct legacy override lock paths held alongside `lockPath` when `appDataDirectory` overrides `OCTOPUS_APP_DATA`. */
  readonly legacyOverrideLockPaths: readonly string[]
  /** Resolved native asset root directory. */
  readonly assetRoot: string
  /** Pinned backend executable path. */
  readonly binary: string
  /** Sibling helper path (`agent-desktop` only; empty for `cua-driver`). */
  readonly helper: string
  /** Windows native Job-containment supervisor launcher path (`win32` only; empty on POSIX). */
  readonly win32Launcher: string
  /** Backend license file path. */
  readonly license: string
  /** Backend digest pin file path (`PIN.json` or `CUA_PIN.json`). */
  readonly pin: string
  /** Package-bundled `agent-desktop` `PIN.json` path used to verify unmodified legacy skill copies. */
  readonly agentDesktopPin: string
  /** Directory containing the selected backend's `SKILL.md` for `customSkillDirs`. */
  readonly skillDirectory: string
  /** Absolute `SKILL.md` path inside {@link skillDirectory}. */
  readonly skill: string
  /** Child CLI arguments passed after `--` when launching MCP mode. */
  readonly mcpArgs: readonly string[]
  /** Backend-owned child environment variables (never crosses `AGENT_DESKTOP_*` into `cua-driver`). */
  readonly childEnv: Readonly<Record<string, string>>
}

/** Inputs passed to {@link resolveBackend}. */
export interface ResolveBackendInput {
  /** Selected backend (`'agent-desktop'` or `'cua-driver'`). */
  readonly backend: DesktopOperationBackend
  /** Configured `assetDirectory` override (empty uses `../native` beside `moduleUrl`). */
  readonly assetDirectory: string
  /** Configured `appDataDirectory` override (empty reads `OCTOPUS_APP_DATA` from `env`). */
  readonly appDataDirectory: string
  /** Target platform (`process.platform`). */
  readonly platform: NodeJS.Platform
  /** Target architecture (`process.arch`). */
  readonly arch: string
  /** `import.meta.url` of the calling host module. */
  readonly moduleUrl: string
  /** Process environment map used to resolve `OCTOPUS_APP_DATA`. */
  readonly env: NodeJS.ProcessEnv
}

function resolveAssetRoot(assetDirectory: string, moduleUrl: string): {
  readonly root: string
  readonly bundledRoot: string
} {
  const bundledRoot = fileURLToPath(new URL('../native/', moduleUrl))
  const override = assetDirectory.trim()
  const root = override === '' ? bundledRoot : override
  if (!isAbsolute(root) && !win32.isAbsolute(root)) {
    throw new Error('desktop-operation: assetDirectory must be absolute')
  }
  return { root, bundledRoot }
}

/**
 * Resolve native assets from an absolute override or from `../native` beside this module.
 * @param assetDirectory - plugin `assetDirectory`; empty uses the installed plugin tree.
 * @param moduleUrl - `import.meta.url` of the host module.
 * @returns absolute asset paths. Missing files are reported by the supervisor, not here.
 * @throws {Error} when `assetDirectory` is relative.
 */
export function resolveNativeAssets(assetDirectory: string, moduleUrl: string): NativeAssets {
  const { root } = resolveAssetRoot(assetDirectory, moduleUrl)
  return {
    binary: join(root, 'agent-desktop'),
    helper: join(root, 'agent-desktop-macos-helper'),
    license: join(root, 'LICENSE'),
    pin: join(root, 'PIN.json'),
    skill: join(root, 'skills', 'agent-desktop', 'SKILL.md'),
  }
}

/**
 * Explicitly resolve backend-specific binary paths, skill directory, lock path, MCP arguments,
 * and isolated child environment variables before registration or launch.
 * @param input - validated backend choice, directories, platform tuple, module URL, and env.
 * @returns complete backend specification with no cross-backend env leakage.
 * @throws {Error} when `assetDirectory` or `appDataDirectory` / `OCTOPUS_APP_DATA` is relative.
 */
export function resolveBackend(input: ResolveBackendInput): BackendSpec {
  const { root, bundledRoot } = resolveAssetRoot(input.assetDirectory, input.moduleUrl)
  const appData = resolveAppDataDirectory(input.appDataDirectory, input.env)
  const supported = isDesktopOperationPlatform(input.platform, input.arch, input.backend)
  const stateHome = appData === undefined ? '' : stateDirectory(appData, input.backend)
  const locks = resolveCanonicalAndLegacyLockPaths(input.appDataDirectory, input.env)
  const lockPath = locks?.canonicalLockPath ?? ''
  const legacyOverrideLockPaths = locks?.legacyOverrideLockPaths ?? []
  const candidateSkillDir = join(root, 'skills', input.backend)
  const bundledSkillDir = join(bundledRoot, 'skills', input.backend)
  const skillDirectory = existsSync(join(candidateSkillDir, 'SKILL.md')) || !existsSync(join(bundledSkillDir, 'SKILL.md'))
    ? candidateSkillDir
    : bundledSkillDir
  const candidateAdPin = join(root, 'PIN.json')
  const bundledAdPin = join(bundledRoot, 'PIN.json')
  const agentDesktopPin = existsSync(candidateAdPin) ? candidateAdPin : bundledAdPin
  const win32Launcher = input.platform === 'win32'
    ? join(root, 'desktop-operation-win32-launcher.exe')
    : ''

  switch (input.backend) {
    case 'agent-desktop': {
      const helper = join(root, 'agent-desktop-macos-helper')
      return {
        backend: 'agent-desktop',
        platform: input.platform,
        arch: input.arch,
        supported,
        serverName: 'agent-desktop',
        appData,
        stateHome,
        lockPath,
        legacyOverrideLockPaths,
        assetRoot: root,
        binary: join(root, 'agent-desktop'),
        helper,
        win32Launcher,
        license: join(root, 'LICENSE'),
        pin: join(root, 'PIN.json'),
        agentDesktopPin,
        skillDirectory,
        skill: join(skillDirectory, 'SKILL.md'),
        mcpArgs: ['mcp'],
        childEnv: {
          AGENT_DESKTOP_HOME: stateHome,
          AGENT_DESKTOP_MACOS_HELPER_PATH: helper,
        },
      }
    }
    case 'cua-driver': {
      const binaryName = input.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
      const mcpArgs = input.platform === 'darwin' ? ['mcp', '--direct'] : ['mcp']
      return {
        backend: 'cua-driver',
        platform: input.platform,
        arch: input.arch,
        supported,
        serverName: 'cua-driver',
        appData,
        stateHome,
        lockPath,
        legacyOverrideLockPaths,
        assetRoot: root,
        binary: join(root, binaryName),
        helper: '',
        win32Launcher,
        license: join(root, 'CUA_LICENSE'),
        pin: join(root, 'CUA_PIN.json'),
        agentDesktopPin,
        skillDirectory,
        skill: join(skillDirectory, 'SKILL.md'),
        mcpArgs,
        childEnv: {
          CUA_DRIVER_RS_HOME: stateHome,
          CUA_DRIVER_TELEMETRY_HOME: stateHome === '' ? '' : join(stateHome, 'telemetry'),
          CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
          CUA_TELEMETRY_ENABLED: '0',
          CUA_DRIVER_RS_UPDATE_CHECK: '0',
        },
      }
    }
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNeverBackend(input.backend)
  }
}
