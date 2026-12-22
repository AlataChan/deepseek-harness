/**
 * Deterministic offline tests for the macOS compressed installer size delta CI gate
 * (`scripts/verify-macos-installer-delta.ts`, `scripts/build-dmg.sh`, and
 * `.github/workflows/desktop-macos.yml`).
 *
 * Uses inert private file trees and mocked shell tools only (no signing credentials,
 * no notarization, no real DMG builds, no network, no user data).
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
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
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { artifactDigest, payloadDigest, type DesktopReleaseManifest } from './desktop-release-manifest.ts'
import { MAX_CUA_INSTALLER_DELTA_BYTES } from './verify-desktop-cua-hygiene.mjs'
import {
  BASELINE_PROOF_KIND,
  CANDIDATE_META_KIND,
  recordCandidateDeltaMeta,
  recordInstallerBaselineProof,
  verifyInstallerDeltaGate,
  type CandidateCuaMode,
  type MacosDmgGenerator,
} from './verify-macos-installer-delta.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_NAME = '@deepseek-ai/dsh-experimental-desktop-operation'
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

function createSyntheticBundle(
  root: string,
  name: string,
  options: {
    readonly cuaMode: 'bundled' | 'download-prep' | 'excluded-baseline'
    readonly commit?: string
    readonly version?: string
    readonly modifiedAtBuild?: boolean
    readonly operatorReadinessResidue?: boolean
  },
): string {
  const app = join(root, `${name}.app`)
  const res = join(app, 'Contents/Resources/resources')
  const nativeDir = join(res, 'profile-plugins', PLUGIN_NAME, 'native')
  mkdirSync(nativeDir, { recursive: true })
  writeFileSync(join(nativeDir, 'CUA_PIN.json'), '{"version":"0.28.0"}\n')
  writeFileSync(join(nativeDir, 'PIN.json'), '{"version":"1.2.0"}\n')
  writeFileSync(join(nativeDir, 'agent-desktop'), 'stub-ad\n')
  writeFileSync(join(nativeDir, 'agent-desktop-macos-helper'), 'stub-ad-helper\n')
  if (options.cuaMode === 'bundled') {
    writeFileSync(join(nativeDir, 'cua-driver'), 'stub-cua-driver\n')
  }
  if (options.cuaMode !== 'excluded-baseline') {
    mkdirSync(join(app, 'Contents/Helpers'), { recursive: true })
    mkdirSync(join(res, 'assist'), { recursive: true })
    writeFileSync(join(app, 'Contents/Helpers/octopus-assist-helper'), 'stub-assist-helper\n')
    writeFileSync(join(res, 'assist/manifest.json'), JSON.stringify({
      schemaVersion: 1,
      ...(options.operatorReadinessResidue ? { sealedDiagnosticProfile: 'p0-two-window-fixture-v1' } : {}),
      files: {},
    }))
  }
  const release = { version: options.version ?? '0.2.1-alpha.1', commit: options.commit ?? 'a'.repeat(40) }
  const sourceState = { modifiedAtBuild: options.modifiedAtBuild ?? false, modifiedAtPackaging: false }
  writeFileSync(join(res, 'node'), 'synthetic-node-v24.14.0-binary\n')
  writeFileSync(join(res, 'build-info.json'), JSON.stringify({ release, sourceState, runtimeVersion: release.version }))
  return app
}

interface FixturePair {
  readonly root: string
  readonly distDir: string
  readonly baselineDir: string
  readonly tauriBin: string
  readonly candidateApp: string
  readonly baselineApp: string
  readonly candidateDmg: string
  readonly candidateManifest: string
  readonly candidateMeta: string
  readonly baselineDmg: string
  readonly baselineProof: string
}

function createComparablePair(options: {
  readonly cuaMode: CandidateCuaMode
  readonly mode: 'internal' | 'public'
  readonly baselineBytes: number
  readonly candidateBytes: number
  readonly generator?: MacosDmgGenerator
  readonly commit?: string
  readonly version?: string
  readonly candidateAppCuaMode?: 'bundled' | 'download-prep' | 'excluded-baseline'
  readonly operatorReadinessResidue?: boolean
}): FixturePair {
  const root = makeTempDir('installer-delta-pair-')
  const distDir = join(root, 'dist')
  const baselineDir = join(root, 'private-baseline')
  const metaDir = join(root, 'private-meta')
  mkdirSync(distDir, { recursive: true })
  mkdirSync(baselineDir, { recursive: true, mode: 0o700 })
  mkdirSync(metaDir, { recursive: true, mode: 0o700 })

  const tauriBin = join(root, 'dsh-desktop')
  writeFileSync(tauriBin, 'synthetic-tauri-release-binary-v1\n')

  const commit = options.commit ?? 'a'.repeat(40)
  const version = options.version ?? '0.2.1-alpha.1'
  const generator: MacosDmgGenerator = options.generator ?? 'create-dmg'

  const baselineApp = createSyntheticBundle(root, 'baseline', {
    cuaMode: 'excluded-baseline',
    commit,
    version,
  })
  const candidateApp = createSyntheticBundle(root, 'candidate', {
    cuaMode: options.candidateAppCuaMode ?? options.cuaMode,
    commit,
    version,
    ...(options.operatorReadinessResidue === undefined ? {} : { operatorReadinessResidue: options.operatorReadinessResidue }),
  })

  const baselineDmg = join(baselineDir, `octopus_DSH-excluded-baseline-${options.mode}-macos-arm64.dmg`)
  const candidateDmg = join(
    distDir,
    options.mode === 'public' ? `octopus_DSH-${version}-macos-arm64.dmg` : 'octopus_DSH.dmg',
  )
  writeFileSync(baselineDmg, Buffer.alloc(options.baselineBytes, 0x42))
  writeFileSync(candidateDmg, Buffer.alloc(options.candidateBytes, 0x43))

  const baselineProof = `${baselineDmg}.baseline-proof.json`
  recordInstallerBaselineProof({
    dmgPath: baselineDmg,
    appPath: baselineApp,
    tauriBinaryPath: tauriBin,
    arch: 'arm64',
    mode: options.mode,
    dmgGenerator: generator,
    compressionFormat: 'UDZO',
    outPath: baselineProof,
    distDir,
  })

  const candidateMeta = join(metaDir, 'candidate.delta-meta.json')
  recordCandidateDeltaMeta({
    dmgPath: candidateDmg,
    appPath: candidateApp,
    tauriBinaryPath: tauriBin,
    cuaMode: options.cuaMode,
    arch: 'arm64',
    mode: options.mode,
    dmgGenerator: generator,
    compressionFormat: 'UDZO',
    outPath: candidateMeta,
    distDir,
  })

  const candResources = join(candidateApp, 'Contents/Resources/resources')
  const manifestObj: DesktopReleaseManifest = {
    schemaVersion: 1,
    mode: options.mode,
    repository: 'AlataChan/deepseek-harness',
    ref: 'refs/heads/release',
    sourceState: { modifiedAtBuild: false, modifiedAtPackaging: false },
    release: { version, commit },
    shellVersion: '0.2.1',
    target: 'macos-arm64',
    payloadSha256: payloadDigest(candResources),
    artifact: artifactDigest(candidateDmg),
    ...(options.mode === 'public' ? {
      workflow: {
        path: '.github/workflows/desktop-macos.yml',
        commit,
        runId: 99,
        attempt: 1,
        artifactName: 'octopus_DSH_DMG-arm64-99-1',
      },
    } : {}),
  }
  const candidateManifest = `${candidateDmg}.release.json`
  writeFileSync(candidateManifest, `${JSON.stringify(manifestObj, null, 2)}\n`)

  return {
    root,
    distDir,
    baselineDir,
    tauriBin,
    candidateApp,
    baselineApp,
    candidateDmg,
    candidateManifest,
    candidateMeta,
    baselineDmg,
    baselineProof,
  }
}

describe('macOS compressed installer size delta CI gate', () => {
  it('passes at exact 15,000,000 B threshold and fails at 15,000,001 B for both bundled and download-prep in internal and public modes', () => {
    const baseSize = 2_000_000
    for (const cuaMode of ['bundled', 'download-prep'] as const) {
      for (const mode of ['internal', 'public'] as const) {
        const exactOk = createComparablePair({
          cuaMode,
          mode,
          baselineBytes: baseSize,
          candidateBytes: baseSize + MAX_CUA_INSTALLER_DELTA_BYTES,
        })
        const report = verifyInstallerDeltaGate({
          candidateDmg: exactOk.candidateDmg,
          candidateManifest: exactOk.candidateManifest,
          candidateApp: exactOk.candidateApp,
          candidateMeta: exactOk.candidateMeta,
          baselineDmg: exactOk.baselineDmg,
          baselineProof: exactOk.baselineProof,
          baselineApp: exactOk.baselineApp,
          cuaMode,
          arch: 'arm64',
          mode,
          distDir: exactOk.distDir,
        })
        expect(report.ok).toBe(true)
        expect(report.cuaMode).toBe(cuaMode)
        expect(report.mode).toBe(mode)
        expect(report.baselineBytes).toBe(baseSize)
        expect(report.installerBytes).toBe(baseSize + MAX_CUA_INSTALLER_DELTA_BYTES)
        expect(report.deltaBytes).toBe(MAX_CUA_INSTALLER_DELTA_BYTES)
        expect(report.baselineDistributable).toBe(false)
        expect(report.hygieneOutput).toContain('cua-size-budget OK:')
        if (process.platform !== 'win32') {
          expect(statSync(exactOk.baselineProof).mode & 0o077).toBe(0)
          expect(statSync(exactOk.candidateMeta).mode & 0o077).toBe(0)
        }
      }
    }

    /* 1 byte over 15,000,000 B MUST fail for bundled (with explicit download-prep retry guidance) and download-prep. */
    const bundledOver = createComparablePair({
      cuaMode: 'bundled',
      mode: 'public',
      baselineBytes: baseSize,
      candidateBytes: baseSize + MAX_CUA_INSTALLER_DELTA_BYTES + 1,
    })
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: bundledOver.candidateDmg,
      candidateManifest: bundledOver.candidateManifest,
      candidateApp: bundledOver.candidateApp,
      candidateMeta: bundledOver.candidateMeta,
      baselineDmg: bundledOver.baselineDmg,
      baselineProof: bundledOver.baselineProof,
      baselineApp: bundledOver.baselineApp,
      cuaMode: 'bundled',
      arch: 'arm64',
      mode: 'public',
      distDir: bundledOver.distDir,
    })).toThrow(/Retry workflow explicitly with cua_mode=download-prep/)

    const dlOver = createComparablePair({
      cuaMode: 'download-prep',
      mode: 'internal',
      baselineBytes: baseSize,
      candidateBytes: baseSize + MAX_CUA_INSTALLER_DELTA_BYTES + 1,
    })
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: dlOver.candidateDmg,
      candidateManifest: dlOver.candidateManifest,
      candidateApp: dlOver.candidateApp,
      candidateMeta: dlOver.candidateMeta,
      baselineDmg: dlOver.baselineDmg,
      baselineProof: dlOver.baselineProof,
      baselineApp: dlOver.baselineApp,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      distDir: dlOver.distDir,
    })).toThrow(/exceeds 15000000 B/)
  })

  it('rejects missing, malformed, stale, world-readable, symlinked, dist-located, mixed-mode, and incomparable proofs', () => {
    const pair = createComparablePair({
      cuaMode: 'bundled',
      mode: 'internal',
      baselineBytes: 1_000_000,
      candidateBytes: 2_000_000,
    })
    const runGate = (overrides: Partial<Parameters<typeof verifyInstallerDeltaGate>[0]> = {}) => verifyInstallerDeltaGate({
      candidateDmg: pair.candidateDmg,
      candidateManifest: pair.candidateManifest,
      candidateApp: pair.candidateApp,
      candidateMeta: pair.candidateMeta,
      baselineDmg: pair.baselineDmg,
      baselineProof: pair.baselineProof,
      baselineApp: pair.baselineApp,
      cuaMode: 'bundled',
      arch: 'arm64',
      mode: 'internal',
      distDir: pair.distDir,
      ...overrides,
    })

    /* 1. Rejects non-arm64 and loosened maxDeltaBytes > 15,000,000. */
    expect(() => runGate({ arch: 'x64' })).toThrow(/applies only to arm64/)
    expect(() => runGate({ maxDeltaBytes: MAX_CUA_INSTALLER_DELTA_BYTES + 1 })).toThrow(/Invalid --max-delta-bytes/)

    /* 2. Rejects self-comparison and baseline inside dist/ or carrying .release.json. */
    expect(() => runGate({ baselineDmg: pair.candidateDmg })).toThrow(/distinct physical files/)
    const badDistBaseline = join(pair.distDir, 'octopus_DSH-excluded-baseline-internal-macos-arm64.dmg')
    writeFileSync(badDistBaseline, 'bad')
    expect(() => recordInstallerBaselineProof({
      dmgPath: badDistBaseline,
      appPath: pair.baselineApp,
      tauriBinaryPath: pair.tauriBin,
      arch: 'arm64',
      mode: 'internal',
      dmgGenerator: 'create-dmg',
      compressionFormat: 'UDZO',
      outPath: join(pair.baselineDir, 'p.json'),
      distDir: pair.distDir,
    })).toThrow(/outside product dist directory/)
    rmSync(badDistBaseline)

    writeFileSync(`${pair.baselineDmg}.release.json`, '{}')
    expect(() => runGate()).toThrow(/must never carry a release manifest/)
    rmSync(`${pair.baselineDmg}.release.json`)

    /* 3. Rejects missing proof, malformed JSON, world-readable proof, and symlinked proof. */
    const rawProof = readFileSync(pair.baselineProof, 'utf8')
    expect(() => runGate({ baselineProof: join(pair.baselineDir, 'missing.json') })).toThrow(/ENOENT/)
    writeFileSync(pair.baselineProof, '{not-json', { mode: 0o600 })
    expect(() => runGate()).toThrow()
    writeFileSync(pair.baselineProof, rawProof, { mode: 0o600 })

    if (process.platform !== 'win32') {
      chmodSync(pair.baselineProof, 0o644)
      expect(() => runGate()).toThrow(/owner-only \(0600\)/)
      chmodSync(pair.baselineProof, 0o600)
    }

    const linkedProof = join(pair.baselineDir, 'linked-proof.json')
    symlinkSync(pair.baselineProof, linkedProof)
    expect(() => runGate({ baselineProof: linkedProof })).toThrow(/not a symlink/)
    rmSync(linkedProof)

    /* 4. Rejects incomparable Git commit, Tauri binary SHA-256, mode, and DMG generator. */
    const parsedProof = JSON.parse(rawProof) as Record<string, unknown>
    const writeProof = (patch: Record<string, unknown>) => {
      writeFileSync(pair.baselineProof, `${JSON.stringify({ ...parsedProof, ...patch })}\n`, { mode: 0o600 })
    }
    writeProof({ tauriBinarySha256: 'f'.repeat(64) })
    expect(() => runGate()).toThrow(/Incomparable Tauri binary SHA-256/)
    writeProof({ dmgGenerator: 'hdiutil-udzo' })
    expect(() => runGate()).toThrow(/Incomparable DMG compression\/generator/)
    writeProof({ gitCommit: 'b'.repeat(40) })
    expect(() => runGate()).toThrow(/Incomparable Git commits/)
    writeProof({ mode: 'public' })
    expect(() => runGate()).toThrow(/incomparable with candidate/)
    writeProof({ distributable: true })
    expect(() => runGate()).toThrow(/immutable invariants/)
    writeFileSync(pair.baselineProof, rawProof, { mode: 0o600 })

    /* 5. Rejects stale/replaced baseline DMG bytes. */
    const origBaseBytes = readFileSync(pair.baselineDmg)
    writeFileSync(pair.baselineDmg, Buffer.alloc(1_000_005, 0x42))
    expect(() => runGate()).toThrow(/stale or tampered baseline/)
    writeFileSync(pair.baselineDmg, origBaseBytes)

    /* 6. Rejects baseline app carrying stale cua-driver or assist payload, and candidate with operator-readiness residue. */
    const staleBaseCua = join(pair.baselineApp, 'Contents/Resources/resources/profile-plugins', PLUGIN_NAME, 'native/cua-driver')
    writeFileSync(staleBaseCua, 'stale')
    expect(() => runGate()).toThrow(/payload digest does not match|disallowed payloads/)
    rmSync(staleBaseCua)

    /* 6b. Rejects operator-readiness residue both at candidate metadata recording AND at delta gate verification. */
    expect(() => createComparablePair({
      cuaMode: 'bundled',
      mode: 'internal',
      baselineBytes: 1_000_000,
      candidateBytes: 2_000_000,
      operatorReadinessResidue: true,
    })).toThrow(/operator-readiness residue/)

    const opPair = createComparablePair({
      cuaMode: 'bundled',
      mode: 'internal',
      baselineBytes: 1_000_000,
      candidateBytes: 2_000_000,
    })
    writeFileSync(
      join(opPair.candidateApp, 'Contents/Resources/resources/assist/manifest.json'),
      JSON.stringify({ schemaVersion: 1, sealedDiagnosticProfile: 'p0-two-window-fixture-v1', files: {} }),
    )
    const opManifest = JSON.parse(readFileSync(opPair.candidateManifest, 'utf8')) as Record<string, unknown>
    writeFileSync(
      opPair.candidateManifest,
      `${JSON.stringify({ ...opManifest, payloadSha256: payloadDigest(join(opPair.candidateApp, 'Contents/Resources/resources')) }, null, 2)}\n`,
    )
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: opPair.candidateDmg,
      candidateManifest: opPair.candidateManifest,
      candidateApp: opPair.candidateApp,
      candidateMeta: opPair.candidateMeta,
      baselineDmg: opPair.baselineDmg,
      baselineProof: opPair.baselineProof,
      baselineApp: opPair.baselineApp,
      cuaMode: 'bundled',
      arch: 'arm64',
      mode: 'internal',
      distDir: opPair.distDir,
    })).toThrow(/operator-readiness residue/)

    /* 7. Rejects mixed modes (bundled candidate missing cua-driver; download-prep candidate containing cua-driver). */
    const mixedBundled = createComparablePair({
      cuaMode: 'bundled',
      candidateAppCuaMode: 'download-prep',
      mode: 'internal',
      baselineBytes: 1_000_000,
      candidateBytes: 2_000_000,
    })
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: mixedBundled.candidateDmg,
      candidateManifest: mixedBundled.candidateManifest,
      candidateApp: mixedBundled.candidateApp,
      candidateMeta: mixedBundled.candidateMeta,
      baselineDmg: mixedBundled.baselineDmg,
      baselineProof: mixedBundled.baselineProof,
      baselineApp: mixedBundled.baselineApp,
      cuaMode: 'bundled',
      arch: 'arm64',
      mode: 'internal',
      distDir: mixedBundled.distDir,
    })).toThrow(/missing cua-driver/)

    const mixedDlPrep = createComparablePair({
      cuaMode: 'download-prep',
      candidateAppCuaMode: 'bundled',
      mode: 'internal',
      baselineBytes: 1_000_000,
      candidateBytes: 2_000_000,
    })
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: mixedDlPrep.candidateDmg,
      candidateManifest: mixedDlPrep.candidateManifest,
      candidateApp: mixedDlPrep.candidateApp,
      candidateMeta: mixedDlPrep.candidateMeta,
      baselineDmg: mixedDlPrep.baselineDmg,
      baselineProof: mixedDlPrep.baselineProof,
      baselineApp: mixedDlPrep.baselineApp,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      distDir: mixedDlPrep.distDir,
    })).toThrow(/disallowed bundled payloads/)

    /* 8. Rejects hard-linked alias, drifted mounted candidate sourceState, altered payload, and missing helper (controls5). */
    const aliasPair = createComparablePair({
      cuaMode: 'download-prep',
      candidateAppCuaMode: 'excluded-baseline',
      mode: 'internal',
      baselineBytes: 4096,
      candidateBytes: 8192,
    })
    rmSync(aliasPair.candidateDmg)
    linkSync(aliasPair.baselineDmg, aliasPair.candidateDmg)
    recordCandidateDeltaMeta({
      dmgPath: aliasPair.candidateDmg,
      appPath: aliasPair.baselineApp,
      tauriBinaryPath: aliasPair.tauriBin,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      dmgGenerator: 'create-dmg',
      compressionFormat: 'UDZO',
      outPath: aliasPair.candidateMeta,
      distDir: aliasPair.distDir,
    })
    const aliasManifest = JSON.parse(readFileSync(aliasPair.candidateManifest, 'utf8')) as Record<string, unknown>
    writeFileSync(
      aliasPair.candidateManifest,
      `${JSON.stringify({ ...aliasManifest, artifact: artifactDigest(aliasPair.candidateDmg) }, null, 2)}\n`,
    )
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: aliasPair.candidateDmg,
      candidateManifest: aliasPair.candidateManifest,
      candidateApp: aliasPair.candidateApp,
      candidateMeta: aliasPair.candidateMeta,
      baselineDmg: aliasPair.baselineDmg,
      baselineProof: aliasPair.baselineProof,
      baselineApp: aliasPair.baselineApp,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      distDir: aliasPair.distDir,
    })).toThrow(/distinct physical files/)

    const missingHelperDl = createComparablePair({
      cuaMode: 'download-prep',
      candidateAppCuaMode: 'excluded-baseline',
      mode: 'internal',
      baselineBytes: 4096,
      candidateBytes: 8192,
    })
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: missingHelperDl.candidateDmg,
      candidateManifest: missingHelperDl.candidateManifest,
      candidateApp: missingHelperDl.candidateApp,
      candidateMeta: missingHelperDl.candidateMeta,
      baselineDmg: missingHelperDl.baselineDmg,
      baselineProof: missingHelperDl.baselineProof,
      baselineApp: missingHelperDl.baselineApp,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      distDir: missingHelperDl.distDir,
    })).toThrow(/identical to excluded-baseline|missing required octopus-assist-helper/)

    const driftedCandPair = createComparablePair({
      cuaMode: 'download-prep',
      mode: 'internal',
      baselineBytes: 4096,
      candidateBytes: 8192,
    })
    const candInfoPath = join(driftedCandPair.candidateApp, 'Contents/Resources/resources/build-info.json')
    const candInfoObj = JSON.parse(readFileSync(candInfoPath, 'utf8')) as {
      release: Record<string, unknown>
      sourceState: { modifiedAtBuild: boolean; modifiedAtPackaging: boolean }
      runtimeVersion: string
    }
    candInfoObj.sourceState.modifiedAtPackaging = true
    writeFileSync(candInfoPath, JSON.stringify(candInfoObj))
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: driftedCandPair.candidateDmg,
      candidateManifest: driftedCandPair.candidateManifest,
      candidateApp: driftedCandPair.candidateApp,
      candidateMeta: driftedCandPair.candidateMeta,
      baselineDmg: driftedCandPair.baselineDmg,
      baselineProof: driftedCandPair.baselineProof,
      baselineApp: driftedCandPair.baselineApp,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      distDir: driftedCandPair.distDir,
    })).toThrow(/sourceState/)

    const mutatedCandPayload = createComparablePair({
      cuaMode: 'download-prep',
      mode: 'internal',
      baselineBytes: 4096,
      candidateBytes: 8192,
    })
    writeFileSync(join(mutatedCandPayload.candidateApp, 'Contents/Resources/resources/EXTRA'), 'drift')
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: mutatedCandPayload.candidateDmg,
      candidateManifest: mutatedCandPayload.candidateManifest,
      candidateApp: mutatedCandPayload.candidateApp,
      candidateMeta: mutatedCandPayload.candidateMeta,
      baselineDmg: mutatedCandPayload.baselineDmg,
      baselineProof: mutatedCandPayload.baselineProof,
      baselineApp: mutatedCandPayload.baselineApp,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      distDir: mutatedCandPayload.distDir,
    })).toThrow(/Mounted candidate payload digest does not match/)

    /* 9. Rejects divergent internal mounted Node binaries, then confirms original pair still passes cleanly. */
    const candNodePath = join(pair.candidateApp, 'Contents/Resources/resources/node')
    const origNode = readFileSync(candNodePath)
    const origManifest = readFileSync(pair.candidateManifest, 'utf8')
    writeFileSync(candNodePath, 'different-node-binary\n')
    const nodeManifest = JSON.parse(origManifest) as Record<string, unknown>
    writeFileSync(
      pair.candidateManifest,
      `${JSON.stringify({ ...nodeManifest, payloadSha256: payloadDigest(join(pair.candidateApp, 'Contents/Resources/resources')) }, null, 2)}\n`,
    )
    expect(() => runGate()).toThrow(/node binaries are not byte-identical/)
    writeFileSync(candNodePath, origNode)
    writeFileSync(pair.candidateManifest, origManifest)

    expect(runGate().ok).toBe(true)
    expect(BASELINE_PROOF_KIND).toBe('macos-installer-excluded-baseline-v1')
    expect(CANDIDATE_META_KIND).toBe('macos-installer-candidate-meta-v1')
  })

  it('rejects inconsistent runtimeVersion and missing/empty/symlinked Node across both internal and public modes with fully fresh receipts (controls6)', () => {
    type Variant =
      | 'ok'
      | 'different-runtime'
      | 'missing-runtime'
      | 'missing-cand-node'
      | 'missing-base-node'
      | 'empty-cand-node'
      | 'symlink-cand-node'
      | 'different-node'

    const buildFreshFromTemplate = (mode: 'internal' | 'public', cuaMode: CandidateCuaMode, variant: Variant) => {
      const root = makeTempDir(`controls6-${mode}-${variant}-`)
      const distDir = join(root, 'dist')
      const baselineDir = join(root, 'private-baseline')
      const metaDir = join(root, 'private-meta')
      mkdirSync(distDir, { recursive: true })
      mkdirSync(baselineDir, { recursive: true, mode: 0o700 })
      mkdirSync(metaDir, { recursive: true, mode: 0o700 })

      const tauriBin = join(root, 'dsh-desktop')
      writeFileSync(tauriBin, 'synthetic-tauri-release-binary-v1\n')
      const commit = 'a'.repeat(40)
      const version = '0.2.1-alpha.1'

      const template = createSyntheticBundle(root, 'pristine', { cuaMode: 'excluded-baseline', commit, version })
      const baselineApp = join(root, 'baseline.app')
      const candidateApp = join(root, 'candidate.app')
      cpSync(template, baselineApp, { recursive: true })
      cpSync(template, candidateApp, { recursive: true })

      const baseRes = join(baselineApp, 'Contents/Resources/resources')
      const candRes = join(candidateApp, 'Contents/Resources/resources')

      /* Populate candidate assistance + Cua mode payloads. */
      if (cuaMode === 'bundled') {
        writeFileSync(join(candRes, 'profile-plugins', PLUGIN_NAME, 'native/cua-driver'), 'stub-cua-driver\n')
      }
      mkdirSync(join(candidateApp, 'Contents/Helpers'), { recursive: true })
      writeFileSync(join(candidateApp, 'Contents/Helpers/octopus-assist-helper'), 'stub-assist-helper\n')
      mkdirSync(join(candRes, 'assist'), { recursive: true })
      writeFileSync(join(candRes, 'assist/manifest.json'), JSON.stringify({ schemaVersion: 1, files: {} }))

      /* In public mode, simulate independent Developer ID timestamp seals on Node (different bytes, both physical & non-empty). */
      if (mode === 'public') {
        writeFileSync(join(baseRes, 'node'), 'stub-node-v24-public-seal-baseline\n')
        writeFileSync(join(candRes, 'node'), 'stub-node-v24-public-seal-candidate\n')
      }

      /* Apply variant BEFORE recording receipts or generating fresh matching manifests. */
      if (variant === 'different-runtime') {
        const infoPath = join(candRes, 'build-info.json')
        const info = JSON.parse(readFileSync(infoPath, 'utf8')) as Record<string, unknown>
        info.runtimeVersion = '9.9.9'
        writeFileSync(infoPath, JSON.stringify(info))
      } else if (variant === 'missing-runtime') {
        const infoPath = join(baseRes, 'build-info.json')
        const info = JSON.parse(readFileSync(infoPath, 'utf8')) as Record<string, unknown>
        delete info.runtimeVersion
        writeFileSync(infoPath, JSON.stringify(info))
      } else if (variant === 'missing-cand-node') {
        rmSync(join(candRes, 'node'))
      } else if (variant === 'missing-base-node') {
        rmSync(join(baseRes, 'node'))
      } else if (variant === 'empty-cand-node') {
        writeFileSync(join(candRes, 'node'), '')
      } else if (variant === 'symlink-cand-node') {
        /* Internal relative symlink passes payloadDigest containment yet MUST be rejected by assertRegularNonEmptyFile. */
        rmSync(join(candRes, 'node'))
        symlinkSync('build-info.json', join(candRes, 'node'))
      } else if (variant === 'different-node') {
        writeFileSync(join(candRes, 'node'), 'stub-different-v23\n')
      }

      const baselineDmg = join(baselineDir, `octopus_DSH-excluded-baseline-${mode}-macos-arm64.dmg`)
      const candidateDmg = join(distDir, mode === 'public' ? `octopus_DSH-${version}-macos-arm64.dmg` : 'octopus_DSH.dmg')
      writeFileSync(baselineDmg, Buffer.alloc(8192, 0x42))
      writeFileSync(candidateDmg, Buffer.alloc(16384, 0x43))

      const candidateManifest = `${candidateDmg}.release.json`
      const manifestObj: DesktopReleaseManifest = {
        schemaVersion: 1,
        mode,
        repository: 'AlataChan/deepseek-harness',
        ref: 'refs/heads/release',
        sourceState: { modifiedAtBuild: false, modifiedAtPackaging: false },
        release: { version, commit },
        shellVersion: '0.2.1',
        target: 'macos-arm64',
        payloadSha256: payloadDigest(candRes),
        artifact: artifactDigest(candidateDmg),
        ...(mode === 'public' ? {
          workflow: {
            path: '.github/workflows/desktop-macos.yml',
            commit,
            runId: 101,
            attempt: 1,
            artifactName: 'octopus_DSH_DMG-arm64-101-1',
          },
        } : {}),
      }
      writeFileSync(candidateManifest, `${JSON.stringify(manifestObj, null, 2)}\n`)

      const baselineProof = `${baselineDmg}.baseline-proof.json`
      const candidateMeta = join(metaDir, 'candidate.delta-meta.json')
      const writeFreshManualReceipts = () => {
        const baseDigest = artifactDigest(baselineDmg)
        const candDigest = artifactDigest(candidateDmg)
        const tauriSha = artifactDigest(tauriBin).sha256
        writeFileSync(baselineProof, `${JSON.stringify({
          schemaVersion: 1,
          kind: BASELINE_PROOF_KIND,
          distributable: false,
          promotableToRelease: false,
          notarized: false,
          cuaMode: 'excluded-baseline',
          architecture: 'arm64',
          mode,
          gitCommit: commit,
          releaseVersion: version,
          sourceState: { modifiedAtBuild: false, modifiedAtPackaging: false },
          tauriBinarySha256: tauriSha,
          dmgGenerator: 'hdiutil-udzo',
          compressionFormat: 'UDZO',
          dmgPath: baselineDmg,
          dmgBytes: baseDigest.bytes,
          dmgSha256: baseDigest.sha256,
          payloadSha256: payloadDigest(baseRes),
        }, null, 2)}\n`, { mode: 0o600 })
        writeFileSync(candidateMeta, `${JSON.stringify({
          schemaVersion: 1,
          kind: CANDIDATE_META_KIND,
          cuaMode,
          architecture: 'arm64',
          mode,
          gitCommit: commit,
          releaseVersion: version,
          sourceState: { modifiedAtBuild: false, modifiedAtPackaging: false },
          tauriBinarySha256: tauriSha,
          dmgGenerator: 'hdiutil-udzo',
          compressionFormat: 'UDZO',
          dmgPath: candidateDmg,
          dmgBytes: candDigest.bytes,
          dmgSha256: candDigest.sha256,
        }, null, 2)}\n`, { mode: 0o600 })
      }

      return {
        distDir,
        tauriBin,
        baselineApp,
        candidateApp,
        baselineDmg,
        candidateDmg,
        candidateManifest,
        baselineProof,
        candidateMeta,
        writeFreshManualReceipts,
      }
    }

    /* 1. Positive fresh-template runs pass for internal download-prep and public bundled (distinct public Node seals). */
    for (const [mode, cuaMode] of [['internal', 'download-prep'], ['public', 'bundled']] as const) {
      const ok = buildFreshFromTemplate(mode, cuaMode, 'ok')
      recordInstallerBaselineProof({
        dmgPath: ok.baselineDmg,
        appPath: ok.baselineApp,
        tauriBinaryPath: ok.tauriBin,
        arch: 'arm64',
        mode,
        dmgGenerator: 'hdiutil-udzo',
        compressionFormat: 'UDZO',
        outPath: ok.baselineProof,
        distDir: ok.distDir,
      })
      recordCandidateDeltaMeta({
        dmgPath: ok.candidateDmg,
        appPath: ok.candidateApp,
        tauriBinaryPath: ok.tauriBin,
        cuaMode,
        arch: 'arm64',
        mode,
        dmgGenerator: 'hdiutil-udzo',
        compressionFormat: 'UDZO',
        outPath: ok.candidateMeta,
        distDir: ok.distDir,
      })
      const res = verifyInstallerDeltaGate({
        candidateDmg: ok.candidateDmg,
        candidateManifest: ok.candidateManifest,
        candidateApp: ok.candidateApp,
        candidateMeta: ok.candidateMeta,
        baselineDmg: ok.baselineDmg,
        baselineProof: ok.baselineProof,
        baselineApp: ok.baselineApp,
        cuaMode,
        arch: 'arm64',
        mode,
        distDir: ok.distDir,
      })
      expect(res.ok).toBe(true)
      expect(res.deltaBytes).toBe(8192)
    }

    /* 2. All controls6 reproductions + empty/symlink/missing-base Node fail at both recording and standalone verify-delta! */
    const rejectedVariants: ReadonlyArray<{ readonly variant: Variant; readonly pattern: RegExp }> = [
      { variant: 'different-runtime', pattern: /runtimeVersion \(9\.9\.9\) must equal release\.version/ },
      { variant: 'missing-runtime', pattern: /Missing or empty runtimeVersion/ },
      { variant: 'missing-cand-node', pattern: /ENOENT/ },
      { variant: 'missing-base-node', pattern: /ENOENT/ },
      { variant: 'empty-cand-node', pattern: /non-empty regular file/ },
      { variant: 'symlink-cand-node', pattern: /physical regular file, not a symlink/ },
    ]
    for (const [mode, cuaMode] of [['internal', 'download-prep'], ['public', 'bundled']] as const) {
      for (const { variant, pattern } of rejectedVariants) {
        const fx = buildFreshFromTemplate(mode, cuaMode, variant)
        /* Record step itself refuses inconsistent runtime/Node inputs. */
        if (variant === 'missing-runtime' || variant === 'missing-base-node') {
          expect(() => recordInstallerBaselineProof({
            dmgPath: fx.baselineDmg,
            appPath: fx.baselineApp,
            tauriBinaryPath: fx.tauriBin,
            arch: 'arm64',
            mode,
            dmgGenerator: 'hdiutil-udzo',
            compressionFormat: 'UDZO',
            outPath: fx.baselineProof,
            distDir: fx.distDir,
          }), `record baseline ${mode}/${variant}`).toThrow(pattern)
        } else {
          expect(() => recordCandidateDeltaMeta({
            dmgPath: fx.candidateDmg,
            appPath: fx.candidateApp,
            tauriBinaryPath: fx.tauriBin,
            cuaMode,
            arch: 'arm64',
            mode,
            dmgGenerator: 'hdiutil-udzo',
            compressionFormat: 'UDZO',
            outPath: fx.candidateMeta,
            distDir: fx.distDir,
          }), `record candidate ${mode}/${variant}`).toThrow(pattern)
        }
        /* Standalone verify-delta ALSO refuses independently even with freshly regenerated matching receipts! */
        fx.writeFreshManualReceipts()
        expect(() => verifyInstallerDeltaGate({
          candidateDmg: fx.candidateDmg,
          candidateManifest: fx.candidateManifest,
          candidateApp: fx.candidateApp,
          candidateMeta: fx.candidateMeta,
          baselineDmg: fx.baselineDmg,
          baselineProof: fx.baselineProof,
          baselineApp: fx.baselineApp,
          cuaMode,
          arch: 'arm64',
          mode,
          distDir: fx.distDir,
        }), `verify-delta ${mode}/${variant}`).toThrow(pattern)
      }
    }

    /* 3. Internal different-node with fully fresh matching receipts MUST still fail byte-identity check. */
    const diffInternal = buildFreshFromTemplate('internal', 'download-prep', 'different-node')
    diffInternal.writeFreshManualReceipts()
    expect(() => verifyInstallerDeltaGate({
      candidateDmg: diffInternal.candidateDmg,
      candidateManifest: diffInternal.candidateManifest,
      candidateApp: diffInternal.candidateApp,
      candidateMeta: diffInternal.candidateMeta,
      baselineDmg: diffInternal.baselineDmg,
      baselineProof: diffInternal.baselineProof,
      baselineApp: diffInternal.baselineApp,
      cuaMode: 'download-prep',
      arch: 'arm64',
      mode: 'internal',
      distDir: diffInternal.distDir,
    })).toThrow(/node binaries are not byte-identical/)
  })

  it.skipIf(process.platform === 'win32')('dry-runs build-dmg.sh DMG section with mocked tools proving excluded-baseline never notarizes or writes release manifests', () => {
    const buildSrc = readFileSync(join(REPO_ROOT, 'scripts/build-dmg.sh'), 'utf8')
    const dmgStart = buildSrc.indexOf('info "Creating DMG..."')
    const dmgEnd = buildSrc.indexOf('ok "Done! Distribute: $DMG_OUTPUT"', dmgStart)
    expect(dmgStart).toBeGreaterThan(0)
    expect(dmgEnd).toBeGreaterThan(dmgStart)
    const dmgSection = buildSrc.slice(dmgStart, dmgEnd + 'ok "Done! Distribute: $DMG_OUTPUT"'.length)

    /* Rejecting --cua-mode excluded-baseline --artifact-dir <repo>/dist happens up front in build-dmg.sh. */
    const distRefusal = spawnSync(
      'bash',
      ['scripts/build-dmg.sh', '--arch', 'arm64', '--cua-mode', 'excluded-baseline', '--artifact-dir', join(REPO_ROOT, 'dist'), '--prepare-only'],
      { encoding: 'utf8', cwd: REPO_ROOT },
    )
    expect(distRefusal.status).not.toBe(0)
    expect(distRefusal.stderr).toContain('Refusing to write excluded-baseline DMG inside product dist directory')

    const root = makeTempDir('build-dmg-dryrun-')
    const baseOutDir = join(root, 'private-baseline')
    const candOutDir = join(root, 'cand-dist')
    mkdirSync(baseOutDir, { recursive: true })
    mkdirSync(candOutDir, { recursive: true })
    const fakeBinDir = join(root, 'fake-bin')
    mkdirSync(fakeBinDir, { recursive: true })
    const traceFile = join(root, 'trace.log')

    const runMockedDmgSection = (env: Record<string, string>, mockOpts: {
      readonly useCreateDmg?: boolean
      readonly createDmgExit?: number
      readonly createDmgWritePlaceholder?: boolean
      readonly imageInfoFormat?: string
      readonly imageInfoExit?: number
    } = {}) => {
      writeFileSync(traceFile, '')
      const useCreateDmg = mockOpts.useCreateDmg === true
      const createDmgExit = mockOpts.createDmgExit ?? 0
      const createDmgWrite = mockOpts.createDmgWritePlaceholder === true
      const imageInfoFormat = mockOpts.imageInfoFormat ?? 'UDZO'
      const imageInfoExit = mockOpts.imageInfoExit ?? 0
      return spawnSync('bash', ['-c', `
set -euo pipefail
info() { :; }
ok() { printf 'OK:%s\\n' "$1" >> "$TRACE"; }
fail() { printf 'FAIL:%s\\n' "$1" >&2; exit 1; }
command() {
  if [[ "$1" == "-v" && "$2" == "create-dmg" ]]; then
    [[ "${useCreateDmg ? '1' : '0'}" == "1" ]]
    return $?
  fi
  builtin command "$@"
}
create-dmg() {
  printf 'create-dmg:%s\\n' "$*" >> "$TRACE"
  if [[ "${createDmgWrite ? '1' : '0'}" == "1" || "${String(createDmgExit)}" == "0" ]]; then
    printf 'synthetic-dmg-bytes' > "$DMG_OUTPUT"
  fi
  return ${String(createDmgExit)}
}
hdiutil() {
  printf 'hdiutil:%s\\n' "$*" >> "$TRACE"
  if [[ "$1" == "imageinfo" ]]; then
    if [[ "${String(imageInfoExit)}" != "0" ]]; then return ${String(imageInfoExit)}; fi
    printf 'Format: %s\\n' "${imageInfoFormat}"
    return 0
  fi
  local out="\${@: -1}"
  printf 'synthetic-dmg-bytes' > "$out"
}
codesign_mock() { printf 'codesign:%s\\n' "$*" >> "$TRACE"; }
xcrun() { printf 'xcrun:%s\\n' "$*" >> "$TRACE"; }
node() { printf 'node:%s\\n' "$*" >> "$TRACE"; }
${dmgSection.replaceAll('/usr/bin/codesign', 'codesign_mock')}
`], {
        encoding: 'utf8',
        env: {
          PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
          HOME: root,
          REPO_ROOT: root,
          APP_NAME: 'octopus_DSH',
          APP_BUNDLE: join(root, 'octopus_DSH.app'),
          RESOURCES: join(root, 'res'),
          ARCH: 'arm64',
          BUILD_MODE: 'public',
          DSH_MAC_SIGNING_IDENTITY: 'Developer ID Application: Synthetic',
          DSH_NOTARY_PROFILE: 'synthetic-notary',
          TRACE: traceFile,
          ...env,
        },
      })
    }

    /* 1. Public excluded-baseline signs DMG, verifies UDZO via hdiutil imageinfo, records baseline proof, NEVER notarizes! */
    const baseDmg = join(baseOutDir, 'octopus_DSH-excluded-baseline-public-macos-arm64.dmg')
    const baseRes = runMockedDmgSection({
      CUA_MODE: 'excluded-baseline',
      DMG_OUTPUT: baseDmg,
      DELTA_META_OUT: '',
    })
    expect(baseRes.status, baseRes.stderr).toBe(0)
    const baseTrace = readFileSync(traceFile, 'utf8')
    expect(baseTrace).toContain(`hdiutil:imageinfo ${baseDmg}`)
    expect(baseTrace).toContain('codesign:--force --sign Developer ID Application: Synthetic --timestamp')
    expect(baseTrace).not.toContain('xcrun:notarytool')
    expect(baseTrace).not.toContain('xcrun:stapler')
    expect(baseTrace).not.toContain('desktop-release-cli.ts manifest')
    expect(baseTrace).toContain('verify-macos-installer-delta.ts record-baseline-proof')
    expect(existsSync(`${baseDmg}.release.json`)).toBe(false)

    /* 2. Public bundled candidate with create-dmg passes explicit --format UDZO, verifies imageinfo, notarizes, and records meta. */
    const candDmg = join(candOutDir, 'octopus_DSH-0.2.1-macos-arm64.dmg')
    const candMetaOut = join(root, 'candidate.delta-meta.json')
    const candRes = runMockedDmgSection({
      CUA_MODE: 'bundled',
      DMG_OUTPUT: candDmg,
      DELTA_META_OUT: candMetaOut,
    }, { useCreateDmg: true, createDmgExit: 0, imageInfoFormat: 'UDZO' })
    expect(candRes.status, candRes.stderr).toBe(0)
    const candTrace = readFileSync(traceFile, 'utf8')
    expect(candTrace).toContain('create-dmg:')
    expect(candTrace).toContain('--format UDZO')
    expect(candTrace).toContain(`hdiutil:imageinfo ${candDmg}`)
    expect(candTrace).toContain('xcrun:notarytool submit')
    expect(candTrace).toContain('xcrun:stapler staple')
    expect(candTrace).toContain('desktop-release-cli.ts manifest')
    expect(candTrace).toContain('verify-macos-installer-delta.ts record-candidate-meta')
    expect(candTrace).toContain(`--out ${candMetaOut}`)

    /* 3. controls5 #2: failed create-dmg (exit 43 with/without placeholder) removes output, fails loud, and never signs/records! */
    for (const cuaMode of ['excluded-baseline', 'bundled'] as const) {
      for (const writePlaceholder of [true, false]) {
        const failDmg = join(baseOutDir, `fail-${cuaMode}-${String(writePlaceholder)}.dmg`)
        const failRes = runMockedDmgSection({
          CUA_MODE: cuaMode,
          DMG_OUTPUT: failDmg,
          DELTA_META_OUT: candMetaOut,
        }, { useCreateDmg: true, createDmgExit: 43, createDmgWritePlaceholder: writePlaceholder })
        expect(failRes.status).not.toBe(0)
        expect(existsSync(failDmg)).toBe(false)
        const failTrace = readFileSync(traceFile, 'utf8')
        expect(failTrace).not.toContain('hdiutil:create')
        expect(failTrace).not.toContain('codesign:')
        expect(failTrace).not.toContain('xcrun:')
        expect(failTrace).not.toContain('record-baseline-proof')
        expect(failTrace).not.toContain('record-candidate-meta')
      }
    }

    /* 4. Non-UDZO format or failing hdiutil imageinfo MUST remove output and refuse signing/notarization/metadata! */
    for (const badInfo of [{ imageInfoFormat: 'UDRW', imageInfoExit: 0 }, { imageInfoFormat: 'UDZO', imageInfoExit: 1 }]) {
      const badFmtDmg = join(candOutDir, `bad-fmt-${badInfo.imageInfoFormat}-${String(badInfo.imageInfoExit)}.dmg`)
      const badFmtRes = runMockedDmgSection({
        CUA_MODE: 'bundled',
        DMG_OUTPUT: badFmtDmg,
        DELTA_META_OUT: candMetaOut,
      }, { useCreateDmg: true, createDmgExit: 0, ...badInfo })
      expect(badFmtRes.status).not.toBe(0)
      expect(existsSync(badFmtDmg)).toBe(false)
      const badTrace = readFileSync(traceFile, 'utf8')
      expect(badTrace).not.toContain('xcrun:notarytool')
      expect(badTrace).not.toContain('record-candidate-meta')
    }
  })

  it('wires .github/workflows/desktop-macos.yml so delta gate runs after keychain removal, before upload, and never uploads excluded-baseline', () => {
    interface Step { name?: string; run?: string; if?: string; uses?: string; with?: Record<string, string> }
    interface Workflow { jobs: { 'build-dmg': { steps: Step[] } } }
    const wf = yaml.load(readFileSync(join(REPO_ROOT, '.github/workflows/desktop-macos.yml'), 'utf8')) as Workflow
    const steps = wf.jobs['build-dmg'].steps

    const prepareIdx = steps.findIndex(s => s.name === 'Assemble and verify application before importing credentials')
    const importIdx = steps.findIndex(s => s.name === 'Import public Developer ID and notary credentials')
    const signIdx = steps.findIndex(s => s.name === 'Assemble DMG with freshly frozen sidecar')
    const cleanupIdx = steps.findIndex(s => s.name === 'Remove public macOS signing keychain')
    const mountedIdx = steps.findIndex(s => s.name === 'Verify mounted desktop bundle')
    const deltaIdx = steps.findIndex(s => s.name === 'Verify compressed installer size delta against excluded-baseline')
    const uploadIdx = steps.findIndex(s => s.name === 'Upload the disk image')

    expect(prepareIdx).toBeGreaterThan(-1)
    expect(importIdx).toBeGreaterThan(prepareIdx)
    expect(signIdx).toBeGreaterThan(importIdx)
    expect(cleanupIdx).toBeGreaterThan(signIdx)
    expect(mountedIdx).toBeGreaterThan(cleanupIdx)
    expect(deltaIdx).toBeGreaterThan(mountedIdx)
    expect(uploadIdx).toBeGreaterThan(deltaIdx)

    const prepareRun = steps[prepareIdx]?.run ?? ''
    expect(prepareRun).toContain('--cua-mode excluded-baseline')
    expect(prepareRun).toContain('--prepare-only')
    expect(prepareRun).not.toContain('--assist-operator-readiness')

    const signRun = steps[signIdx]?.run ?? ''
    expect(signRun).toContain('--cua-mode excluded-baseline')
    expect(signRun).toContain('--sign-prepared')
    expect(signRun).toContain('--delta-meta-out "$DSH_CANDIDATE_DELTA_META"')
    expect(signRun).not.toContain('--assist-operator-readiness')

    const deltaStep = steps[deltaIdx]
    expect(deltaStep?.if).toBe("inputs.architecture != 'x64' && inputs.cua_mode != 'excluded-baseline'")
    const deltaRun = deltaStep?.run ?? ''
    expect(deltaRun).not.toContain('|| true')
    expect(deltaRun).toContain('verify-desktop-bundle.sh')
    expect(deltaRun).toContain('--cua-mode excluded-baseline')
    expect(deltaRun).toContain('verify-macos-installer-delta.ts verify-delta')
    expect(deltaRun).toContain('--max-delta-bytes 15000000')

    const uploadStep = steps[uploadIdx]
    expect(uploadStep?.if).toBe("inputs.cua_mode != 'excluded-baseline'")
    expect(uploadStep?.with?.path).toContain('dist/*.dmg')
    expect(uploadStep?.with?.path).not.toContain('baseline')

    const prebuildTests = steps.find(s => s.run?.includes('scripts/verify-desktop-macos-gates.spec.ts'))
    expect(prebuildTests?.run).toContain('scripts/verify-macos-installer-delta.spec.ts')

    const alwaysCleanup = steps.find(s => s.name === 'Clean up private installer delta roots')
    expect(alwaysCleanup?.if).toBe('always()')
    expect(alwaysCleanup?.run).toContain('$RUNNER_TEMP/installer-baseline')
    expect(alwaysCleanup?.run).toContain('$RUNNER_TEMP/installer-candidate')

    /* controls5 Finding #3: replay extracted YAML shell steps across early-failure, detach-failure, and mount-list-failure scenarios. */
    if (process.platform !== 'win32') {
      const stepRuns = [
        steps[prepareIdx]?.run ?? '',
        steps[signIdx]?.run ?? '',
        steps[mountedIdx]?.run ?? '',
        steps[deltaIdx]?.run ?? '',
      ]
      for (const runText of [steps[mountedIdx]?.run ?? '', steps[deltaIdx]?.run ?? '']) {
        expect(runText).not.toContain('mount | grep')
      }
      const root = makeTempDir('wf-cleanup-replay-')
      const stubs = `
mktemp() { command mktemp -d "$RUNNER_TEMP/mp.XXXXXXXX"; }
trace() { printf '%s\\n' "$*" >> "$TRACE"; }
ditto() { trace copy "$@"; mkdir -p "$2"; }
xattr() { trace attr "$@"; }
mount() { return 88; }
bash() {
  trace bash "$@"
  case "$1" in
    scripts/verify-desktop-bundle.sh) return 0 ;;
    scripts/build-dmg.sh) shift ;;
    *) return 97 ;;
  esac
  local mode="" dir=dist meta="" sign=no
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --cua-mode) mode="$2"; shift 2 ;;
      --artifact-dir) dir="$2"; shift 2 ;;
      --delta-meta-out) meta="$2"; shift 2 ;;
      --arch|--app-bundle) shift 2 ;;
      --sign-prepared) sign=yes; shift ;;
      --prepare-only) shift ;;
      *) return 99 ;;
    esac
  done
  if [[ "$sign" == yes ]]; then
    if [[ "$mode" == excluded-baseline ]]; then
      if [[ "$CASE" != missing ]]; then
        : > "$dir/x-excluded-baseline-y.dmg"
        : > "$dir/x-excluded-baseline-y.dmg.baseline-proof.json"
      fi
    else
      if [[ "$CASE" == sign-fail ]]; then return 40; fi
      : > dist/c.dmg
      : > dist/c.dmg.release.json
      if [[ -n "$meta" ]]; then : > "$meta"; fi
    fi
  fi
}
node() {
  trace node "$@"
  case "$4" in
    verify-installed) if [[ "$CASE" == installed-fail ]]; then return 45; fi ;;
    verify-mounted-manifest) : ;;
    verify-delta) if [[ "$CASE" == delta-fail ]]; then return 46; fi ;;
    *) return 92 ;;
  esac
}
hdiutil() {
  trace virtual "$@"
  case "$1" in
    attach) mkdir -p "$5/octopus_DSH.app" ;;
    detach)
      if [[ "$CASE" == detach-fail ]]; then return 90; fi
      ;;
    verify) : ;;
    *) return 93 ;;
  esac
}
`
      const scenarios: ReadonlyArray<{ readonly cuaMode: string; readonly caseName: string; readonly expectOk: boolean }> = [
        { cuaMode: 'bundled', caseName: 'mount-list-fail', expectOk: true },
        { cuaMode: 'bundled', caseName: 'sign-fail', expectOk: false },
        { cuaMode: 'bundled', caseName: 'installed-fail', expectOk: false },
        { cuaMode: 'bundled', caseName: 'missing', expectOk: false },
        { cuaMode: 'bundled', caseName: 'delta-fail', expectOk: false },
        { cuaMode: 'bundled', caseName: 'detach-fail', expectOk: false },
        { cuaMode: 'excluded-baseline', caseName: 'mount-list-fail', expectOk: true },
        { cuaMode: 'excluded-baseline', caseName: 'stale', expectOk: false },
        { cuaMode: 'excluded-baseline', caseName: 'missing', expectOk: false },
        { cuaMode: 'excluded-baseline', caseName: 'detach-fail', expectOk: false },
      ]
      for (const sc of scenarios) {
        const scDir = join(root, `${sc.cuaMode}-${sc.caseName}`)
        mkdirSync(join(scDir, 'dist'), { recursive: true })
        if (sc.caseName === 'stale') writeFileSync(join(scDir, 'dist/c.dmg'), '')
        const tracePath = join(scDir, 'trace.log')
        writeFileSync(tracePath, '')
        const envPath = join(scDir, 'github.env')
        writeFileSync(envPath, '')
        const env: Record<string, string> = {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: scDir,
          RUNNER_TEMP: scDir,
          TMPDIR: `${scDir}/`,
          TRACE: tracePath,
          GITHUB_ENV: envPath,
          DSH_BUILD_ARCH: 'arm64',
          DSH_DESKTOP_BUILD_MODE: 'public',
          DSH_DESKTOP_CUA_MODE: sc.cuaMode,
          DSH_MAC_TEAM_ID: 'SYNTH12345',
          CUA_DRIVER_ARCHIVE: join(scDir, 'fixture.tar.gz'),
          CASE: sc.caseName,
        }
        let allOk = true
        for (let i = 0; i < stepRuns.length; i += 1) {
          if (i === 3 && sc.cuaMode === 'excluded-baseline') break
          const runBody = stepRuns[i] ?? ''
          const res = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-c', `${stubs}\n${runBody}`], {
            env,
            cwd: scDir,
            encoding: 'utf8',
          })
          if (res.status !== 0) {
            allOk = false
            break
          }
          for (const line of readFileSync(envPath, 'utf8').split('\n')) {
            const eq = line.indexOf('=')
            if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1)
          }
        }
        expect(allOk, `scenario ${sc.cuaMode}/${sc.caseName}`).toBe(sc.expectOk)
        const leftoverPrivate = readdirSync(scDir).filter(name => name.startsWith('installer-'))
        expect(leftoverPrivate, `leaked private roots for ${sc.cuaMode}/${sc.caseName}`).toEqual([])
        const traceText = readFileSync(tracePath, 'utf8')
        if (sc.caseName === 'mount-list-fail') {
          expect(traceText).toContain('virtual attach')
          expect(traceText).toContain('virtual detach')
          expect(readdirSync(scDir).filter(name => name.startsWith('mp.'))).toEqual([])
        }
        if (sc.caseName === 'detach-fail') {
          expect(traceText).toContain('virtual detach')
          /* Must NOT rm -rf a mountpoint whose detach failed! */
          expect(readdirSync(scDir).filter(name => name.startsWith('mp.')).length).toBeGreaterThan(0)
        }
      }
    }
  })
})
