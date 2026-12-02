/**
 * Unit tests for `scripts/stage-cua-driver-assets.ts` and `scripts/verify-cua-driver-digest.ts`,
 * proving SHA-256 archive verification before extraction, exclusion of MPL-2.0/sidecar entries,
 * and unsigned vs signed digest checks.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { readCuaPin, stageCuaDriverAssets } from './stage-cua-driver-assets.ts'
import { verifyCuaDriverAssets } from './verify-cua-driver-digest.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const realPackageRoot = join(repoRoot, 'packages/experimental/desktop-operation')
const tempDirs: string[] = []

function sha256Buffer(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('stage-cua-driver-assets and verify-cua-driver-digest', () => {
  it('parses the canonical CUA_PIN.json manifest', async () => {
    const pin = await readCuaPin(join(realPackageRoot, 'native/CUA_PIN.json'))
    expect(pin.archives['darwin-universal'].sha256).toHaveLength(64)
    expect(pin.archives['win32-x64'].sha256).toHaveLength(64)
    expect(pin.binaries['darwin-arm64'].filename).toBe('cua-driver')
    expect(pin.binaries['win32-x64'].filename).toBe('cua-driver.exe')
  })

  it('rejects a tampered archive before extraction and stages only standalone cua-driver without MPL sidecars', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cua-stage-spec-'))
    tempDirs.push(dir)

    const fakePkg = join(dir, 'pkg')
    await mkdir(join(fakePkg, 'native/skills/cua-driver'), { recursive: true })
    const licenseBuf = Buffer.from('MIT License\n')
    const noticesBuf = Buffer.from('MPL-2.0 component source locations\n')
    const skillBuf = Buffer.from('---\nname: cua-driver\n---\n')
    const binBuf = Buffer.from('standalone-cua-driver-binary-payload')

    // Build a composite tar.gz containing BOTH standalone cua-driver AND forbidden MPL sidecars!
    const archiveSrc = join(dir, 'archive-src')
    await mkdir(archiveSrc, { recursive: true })
    await writeFile(join(archiveSrc, 'cua-driver'), binBuf)
    await writeFile(join(archiveSrc, 'cua_driver_node_runtime.node'), 'forbidden-mpl')
    await writeFile(join(archiveSrc, 'libcua_driver_sdk.dylib'), 'forbidden-dylib')

    const tarGz = join(dir, 'cua-universal.tar.gz')
    const tar = spawnSync(
      'tar',
      ['-czf', tarGz, '-C', archiveSrc, 'cua-driver', 'cua_driver_node_runtime.node', 'libcua_driver_sdk.dylib'],
      { encoding: 'utf8' },
    )
    expect(tar.status).toBe(0)
    const archiveBytes = await readFile(tarGz)

    const pinJson = {
      releaseTag: 'cua-driver-rs-v0.28.0',
      licenseId: 'MIT',
      archives: {
        'darwin-universal': {
          name: 'cua-universal.tar.gz',
          bytes: archiveBytes.length,
          sha256: sha256Buffer(archiveBytes),
        },
        'win32-x64': {
          name: 'cua-win.zip',
          bytes: 10,
          sha256: '0'.repeat(64),
        },
      },
      binaries: {
        'darwin-universal': {
          filename: 'cua-driver',
          bytes: binBuf.length,
          sha256: sha256Buffer(binBuf),
        },
        'darwin-arm64': {
          filename: 'cua-driver',
          bytes: binBuf.length,
          sha256: sha256Buffer(binBuf),
        },
        'darwin-x64': {
          filename: 'cua-driver',
          bytes: binBuf.length,
          sha256: sha256Buffer(binBuf),
        },
        'win32-x64': {
          filename: 'cua-driver.exe',
          bytes: binBuf.length,
          sha256: sha256Buffer(binBuf),
        },
      },
      componentNotices: { bytes: noticesBuf.length, sha256: sha256Buffer(noticesBuf) },
      license: { bytes: licenseBuf.length, sha256: sha256Buffer(licenseBuf) },
      skill: { bytes: skillBuf.length, sha256: sha256Buffer(skillBuf) },
    }
    await writeFile(join(fakePkg, 'native/CUA_COMPONENT_NOTICES'), noticesBuf)
    await writeFile(join(fakePkg, 'native/CUA_LICENSE'), licenseBuf)
    await writeFile(join(fakePkg, 'native/skills/cua-driver/SKILL.md'), skillBuf)
    await writeFile(join(fakePkg, 'native/CUA_PIN.json'), JSON.stringify(pinJson, null, 2))

    // 1. Tampered archive fails closed before extracting anything!
    const badArchive = join(dir, 'tampered.tar.gz')
    const tampered = Buffer.from(archiveBytes)
    tampered[0] = (tampered[0] ?? 0) ^ 0xff
    await writeFile(badArchive, tampered)
    const destBad = join(dir, 'dest-bad')
    await expect(
      stageCuaDriverAssets({
        archive: badArchive,
        dest: destBad,
        packageRoot: fakePkg,
        repoRoot,
        target: 'darwin-universal',
      }),
    ).rejects.toThrow(/digest mismatch/)
    expect(existsSync(destBad)).toBe(false)

    // The composite archive also contains native SDK helpers that the desktop preset excludes.
    const destOk = join(dir, 'dest-ok')
    await stageCuaDriverAssets({
      archive: tarGz,
      dest: destOk,
      packageRoot: fakePkg,
      repoRoot,
      target: 'darwin-universal',
    })
    expect((await stat(join(destOk, 'native/cua-driver'))).isFile()).toBe(true)
    expect(existsSync(join(destOk, 'native/cua_driver_node_runtime.node'))).toBe(false)
    expect(existsSync(join(destOk, 'native/libcua_driver_sdk.dylib'))).toBe(false)

    // 3. Unsigned verification passes; signed Mach-O verification refuses unsigned byte comparison!
    await verifyCuaDriverAssets({ root: destOk, target: 'darwin-universal', signed: false })
    await expect(
      verifyCuaDriverAssets({ root: destOk, target: 'darwin-universal', signed: true }),
    ).rejects.toThrow(/refusing to compare signed Mach-O bytes/)

    const noticePath = join(destOk, 'native/CUA_COMPONENT_NOTICES')
    expect(await readFile(noticePath)).toEqual(noticesBuf)
    await writeFile(noticePath, Buffer.alloc(noticesBuf.length))
    await expect(
      verifyCuaDriverAssets({ root: destOk, target: 'darwin-universal', signed: false }),
    ).rejects.toThrow(/CUA_COMPONENT_NOTICES digest mismatch/)
    await writeFile(noticePath, noticesBuf)

    // 4. Tampering with staged SKILL.md fails verifyCuaDriverAssets!
    await writeFile(join(destOk, 'native/skills/cua-driver/SKILL.md'), 'tampered')
    await expect(
      verifyCuaDriverAssets({ root: destOk, target: 'darwin-universal', signed: false }),
    ).rejects.toThrow(/mismatch/)
  })
})
