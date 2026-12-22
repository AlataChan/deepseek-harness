/**
 * App-data paths for the shared desktop state directory, POSIX lock file, and Windows named pipe.
 * This module does not read or write `HOME`.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/state-directory
 */

import { createHash } from 'node:crypto'
import { isAbsolute, join, win32 } from 'node:path'
import { assertNeverBackend, type DesktopOperationBackend } from './platform.ts'

/**
 * Resolve the absolute app-data directory.
 * An empty config uses `OCTOPUS_APP_DATA` when that value is absolute.
 * A missing environment value stays unset so the host can publish unavailable.
 * A relative config value or a relative environment value is misconfiguration.
 * @param configured - plugin `appDataDirectory`.
 * @param env - environment to read `OCTOPUS_APP_DATA` from.
 * @returns the absolute directory, or undefined when both values are empty.
 * @throws {Error} when a provided path is not absolute.
 */
export function resolveAppDataDirectory(configured: string, env: NodeJS.ProcessEnv): string | undefined {
  const configuredValue = configured.trim()
  if (configuredValue !== '') {
    if (!isAbsolute(configuredValue) && !win32.isAbsolute(configuredValue)) {
      throw new Error('desktop-operation: appDataDirectory must be absolute')
    }
    return configuredValue
  }
  const fromEnv = env.OCTOPUS_APP_DATA?.trim() ?? ''
  if (fromEnv === '') return undefined
  if (!isAbsolute(fromEnv) && !win32.isAbsolute(fromEnv)) {
    throw new Error('desktop-operation: OCTOPUS_APP_DATA must be absolute')
  }
  return fromEnv
}

/**
 * State directory passed to the native child (`AGENT_DESKTOP_HOME` or `CUA_DRIVER_RS_HOME`).
 * @param appDataDirectory - absolute app-data directory.
 * @param backend - selected backend; defaults to `'agent-desktop'`.
 * @returns `<appDataDirectory>/agent-desktop` or `<appDataDirectory>/cua-driver`.
 */
export function stateDirectory(
  appDataDirectory: string,
  backend: DesktopOperationBackend = 'agent-desktop',
): string {
  switch (backend) {
    case 'agent-desktop':
      return join(appDataDirectory, 'agent-desktop')
    case 'cua-driver':
      return join(appDataDirectory, 'cua-driver')
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNeverBackend(backend)
  }
}

/**
 * Stable lock path for the shared desktop lease across all desktop backends.
 * @param appDataDirectory - absolute canonical app-data directory.
 * @returns `<appDataDirectory>/agent-desktop.lock`.
 */
export function lockFilePath(appDataDirectory: string): string {
  return join(appDataDirectory, 'agent-desktop.lock')
}

/**
 * Resolve the canonical app-data directory strictly from `OCTOPUS_APP_DATA` for Octopus Desktop
 * Assistance. Never substitutes a plugin `appDataDirectory` override as the canonical root.
 * @param env - process environment carrying `OCTOPUS_APP_DATA`.
 * @returns canonical absolute app-data directory, or undefined when `OCTOPUS_APP_DATA` is unset.
 * @throws {Error} when `OCTOPUS_APP_DATA` is non-empty and relative.
 */
export function resolveCanonicalAssistAppDataDirectory(env: NodeJS.ProcessEnv): string | undefined {
  const envRaw = env.OCTOPUS_APP_DATA?.trim() ?? ''
  if (envRaw === '') return undefined
  if (!isAbsolute(envRaw) && !win32.isAbsolute(envRaw)) {
    throw new Error('desktop-operation: OCTOPUS_APP_DATA must be absolute')
  }
  return envRaw
}

/**
 * Resolve the canonical shared desktop lock path (`<OCTOPUS_APP_DATA>/agent-desktop.lock`)
 * and any applicable legacy override lock path (`<appDataDirectory>/agent-desktop.lock`)
 * when `appDataDirectory` overrides `OCTOPUS_APP_DATA` to a different directory.
 * `appDataDirectory` keeps per-backend state directories configurable while all three
 * backends (`agent-desktop`, `cua-driver`, `desktop-assist`) coordinate on the canonical lock.
 * @param configuredAppData - plugin `appDataDirectory` override, if any.
 * @param env - process environment carrying `OCTOPUS_APP_DATA`.
 * @returns canonical lock path plus distinct legacy override lock paths, or undefined when unset.
 */
export function resolveCanonicalAndLegacyLockPaths(
  configuredAppData: string,
  env: NodeJS.ProcessEnv,
): { readonly canonicalLockPath: string; readonly legacyOverrideLockPaths: readonly string[] } | undefined {
  const effectiveAppData = resolveAppDataDirectory(configuredAppData, env)
  if (effectiveAppData === undefined) return undefined
  const envRaw = env.OCTOPUS_APP_DATA?.trim() ?? ''
  if (envRaw !== '') {
    if (!isAbsolute(envRaw) && !win32.isAbsolute(envRaw)) {
      throw new Error('desktop-operation: OCTOPUS_APP_DATA must be absolute')
    }
    const canonicalLockPath = lockFilePath(envRaw)
    const overrideLockPath = lockFilePath(effectiveAppData)
    return {
      canonicalLockPath,
      legacyOverrideLockPaths: overrideLockPath === canonicalLockPath ? [] : [overrideLockPath],
    }
  }
  return {
    canonicalLockPath: lockFilePath(effectiveAppData),
    legacyOverrideLockPaths: [],
  }
}

/**
 * Exclusive Windows named-pipe endpoint derived deterministically from `appDataDirectory`.
 * Normalizes separators and ASCII case so case-insensitive Windows paths share one pipe name.
 * @param appDataDirectory - absolute app-data directory.
 * @returns `\\.\pipe\octopus-desktop-operation-<sha256>`.
 */
export function windowsDesktopLeasePipePath(appDataDirectory: string): string {
  const normalized = win32.normalize(appDataDirectory.trim()).replace(/[\\/]+$/u, '').toLowerCase()
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex')
  return `\\\\.\\pipe\\octopus-desktop-operation-${digest}`
}
