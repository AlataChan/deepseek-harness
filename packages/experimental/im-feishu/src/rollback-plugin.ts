/**
 * One-shot `dsh --profile` plugin executing fail-closed clean-destination M1-to-M0
 * drained-cutover rollback preflight and consistent SQLite snapshot handoff.
 *
 * Launched exclusively through `dsh --profile m1-to-m0-rollback` so rollback uses
 * the repository's supported application launcher rather than a standalone executable.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/rollback
 */

import { parseArgs } from 'node:util'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-cmdline'
import {
  CutoverRefusalError,
  DEFAULT_M1_TO_M0_ROLLBACK_UNITS,
  executeCleanDestinationRollback,
  type CleanDestinationRollbackRawOptions,
  type CutoverSystemdInspector,
} from './cutover-rollback.ts'

/** Cordis plugin name for the one-shot M1-to-M0 clean-destination rollback runner. */
export const name = 'im-cutover-rollback'

/** Launcher services injected before the one-shot rollback plugin runs. */
export const inject = ['cmdlineArgs', 'appExit', 'appReady'] as const

/** Validated profile configuration for the one-shot M1-to-M0 rollback plugin. */
export const rollbackPluginConfigSchema = z.object({
  /** Source M1 ingress directory holding `ingress.sqlite` and `lifecycle-ledger.json`. */
  sourceIngressDir: z.string().min(1).default('/var/lib/dsh-im-single/ingress'),
  /** Source M1 tenant state directory holding `tenant-runtime.sqlite`. */
  sourceTenantStateDir: z.string().min(1).default('/var/lib/dsh-im-single/state'),
  /** Clean destination M0 ingress directory (must exist and contain no `ingress.sqlite*` files). */
  targetIngressDir: z.string().min(1).default('/var/lib/dsh-im/ingress'),
  /** Lifecycle ledger filename under `sourceIngressDir`. */
  ledgerFileName: z.string().min(1).default('lifecycle-ledger.json'),
  /** Required systemd units verified positively inactive before cutover; CLI `--check-unit` flags are additive. */
  systemdUnits: z.array(z.string().min(1)).default([...DEFAULT_M1_TO_M0_ROLLBACK_UNITS]),
  /** Optional target POSIX UID applied to the published destination snapshot. */
  targetUid: z.number().int().nonnegative().optional(),
  /** Optional target POSIX GID applied to the published destination snapshot. */
  targetGid: z.number().int().nonnegative().optional(),
  /** Default dry-run flag when `--dry-run` is not passed on the command line. */
  dryRun: z.boolean().default(false),
}).strict().refine(
  cfg => (cfg.targetUid === undefined) === (cfg.targetGid === undefined),
  'targetUid and targetGid must be specified together',
)

/** Raw configuration input before defaults are resolved. */
export type RollbackPluginRawConfig = z.input<typeof rollbackPluginConfigSchema>

/** Resolved configuration for the one-shot rollback plugin. */
export type RollbackPluginConfig = z.output<typeof rollbackPluginConfigSchema>

/** Cordis schema export used by `dsh --dump-config-schema`. */
export const Config = rollbackPluginConfigSchema

/** Injectable dependencies for deterministic unit testing of the rollback plugin. */
export interface RollbackPluginDependencies {
  /** Optional systemd unit inspector (defaults to `systemctl show`). */
  readonly inspector?: CutoverSystemdInspector
  /** Optional stdout writer replacing `process.stdout.write`. */
  readonly writeStdout?: (chunk: string) => Promise<void> | void
  /** Optional stderr writer replacing `process.stderr.write`. */
  readonly writeStderr?: (chunk: string) => Promise<void> | void
}

const USAGE_TEXT = [
  'Usage: dsh --profile m1-to-m0-rollback [options]',
  '',
  'Fail-closed clean-destination M1-to-M0 drained-cutover rollback.',
  'Checks all configured standard M1/M0 systemd units by default; --check-unit is additive.',
  '',
  'Options:',
  '  --source-ingress <dir>   Source M1 ingress directory',
  '  --source-state <dir>     Source M1 tenant state directory',
  '  --target-ingress <dir>   Clean destination M0 ingress directory',
  '  --ledger-file <name>     Lifecycle ledger filename under source ingress',
  '  --owner-uid <uid>        Target POSIX UID for published ingress.sqlite (pair with --owner-gid)',
  '  --owner-gid <gid>        Target POSIX GID for published ingress.sqlite (pair with --owner-uid)',
  '  --check-unit <unit>      Additional systemd unit to verify inactive (repeatable; additive to required units)',
  '  --dry-run                Run all preflight checks without writing to the destination',
  '  -h, --help               Print this help and exit 0',
].join('\n')

