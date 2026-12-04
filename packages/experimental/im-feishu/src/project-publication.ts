/**
 * Immutable project snapshots and the path check that keeps a task inside its pin and draft.
 * A failed or overlapping refresh does not replace the last committed version.
 * @module @deepseek-ai/dsh-experimental-im-feishu/project-publication
 */
import { randomUUID } from 'node:crypto'
import { open, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, dirname, basename, sep, resolve } from 'node:path'
import { z } from 'zod'
import type { VerifiedPerson } from './person-identity.ts'
import { personKey, TaskAdmissionError } from './person-identity.ts'

/** Administrator mapping for one hosted project folder. */
export interface ProjectShare {
  readonly projectCode: string
  /** Optional human-readable project title written to published snapshot manifests and checklist reports. */
  readonly projectTitle?: string | undefined
  readonly sourcePath: string
  readonly publishRoot: string
  readonly owners: readonly VerifiedPerson[]
  readonly readers: readonly VerifiedPerson[]
  readonly guidelinesFile: string
  /** Opt-in approval exposing published snapshots to the bound project group. Defaults to false. */
  readonly groupReadable?: boolean | undefined
  /** Optional snapshot-relative file allowlist for group reads when `groupReadable` is true. */
  readonly groupReadableFiles?: readonly string[] | undefined
}

/** Parsed manifest recorded inside each committed project snapshot. */
export interface SnapshotManifest {
  readonly version: string
  readonly projectCode: string
  readonly projectTitle?: string | undefined
  readonly guidelines: string
  readonly groupReadable: boolean
  readonly groupReadableFiles?: readonly string[] | undefined
}

const snapshotManifestSchema = z.object({
  version: z.string().min(1),
  projectCode: z.string().min(1),
  projectTitle: z.string().min(1).optional(),
  guidelines: z.string(),
  groupReadable: z.boolean().default(false),
  groupReadableFiles: z.array(z.string().min(1)).optional(),
}).strict().refine(
  manifest => manifest.guidelines !== '' || (!manifest.groupReadable && !manifest.groupReadableFiles?.length),
  { message: 'A snapshot without guidelines cannot grant group file access.' },
)

/** One committed snapshot. */
export interface PublishedVersion {
  readonly version: string
  readonly path: string
}

/** Refresh could not publish a complete snapshot. */
export class ProjectPublishError extends Error {
  /**
   * @param message - Why the current version was left unchanged.
   * @param busy - Another refresh still owns the publication lock.
   */
  constructor(message: string, readonly busy = false) {
    super(message)
    this.name = 'ProjectPublishError'
  }
}

/** Paths a task is allowed to read or write. Relative tool paths resolve against `cwd`. */
export interface PinnedTaskPaths {
  readonly snapshotPath: string
  readonly draftPath: string
  /** Execution cwd. Relative paths use the private draft when this is omitted. */
  readonly cwd?: string
  /** When set, snapshot reads must match one of these snapshot-relative paths. */
  readonly readableSnapshotFiles?: readonly string[] | undefined
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

async function copyTree(source: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true, mode: 0o755 })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(dest, entry.name)
    const stat = await lstat(from)
    // A symlink is not a complete copy and can alias another task or the live source.
    if (stat.isSymbolicLink()) throw new ProjectPublishError(`Project snapshot cannot include a symlink: ${entry.name}`)
    if (stat.isDirectory()) {
      await copyTree(from, to)
      continue
    }
    if (!stat.isFile()) throw new ProjectPublishError(`Unsupported project file: ${entry.name}`)
    await writeFile(to, await readFile(from), { mode: 0o444 })
  }
}

/**
 * Publish complete snapshots under one root and resolve the last committed version.
 */
export class ProjectPublisher {
  /**
   * @param share - Administrator mapping. Owners and readers are the initial grant set.
   */
  constructor(private readonly share: ProjectShare) {}

