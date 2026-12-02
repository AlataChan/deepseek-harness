#!/usr/bin/env node
/**
 * Compile or syntax-verify the native Windows Job-containment launcher for `desktop-operation`.
 *
 * - On Windows (`--output <path>` or default `native/desktop-operation-win32-launcher.exe`):
 *   compiles `packages/experimental/desktop-operation/win32-launcher/main.rs` into a standalone PE
 *   binary via `rustc --edition 2021 -C opt-level=s -C strip=symbols`.
 * - With `--check-only` (cross-platform): runs `rustc --edition 2021 --crate-type lib --emit=metadata`
 *   into a temporary file to type-check and borrow-check the full Rust module with `#![deny(warnings)]`.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_FILE = join(
  REPO_ROOT,
  'packages/experimental/desktop-operation/win32-launcher/main.rs',
)
const DEFAULT_OUTPUT = join(
  REPO_ROOT,
  'packages/experimental/desktop-operation/native/desktop-operation-win32-launcher.exe',
)

/**
 * Parse CLI flags for `build-desktop-win32-launcher.mjs`.
 * @param {readonly string[]} argv
 * @returns {{ checkOnly: boolean; output: string }}
 */
export function parseLauncherBuildArgs(argv) {
  let checkOnly = false
  let output = DEFAULT_OUTPUT
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--check-only') {
      checkOnly = true
      continue
    }
    if (arg === '--output') {
      const next = argv[index + 1]
      if (!next) throw new Error('missing path after --output')
      output = resolve(next)
      index += 1
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return { checkOnly, output }
}

/**
 * Compile or metadata-check the Win32 containment launcher.
 * @param {{ checkOnly?: boolean; output?: string; platform?: NodeJS.Platform }} [options]
 * @returns {{ output: string; bytes: number }}
 */
export function buildDesktopWin32Launcher(options = {}) {
  const platform = options.platform ?? process.platform
  const checkOnly = options.checkOnly ?? false
  const output = options.output ?? DEFAULT_OUTPUT

  if (checkOnly) {
    const scratch = mkdtempSync(join(tmpdir(), 'dsh-win32-launcher-check-'))
    const metaOut = join(scratch, 'libwin32_launcher.rmeta')
    try {
      const res = spawnSync(
        'rustc',
        ['--edition', '2021', '--crate-type', 'lib', '--emit=metadata', SOURCE_FILE, '-o', metaOut],
        { encoding: 'utf8' },
      )
      if (res.status !== 0) {
        throw new Error(`rustc metadata check failed:\n${res.stderr || res.stdout}`)
      }
      const bytes = statSync(metaOut).size
      return { output: metaOut, bytes }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  if (platform !== 'win32') {
    throw new Error(
      `Building desktop-operation-win32-launcher.exe requires win32 host (got ${platform}); pass --check-only on POSIX`,
    )
  }

  mkdirSync(dirname(output), { recursive: true })
  const res = spawnSync(
    'rustc',
    ['--edition', '2021', '-C', 'opt-level=s', '-C', 'strip=symbols', SOURCE_FILE, '-o', output],
    { encoding: 'utf8' },
  )
  if (res.status !== 0) {
    throw new Error(`rustc build failed:\n${res.stderr || res.stdout}`)
  }
  const bytes = statSync(output).size
  if (bytes <= 0) {
    throw new Error(`compiled launcher at ${output} is empty`)
  }
  return { output, bytes }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseLauncherBuildArgs(process.argv.slice(2))
  const built = buildDesktopWin32Launcher(parsed)
  process.stdout.write(
    `${parsed.checkOnly ? 'Checked' : 'Built'} desktop-operation Win32 launcher: ${built.output} (${built.bytes} B)\n`,
  )
}
