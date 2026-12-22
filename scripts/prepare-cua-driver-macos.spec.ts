import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertPinnedCuaDownloadUrl,
  CUA_DRIVER_PINNED_HTTPS_ORIGIN,
  CUA_DRIVER_UPSTREAM_AUTHORITY,
  CUA_DRIVER_UPSTREAM_IDENTIFIER,
  CUA_DRIVER_UPSTREAM_TEAM_ID,
  prepareVerifiedCuaDriver,
  verifyCuaDriverCodesign,
  verifyPreparedCuaDriverRoot,
  type SpawnSyncLike,
} from './prepare-cua-driver-macos.ts'

const REAL_OFFLINE_ARCHIVE = process.env.CUA_DRIVER_ARCHIVE?.trim() ?? ''
const REQUIRE_REAL_ARCHIVE_TEST = process.env.DSH_REQUIRE_REAL_CUA_ARCHIVE_TEST === '1'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function sha256Buf(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeMachOThinStub(cpu: 'arm64' | 'x86_64', extraTag = ''): Buffer {
  const header = Buffer.alloc(16)
  header.writeUInt32BE(0xcffaedfe, 0) // MH_MAGIC_64 (little-endian)
  header.writeUInt32LE(cpu === 'arm64' ? 0x0100000c : 0x01000007, 4)
  return Buffer.concat([header, Buffer.from(`stub-${cpu}-${extraTag}`)])
}

function makeMachOFatStub(): Buffer {
  const buf = Buffer.alloc(8 + 20 * 2)
  buf.writeUInt32BE(0xcafebabe, 0) // FAT_MAGIC
  buf.writeUInt32BE(2, 4)
  buf.writeUInt32BE(0x0100000c, 8) // arm64
  buf.writeUInt32BE(0x01000007, 28) // x86_64
  return Buffer.concat([buf, Buffer.from('stub-universal')])
}

function makeSyntheticPinEnv(root: string): {
  readonly repoNativeDir: string
  readonly archivePath: string
  readonly archiveBytes: Buffer
  readonly universalBytes: Buffer
  readonly arm64Bytes: Buffer
  readonly x64Bytes: Buffer
  readonly pinnedUrl: string
  readonly mockSpawn: SpawnSyncLike
} {
  const repoNativeDir = join(root, 'repo-native')
  mkdirSync(join(repoNativeDir, 'skills', 'cua-driver'), { recursive: true })
  const licenseText = 'MIT Synthetic Cua License\n'
  const noticesText = 'Synthetic Cua Notices\n'
  const skillText = '---\nname: cua-driver\n---\nSynthetic skill.\n'
  writeFileSync(join(repoNativeDir, 'CUA_LICENSE'), licenseText)
  writeFileSync(join(repoNativeDir, 'CUA_COMPONENT_NOTICES'), noticesText)
  writeFileSync(join(repoNativeDir, 'skills', 'cua-driver', 'SKILL.md'), skillText)

  const archiveBytes = Buffer.from('synthetic-darwin-universal-tar-gz-payload')
  const universalBytes = makeMachOFatStub()
  const arm64Bytes = makeMachOThinStub('arm64', 'v1')
  const x64Bytes = makeMachOThinStub('x86_64', 'v1')
  const pinnedUrl = `${CUA_DRIVER_PINNED_HTTPS_ORIGIN}cua-driver-rs-v0.28.0/cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz`

  const pinJson = {
    version: '0.28.0',
    repository: 'trycua/cua',
    releaseTag: 'cua-driver-rs-v0.28.0',
    license: { bytes: Buffer.byteLength(licenseText), sha256: sha256Buf(licenseText) },
    componentNotices: { bytes: Buffer.byteLength(noticesText), sha256: sha256Buf(noticesText) },
    skill: { bytes: Buffer.byteLength(skillText), sha256: sha256Buf(skillText) },
    archives: {
      'darwin-universal': {
        filename: 'cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz',
        url: pinnedUrl,
        bytes: archiveBytes.length,
        sha256: sha256Buf(archiveBytes),
      },
      'win32-x64': {
        filename: 'cua-driver-rs-0.28.0-windows-x86_64-binary.zip',
        url: `${CUA_DRIVER_PINNED_HTTPS_ORIGIN}cua-driver-rs-v0.28.0/cua-driver-rs-0.28.0-windows-x86_64-binary.zip`,
        bytes: 1,
        sha256: sha256Buf('w'),
      },
    },
    binaries: {
      'darwin-universal': { filename: 'cua-driver', bytes: universalBytes.length, sha256: sha256Buf(universalBytes) },
      'darwin-arm64': { filename: 'cua-driver', bytes: arm64Bytes.length, sha256: sha256Buf(arm64Bytes) },
      'darwin-x64': { filename: 'cua-driver', bytes: x64Bytes.length, sha256: sha256Buf(x64Bytes) },
      'win32-x64': { filename: 'cua-driver.exe', bytes: 1, sha256: sha256Buf('e') },
    },
  }
  writeFileSync(join(repoNativeDir, 'CUA_PIN.json'), `${JSON.stringify(pinJson, null, 2)}\n`)

  const archivePath = join(root, 'offline-cua.tar.gz')
  writeFileSync(archivePath, archiveBytes)

  const mockSpawn: SpawnSyncLike = (cmd, args) => {
    if (cmd === 'tar') {
      const cIdx = args.indexOf('-C')
      const outDir = cIdx !== -1 ? args[cIdx + 1] : undefined
      if (outDir !== undefined) {
        writeFileSync(join(outDir, 'cua-driver'), universalBytes)
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    if (cmd === 'lipo') {
      const thinArch = args[1]
      const outIdx = args.indexOf('-output')
      const outFile = outIdx !== -1 ? args[outIdx + 1] : undefined
      if (outFile !== undefined) {
        writeFileSync(outFile, thinArch === 'arm64' ? arm64Bytes : x64Bytes)
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    if (cmd === '/usr/bin/codesign') {
      if (args.includes('--verify')) {
        return { status: 0, stdout: '', stderr: 'valid on disk\n' }
      }
      const target = args[args.length - 1] ?? ''
      const content = existsSync(target) ? readFileSync(target) : Buffer.alloc(0)
      const isFat = content.length >= 4 && content.readUInt32BE(0) === 0xcafebabe
      const isArm = content.length >= 8 && content.readUInt32LE(4) === 0x0100000c
      const format = isFat
        ? 'Mach-O universal (x86_64 arm64)'
        : isArm
          ? 'Mach-O thin (arm64)'
          : 'Mach-O thin (x86_64)'
      const cdHash = sha256Buf(content).slice(0, 40)
      return {
        status: 0,
        stdout: '',
        stderr: [
          `Executable=${target}`,
          `Identifier=${CUA_DRIVER_UPSTREAM_IDENTIFIER}`,
          `Format=${format}`,
          `CDHash=${cdHash}`,
          'CodeDirectory v=20500 size=123 flags=0x10000(runtime) hashes=1+2',
          `Authority=${CUA_DRIVER_UPSTREAM_AUTHORITY}`,
          'Authority=Developer ID Certification Authority',
          'Authority=Apple Root CA',
          'Timestamp=Sep 11, 2026 at 10:00:00 AM',
          `TeamIdentifier=${CUA_DRIVER_UPSTREAM_TEAM_ID}`,
          '',
        ].join('\n'),
      }
    }
    return { status: 1, stdout: '', stderr: `unexpected command: ${cmd}` }
  }

  return { repoNativeDir, archivePath, archiveBytes, universalBytes, arm64Bytes, x64Bytes, pinnedUrl, mockSpawn }
}

describe('prepare-cua-driver-macos offline preparation and verification', () => {
  it('enforces pinned HTTPS release origin and rejects insecure or foreign URLs', () => {
    const valid = `${CUA_DRIVER_PINNED_HTTPS_ORIGIN}cua-driver-rs-v0.28.0/cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz`
    expect(assertPinnedCuaDownloadUrl(valid)).toBe(valid)
    expect(() => assertPinnedCuaDownloadUrl('http://github.com/trycua/cua/releases/download/v1/a.tar.gz')).toThrow(/https:\/\//)
    expect(() => assertPinnedCuaDownloadUrl('https://user:pass@github.com/trycua/cua/releases/download/v1/a.tar.gz')).toThrow(/credentials/)
    expect(() => assertPinnedCuaDownloadUrl('https://evil.example/trycua/cua/releases/download/v1/a.tar.gz')).toThrow(/must start with/)
    expect(() => assertPinnedCuaDownloadUrl('not-a-url')).toThrow(/Invalid pinned/)
  })

  it('refuses implicit/startup download, conflicting source options, and non-physical app-data paths', async () => {
    const root = makeTempDir('cua-prep-refusals-')
    const env = makeSyntheticPinEnv(root)
    const appData = join(root, 'app-data')

    await expect(prepareVerifiedCuaDriver({
      appDataDirectory: appData,
      arch: 'arm64',
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/automatic startup download is forbidden/)

    await expect(prepareVerifiedCuaDriver({
      appDataDirectory: appData,
      arch: 'arm64',
      archivePath: env.archivePath,
      allowPinnedDownload: true,
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/not both/)

    await expect(prepareVerifiedCuaDriver({
      appDataDirectory: 'relative/app-data',
      arch: 'arm64',
      archivePath: env.archivePath,
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/must be an absolute path/)

    const realDir = join(root, 'real-data')
    mkdirSync(realDir, { recursive: true })
    const linkedAppData = join(root, 'linked-data')
    symlinkSync(realDir, linkedAppData)
    await expect(prepareVerifiedCuaDriver({
      appDataDirectory: linkedAppData,
      arch: 'arm64',
      archivePath: env.archivePath,
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/physical directory, not a symlink/)
  })

  it('stages atomically from offline archive and explicit pinned HTTPS downloader with post-promotion verification', async () => {
    const root = makeTempDir('cua-prep-ok-')
    const env = makeSyntheticPinEnv(root)

    /* 1. Offline archive on arm64 -> runtimeSupported=true */
    const appDataArm = join(root, 'app-data-arm')
    const armRes = await prepareVerifiedCuaDriver({
      appDataDirectory: appDataArm,
      arch: 'arm64',
      archivePath: env.archivePath,
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })
    expect(armRes.ok).toBe(true)
    expect(armRes.target).toBe('darwin-arm64')
    expect(armRes.runtimeSupported).toBe(true)
    expect(armRes.sourceKind).toBe('offline-archive')
    expect(armRes.teamId).toBe(CUA_DRIVER_UPSTREAM_TEAM_ID)
    expect(armRes.binarySha256).toBe(sha256Buf(env.arm64Bytes))
    expect(readdirSync(join(appDataArm, 'runtimes')).filter(n => n.startsWith('.cua-prep-'))).toEqual([])
    if (process.platform !== 'win32') {
      expect(statSync(armRes.assetRoot).mode & 0o077).toBe(0)
    }

    /* 2. Explicit pinned HTTPS downloader on x64 -> runtimeSupported=false */
    const appDataX64 = join(root, 'app-data-x64')
    const requestedUrls: string[] = []
    const x64Res = await prepareVerifiedCuaDriver({
      appDataDirectory: appDataX64,
      arch: 'x64',
      allowPinnedDownload: true,
      repoNativeDir: env.repoNativeDir,
      downloadArchive: async (url, dest) => {
        requestedUrls.push(url)
        writeFileSync(dest, env.archiveBytes, { mode: 0o600 })
      },
      runSpawn: env.mockSpawn,
    })
    expect(requestedUrls).toEqual([env.pinnedUrl])
    expect(x64Res.target).toBe('darwin-x64')
    expect(x64Res.runtimeSupported).toBe(false)
    expect(x64Res.sourceKind).toBe('pinned-https')
    expect(x64Res.binarySha256).toBe(sha256Buf(env.x64Bytes))
    expect(readdirSync(join(appDataX64, 'runtimes')).filter(n => n.startsWith('.cua-prep-'))).toEqual([])
  })

  it('rejects tampered digests, wrong arch, ad-hoc/wrong-Team signatures, stale files, and cleans staging on failure', async () => {
    const root = makeTempDir('cua-prep-neg-')
    const env = makeSyntheticPinEnv(root)

    /* 1. Tampered archive bytes fail before extraction and leave zero staging residue or promoted dir */
    const badArchive = join(root, 'tampered.tar.gz')
    writeFileSync(badArchive, Buffer.concat([env.archiveBytes, Buffer.from('x')]))
    const appDataBadArc = join(root, 'app-bad-arc')
    await expect(prepareVerifiedCuaDriver({
      appDataDirectory: appDataBadArc,
      arch: 'arm64',
      archivePath: badArchive,
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/byte mismatch/)
    expect(existsSync(join(appDataBadArc, 'runtimes', 'desktop-operation'))).toBe(false)
    expect(readdirSync(join(appDataBadArc, 'runtimes')).filter(n => n.startsWith('.cua-prep-'))).toEqual([])

    /* 2. Wrong Mach-O slice architecture (x86_64 returned when arm64 expected) */
    const wrongArchSpawn: SpawnSyncLike = (cmd, args, opts) => {
      if (cmd === 'lipo') {
        const outIdx = args.indexOf('-output')
        const outFile = outIdx !== -1 ? args[outIdx + 1] : undefined
        if (outFile !== undefined) writeFileSync(outFile, env.x64Bytes)
        return { status: 0, stdout: '', stderr: '' }
      }
      return env.mockSpawn(cmd, args, opts)
    }
    const appDataWrongArch = join(root, 'app-wrong-arch')
    await expect(prepareVerifiedCuaDriver({
      appDataDirectory: appDataWrongArch,
      arch: 'arm64',
      archivePath: env.archivePath,
      repoNativeDir: env.repoNativeDir,
      runSpawn: wrongArchSpawn,
    })).rejects.toThrow(/mismatch|single-slice/)
    expect(existsSync(join(appDataWrongArch, 'runtimes', 'desktop-operation'))).toBe(false)
    expect(readdirSync(join(appDataWrongArch, 'runtimes')).filter(n => n.startsWith('.cua-prep-'))).toEqual([])

    /* 3. Ad-hoc signature, wrong Team ID, missing runtime flag, missing timestamp, and failed -R check */
    const stubBin = join(root, 'cua-driver-arm')
    writeFileSync(stubBin, env.arm64Bytes)
    const mutateDisplay = (replaceLine: string, withLine: string): SpawnSyncLike => (cmd, args, opts) => {
      const res = env.mockSpawn(cmd, args, opts)
      if (cmd === '/usr/bin/codesign' && args.includes('--display')) {
        return { ...res, stderr: res.stderr.replace(replaceLine, withLine) }
      }
      return res
    }
    expect(() => verifyCuaDriverCodesign(stubBin, 'arm64', {
      runSpawn: mutateDisplay('flags=0x10000(runtime)', 'flags=0x2(adhoc)'),
    })).toThrow(/must not be ad-hoc signed/)
    expect(() => verifyCuaDriverCodesign(stubBin, 'arm64', {
      runSpawn: mutateDisplay(`TeamIdentifier=${CUA_DRIVER_UPSTREAM_TEAM_ID}`, 'TeamIdentifier=WRONG12345'),
    })).toThrow(/missing TeamIdentifier=YCK386LBJ7/)
    expect(() => verifyCuaDriverCodesign(stubBin, 'arm64', {
      runSpawn: mutateDisplay(`Authority=${CUA_DRIVER_UPSTREAM_AUTHORITY}`, 'Authority=Developer ID Application: Spoof (WRONG12345)'),
    })).toThrow(/missing Authority=/)
    expect(() => verifyCuaDriverCodesign(stubBin, 'arm64', {
      runSpawn: mutateDisplay('flags=0x10000(runtime)', 'flags=0x0(none)'),
    })).toThrow(/hardened runtime/)
    expect(() => verifyCuaDriverCodesign(stubBin, 'arm64', {
      runSpawn: mutateDisplay('Timestamp=Sep 11, 2026 at 10:00:00 AM', ''),
    })).toThrow(/secure timestamp/)
    expect(() => verifyCuaDriverCodesign(stubBin, 'arm64', {
      runSpawn: (cmd, args, opts) => {
        if (cmd === '/usr/bin/codesign' && args.includes('-R')) {
          return { status: 1, stdout: '', stderr: 'test-requirement: code failed to satisfy specified code requirement(s)\n' }
        }
        return env.mockSpawn(cmd, args, opts)
      },
    })).toThrow(/Apple anchor/)

    /* 4. Post-promotion tampering, stale extra files, forbidden files, and symlinks MUST fail verifyPreparedCuaDriverRoot */
    const appDataPost = join(root, 'app-post')
    const prepared = await prepareVerifiedCuaDriver({
      appDataDirectory: appDataPost,
      arch: 'arm64',
      archivePath: env.archivePath,
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })

    const extraStale = join(prepared.assetRoot, 'stale-unverified.bin')
    writeFileSync(extraStale, 'stale')
    await expect(verifyPreparedCuaDriverRoot(prepared.assetRoot, 'arm64', {
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/Unexpected or stale unverified file/)
    rmSync(extraStale)

    const forbidden = join(prepared.assetRoot, 'cua-perception.dylib')
    writeFileSync(forbidden, 'bad')
    await expect(verifyPreparedCuaDriverRoot(prepared.assetRoot, 'arm64', {
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/Forbidden artifact/)
    rmSync(forbidden)

    const pinBackup = readFileSync(join(prepared.assetRoot, 'CUA_PIN.json'))
    writeFileSync(join(prepared.assetRoot, 'CUA_PIN.json'), '{"tampered":true}\n')
    await expect(verifyPreparedCuaDriverRoot(prepared.assetRoot, 'arm64', {
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })).rejects.toThrow(/does not match checked-in repository CUA_PIN.json/)
    writeFileSync(join(prepared.assetRoot, 'CUA_PIN.json'), pinBackup)

    /* Re-preparation over an existing dirty directory replaces it atomically and leaves clean inventory. */
    writeFileSync(extraStale, 'stale-before-reprep')
    const reprep = await prepareVerifiedCuaDriver({
      appDataDirectory: appDataPost,
      arch: 'arm64',
      archivePath: env.archivePath,
      repoNativeDir: env.repoNativeDir,
      runSpawn: env.mockSpawn,
    })
    expect(reprep.ok).toBe(true)
    expect(existsSync(extraStale)).toBe(false)
    expect(readdirSync(join(appDataPost, 'runtimes')).filter(n => n.startsWith('.cua-prep-'))).toEqual([])
  })

  it.each([false, true])('rolls back failed post-promotion verification without losing verified prior runtime or unrelated files (prior=%s)', async (hasPrior) => {
    const root = makeTempDir('cua-prep-rollback-')
    const env = makeSyntheticPinEnv(root)
    const appData = join(root, 'app-data')
    mkdirSync(join(appData, 'runtimes', 'unrelated-runtime'), { recursive: true })
    const unrelatedFile = join(appData, 'runtimes', 'unrelated-runtime', 'keep.txt')
    writeFileSync(unrelatedFile, 'preserve-me\n')

    const promotedBin = join(appData, 'runtimes', 'desktop-operation', 'cua-driver')
    if (hasPrior) {
      await prepareVerifiedCuaDriver({
        appDataDirectory: appData,
        arch: 'x64',
        archivePath: env.archivePath,
        repoNativeDir: env.repoNativeDir,
        runSpawn: env.mockSpawn,
      })
      expect(readFileSync(promotedBin).equals(env.x64Bytes)).toBe(true)
    }

    /* Fail codesign ONLY on the promoted destination path after staging checks already passed. */
    const failPostPromotionSpawn: SpawnSyncLike = (cmd, args, opts) => {
      if (cmd === '/usr/bin/codesign' && args[args.length - 1] === promotedBin && args.includes('--strict')) {
        return { status: 1, stdout: '', stderr: 'post promotion destination refusal' }
      }
      return env.mockSpawn(cmd, args, opts)
    }

    await expect(prepareVerifiedCuaDriver({
      appDataDirectory: appData,
      arch: 'arm64',
      archivePath: env.archivePath,
      repoNativeDir: env.repoNativeDir,
      runSpawn: failPostPromotionSpawn,
    })).rejects.toThrow(/post promotion destination refusal/)

    expect(readFileSync(unrelatedFile, 'utf8')).toBe('preserve-me\n')
    expect(readdirSync(join(appData, 'runtimes')).filter(n => n.startsWith('.cua-prep-'))).toEqual([])
    if (hasPrior) {
      expect(existsSync(promotedBin)).toBe(true)
      expect(readFileSync(promotedBin).equals(env.x64Bytes)).toBe(true)
    } else {
      expect(existsSync(join(appData, 'runtimes', 'desktop-operation'))).toBe(false)
    }
  })

  const realArchiveIt = REQUIRE_REAL_ARCHIVE_TEST
    ? it
    : it.runIf(process.platform === 'darwin' && REAL_OFFLINE_ARCHIVE !== '' && existsSync(REAL_OFFLINE_ARCHIVE))

  realArchiveIt(
    'statically stages and runs real macOS codesign Developer ID verification on pinned CUA_DRIVER_ARCHIVE without launching driver',
    async () => {
      expect(process.platform).toBe('darwin')
      expect(
        REAL_OFFLINE_ARCHIVE !== '' && existsSync(REAL_OFFLINE_ARCHIVE),
        'DSH_REQUIRE_REAL_CUA_ARCHIVE_TEST=1 requires an existing CUA_DRIVER_ARCHIVE path',
      ).toBe(true)
      const archiveShaBefore = sha256Buf(readFileSync(REAL_OFFLINE_ARCHIVE))
      const root = makeTempDir('cua-prep-real-static-')

      /* Verify real arm64 preparation against checked-in CUA_PIN.json and real /usr/bin/codesign (YCK386LBJ7). */
      const appDataArm = join(root, 'app-arm64')
      const armRes = await prepareVerifiedCuaDriver({
        appDataDirectory: appDataArm,
        arch: 'arm64',
        archivePath: REAL_OFFLINE_ARCHIVE,
      })
      expect(armRes.ok).toBe(true)
      expect(armRes.target).toBe('darwin-arm64')
      expect(armRes.runtimeSupported).toBe(true)
      expect(armRes.archiveBytes).toBe(43_487_545)
      expect(armRes.archiveSha256).toBe('aaaa29538fe7b1f103afb4eddeefe2dc137690f91f8074e333cfe0e76b49918d')
      expect(armRes.universalBytes).toBe(65_520_416)
      expect(armRes.universalSha256).toBe('e0d802a126a8fc90af74ef9cccd7dde5ba82feea26c3a2ad8c492ad1f444bb1e')
      expect(armRes.binaryBytes).toBe(31_621_920)
      expect(armRes.binarySha256).toBe('a29bfdcda708a28bdb0f844d9d360f3de0f5d0171eac29f2d3e82b45df08808a')
      expect(armRes.teamId).toBe('YCK386LBJ7')
      expect(readdirSync(join(appDataArm, 'runtimes')).filter(n => n.startsWith('.cua-prep-'))).toEqual([])

      /* Verify real x64 static staging + real Developer ID signature check while accurately reporting runtimeSupported=false. */
      const appDataX64 = join(root, 'app-x64')
      const x64Res = await prepareVerifiedCuaDriver({
        appDataDirectory: appDataX64,
        arch: 'x64',
        archivePath: REAL_OFFLINE_ARCHIVE,
      })
      expect(x64Res.ok).toBe(true)
      expect(x64Res.target).toBe('darwin-x64')
      expect(x64Res.runtimeSupported).toBe(false)
      expect(x64Res.binaryBytes).toBe(33_867_856)
      expect(x64Res.binarySha256).toBe('fbb88f2f703aca9c884b769e23416be303e90ebad7d3ab394234ed6a0e0b8363')
      expect(x64Res.teamId).toBe('YCK386LBJ7')

      /* Negative control on scratch copy: re-signing with ad-hoc signature MUST fail both codesign and digest gates! */
      const adhocResign = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', armRes.binaryPath], {
        encoding: 'utf8',
      })
      expect(adhocResign.status, adhocResign.stderr).toBe(0)
      expect(() => verifyCuaDriverCodesign(armRes.binaryPath, 'arm64')).toThrow(/Apple anchor|must not be ad-hoc/)
      await expect(verifyPreparedCuaDriverRoot(armRes.assetRoot, 'arm64')).rejects.toThrow(/mismatch/)

      /* Confirm read-only offline archive was never mutated. */
      expect(sha256Buf(readFileSync(REAL_OFFLINE_ARCHIVE))).toBe(archiveShaBefore)
      expect(dirname(armRes.assetRoot)).toBe(join(appDataArm, 'runtimes'))
      chmodSync(armRes.binaryPath, 0o700)
    },
    30_000,
  )
})