  /**
   * Read the last committed version, if one exists.
   * @returns The committed snapshot, or undefined when nothing has been published.
   */
  async current(): Promise<PublishedVersion | undefined> {
    try {
      const version = (await readFile(join(this.share.publishRoot, 'current'), 'utf8')).trim()
      if (!version) return undefined
      const path = await realpath(join(this.share.publishRoot, 'versions', version))
      return { version, path }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
  }

  /**
   * Copy the whole source, including guidelines, into the next version.
   * The current pointer moves only after that copy is in place.
   * @param actor - Person requesting refresh. Only a current owner is accepted.
   * @param owners - Current owner keys.
   * @returns The version that is now current.
   */
  async refresh(actor: VerifiedPerson, owners: readonly string[]): Promise<PublishedVersion> {
    const previous = await this.current()
    const version = `v${previous === undefined ? 1 : Number(previous.version.slice(1)) + 1}`
    return this.ensureVersion(actor, owners, version)
  }

  /**
   * Publish one allocated version, or adopt that directory when it is already complete.
   * A pointer that names a later version is left in place.
   * @param actor - Person requesting publication. Only a current owner is accepted.
   * @param owners - Current owner keys.
   * @param version - Allocated snapshot name, such as `v2`.
   * @returns The snapshot directory for `version`.
   */
  async ensureVersion(actor: VerifiedPerson, owners: readonly string[], version: string): Promise<PublishedVersion> {
    if (!owners.includes(personKey(actor))) throw new TaskAdmissionError('revoked', 'Only a current project owner can refresh')
    if (!/^v[1-9]\d*$/.test(version)) throw new ProjectPublishError(`Invalid snapshot version ${version}`)
    await assertCanonicalShare(this.share.sourcePath, this.share.publishRoot)
    await mkdir(this.share.publishRoot, { recursive: true, mode: 0o700 })
    const lockPath = join(this.share.publishRoot, '.refresh.lock')
    let lock: Awaited<ReturnType<typeof open>> | undefined
    try {
      lock = await open(lockPath, 'wx')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new ProjectPublishError('A project refresh is already running', true)
      }
      throw error
    }
    const staging = join(this.share.publishRoot, `.staging-${randomUUID()}`)
    try {
      const adopted = await this.finishVersion(version)
      if (adopted) return adopted
      await copyTree(await realpath(this.share.sourcePath), staging)
      const guidelines = join(staging, this.share.guidelinesFile)
      const guidelinesPath = await realpath(guidelines)
      const stagingRoot = await realpath(staging)
      if (!inside(stagingRoot, guidelinesPath)) throw new ProjectPublishError('Guidelines path must stay inside the snapshot')
      await readFile(guidelinesPath)
      let groupReadableFiles: string[] | undefined
      if (this.share.groupReadableFiles !== undefined) {
        const normalized: string[] = []
        let includesGuidelines = false
        for (const item of this.share.groupReadableFiles) {
          if (isAbsolute(item) || item.trim() === '') throw new ProjectPublishError(`Invalid group-readable path: ${item}`)
          const resolvedItem = await realpath(join(stagingRoot, item))
          if (!inside(stagingRoot, resolvedItem)) throw new ProjectPublishError(`Group-readable path escapes snapshot: ${item}`)
          const stat = await lstat(resolvedItem)
          if (!stat.isFile()) throw new ProjectPublishError(`Group-readable entry must be a file: ${item}`)
          const rel = relative(stagingRoot, resolvedItem)
          if (resolvedItem === guidelinesPath) includesGuidelines = true
          if (!normalized.includes(rel)) normalized.push(rel)
        }
        if (this.share.groupReadable === true && !includesGuidelines) {
          throw new ProjectPublishError('Group-readable file list must include the project guidelines file')
        }
        groupReadableFiles = normalized
      }
      const manifest: SnapshotManifest = {
        version, projectCode: this.share.projectCode,
        ...(this.share.projectTitle !== undefined ? { projectTitle: this.share.projectTitle } : {}),
        guidelines: this.share.guidelinesFile,
        groupReadable: this.share.groupReadable === true,
        ...(groupReadableFiles !== undefined ? { groupReadableFiles } : {}),
      }
      const manifestHandle = await open(join(staging, 'manifest.json'), 'w', 0o444)
      try {
        await manifestHandle.writeFile(JSON.stringify(manifest))
        await manifestHandle.sync()
      } finally {
        await manifestHandle.close()
      }
      const finalPath = join(this.share.publishRoot, 'versions', version)
      await mkdir(dirname(finalPath), { recursive: true })
      await rename(staging, finalPath)
      try {
        await writeCurrentPointer(this.share.publishRoot, version)
      } catch (error) {
        await rm(finalPath, { recursive: true, force: true })
        throw error
      }
      return { version, path: await realpath(finalPath) }
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    } finally {
      await lock.close()
      await rm(lockPath, { force: true })
    }
  }

