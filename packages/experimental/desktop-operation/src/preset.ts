/**
 * Install, refresh, and compose the desktop-operation preset.
 * The shared preset tree does not start the MCP server. Each Agent starts its own.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/preset
 */

import { createHash } from 'node:crypto'
import { access, cp, mkdir, readFile, rmdir, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { entryListProblem } from '@deepseek-ai/dsh-agent-preset-registry'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { load } from 'js-yaml'
import { assertNeverBackend, isDesktopOperationPlatform, type DesktopOperationBackend } from './platform.ts'

/** Preset id registered on the roster. */
export const DESKTOP_OPERATION_PRESET_ID = 'desktop-operation'

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const SKILL_FILESYSTEM = '@deepseek-ai/dsh-skill-filesystem'

/** Values the registrar writes into the single MCP launch on a supported host. */
export interface ComposeInput {
  /** Host platform. */
  readonly platform: NodeJS.Platform
  /** Host architecture. */
  readonly arch: string
  /** Selected backend; defaults to `'agent-desktop'`. */
  readonly backend?: DesktopOperationBackend
  /** Absolute state directory, or empty when app data is missing. */
  readonly home: string
  /** Absolute lock file, or empty when app data is missing. */
  readonly lockPath: string
  /** Distinct legacy override lock files held alongside `lockPath` for mixed-version exclusion. */
  readonly legacyLockPaths?: readonly string[]
  /** Pinned executable. */
  readonly binary: string
  /** Pinned helper (`agent-desktop` only). */
  readonly helper: string
  /** Windows Job-containment supervisor launcher (`win32` only). */
  readonly win32Launcher?: string
  /** Child MCP arguments after `--`; defaults to backend standard (`['mcp']` or `['mcp', '--direct']`). */
  readonly mcpArgs?: readonly string[]
  /** Explicit child environment map; defaults to backend standard without cross-backend leakage. */
  readonly childEnv?: Readonly<Record<string, string>>
  /** Supervisor program the MCP row runs under Node. */
  readonly supervisor: string
  /** Node executable. The CLI and the host both use `process.execPath`. */
  readonly node: string
}

/** Skill-directory injection options for {@link composePresetPlugins}. */
export interface ComposeSkillOptions {
  /** Selected backend's packaged skill directory (`native/skills/<backend>`). */
  readonly backendSkillDirectory?: string
  /** User-editable preset skill directory (`~/.dsh/.agent-presets/desktop-operation/skills`). */
  readonly userSkillDirectory?: string
}

/**
 * Locate the packaged preset directory.
 * @param moduleUrl - `import.meta.url` of the module that sits beside `preset/`.
 * @returns absolute preset directory.
 */
export function packagedPresetDirectory(moduleUrl: string): string {
  return fileURLToPath(new URL('../preset/desktop-operation/', moduleUrl))
}

/**
 * Locate the supervisor program beside the host module.
 * A built plugin uses `supervisor.js`. Source tests use `supervisor.ts`.
 * @param moduleUrl - `import.meta.url` of the host entry.
 * @returns absolute supervisor path.
 */
export function supervisorProgram(moduleUrl: string): string {
  const built = fileURLToPath(new URL('./supervisor.js', moduleUrl))
  if (existsSync(built)) return built
  return fileURLToPath(new URL('./supervisor.ts', moduleUrl))
}

/**
 * Copy the packaged preset when the destination is absent.
 * An existing directory is left in place so user composition edits and custom skills persist.
 * @param moduleUrl - module URL used to find the packaged preset.
 * @param target - destination directory.
 * @returns when the destination exists.
 */
export async function installDesktopOperationPreset(moduleUrl: string, target: string): Promise<void> {
  try {
    await access(target)
  } catch (error: unknown) {
    if (errorCode(error) !== 'ENOENT') throw error
    await mkdir(dirname(target), { recursive: true })
    await cp(packagedPresetDirectory(moduleUrl), target, { recursive: true })
  }
}

/**
 * Remove a legacy copied `skills/agent-desktop/SKILL.md` inside an existing user preset directory
 * only when its SHA-256 matches `skill.sha256` in `PIN.json`. User-edited copies and custom skills stay intact.
 * @param target - installed preset directory (`~/.dsh/.agent-presets/desktop-operation`).
 * @param agentDesktopPinPath - path to `PIN.json` containing the canonical `skill.sha256`.
 * @returns `'removed'` when an unmodified legacy copy was deleted, `'preserved'` when user-edited, or `'absent'` when not present.
 */
export async function refreshInstalledPresetSkills(
  target: string,
  agentDesktopPinPath: string,
): Promise<'removed' | 'preserved' | 'absent'> {
  const legacySkillDir = join(target, 'skills', 'agent-desktop')
  const legacySkillFile = join(legacySkillDir, 'SKILL.md')
  let skillBytes: Buffer
  try {
    skillBytes = await readFile(legacySkillFile)
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') return 'absent'
    throw error
  }
  const expectedSha256 = await readPinnedSkillSha256(agentDesktopPinPath)
  if (expectedSha256 === undefined) return 'preserved'
  const actualSha256 = createHash('sha256').update(skillBytes).digest('hex')
  if (actualSha256 !== expectedSha256) return 'preserved'
  await unlink(legacySkillFile)
  try {
    await rmdir(legacySkillDir)
  } catch (error: unknown) {
    const code = errorCode(error)
    /* v8 ignore next -- unexpected filesystem error during optional empty-dir cleanup */
    if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw error
  }
  return 'removed'
}

async function readPinnedSkillSha256(pinPath: string): Promise<string | undefined> {
  let raw: string
  try {
    raw = await readFile(pinPath, 'utf8')
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const skill = valueAt(parsed, 'skill')
    if (typeof skill !== 'object' || skill === null) return undefined
    const sha256 = valueAt(skill, 'sha256')
    return typeof sha256 === 'string' && sha256.length === 64 ? sha256 : undefined
  } catch (_syntaxError: unknown) {
    return undefined
  }
}

/**
 * Read the packaged display metadata.
 * @param file - `preset.yml` path.
 * @returns name, description, and order when they are the expected types.
 */
export async function readPresetMetadata(file: string): Promise<{ name?: string; description?: string; order?: number }> {
  const parsed: unknown = load(await readFile(file, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null) return {}
  const name = valueAt(parsed, 'name')
  const description = valueAt(parsed, 'description')
  const order = valueAt(parsed, 'order')
  return {
    ...typeof name === 'string' ? { name } : {},
    ...typeof description === 'string' ? { description } : {},
    ...typeof order === 'number' ? { order } : {},
  }
}

/**
 * Parse a preset composition.
 * @param text - `agent.cordis.yml` text.
 * @returns the plugin rows.
 * @throws {Error} when the document is not a valid entry list.
 */
export function readComposition(text: string): PresetDefinition['plugins'] {
  const parsed: unknown = load(text, { schema: entryListSchema })
  if (!Array.isArray(parsed)) throw new Error('desktop-operation: preset composition must be a list')
  const problem = entryListProblem(parsed)
  if (problem !== undefined) throw new Error(`desktop-operation: ${problem}`)
  return parsed as PresetDefinition['plugins']
}

/**
 * Drop every MCP row so the shared preset tree never starts a server, refuse any `computer-use` row,
 * and append the selected backend's skill directory to `skill-filesystem` `customSkillDirs` when supplied.
 * @param rows - packaged or user-edited composition.
 * @param options - optional user and backend skill directories.
 * @returns the composition passed to the roster.
 * @throws {Error} when the composition names a computer-use plugin.
 */
export function composePresetPlugins(
  rows: PresetDefinition['plugins'],
  options: ComposeSkillOptions = {},
): PresetDefinition['plugins'] {
  const names: string[] = []
  collectNames(rows, names)
  if (names.some(name => name.includes('computer-use'))) {
    throw new Error('desktop-operation: computer-use cannot share this preset')
  }
  const filtered = rows.filter(row => row.name !== MCP_CLIENT)
  if (options.backendSkillDirectory === undefined) return filtered
  const backendDir = options.backendSkillDirectory
  return filtered.map((row) => {
    if (row.name !== SKILL_FILESYSTEM) return row
    const rawConfig: unknown = row.config
    const baseConfig = typeof rawConfig === 'object' && rawConfig !== null && !Array.isArray(rawConfig)
      ? { ...(rawConfig as Record<string, unknown>) }
      : {}
    const configuredDirs = Array.isArray(baseConfig.customSkillDirs)
      ? [...(baseConfig.customSkillDirs as unknown[])]
      : []
    const existingDirs = configuredDirs.length === 0 && options.userSkillDirectory !== undefined
      ? [options.userSkillDirectory]
      : configuredDirs
    if (!existingDirs.includes(backendDir)) {
      existingDirs.push(backendDir)
    }
    return {
      ...row,
      config: {
        ...baseConfig,
        customSkillDirs: existingDirs,
      },
    }
  })
}

/** Stdio launch one Agent uses for its own desktop MCP client. */
export interface DesktopMcpLaunch {
  /** Child-process transport. */
  readonly transport: 'stdio'
  /** Tool namespace (`agent-desktop` or `cua-driver`). */
  readonly serverName: DesktopOperationBackend
  /** Node executable. */
  readonly command: string
  /** Supervisor invocation, including the lock and the child command. */
  readonly args: readonly string[]
  /** Isolated backend environment variables. */
  readonly env: Readonly<Record<string, string>>
  /** Working directory. Empty leaves the client default. */
  readonly cwd: ''
  /** Packaged call timeout, when the preset row set one. */
  readonly toolCallTimeoutMs?: number
  /** A failed lock or handshake fails this Agent's creation. */
  readonly failOnStartupError: true
  /** The client does not respawn a crashed server. */
  readonly reconnect: { readonly enabled: false }
}

/**
 * Build the per-Agent MCP launch.
 * An unsupported host returns undefined and spawns nothing. A supported host
 * still returns a launch when the lock path is empty, so that Agent fails
 * instead of sharing a server.
 * @param input - backend, command, lock, and asset paths.
 * @param rows - packaged composition, read only for `toolCallTimeoutMs`.
 * @returns the launch, or undefined when this host cannot spawn.
 */
export function desktopMcpLaunch(input: ComposeInput, rows: PresetDefinition['plugins']): DesktopMcpLaunch | undefined {
  const backend = input.backend ?? 'agent-desktop'
  if (!isDesktopOperationPlatform(input.platform, input.arch, backend)) return undefined
  const timeout = toolCallTimeoutMs(rows)

  const legacyArgs = (input.legacyLockPaths ?? [])
    .filter(p => p !== '' && p !== input.lockPath)
    .flatMap(p => ['--legacy-lock', p])

  switch (backend) {
    case 'agent-desktop': {
      const mcpArgs = input.mcpArgs ?? ['mcp']
      const env = input.childEnv ?? {
        AGENT_DESKTOP_HOME: input.home,
        AGENT_DESKTOP_MACOS_HELPER_PATH: input.helper,
      }
      return {
        transport: 'stdio',
        serverName: 'agent-desktop',
        command: input.node,
        args: [input.supervisor, '--lock', input.lockPath, ...legacyArgs, '--binary', input.binary, '--', ...mcpArgs],
        env,
        cwd: '',
        ...timeout === undefined ? {} : { toolCallTimeoutMs: timeout },
        failOnStartupError: true,
        reconnect: { enabled: false },
      }
    }
    case 'cua-driver': {
      const mcpArgs = input.mcpArgs ?? (input.platform === 'darwin' ? ['mcp', '--direct'] : ['mcp'])
      const env = input.childEnv ?? {
        CUA_DRIVER_RS_HOME: input.home,
        CUA_DRIVER_TELEMETRY_HOME: input.home === '' ? '' : join(input.home, 'telemetry'),
        CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
        CUA_TELEMETRY_ENABLED: '0',
        CUA_DRIVER_RS_UPDATE_CHECK: '0',
      }
      const launcherArgs = input.platform === 'win32' && input.win32Launcher !== undefined && input.win32Launcher !== ''
        ? ['--win32-launcher', input.win32Launcher]
        : []
      return {
        transport: 'stdio',
        serverName: 'cua-driver',
        command: input.node,
        args: [
          input.supervisor,
          '--backend',
          'cua-driver',
          '--lock',
          input.lockPath,
          ...legacyArgs,
          '--binary',
          input.binary,
          ...launcherArgs,
          '--',
          ...mcpArgs,
        ],
        env,
        cwd: '',
        ...timeout === undefined ? {} : { toolCallTimeoutMs: timeout },
        failOnStartupError: true,
        reconnect: { enabled: false },
      }
    }
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNeverBackend(backend)
  }
}

/**
 * Keep the packaged MCP row's call timeout.
 * A missing value is left unset so the mcp-client schema owns the default.
 * @param rows - packaged composition, including the placeholder MCP row.
 * @returns the packaged timeout, or undefined when the row does not set one.
 */
function toolCallTimeoutMs(rows: PresetDefinition['plugins']): number | undefined {
  const row = rows.find(candidate => candidate.name === MCP_CLIENT)
  const config: unknown = row?.config
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined
  const timeout = valueAt(config, 'toolCallTimeoutMs')
  return typeof timeout === 'number' ? timeout : undefined
}

function collectNames(rows: readonly unknown[], names: string[]): void {
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || !('name' in row)) continue
    if (typeof row.name === 'string') names.push(row.name)
    if ('config' in row && Array.isArray(row.config)) collectNames(row.config, names)
  }
}

function valueAt(record: object, key: string): unknown {
  if (!Object.hasOwn(record, key)) return undefined
  return Object.getOwnPropertyDescriptor(record, key)?.value
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/**
 * Packaged composition path inside an installed preset directory.
 * @param target - installed preset directory.
 * @returns the absolute composition filename.
 */
export function compositionPath(target: string): string {
  return join(target, 'agent.cordis.yml')
}
