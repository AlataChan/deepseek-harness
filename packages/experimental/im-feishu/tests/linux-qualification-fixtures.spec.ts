import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REPO_SYNTHETIC_GUIDELINES_PATH,
  loadQualificationGuidelinesFixture,
  qualificationFixtureIdentity,
  stageSingleDaemonQualificationFiles,
} from './linux/qualification-fixture.ts'

const execFileAsync = promisify(execFile)
const TESTS_DIR = dirname(fileURLToPath(import.meta.url))
const LINUX_DIR = join(TESTS_DIR, 'linux')
const REPO_ROOT = join(TESTS_DIR, '../../../..')

const QUALIFIER_SCRIPTS = [
  'qualify-m3-checklist-flow.ts',
  'qualify-m4-group-to-dm.ts',
  'qualify-m4-first-dm-pairing.ts',
  'qualify-m4-scheduled-delivery.ts',
] as const

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    // Restore permissions in case a negative-control file was chmod 000
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

async function createSentinelDockerDir(): Promise<{ readonly binDir: string; readonly dockerCalledMarker: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qual-neg-'))
  tempDirs.push(root)
  const binDir = join(root, 'bin')
  const dockerCalledMarker = join(root, 'docker-was-called')
  await mkdir(binDir, { recursive: true, mode: 0o700 })
  const dockerShim = join(binDir, 'docker')
  await writeFile(
    dockerShim,
    `#!/usr/bin/env bash\necho "DOCKER_BOOT_CALLED:$*" >> "${dockerCalledMarker}"\nexit 99\n`,
    { mode: 0o755 },
  )
  return { binDir, dockerCalledMarker }
}

async function runRealQualifierExpectFailure(
  scriptName: string,
  suppliedGuidelinesArg: string,
  binDir: string,
): Promise<{ readonly exitCode: number; readonly stderr: string }> {
  const scriptPath = join(LINUX_DIR, scriptName)
  try {
    await execFileAsync(
      process.execPath,
      ['--import', 'tsx/esm', scriptPath, 'unused-context', 'unused-image', '/unused/artifact', suppliedGuidelinesArg],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
        },
        timeout: 15_000,
      },
    )
    throw new Error(`Expected qualifier ${scriptName} to fail for input '${suppliedGuidelinesArg}'`)
  } catch (error) {
    const err = error as { readonly code?: number | string; readonly stderr?: string; readonly message?: string }
    const exitCode = typeof err.code === 'number' ? err.code : 1
    return { exitCode, stderr: err.stderr ?? err.message ?? '' }
  }
}

