/** Versioned identities for an assembled desktop artifact and its installed payload. */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { validateDesktopBuildIdentity, type DesktopBuildIdentity, type DesktopSourceState } from './desktop-build-identity.ts'

/** Inputs that identify one CI execution, independently of artifact names. */
export interface DesktopWorkflowIdentity {
  path: string
  commit: string
  runId: number
  attempt: number
  artifactName: string
}
/** Identity recorded outside the signed artifact, whose bytes cannot contain their own digest. */
export interface DesktopReleaseManifest {
  schemaVersion: 1
  mode: 'internal' | 'public'
  repository: string
  ref: string
  release: DesktopBuildIdentity
  /** Modification flags from the complete build and packaging checkout. */
  sourceState: DesktopSourceState
  /** Executable version from apps/desktop/src-tauri/tauri.conf.json. */
  shellVersion: string
  target: 'windows-x64' | 'macos-arm64' | 'macos-x64'
  payloadSha256: string
  artifact: { name: string; bytes: number; sha256: string }
  workflow?: DesktopWorkflowIdentity
}
/**
 * Read the executable version from the Tauri configuration used by the installer.
 * @param root - source checkout root.
 * @returns shell version, independently of the JavaScript and Harness packages.
 */
export function desktopShellVersion(root: string): string {
  const config: unknown = JSON.parse(readFileSync(join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'))
  if (typeof config !== 'object' || config === null || !('version' in config)
    || typeof config.version !== 'string' || config.version.trim() === '') {
    throw new Error('Missing or invalid Tauri shell version')
  }
  return config.version
}
/** Compute the size and digest from the actual final artifact bytes. @param path - artifact file. @returns observed bytes and hash. */
export function artifactDigest(path: string): DesktopReleaseManifest['artifact'] {
  if (!lstatSync(path).isFile()) throw new Error(`Artifact must be a regular file: ${path}`)
  const data = readFileSync(path)
  return { name: basename(path), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
}
/**
 * Hash file bytes and contained relative symlinks without hashing directory aliases twice.
 * @param root - payload directory, not a symlink.
 * @returns deterministic tree digest; invalid or cyclic links are refused.
 */
export function payloadDigest(root: string): string {
  if (!lstatSync(root).isDirectory()) throw new Error(`Payload root must be a directory: ${root}`)
  const physicalRoot = realpathSync(root)
  const hash = createHash('sha256')
  const contained = (path: string): boolean => {
    const local = relative(physicalRoot, path)
    return local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
  }
  const directories = new Set<string>()
  const active = new Set<string>()
  const validateDirectory = (dir: string): void => {
    if (active.has(dir)) throw new Error(`Payload directory links form a cycle: ${dir}`)
    if (directories.has(dir)) return
    active.add(dir)
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      let target = path
      let stat = lstatSync(path)
      if (stat.isSymbolicLink()) {
        const literal = readlinkSync(path)
        if (isAbsolute(literal) || !contained(resolve(dirname(path), literal))) {
          throw new Error(`Payload link leaves its root: ${path}`)
        }
        target = realpathSync(path)
        if (!contained(target)) throw new Error(`Payload link leaves its root: ${path}`)
        stat = lstatSync(target)
      }
      if (stat.isDirectory()) validateDirectory(target)
      else if (!stat.isFile()) throw new Error(`Unsupported payload entry: ${path}`)
    }
    active.delete(dir)
    directories.add(dir)
  }
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const local = relative(physicalRoot, path).replaceAll('\\', '/')
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) {
        hash.update(JSON.stringify([local, 'symlink', readlinkSync(path)])).update('\n')
      } else if (stat.isDirectory()) visit(path)
      else if (stat.isFile()) {
        const bytes = readFileSync(path)
        hash.update(JSON.stringify([local, bytes.length])).update('\n').update(bytes)
      } else throw new Error(`Unsupported payload entry: ${path}`)
    }
  }
  validateDirectory(physicalRoot)
  visit(physicalRoot)
  return hash.digest('hex')
}
/** Approved fork release repositories (`AlataChan/octopus_DSH` origin and `AlataChan/deepseek-harness`). */
export const ALLOWED_DESKTOP_REPOSITORIES: ReadonlySet<string> = new Set([
  'AlataChan/octopus_DSH',
  'AlataChan/deepseek-harness',
])

