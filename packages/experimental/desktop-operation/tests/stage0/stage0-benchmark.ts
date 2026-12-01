/**
 * CLI runner for the repeatable Stage 0 desktop-operation Cua Driver benchmark.
 *
 * Usage:
 *   node --import tsx/esm packages/experimental/desktop-operation/tests/stage0/stage0-benchmark.ts \
 *     --agent-desktop-dir /abs/path/to/agent-desktop-dir \
 *     --cua-driver-bin /abs/path/to/cua-driver \
 *     [--cua-win64-dir /abs/path/to/cua-win64-dir] \
 *     [--runs 5] \
 *     [--skip-gui] \
 *     [--out /abs/path/to/report.json]
 *
 * @module @deepseek-ai/dsh-experimental-desktop-operation/tests/stage0/stage0-benchmark
 */

import { writeFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { runStage0Qualification } from './stage0-harness.ts'

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  const value = index === -1 ? undefined : argv[index + 1]
  if (value === undefined || value.startsWith('--')) return undefined
  return value
}

function requiredAbsolutePath(argv: readonly string[], flag: string): string {
  const value = flagValue(argv, flag)
  if (value === undefined || !isAbsolute(value)) {
    throw new Error(`stage0-benchmark: ${flag} must be an absolute path`)
  }
  return value
}

async function main(argv: readonly string[]): Promise<void> {
  const agentDesktopDir = requiredAbsolutePath(argv, '--agent-desktop-dir')
  const cuaDriverBin = requiredAbsolutePath(argv, '--cua-driver-bin')
  const cuaWin64Dir = flagValue(argv, '--cua-win64-dir')
  if (cuaWin64Dir !== undefined && !isAbsolute(cuaWin64Dir)) {
    throw new Error('stage0-benchmark: --cua-win64-dir must be an absolute path')
  }
  const runsRaw = flagValue(argv, '--runs')
  const coldStartRuns = runsRaw === undefined ? 5 : Number(runsRaw)
  if (!Number.isInteger(coldStartRuns) || coldStartRuns < 1 || coldStartRuns > 50) {
    throw new Error('stage0-benchmark: --runs must be an integer from 1 to 50')
  }
  const report = await runStage0Qualification({
    agentDesktopDir,
    cuaDriverBin,
    ...(cuaWin64Dir === undefined ? {} : { cuaWin64Dir }),
    coldStartRuns,
    skipGuiFixtures: argv.includes('--skip-gui'),
  })
  const formatted = `${JSON.stringify(report, null, 2)}\n`
  const outPath = flagValue(argv, '--out')
  if (outPath !== undefined) {
    await writeFile(outPath, formatted, 'utf8')
  } else {
    process.stdout.write(formatted)
  }
}

const entry = process.argv[1]
if (entry !== undefined && basename(entry) === 'stage0-benchmark.ts') {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
