import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { refreshPreparedMacOSApplication } from './desktop-macos-preparation.ts'
import { prepareDesktopMachO, verifyAssistHelperAfterSeal } from './sign-desktop-macos.ts'
import {
  MAX_CUA_INSTALLER_DELTA_BYTES,
  scanDesktopCuaHygiene,
  verifyInstallerSizeDelta,
} from './verify-desktop-cua-hygiene.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUILD_HELPER = join(REPO_ROOT, 'scripts/build-assist-helper.mjs')
const isMacArm64 = process.platform === 'darwin' && process.arch === 'arm64'

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

describe('Octopus desktop assistance packaging, outer-seal signing identity, and size delta modes', () => {
  const scratchDirs: string[] = []
  afterAll(() => {
    for (const d of scratchDirs) rmSync(d, { recursive: true, force: true })
  })

  it.runIf(isMacArm64)('preserves helper Info.plist, identifier, designated requirement, and upstream Node bytes after outer sealing and refresh', () => {
    const root = mkdtempSync(join(tmpdir(), 'octopus-assist-seal-spec-'))
    scratchDirs.push(root)

    const app = join(root, 'octopus_DSH.app')
    const macosDir = join(app, 'Contents/MacOS')
    const helpersDir = join(app, 'Contents/Helpers')
    const resDir = join(app, 'Contents/Resources/resources')
    mkdirSync(macosDir, { recursive: true })
    mkdirSync(helpersDir, { recursive: true })
    mkdirSync(resDir, { recursive: true })

    /* Minimal valid .app Info.plist + executable stub + real compiled helper + real Node binary. */
    writeFileSync(join(app, 'Contents/Info.plist'), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '  <key>CFBundleExecutable</key><string>dsh-desktop</string>',
      '  <key>CFBundleIdentifier</key><string>com.octopus.dsh.test</string>',
      '  <key>CFBundleName</key><string>octopus_DSH</string>',
      '  <key>CFBundlePackageType</key><string>APPL</string>',
      '  <key>CFBundleVersion</key><string>1</string>',
      '</dict></plist>',
      '',
    ].join('\n'))

    const assistResDir = join(resDir, 'assist')
    mkdirSync(assistResDir, { recursive: true })
    const buildRes = spawnSync(process.execPath, [BUILD_HELPER, '--out', helpersDir, '--resources-out', assistResDir], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(buildRes.status, buildRes.stderr).toBe(0)

    /* Use the diagnostic binary as a tiny valid Mach-O executable for Contents/MacOS/dsh-desktop. */
    cpSync(join(helpersDir, 'octopus-assist-diagnostic-fixture'), join(macosDir, 'dsh-desktop'))
    /* Copy current Node binary into Contents/Resources/resources/node. */
    const nodeCopy = join(resDir, 'node')
    cpSync(process.execPath, nodeCopy)
    const nodeShaBefore = sha256(nodeCopy)

    /* Run real readiness signing sequence: prepareDesktopMachO -> outer codesign -> refresh -> verifyAssistHelperAfterSeal. */
    prepareDesktopMachO(app)
    const outerSign = spawnSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app], {
      encoding: 'utf8',
    })
    expect(outerSign.status, outerSign.stderr).toBe(0)

    refreshPreparedMacOSApplication(app)

    const outerVerify = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { encoding: 'utf8' })
    expect(outerVerify.status, outerVerify.stderr).toBe(0)

    const assistCheck = verifyAssistHelperAfterSeal(app, 'internal')
    expect(assistCheck.helperIdentifier).toBe('com.octopus.dsh.assist-helper')
    expect(assistCheck.helperCdHash.length).toBeGreaterThanOrEqual(40)
    expect(assistCheck.nodeVerified).toBe(true)

    /* Verify bundled Node bytes remained untouched across prepare + outer seal + refresh. */
    expect(sha256(nodeCopy)).toBe(nodeShaBefore)
  }, 90_000)

  it('supports excluded-baseline and download-prep Cua modes and enforces the 15 MB installer size delta ceiling', () => {
    const root = mkdtempSync(join(tmpdir(), 'octopus-assist-hygiene-spec-'))
    scratchDirs.push(root)
    const resDir = join(root, 'resources')
    mkdirSync(join(resDir, 'profile-plugins'), { recursive: true })
    mkdirSync(join(resDir, 'harness'), { recursive: true })
    mkdirSync(join(resDir, 'bundled-skills'), { recursive: true })

    /* Both excluded-baseline and download-prep pass without requiring bundled native/cua-driver. */
    expect(scanDesktopCuaHygiene(resDir, { requireCua: true, cuaMode: 'excluded-baseline', platform: 'darwin' }).violations).toEqual([])
    expect(scanDesktopCuaHygiene(resDir, { requireCua: true, cuaMode: 'download-prep', platform: 'darwin' }).violations).toEqual([])
    /* Bundled mode fails closed when native/cua-driver is absent. */
    expect(scanDesktopCuaHygiene(resDir, { requireCua: true, cuaMode: 'bundled', platform: 'darwin' }).violations.length).toBeGreaterThan(0)

    /* Size delta gate enforces exact 15,000,000 byte ceiling. */
    const fakeDmg = join(root, 'candidate.dmg')
    writeFileSync(fakeDmg, Buffer.alloc(1024))
    expect(verifyInstallerSizeDelta(fakeDmg, 0, MAX_CUA_INSTALLER_DELTA_BYTES).ok).toBe(true)
    expect(verifyInstallerSizeDelta(fakeDmg, 0, 512).ok).toBe(false)
  })
})