/** Parse an untrusted release record. @param value - JSON decoded from disk or a release asset. @returns validated manifest. */
export function validateReleaseManifest(value: unknown): DesktopReleaseManifest {
  if (typeof value !== 'object' || value === null) throw new Error('Manifest must be an object')
  const v = value as Record<string, unknown>
  const text = (key: string): string => {
    if (typeof v[key] !== 'string' || v[key] === '') throw new Error(`Manifest ${key} is required`)
    return v[key]
  }
  if (v.schemaVersion !== 1 || (v.mode !== 'internal' && v.mode !== 'public')) throw new Error('Unsupported manifest version or mode')
  const target = text('target')
  if (target !== 'windows-x64' && target !== 'macos-arm64' && target !== 'macos-x64') throw new Error('Unsupported target')
  const repository = text('repository')
  if (!ALLOWED_DESKTOP_REPOSITORIES.has(repository)) throw new Error('Only the fork release repository is allowed')
  const payloadSha256 = text('payloadSha256')
  if (!/^[a-f0-9]{64}$/.test(payloadSha256)) throw new Error('Invalid payload digest')
  if (typeof v.artifact !== 'object' || v.artifact === null) throw new Error('Missing artifact')
  const a = v.artifact as Record<string, unknown>
  if (typeof a.name !== 'string' || a.name !== basename(a.name) || !/^[A-Za-z0-9._-]+$/.test(a.name)
    || typeof a.bytes !== 'number' || !Number.isSafeInteger(a.bytes) || a.bytes <= 0
    || typeof a.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.sha256)) throw new Error('Invalid artifact identity')
  let workflow: DesktopWorkflowIdentity | undefined
  if (v.workflow !== undefined) {
    if (typeof v.workflow !== 'object' || v.workflow === null) throw new Error('Invalid workflow')
    const w = v.workflow as Record<string, unknown>
    if (typeof w.path !== 'string' || !/^\.github\/workflows\/[a-z0-9-]+\.yml$/.test(w.path)
      || typeof w.commit !== 'string' || !/^[a-f0-9]{40}$/.test(w.commit)
      || typeof w.runId !== 'number' || !Number.isSafeInteger(w.runId) || w.runId <= 0
      || typeof w.attempt !== 'number' || !Number.isSafeInteger(w.attempt) || w.attempt <= 0
      || typeof w.artifactName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(w.artifactName)) throw new Error('Invalid workflow execution')
    workflow = { path: w.path, commit: w.commit, runId: w.runId, attempt: w.attempt, artifactName: w.artifactName }
  }
  if (typeof v.sourceState !== 'object' || v.sourceState === null
    || !('modifiedAtBuild' in v.sourceState) || typeof v.sourceState.modifiedAtBuild !== 'boolean'
    || !('modifiedAtPackaging' in v.sourceState) || typeof v.sourceState.modifiedAtPackaging !== 'boolean') {
    throw new Error('Manifest source modification flags are required')
  }
  const sourceState = { modifiedAtBuild: v.sourceState.modifiedAtBuild, modifiedAtPackaging: v.sourceState.modifiedAtPackaging }
  if (v.mode === 'public' && (sourceState.modifiedAtBuild || sourceState.modifiedAtPackaging)) {
    throw new Error('Public artifacts require clean build and packaging source')
  }
  const result: DesktopReleaseManifest = { schemaVersion: 1, mode: v.mode, repository, ref: text('ref'),
    sourceState, release: validateDesktopBuildIdentity(v.release), shellVersion: text('shellVersion'), target, payloadSha256,
    artifact: { name: a.name, bytes: a.bytes, sha256: a.sha256 }, ...(workflow === undefined ? {} : { workflow }) }
  if (result.mode === 'public' && workflow === undefined) throw new Error('Public artifacts require CI identity')
  if (workflow !== undefined && workflow.commit !== result.release.commit) throw new Error('Workflow and source commits differ')
  return result
}