describe('Linux qualification fixture loading and startup negative controls', () => {
  it('loads the repository-owned synthetic fixture when no path is supplied and records exact identity', async () => {
    const loaded = await loadQualificationGuidelinesFixture(undefined)
    expect(loaded.source).toBe('repo-synthetic-fixture')
    expect(loaded.fixtureId).toBe('repo:packages/experimental/im-feishu/tests/linux/fixtures/synthetic-guidelines.md')
    expect(loaded.resolvedPath).toBe(REPO_SYNTHETIC_GUIDELINES_PATH)
    const diskBytes = await readFile(REPO_SYNTHETIC_GUIDELINES_PATH)
    expect(loaded.bytes).toBe(diskBytes.byteLength)
    expect(loaded.sha256).toBe(createHash('sha256').update(diskBytes).digest('hex'))
    expect(qualificationFixtureIdentity(loaded)).toEqual({
      source: 'repo-synthetic-fixture',
      fixtureId: 'repo:packages/experimental/im-feishu/tests/linux/fixtures/synthetic-guidelines.md',
      sha256: loaded.sha256,
      bytes: diskBytes.byteLength,
    })
  })

  it('loads a valid explicitly supplied fixture and fails closed on missing, directory, empty, or invalid UTF-8 inputs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qual-fix-'))
    tempDirs.push(dir)

    const validPath = join(dir, 'custom-guidelines.md')
    const validText = '# Custom Grant Guidelines\n1. Submit proposal and audited financial statement.\n'
    await writeFile(validPath, validText, 'utf8')
    const valid = await loadQualificationGuidelinesFixture(validPath)
    expect(valid.source).toBe('supplied-path')
    expect(valid.fixtureId).toBe(`supplied:${valid.resolvedPath}`)
    expect(valid.content).toBe(validText)

    await expect(loadQualificationGuidelinesFixture('')).rejects.toThrow(/non-empty/i)
    await expect(loadQualificationGuidelinesFixture(join(dir, 'missing.md'))).rejects.toThrow(/missing or inaccessible/i)
    await expect(loadQualificationGuidelinesFixture(dir)).rejects.toThrow(/regular file/i)

    const emptyPath = join(dir, 'empty.md')
    await writeFile(emptyPath, '', 'utf8')
    await expect(loadQualificationGuidelinesFixture(emptyPath)).rejects.toThrow(/empty/i)

    const headingOnlyPath = join(dir, 'heading-only.md')
    await writeFile(headingOnlyPath, '# Heading Only\n\n', 'utf8')
    await expect(loadQualificationGuidelinesFixture(headingOnlyPath)).rejects.toThrow(/non-heading/i)

    const invalidUtf8Path = join(dir, 'invalid-utf8.md')
    await writeFile(invalidUtf8Path, Buffer.from([0xff, 0xfe, 0xfd]))
    await expect(loadQualificationGuidelinesFixture(invalidUtf8Path)).rejects.toThrow(/valid UTF-8/i)

    const nulPath = join(dir, 'nul.md')
    await writeFile(nulPath, Buffer.from('# Title\nline\0bad\n'))
    await expect(loadQualificationGuidelinesFixture(nulPath)).rejects.toThrow(/NUL bytes/i)

    const bomHeadingOnlyPath = join(dir, 'bom-heading-only.md')
    await writeFile(bomHeadingOnlyPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Heading Only\n', 'utf8')]))
    await expect(loadQualificationGuidelinesFixture(bomHeadingOnlyPath)).rejects.toThrow(/non-heading/i)
  })

  it('preserves exact source bytes (including UTF-8 BOM) when staging and records staged digest separately when suffixed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qual-stage-'))
    tempDirs.push(dir)

    const bomBody = Buffer.from('# BOM Guidelines\n1. Submit audited report.\n', 'utf8')
    const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bomBody])
    const bomPath = join(dir, 'bom-guidelines.md')
    await writeFile(bomPath, bomBytes)

    const loaded = await loadQualificationGuidelinesFixture(bomPath)
    expect(loaded.bytes).toBe(bomBytes.byteLength)
    expect(loaded.rawBytes.equals(bomBytes)).toBe(true)

    // Stage without suffix: staged guidelines.md MUST preserve exact bytes including UTF-8 BOM
    const stagePlainDir = join(dir, 'stage-plain')
    await mkdir(stagePlainDir, { recursive: true, mode: 0o700 })
    const plainIdentity = await stageSingleDaemonQualificationFiles({
      repoRoot: REPO_ROOT,
      linuxTestDir: LINUX_DIR,
      temporaryDir: stagePlainDir,
      suiteFixtures: ['feishu-platform-fixture.mjs'],
      guidelines: loaded,
      proposalContent: '# Proposal\n- Detail\n',
    })
    const plainDiskBytes = await readFile(join(stagePlainDir, 'guidelines.md'))
    expect(plainDiskBytes.equals(bomBytes)).toBe(true)
    expect(plainIdentity.sourceFixture.bytes).toBe(bomBytes.byteLength)
    expect(plainIdentity.stagedGuidelines).toEqual({
      sha256: plainIdentity.sourceFixture.sha256,
      bytes: bomBytes.byteLength,
      modifiedFromSource: false,
    })

    // Stage with canary suffix: sourceFixture stays original; stagedGuidelines records exact disk digest
    const stageSuffixedDir = join(dir, 'stage-suffixed')
    await mkdir(stageSuffixedDir, { recursive: true, mode: 0o700 })
    const suffix = '\n内部机密标记：CANARY-UNIT-TEST-001\n'
    const suffixedIdentity = await stageSingleDaemonQualificationFiles({
      repoRoot: REPO_ROOT,
      linuxTestDir: LINUX_DIR,
      temporaryDir: stageSuffixedDir,
      suiteFixtures: ['m4-first-dm-pairing-fixture.mjs'],
      guidelines: loaded,
      guidelinesSuffix: suffix,
      proposalContent: '# Proposal\n- Detail\n',
    })
    const suffixedDiskBytes = await readFile(join(stageSuffixedDir, 'guidelines.md'))
    const expectedSuffixedBytes = Buffer.concat([bomBytes, Buffer.from(suffix, 'utf8')])
    expect(suffixedDiskBytes.equals(expectedSuffixedBytes)).toBe(true)
    expect(suffixedIdentity.sourceFixture.sha256).toBe(createHash('sha256').update(bomBytes).digest('hex'))
    expect(suffixedIdentity.sourceFixture.bytes).toBe(bomBytes.byteLength)
    expect(suffixedIdentity.stagedGuidelines).toEqual({
      sha256: createHash('sha256').update(suffixedDiskBytes).digest('hex'),
      bytes: suffixedDiskBytes.byteLength,
      modifiedFromSource: true,
    })
    expect(suffixedIdentity.stagedGuidelines.sha256).not.toBe(suffixedIdentity.sourceFixture.sha256)
  })

  it('contains zero /Users/apple host paths across all four Linux qualification scripts', async () => {
    for (const scriptName of QUALIFIER_SCRIPTS) {
      const source = await readFile(join(LINUX_DIR, scriptName), 'utf8')
      expect(source).not.toContain('/Users/apple')
    }
  })

  it('fails closed at real qualifier entry BEFORE Docker boot for missing, unreadable, and invalid inputs', async () => {
    const { binDir, dockerCalledMarker } = await createSentinelDockerDir()
    const fixtureDir = await mkdtemp(join(tmpdir(), 'dsh-qual-bad-'))
    tempDirs.push(fixtureDir)

    const missingPath = join(fixtureDir, 'does-not-exist.md')
    const invalidEmptyPath = join(fixtureDir, 'empty.md')
    await writeFile(invalidEmptyPath, '   \n', 'utf8')

    const unreadablePath = join(fixtureDir, 'unreadable.md')
    await writeFile(unreadablePath, '# Guidelines\n- Requirement 1\n', 'utf8')
    await chmod(unreadablePath, 0o000)

    try {
      // Missing input across all 4 real qualifier entries
      for (const scriptName of QUALIFIER_SCRIPTS) {
        const res = await runRealQualifierExpectFailure(scriptName, missingPath, binDir)
        expect(res.exitCode).not.toBe(0)
        expect(res.stderr).toMatch(/missing or inaccessible/i)
      }

      // Invalid (blank) input across all 4 real qualifier entries
      for (const scriptName of QUALIFIER_SCRIPTS) {
        const res = await runRealQualifierExpectFailure(scriptName, invalidEmptyPath, binDir)
        expect(res.exitCode).not.toBe(0)
        expect(res.stderr).toMatch(/non-heading|empty/i)
      }

      // Unreadable file check (skip only when process runs as root and bypasses 0o000)
      if (process.getuid?.() !== 0) {
        for (const scriptName of QUALIFIER_SCRIPTS) {
          const res = await runRealQualifierExpectFailure(scriptName, unreadablePath, binDir)
          expect(res.exitCode).not.toBe(0)
          expect(res.stderr).toMatch(/unreadable|could not be read/i)
        }
      }

      // Prove Docker was NEVER invoked by any negative control
      await expect(stat(dockerCalledMarker)).rejects.toThrow()
    } finally {
      await chmod(unreadablePath, 0o600).catch(() => undefined)
    }
  }, 30_000)
})