function parseNonNegativeIntFlag(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid ${flag} value: expected a non-negative integer`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid ${flag} value: integer out of safe range`)
  }
  return parsed
}

function writeStreamChunk(stream: NodeJS.WriteStream, chunk: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

/**
 * Resolve one-shot rollback invocation options by merging validated profile defaults
 * with command-line flags from `ctx.cmdlineArgs`. `--check-unit` flags are strictly
 * additive to `config.systemdUnits` so required default units are never silently dropped.
 *
 * @param config - Validated plugin configuration from the `dsh` profile.
 * @param args - Inner command-line arguments forwarded after `dsh --profile <name>`.
 * @returns Either `{ help: true }` or resolved rollback options ready for execution.
 */
export function resolveRollbackInvocationOptions(
  config: RollbackPluginConfig,
  args: readonly string[],
): { readonly help: true } | { readonly help: false; readonly options: CleanDestinationRollbackRawOptions } {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'source-ingress': { type: 'string' },
      'source-state': { type: 'string' },
      'target-ingress': { type: 'string' },
      'ledger-file': { type: 'string' },
      'owner-uid': { type: 'string' },
      'owner-gid': { type: 'string' },
      'check-unit': { type: 'string', multiple: true },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  })

  if (values.help) return { help: true }

  const extraUnits = values['check-unit'] ?? []
  const mergedUnits = [...new Set([...config.systemdUnits, ...extraUnits])]
  const targetUid = values['owner-uid'] !== undefined
    ? parseNonNegativeIntFlag('--owner-uid', values['owner-uid'])
    : config.targetUid
  const targetGid = values['owner-gid'] !== undefined
    ? parseNonNegativeIntFlag('--owner-gid', values['owner-gid'])
    : config.targetGid

  const options: CleanDestinationRollbackRawOptions = {
    sourceIngressDir: values['source-ingress'] ?? config.sourceIngressDir,
    sourceTenantStateDir: values['source-state'] ?? config.sourceTenantStateDir,
    targetIngressDir: values['target-ingress'] ?? config.targetIngressDir,
    ledgerFileName: values['ledger-file'] ?? config.ledgerFileName,
    systemdUnits: mergedUnits,
    dryRun: values['dry-run'] ?? config.dryRun,
    ...(targetUid !== undefined ? { targetUid } : {}),
    ...(targetGid !== undefined ? { targetGid } : {}),
  }
  return { help: false, options }
}

/**
 * Mount the one-shot M1-to-M0 clean-destination rollback runner under `dsh`.
 * Executes once `appReady` commits, writes redacted JSON to stdout/stderr, and exits
 * with `0` on success, `2` on fail-closed `CutoverRefusalError`, or `1` on unexpected failure.
 *
 * @param ctx - Cordis context providing `cmdlineArgs`, `appExit`, and `appReady`.
 * @param rawConfig - Profile configuration validated once at boot.
 * @param deps - Optional unit-test overrides for systemd inspection and output writers.
 */
export function apply(
  ctx: Context,
  rawConfig: RollbackPluginRawConfig,
  deps: RollbackPluginDependencies = {},
): void {
  const config = rollbackPluginConfigSchema.parse(rawConfig)
  const cmdlineArgs = ctx.get('cmdlineArgs')
  const appExit = ctx.get('appExit')
  const appReady = ctx.get('appReady')
  if (!cmdlineArgs || !appExit || !appReady) {
    throw new Error('im-cutover-rollback requires launcher cmdlineArgs, appExit, and appReady services')
  }

  const writeStdout = deps.writeStdout ?? ((chunk: string) => writeStreamChunk(process.stdout, chunk))
  const writeStderr = deps.writeStderr ?? ((chunk: string) => writeStreamChunk(process.stderr, chunk))

  ctx.effect(() => {
    const controller = new AbortController()
    const exitIfActive = (code: number): void => {
      if (!controller.signal.aborted) appExit(code)
    }
    const cancelReady = appReady.onReady(() => {
      void (async () => {
        if (controller.signal.aborted) return
        try {
          const resolved = resolveRollbackInvocationOptions(config, cmdlineArgs.get())
          if (resolved.help) {
            await writeStdout(`${USAGE_TEXT}\n`)
            exitIfActive(0)
            return
          }
          const result = await executeCleanDestinationRollback(resolved.options, deps.inspector)
          await writeStdout(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`)
          exitIfActive(0)
        } catch (error) {
          if (error instanceof CutoverRefusalError) {
            await writeStderr(`${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`)
            exitIfActive(2)
            return
          }
          const message = error instanceof Error ? error.message : String(error)
          await writeStderr(`${JSON.stringify({ ok: false, code: 'ERR_UNEXPECTED', message })}\n`)
          exitIfActive(1)
        }
      })()
    })
    return () => {
      controller.abort()
      cancelReady()
    }
  })
}