  /**
   * Recognize a complete snapshot and move `current` forward when it names an older version.
   * An incomplete directory is left in place. The manifest is the publication evidence.
   * @param version - Allocated snapshot name.
   * @returns The snapshot when its manifest is present.
   */
  async adoptDurable(version: string): Promise<PublishedVersion | undefined> {
    if (!/^v[1-9]\d*$/.test(version)) return undefined
    if (!(await this.hasDurableVersion(version))) return undefined
    const dir = join(this.share.publishRoot, 'versions', version)
    const path = await realpath(dir)
    const root = await realpath(this.share.publishRoot)
    if (!inside(root, path)) return undefined
    const current = await this.current()
    const currentNumber = current === undefined ? 0 : Number(current.version.slice(1))
    if (currentNumber < Number(version.slice(1))) await writeCurrentPointer(this.share.publishRoot, version)
    return { version, path }
  }

  /**
   * Whether `version` has a complete manifest. A process kill can leave the directory without the pointer.
   * @param version - Allocated snapshot name.
   * @returns True when the snapshot directory is complete.
   */
  async hasDurableVersion(version: string): Promise<boolean> {
    try {
      await readFile(join(this.share.publishRoot, 'versions', version, 'manifest.json'))
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
      throw error
    }
  }

  private async finishVersion(version: string): Promise<PublishedVersion | undefined> {
    const dir = join(this.share.publishRoot, 'versions', version)
    let stat: Awaited<ReturnType<typeof lstat>>
    try {
      stat = await lstat(dir)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined
    const path = await realpath(dir)
    const root = await realpath(this.share.publishRoot)
    if (!inside(root, path)) return undefined
    try {
      await readFile(join(path, 'manifest.json'))
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
      await rm(dir, { recursive: true, force: true })
      return undefined
    }
    const current = await this.current()
    const currentNumber = current === undefined ? 0 : Number(current.version.slice(1))
    if (currentNumber < Number(version.slice(1))) await writeCurrentPointer(this.share.publishRoot, version)
    return { version, path }
  }
}

async function writeCurrentPointer(root: string, version: string): Promise<void> {
  const pointer = join(root, 'current')
  const pointerTemp = `${pointer}.${randomUUID()}.tmp`
  try {
    await writeFile(pointerTemp, version, { mode: 0o644 })
    await rename(pointerTemp, pointer)
  } catch (error) {
    await rm(pointerTemp, { force: true }).catch((cleanup: unknown) => {
      if (!(cleanup instanceof Error) || !('code' in cleanup) || cleanup.code !== 'ENOENT') throw cleanup
    })
    throw error
  }
}

/**
 * Read and validate the immutable manifest of a committed snapshot directory.
 * Missing or malformed manifests fail closed as undefined.
 * @param snapshotPath - Canonical snapshot version directory.
 * @returns The validated manifest, or undefined when absent or unreadable.
 */
export async function readSnapshotManifest(snapshotPath: string): Promise<SnapshotManifest | undefined> {
  try {
    const parsed = snapshotManifestSchema.safeParse(JSON.parse(await readFile(join(snapshotPath, 'manifest.json'), 'utf8')))
    return parsed.success ? parsed.data : undefined
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return undefined
  }
}

/**
 * Read the pinned guidelines for a task. Instruction-only snapshots have no guidelines to read.
 * @param paths - Snapshot, draft and authorized files for this task.
 * @param legacyFile - Guidelines used by snapshots that predate the manifest.
 * @returns The authorized text, or an empty string for instruction-only releases.
 */
export async function readSnapshotGuidelines(paths: PinnedTaskPaths, legacyFile: string): Promise<string> {
  const manifest = await readSnapshotManifest(paths.snapshotPath)
  const file = manifest?.guidelines ?? legacyFile
  if (file === '') return ''
  const path = await confineTaskPath(paths, join(paths.snapshotPath, file), 'read')
  return readFile(path, 'utf8')
}

/**
 * Resolve a requested path and require it to stay inside the pinned snapshot or the task draft.
 * Relative paths resolve against the execution cwd. Writes are confined to the draft.
 * Symlinks are resolved before the check. Missing nested parents walk up to an existing ancestor.
 * @param paths - This task's pinned snapshot, private draft, and execution cwd.
 * @param requested - Caller-supplied path. It may be relative or absolute.
 * @param mode - Read may use the snapshot or the draft. Write may use only the draft.
 * @returns The canonical path.
 */
export async function confineTaskPath(paths: PinnedTaskPaths, requested: string, mode: 'read' | 'write'): Promise<string> {
  const snapshot = await realpath(paths.snapshotPath)
  const draft = await realpath(paths.draftPath)
  const cwd = await realpath(paths.cwd ?? draft)
  const allowed = mode === 'write' ? [draft] : [snapshot, draft]
  const candidate = isAbsolute(requested) ? requested : resolve(cwd, requested)
  const resolved = await canonicalPath(candidate)
  if (!allowed.some(root => inside(root, resolved))) {
    throw new TaskAdmissionError('path-denied', 'Path is outside this task')
  }
  if (mode === 'read' && paths.readableSnapshotFiles !== undefined && inside(snapshot, resolved) && !inside(draft, resolved)) {
    const allowedFiles = new Set<string>()
    for (const rel of paths.readableSnapshotFiles) {
      if (isAbsolute(rel) || rel.trim() === '') continue
      try {
        const canonicalFile = await realpath(join(snapshot, rel))
        if (inside(snapshot, canonicalFile)) allowedFiles.add(canonicalFile)
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
      }
    }
    if (!allowedFiles.has(resolved)) {
      throw new TaskAdmissionError('path-denied', 'Path is not approved for group reading')
    }
  }
  return resolved
}

/**
 * Require the published draft to stay inside the publish root after directory creation.
 * @param publishRoot - Administrator publish root.
 * @param draftPath - Newly created task draft.
 * @returns Canonical draft path.
 */
export async function canonicalDraft(publishRoot: string, draftPath: string): Promise<string> {
  const root = await realpath(publishRoot)
  const draft = await realpath(draftPath)
  if (!inside(root, draft)) throw new TaskAdmissionError('path-denied', 'Path is outside this task')
  return draft
}

async function assertCanonicalShare(sourcePath: string, publishRoot: string): Promise<void> {
  const sourceStat = await lstat(sourcePath)
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new ProjectPublishError('Project source must be a canonical directory')
  }
  await mkdir(publishRoot, { recursive: true, mode: 0o700 })
  const rootStat = await lstat(publishRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ProjectPublishError('Publish root must be a canonical directory')
  }
  const source = await realpath(sourcePath)
  const root = await realpath(publishRoot)
  if (inside(source, root) || inside(root, source)) {
    throw new ProjectPublishError('Publish root must not overlap the source')
  }
}

async function canonicalPath(requested: string): Promise<string> {
  const absolute = resolve(requested)
  try {
    return await realpath(absolute)
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    const parent = dirname(absolute)
    if (parent === absolute) throw new TaskAdmissionError('path-denied', 'Path is outside this task')
    const name = basename(absolute)
    if (name.length === 0 || name === '.' || name === '..') {
      throw new TaskAdmissionError('path-denied', 'Path is outside this task')
    }
    return join(await canonicalPath(parent), name)
  }
}
