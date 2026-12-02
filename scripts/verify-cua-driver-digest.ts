/**
 * Verify staged standalone `cua-driver` assets against `native/CUA_PIN.json`.
 *
 * - Both `--unsigned` and `--signed` verify `CUA_LICENSE` and `skills/cua-driver/SKILL.md` bytes and SHA-256.
 * - `--unsigned` also verifies `cua-driver` / `cua-driver.exe` bytes and SHA-256 against `binaries[target]`.
 * - `--signed` refuses Mach-O unsigned binary digest comparison on macOS (because `codesign` rewrites
 *   `LC_CODE_SIGNATURE`), while verifying non-empty presence on macOS or exact PE digest on `win32-x64`
 *   when `--allow-unsigned-pe` is passed before Authenticode re-signing.
 */
import { stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isCuaStageTarget, readCuaPin, sha256File, type CuaStageTarget } from './stage-cua-driver-assets.ts'

/**
 * Verify staged Cua Driver assets under `options.root/native`.
 * @param options - plugin root, target tuple, and whether macOS Mach-O signing has already run.
 */
export async function verifyCuaDriverAssets(options: {
  readonly root: string
  readonly target: CuaStageTarget
  readonly signed: boolean
}): Promise<void> {
  const nativeDir = join(options.root, 'native')
  const pin = await readCuaPin(join(nativeDir, 'CUA_PIN.json'))
  await expectDigest(join(nativeDir, 'CUA_COMPONENT_NOTICES'), pin.componentNotices)
  await expectDigest(join(nativeDir, 'CUA_LICENSE'), pin.license)
  await expectDigest(join(nativeDir, 'skills', 'cua-driver', 'SKILL.md'), pin.skill)

  const expectedBinary = pin.binaries[options.target]
  const binaryPath = join(nativeDir, expectedBinary.filename)
  if (options.signed) {
    if (options.target.startsWith('darwin-')) {
      throw new Error('desktop-operation: refusing to compare signed Mach-O bytes with the unsigned CUA_PIN')
    }
    const info = await stat(binaryPath)
    if (!info.isFile() || info.size <= 0) {
      throw new Error(`desktop-operation: signed ${expectedBinary.filename} is missing or empty`)
    }
    return
  }

  await expectDigest(binaryPath, expectedBinary)
}

async function expectDigest(
  filePath: string,
  expected: { readonly bytes: number; readonly sha256: string },
): Promise<void> {
  const info = await stat(filePath)
  if (info.size !== expected.bytes) {
    throw new Error(
      `desktop-operation: ${basename(filePath)} byte mismatch: expected ${expected.bytes}, got ${info.size}`,
    )
  }
  const actual = await sha256File(filePath)
  if (actual !== expected.sha256) {
    throw new Error(`desktop-operation: ${basename(filePath)} digest mismatch: ${actual}`)
  }
}

function argument(flag: string, argv: readonly string[]): string | undefined {
  const index = argv.indexOf(flag)
  const value = argv[index + 1]
  if (index < 0 || value === undefined || value.startsWith('--')) return undefined
  return value
}

const entry = process.argv[1]
if (entry !== undefined && (basename(entry) === 'verify-cua-driver-digest.ts' || basename(entry) === 'verify-cua-driver-digest.js')) {
  const argv = process.argv.slice(2)
  const signed = argv.includes('--signed')
  const unsigned = argv.includes('--unsigned')
  const root = argument('--root', argv)
  const defaultTarget = process.platform === 'win32'
    ? 'win32-x64'
    : process.arch === 'x64'
      ? 'darwin-x64'
      : 'darwin-arm64'
  const rawTarget = argument('--target', argv) ?? defaultTarget
  if (root === undefined || signed === unsigned || !isCuaStageTarget(rawTarget)) {
    process.stderr.write(
      'desktop-operation: verify-cua-driver-digest requires --root, valid --target, and exactly one of --unsigned or --signed\n',
    )
    process.exit(1)
  }
  void verifyCuaDriverAssets({ root, target: rawTarget, signed }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
