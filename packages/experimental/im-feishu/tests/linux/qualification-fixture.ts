/**
 * Reproducible fixture loading and shared single-daemon staging helpers for Linux Docker qualifiers.
 *
 * When no explicit guidelines path is passed on the CLI, qualifiers load the repository-owned
 * synthetic fixture (`tests/linux/fixtures/synthetic-guidelines.md`). When an explicit path IS
 * supplied, startup fails closed on missing, unreadable, directory, empty, or invalid UTF-8 input
 * instead of silently substituting fallback content.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/tests/linux/qualification-fixture
 */
import { createHash } from 'node:crypto'
import { access, constants, copyFile, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'

const LINUX_TEST_DIR = fileURLToPath(new URL('./', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url))

/** Repository-owned default synthetic guidelines fixture path. */
export const REPO_SYNTHETIC_GUIDELINES_PATH = join(LINUX_TEST_DIR, 'fixtures', 'synthetic-guidelines.md')

/** Recorded identity of the guidelines fixture exercised by a qualification run. */
export interface QualificationFixtureIdentity {
  readonly source: 'repo-synthetic-fixture' | 'supplied-path'
  readonly fixtureId: string
  readonly sha256: string
  readonly bytes: number
}

/** Loaded guidelines fixture content plus deterministic identity metadata. */
export interface LoadedQualificationFixture extends QualificationFixtureIdentity {
  readonly resolvedPath: string
  readonly content: string
  readonly rawBytes: Buffer
}

/** Recorded source and staged guidelines identities for one qualification run. */
export interface StagedQualificationFixtureIdentity {
  readonly sourceFixture: QualificationFixtureIdentity
  readonly stagedGuidelines: {
    readonly sha256: string
    readonly bytes: number
    readonly modifiedFromSource: boolean
  }
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function formatRepoRelative(absPath: string): string {
  return relative(REPO_ROOT, absPath).split(sep).join('/')
}

/**
 * Resolve, validate, and read the guidelines fixture at qualifier startup (before Docker boot).
 * Uses the repository-owned synthetic fixture only when `suppliedPath === undefined`.
 * Fails closed on empty, missing, non-file, unreadable, binary/non-UTF-8, or blank inputs.
 * @param suppliedPath - Optional CLI argument (`process.argv[5]`).
 * @returns Loaded fixture content and verifiable fixture identity.
 */
export async function loadQualificationGuidelinesFixture(
  suppliedPath?: string,
): Promise<LoadedQualificationFixture> {
  const isSupplied = suppliedPath !== undefined
  if (isSupplied && suppliedPath.trim() === '') {
    throw new Error('Invalid guidelines fixture argument: supplied path must be non-empty')
  }

  const candidatePath = isSupplied ? resolve(suppliedPath) : REPO_SYNTHETIC_GUIDELINES_PATH
  const label = isSupplied ? `Supplied guidelines fixture '${suppliedPath}'` : `Repository synthetic fixture '${candidatePath}'`

  let fileStat
  try {
    fileStat = await stat(candidatePath)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'ERR'
    throw new Error(`${label} is missing or inaccessible (${code})`, { cause: error })
  }
  if (!fileStat.isFile()) {
    throw new Error(`${label} must be a regular file`)
  }
  try {
    await access(candidatePath, constants.R_OK)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'ERR'
    throw new Error(`${label} is unreadable (${code})`, { cause: error })
  }

  let rawBytes: Buffer
  try {
    rawBytes = await readFile(candidatePath)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'ERR'
    throw new Error(`${label} could not be read (${code})`, { cause: error })
  }
  if (rawBytes.byteLength === 0) {
    throw new Error(`${label} is empty`)
  }
  if (rawBytes.includes(0)) {
    throw new Error(`${label} contains NUL bytes and is not valid text`)
  }

  let content: string
  try {
    content = utf8FatalDecoder.decode(rawBytes)
  } catch (error) {
    throw new Error(`${label} is not valid UTF-8 text`, { cause: error })
  }

  const contentWithoutLeadingBom = content.startsWith('\uFEFF') ? content.slice(1) : content
  const meaningfulLines = contentWithoutLeadingBom
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
  if (contentWithoutLeadingBom.trim().length === 0 || meaningfulLines.length === 0) {
    throw new Error(`${label} must contain at least one non-heading guidelines line`)
  }

  const resolvedPath = await realpath(candidatePath)
  const sha256 = createHash('sha256').update(rawBytes).digest('hex')
  const fixtureId = isSupplied
    ? `supplied:${resolvedPath}`
    : `repo:${formatRepoRelative(resolvedPath)}`

  return {
    source: isSupplied ? 'supplied-path' : 'repo-synthetic-fixture',
    fixtureId,
    resolvedPath,
    sha256,
    bytes: rawBytes.byteLength,
    content,
    rawBytes,
  }
}

/**
 * Extract the serializable identity subset of a loaded qualification fixture for logs and JSON output.
 * @param fixture - Loaded fixture returned by `loadQualificationGuidelinesFixture`.
 * @returns Compact fixture identity metadata.
 */
export function qualificationFixtureIdentity(
  fixture: LoadedQualificationFixture,
): QualificationFixtureIdentity {
  return {
    source: fixture.source,
    fixtureId: fixture.fixtureId,
    sha256: fixture.sha256,
    bytes: fixture.bytes,
  }
}

/**
 * Stage the shipped single-daemon profile files, suite fixture modules, guidelines, and proposal
 * into a fresh qualification temporary directory. Preserves exact source bytes unless
 * `guidelinesSuffix` is provided, and records both source and staged guidelines digests.
 * @param options - Staging inputs for one Linux qualification suite.
 * @returns Recorded source fixture identity and staged `guidelines.md` digest/byte size.
 */
export async function stageSingleDaemonQualificationFiles(options: {
  readonly repoRoot: string
  readonly linuxTestDir: string
  readonly temporaryDir: string
  readonly suiteFixtures: readonly string[]
  readonly guidelines: LoadedQualificationFixture
  readonly guidelinesSuffix?: string | undefined
  readonly proposalContent: string
}): Promise<StagedQualificationFixtureIdentity> {
  const examples = join(options.repoRoot, 'packages/experimental/im-feishu/examples')
  await copyFile(
    join(examples, 'systemd/system/dsh-im-a-single-daemon.service'),
    join(options.temporaryDir, 'dsh-im-a-single-daemon.service'),
  )
  await copyFile(
    join(examples, 'tmpfiles.d/dsh-im-single-daemon.conf'),
    join(options.temporaryDir, 'dsh-im-single-daemon.conf'),
  )
  await copyFile(
    join(examples, 'profiles/tenant-a-stage1-single-daemon/package.json'),
    join(options.temporaryDir, 'single-pkg.json'),
  )
  await copyFile(
    join(examples, 'profiles/tenant-a-stage1-single-daemon/cordis.patch.yml'),
    join(options.temporaryDir, 'single-patch.yml'),
  )
  await copyFile(
    join(examples, 'profiles/tenant-a-stage1-single-daemon/assistants.example.json'),
    join(options.temporaryDir, 'assistants.json'),
  )
  for (const fixtureFile of options.suiteFixtures) {
    await copyFile(join(options.linuxTestDir, fixtureFile), join(options.temporaryDir, fixtureFile))
  }
  const stagedBytes = options.guidelinesSuffix !== undefined
    ? Buffer.concat([options.guidelines.rawBytes, Buffer.from(options.guidelinesSuffix, 'utf8')])
    : options.guidelines.rawBytes
  await writeFile(join(options.temporaryDir, 'guidelines.md'), stagedBytes)
  await writeFile(join(options.temporaryDir, 'proposal.md'), options.proposalContent, 'utf8')
  const stagedSha256 = createHash('sha256').update(stagedBytes).digest('hex')
  return {
    sourceFixture: qualificationFixtureIdentity(options.guidelines),
    stagedGuidelines: {
      sha256: stagedSha256,
      bytes: stagedBytes.byteLength,
      modifiedFromSource: stagedSha256 !== options.guidelines.sha256 || stagedBytes.byteLength !== options.guidelines.bytes,
    },
  }
}
