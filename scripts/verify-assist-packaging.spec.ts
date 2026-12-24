import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { refreshPreparedMacOSApplication } from './desktop-macos-preparation.ts'
import { prepareDesktopMachO, verifyAssistHelperAfterSeal, verifyDesktopBundleSignatures } from './sign-desktop-macos.ts'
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
    const harnessAssistLib = join(
      resDir,
      'harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib',
    )
    mkdirSync(assistResDir, { recursive: true })
    mkdirSync(harnessAssistLib, { recursive: true })
    const supPath = join(harnessAssistLib, 'assist-supervisor.js')
    const wrkPath = join(harnessAssistLib, 'assist-worker.js')
    writeFileSync(supPath, 'export const sealedSupervisor = true\n')
    writeFileSync(wrkPath, 'export const sealedWorker = true\n')

    const buildRes = spawnSync(
      process.execPath,
      [
        BUILD_HELPER,
        '--out', helpersDir,
        '--resources-out', assistResDir,
        '--include-js', `../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js:${supPath}`,
        '--include-js', `../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js:${wrkPath}`,
      ],
      {
        encoding: 'utf8',
        timeout: 150_000,
      },
    )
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
    expect(() => { verifyDesktopBundleSignatures(app, 'internal') }).not.toThrow()
    expect(() => { verifyDesktopBundleSignatures(app, 'public', 'SYNTH12345') })
      .toThrow(/must not be ad-hoc signed|Developer ID|lacks required TeamIdentifier/)

    const assistCheck = verifyAssistHelperAfterSeal(app, 'internal')
    expect(assistCheck.helperIdentifier).toBe('com.octopus.dsh.assist-helper')
    expect(assistCheck.helperCdHash.length).toBeGreaterThanOrEqual(40)
    expect(assistCheck.nodeVerified).toBe(true)

    /* Verify bundled Node bytes remained untouched across prepare + outer seal + refresh. */
    expect(sha256(nodeCopy)).toBe(nodeShaBefore)

    /* Negative control 1: tampering with harness-lib assist-worker.js MUST fail verifyAssistHelperAfterSeal! */
    const origWrk = readFileSync(wrkPath, 'utf8')
    writeFileSync(wrkPath, 'export const tampered = true\n')
    expect(() => verifyAssistHelperAfterSeal(app, 'internal')).toThrow(/SHA-256 mismatch|--verify-seal/)
    writeFileSync(wrkPath, origWrk)

    /* Negative control 2: an extra unexpected binary in Contents/Helpers MUST fail! */
    const extraHelper = join(helpersDir, 'extra-helper')
    cpSync(join(helpersDir, 'octopus-assist-diagnostic-fixture'), extraHelper)
    expect(() => verifyAssistHelperAfterSeal(app, 'internal')).toThrow(/exactly octopus-assist-helper/)
    rmSync(extraHelper)

    /* Negative control 2b: a duplicate copy of octopus-assist-helper anywhere else inside .app MUST fail! */
    const dupDir = join(resDir, 'profile-plugins/dup')
    mkdirSync(dupDir, { recursive: true })
    const dupHelper = join(dupDir, 'octopus-assist-helper')
    cpSync(join(helpersDir, 'octopus-assist-helper'), dupHelper)
    expect(() => verifyAssistHelperAfterSeal(app, 'internal')).toThrow(/Duplicate assist helper/)
    rmSync(dupDir, { recursive: true, force: true })

    /* Verify neutral argv[1] ESM import check works on the sealed harness-lib paths. */
    const importCheck = spawnSync(
      nodeCopy,
      ['-e', 'await import(process.argv[2]); await import(process.argv[3]);', '--', 'verify-import', supPath, wrkPath],
      { encoding: 'utf8', env: {} },
    )
    expect(importCheck.status, importCheck.stderr).toBe(0)

    /* Negative control 3: replacing bundled Node with a signed diagnostic binary MUST fail! */
    cpSync(join(helpersDir, 'octopus-assist-diagnostic-fixture'), nodeCopy)
    expect(() => verifyAssistHelperAfterSeal(app, 'internal')).toThrow(/replaced with an assist helper|failed identity version check/)
    expect(() => verifyAssistHelperAfterSeal(app, 'internal', undefined, { allowBundledExecution: false }))
      .toThrow(/replaced with an assist helper/)
    cpSync(process.execPath, nodeCopy)

    /* Static-only verification passes without executing bundled Node or helper, and still rejects tampered manifest files. */
    const staticCheck = verifyAssistHelperAfterSeal(app, 'internal', undefined, { allowBundledExecution: false })
    expect(staticCheck.nodeVerified).toBe(true)
    writeFileSync(wrkPath, 'export const staticTamper = true\n')
    expect(() => verifyAssistHelperAfterSeal(app, 'internal', undefined, { allowBundledExecution: false }))
      .toThrow(/SHA-256 mismatch/)
    writeFileSync(wrkPath, origWrk)
    expect(verifyAssistHelperAfterSeal(app, 'internal').nodeVerified).toBe(true)

    /* Verify build-dmg.sh public signing phase uses --verify-assist-static (never executes bundled code while signing keychain is live)
       and excluded-baseline removes generated assist payloads. */
    const buildDmgSrc = readFileSync(join(REPO_ROOT, 'scripts/build-dmg.sh'), 'utf8')
    expect(buildDmgSrc).toContain('--verify-assist-static "$APP_BUNDLE" public')
    expect(buildDmgSrc).not.toContain('--verify-assist "$APP_BUNDLE" public')
    expect(buildDmgSrc).toContain('excluded-baseline')
    expect(buildDmgSrc).toContain('Contents/Helpers/octopus-assist-helper')
    const verifyBundleSrc = readFileSync(join(REPO_ROOT, 'scripts/verify-desktop-bundle.sh'), 'utf8')
    expect(verifyBundleSrc).toContain('Stale Octopus assistance payload detected in excluded-baseline bundle')
  }, 180_000)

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
