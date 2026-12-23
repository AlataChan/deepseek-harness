/**
 * Offline fixture tests for `scripts/verify-desktop-macos-gates.ts`, macOS workflow branching,
 * signing phase/mode isolation, excluded-baseline/download-prep payload absence, strict
 * `--assist-smoke` vs `--assist-only` summary gates, and off-by-one 15 MB installer size delta limits.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { artifactDigest, payloadDigest, type DesktopReleaseManifest } from './desktop-release-manifest.ts'
import { MAX_CUA_INSTALLER_DELTA_BYTES, verifyInstallerSizeDelta } from './verify-desktop-cua-hygiene.mjs'
import {
  ASSIST_QUALIFICATION_REQUIRED_CASE_IDS,
  ASSIST_QUALIFICATION_SUMMARY_PREFIX,
  ASSIST_SMOKE_REQUIRED_CASE_IDS,
  ASSIST_SMOKE_SUMMARY_PREFIX,
  OPERATOR_READINESS_APPROVED_ROUTE,
  OPERATOR_READINESS_FIXTURE_BUNDLE_ID,
  OPERATOR_READINESS_FIXTURE_CONTROL_IDS,
  OPERATOR_READINESS_FIXTURE_EXE_MANIFEST_KEY,
  OPERATOR_READINESS_FIXTURE_NAME,
  OPERATOR_READINESS_FIXTURE_VERSION,
  OPERATOR_READINESS_PROFILE,
  assertAssistP0Qualified,
  readMachOArchitectures,
  recordOperatorReadinessReceipt,
  resolveMacosVerificationContext,
  runInstalledAssistGate,
  validateInstalledAssistOutput,
  validateInstalledDownloadPrepCuaOutput,
  validateReadinessManifestObject,
  verifyDownloadPrepOfflineStartup,
  verifyInstalledMacosGates,
  verifyMountedManifest,
  verifyNoOperatorReadinessResidue,
  verifyOperatorReadinessBundle,
  verifyOperatorReadinessReceipt,
  verifyPayloadAbsence,
} from './verify-desktop-macos-gates.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCases(ids: readonly string[], overrides: Record<string, Record<string, unknown>> = {}): Record<string, unknown>[] {
  return ids.map(id => ({
    id,
    required: true,
    status: 'passed',
    detail: `ok:${id}`,
    ...(overrides[id] ?? {}),
  }))
}

function makeGreenSummary(suite: 'smoke' | 'qualification'): Record<string, unknown> {
  const ids = suite === 'smoke' ? ASSIST_SMOKE_REQUIRED_CASE_IDS : ASSIST_QUALIFICATION_REQUIRED_CASE_IDS
  return {
    ok: true,
    executed: ids.length,
    passed: ids.length,
    failed: 0,
    skipped: 0,
    requiredSkipped: 0,
    permissions: { accessibility: false, inputMonitoring: false, screenRecording: false },
    cases: makeCases(ids),
    blockers: [],
  }
}

function createSyntheticApp(root: string, options: {
  readonly includeCua?: boolean
  readonly includeAssist?: boolean
  readonly includeDownloadPrepAssets?: boolean
} = {}): string {
  const app = join(root, 'octopus_DSH.app')
  const res = join(app, 'Contents/Resources/resources')
  const nativeDir = join(res, 'profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native')
  mkdirSync(nativeDir, { recursive: true })
  if (options.includeDownloadPrepAssets !== false) {
    writeFileSync(join(nativeDir, 'CUA_PIN.json'), '{"version":"0.28.0"}\n')
    writeFileSync(join(nativeDir, 'PIN.json'), '{"version":"1.2.0"}\n')
    writeFileSync(join(nativeDir, 'agent-desktop'), 'stub-ad\n')
    writeFileSync(join(nativeDir, 'agent-desktop-macos-helper'), 'stub-ad-helper\n')
  }
  if (options.includeCua) {
    writeFileSync(join(nativeDir, 'cua-driver'), 'stale-cua\n')
  }
  if (options.includeAssist) {
    const helpers = join(app, 'Contents/Helpers')
    mkdirSync(helpers, { recursive: true })
    writeFileSync(join(helpers, 'octopus-assist-helper'), 'stale-helper\n')
    writeFileSync(join(helpers, 'octopus-assist-diagnostic-fixture'), 'stale-diag\n')
    mkdirSync(join(res, 'assist'), { recursive: true })
    writeFileSync(join(res, 'assist/manifest.json'), '{}\n')
  }
  return app
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('macOS verification phase and mode resolution (audit25 finding 5)', () => {
  it('enforces explicit public mode and Team ID on mounted runs without reading build-info.json', () => {
    const root = makeTempDir('macos-ctx-')
    const buildInfo = join(root, 'build-info.json')
    writeFileSync(buildInfo, JSON.stringify({
      release: { version: '0.2.1-alpha.1', commit: 'a'.repeat(40) },
      sourceState: { modifiedAtBuild: false, modifiedAtPackaging: false },
      runtimeVersion: '0.2.1-alpha.1',
    }))

    /* Audit25 finding 5 reproduction: DSH_DESKTOP_BUILD_MODE=public with missing buildMode in build-info.json
       MUST select public mode and require Team ID, never defaulting to internal/ad-hoc. */
    expect(() => resolveMacosVerificationContext({
      env: { DSH_DESKTOP_BUILD_MODE: 'public' },
    })).toThrow(/Team ID/i)

    expect(resolveMacosVerificationContext({
      env: { DSH_DESKTOP_BUILD_MODE: 'public', DSH_MAC_TEAM_ID: 'SYNTH12345' },
    })).toEqual({
      phase: 'mounted',
      mode: 'public',
      teamId: 'SYNTH12345',
      cuaMode: 'bundled',
      assistSigningMode: 'public-developer-id',
      operatorReadiness: false,
    })

    /* Explicit mounted phase refuses omitted mode (never defaults to ad-hoc). */
    expect(() => resolveMacosVerificationContext({ phase: 'mounted', env: {} })).toThrow(/explicit signing mode/i)

    /* Explicit mounted public refuses blank or malformed Team ID. */
    expect(() => resolveMacosVerificationContext({ phase: 'mounted', mode: 'public', teamId: '  ', env: {} })).toThrow(/Team ID/i)
    expect(() => resolveMacosVerificationContext({ phase: 'mounted', mode: 'public', teamId: 'BAD"TEAM', env: {} })).toThrow(/Team ID/i)

    /* Publication workflow env (DSH_RELEASE_OPERATION) implies mounted public mode. */
    expect(resolveMacosVerificationContext({
      env: { DSH_RELEASE_OPERATION: 'plan', DSH_MAC_TEAM_ID: 'PUBTEAM99' },
    })).toEqual({
      phase: 'mounted',
      mode: 'public',
      teamId: 'PUBTEAM99',
      cuaMode: 'bundled',
      assistSigningMode: 'public-developer-id',
      operatorReadiness: false,
    })
  })

  it('keeps pre-sign prepare readiness ad-hoc even when DSH_DESKTOP_BUILD_MODE=public and preserves internal mode', () => {
    expect(resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'download-prep',
      env: { DSH_DESKTOP_BUILD_MODE: 'public' },
    })).toEqual({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'download-prep',
      assistSigningMode: 'internal-adhoc',
      operatorReadiness: false,
    })

    expect(() => resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'public',
      teamId: 'SYNTH12345',
      env: {},
    })).toThrow(/Pre-sign prepare readiness/)

    expect(resolveMacosVerificationContext({
      phase: 'mounted',
      mode: 'internal',
      cuaMode: 'excluded-baseline',
      env: {},
    })).toEqual({
      phase: 'mounted',
      mode: 'internal',
      cuaMode: 'excluded-baseline',
      assistSigningMode: 'internal-adhoc',
      operatorReadiness: false,
    })
  })

  it.skipIf(process.platform === 'win32')('verify-desktop-bundle.sh rejects public mode without Team ID before running bundle checks', () => {
    const root = makeTempDir('bundle-sh-mode-')
    const app = createSyntheticApp(root)
    const res = spawnSync('bash', [join(REPO_ROOT, 'scripts/verify-desktop-bundle.sh'), '--phase', 'mounted', '--mode', 'public', app], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root },
    })
    expect(res.status).not.toBe(0)
    expect(res.stderr).toMatch(/Team ID|verification context/i)

    const envRes = spawnSync('bash', [join(REPO_ROOT, 'scripts/verify-desktop-bundle.sh'), app], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, DSH_DESKTOP_BUILD_MODE: 'public' },
    })
    expect(envRes.status).not.toBe(0)
    expect(envRes.stderr).toMatch(/Team ID|verification context/i)
  })
})

describe('excluded-baseline and download-prep payload absence checks (audit25 finding 6)', () => {
  it('passes clean excluded-baseline and fails closed on any stale cua-driver or assist file/symlink', () => {
    const root = makeTempDir('absence-baseline-')
    const cleanApp = createSyntheticApp(root, { includeCua: false, includeAssist: false })
    const skillDir = join(
      cleanApp,
      'Contents/Resources/resources/profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native/skills/cua-driver',
    )
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '# cua-driver skill\n')
    expect(verifyPayloadAbsence(cleanApp, 'excluded-baseline', 'arm64')).toEqual({
      ok: true,
      cuaMode: 'excluded-baseline',
      arch: 'arm64',
      violations: [],
    })
    expect(verifyPayloadAbsence(cleanApp, 'download-prep', 'arm64').ok).toBe(true)

    const staleCua = join(cleanApp, 'Contents/Resources/resources/profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native/cua-driver')
    writeFileSync(staleCua, 'stale')
    expect(verifyPayloadAbsence(cleanApp, 'excluded-baseline', 'arm64').ok).toBe(false)
    rmSync(staleCua)
    symlinkSync(skillDir, staleCua)
    expect(verifyPayloadAbsence(cleanApp, 'excluded-baseline', 'arm64').ok).toBe(false)
    rmSync(staleCua)

    const staleNestedHelper = join(cleanApp, 'Contents/Resources/resources/profile-plugins/octopus-assist-helper')
    writeFileSync(staleNestedHelper, 'stale-nested')
    expect(verifyPayloadAbsence(cleanApp, 'excluded-baseline', 'arm64').ok).toBe(false)
    rmSync(staleNestedHelper)

    const staleDiag = join(cleanApp, 'Contents/Helpers/octopus-assist-diagnostic-fixture')
    mkdirSync(dirname(staleDiag), { recursive: true })
    writeFileSync(staleDiag, 'stale-diag')
    expect(verifyPayloadAbsence(cleanApp, 'excluded-baseline', 'x64').ok).toBe(false)
    rmSync(staleDiag)

    const staleAssistRes = join(cleanApp, 'Contents/Resources/resources/assist')
    symlinkSync('/tmp/nonexistent-assist', staleAssistRes)
    const symReport = verifyPayloadAbsence(cleanApp, 'excluded-baseline', 'arm64')
    expect(symReport.ok).toBe(false)
    expect(symReport.violations.some(v => v.includes('resources/assist'))).toBe(true)
    rmSync(staleAssistRes)
  })

  it('passes clean download-prep, fails on stale bundled cua-driver, and requires pin + agent-desktop assets', () => {
    const root = makeTempDir('absence-dlprep-')
    const app = createSyntheticApp(root, { includeCua: false, includeAssist: true, includeDownloadPrepAssets: true })
    expect(verifyPayloadAbsence(app, 'download-prep', 'arm64').ok).toBe(true)

    const staleCua = join(app, 'Contents/Resources/resources/cua-driver')
    writeFileSync(staleCua, 'stale')
    expect(verifyPayloadAbsence(app, 'download-prep', 'arm64').ok).toBe(false)
    rmSync(staleCua)

    const missingPinApp = createSyntheticApp(makeTempDir('absence-dlprep-missing-'), {
      includeCua: false,
      includeDownloadPrepAssets: false,
    })
    const missingReport = verifyPayloadAbsence(missingPinApp, 'download-prep', 'arm64')
    expect(missingReport.ok).toBe(false)
    expect(missingReport.violations.some(v => v.includes('CUA_PIN.json'))).toBe(true)
  })
})

describe('strict --assist-smoke and --assist-only parser & execution gates (audit25 finding 6 & audit24 finding 5)', () => {
  it('accepts valid 15-case smoke output (non-qualifying) and 21-case full qualification output', () => {
    const smokeOut = `boot logs\n${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`
    const smoke = validateInstalledAssistOutput('smoke', 0, smokeOut)
    expect(smoke.ok).toBe(true)
    expect(smoke.suite).toBe('smoke')
    expect(smoke.qualifiedForP0).toBe(false)
    expect(smoke.executed).toBe(ASSIST_SMOKE_REQUIRED_CASE_IDS.length)
    expect(smoke.passed).toBe(ASSIST_SMOKE_REQUIRED_CASE_IDS.length)
    expect(() => { assertAssistP0Qualified(smoke) }).toThrow(/cannot qualify desktop assistance for P0/i)

    const qualOut = `${ASSIST_QUALIFICATION_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('qualification'))}\n`
    const qual = validateInstalledAssistOutput('qualification', 0, qualOut)
    expect(qual.ok).toBe(true)
    expect(qual.suite).toBe('qualification')
    expect(qual.qualifiedForP0).toBe(true)
    expect(qual.executed).toBe(ASSIST_QUALIFICATION_REQUIRED_CASE_IDS.length)
    expect(qual.passed).toBe(ASSIST_QUALIFICATION_REQUIRED_CASE_IDS.length)
    expect(() => { assertAssistP0Qualified(qual) }).not.toThrow()
  })

  it('rejects audit25 synthetic ok=false/requiredSkipped=6, nonzero exit with green summary, counts-only, partial/duplicate/skipped cases, and duplicate/wrong prefixes', () => {
    const greenSmokeLine = `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`
    const greenQualLine = `${ASSIST_QUALIFICATION_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('qualification'))}\n`

    /* Nonzero CLI status with otherwise green summary MUST fail. */
    expect(() => validateInstalledAssistOutput('smoke', 1, greenSmokeLine)).toThrow(/nonzero status 1/)
    expect(() => validateInstalledAssistOutput('qualification', 1, greenQualLine)).toThrow(/nonzero status 1/)

    /* Audit25 finding 6 / audit24 finding 5 synthetic input:
       ok=false, executed=14, passed=14, failed=0, requiredSkipped=6 with exit 0. */
    const audit25Rejected = {
      ok: false,
      executed: ASSIST_SMOKE_REQUIRED_CASE_IDS.length,
      passed: ASSIST_SMOKE_REQUIRED_CASE_IDS.length,
      failed: 0,
      skipped: 6,
      requiredSkipped: 6,
      cases: [
        ...makeCases(ASSIST_SMOKE_REQUIRED_CASE_IDS),
        ...ASSIST_QUALIFICATION_REQUIRED_CASE_IDS.slice(ASSIST_SMOKE_REQUIRED_CASE_IDS.length).map(id => ({ id, required: true, status: 'skipped' })),
      ],
    }
    expect(() => validateInstalledAssistOutput('qualification', 0, `${ASSIST_QUALIFICATION_SUMMARY_PREFIX}${JSON.stringify(audit25Rejected)}\n`)).toThrow(/ok=false/)
    expect(() => validateInstalledAssistOutput('qualification', 0, `${ASSIST_QUALIFICATION_SUMMARY_PREFIX}${JSON.stringify({ ...audit25Rejected, ok: true })}\n`)).toThrow(/zero failed\/skipped\/requiredSkipped/)

    /* Audit25 synthetic excluded-baseline failure summary. */
    const baselineFailure = {
      ok: false,
      executed: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      requiredSkipped: 0,
      cases: [{ id: 'payload-presence', required: true, status: 'failed' }],
    }
    expect(() => validateInstalledAssistOutput('smoke', 0, `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(baselineFailure)}\n`)).toThrow(/ok=false/)

    /* Counts-only JSON (no cases array) MUST fail. */
    const countsOnly = {
      ok: true,
      executed: ASSIST_SMOKE_REQUIRED_CASE_IDS.length,
      passed: ASSIST_SMOKE_REQUIRED_CASE_IDS.length,
      failed: 0,
      skipped: 0,
      requiredSkipped: 0,
    }
    expect(() => validateInstalledAssistOutput('smoke', 0, `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(countsOnly)}\n`)).toThrow(/cases array/)

    /* Duplicate case ID padded to 14 MUST fail. */
    const dupCases = makeCases(ASSIST_SMOKE_REQUIRED_CASE_IDS)
    dupCases[13] = { ...dupCases[0]! }
    expect(() => validateInstalledAssistOutput('smoke', 0, `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify({ ...makeGreenSummary('smoke'), cases: dupCases })}\n`)).toThrow(/duplicate case id/)

    /* Unexpected/unknown case ID MUST fail. */
    const unknownCases = makeCases(ASSIST_SMOKE_REQUIRED_CASE_IDS)
    unknownCases[0] = { id: 'made-up-case', required: true, status: 'passed' }
    expect(() => validateInstalledAssistOutput('smoke', 0, `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify({ ...makeGreenSummary('smoke'), cases: unknownCases })}\n`)).toThrow(/unexpected case id/)

    /* Case with required: false MUST fail. */
    const nonRequiredCases = makeCases(ASSIST_SMOKE_REQUIRED_CASE_IDS, {
      'permission-probe': { required: false },
    })
    expect(() => validateInstalledAssistOutput('smoke', 0, `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify({ ...makeGreenSummary('smoke'), cases: nonRequiredCases })}\n`)).toThrow(/required=true/)

    /* Duplicate summary lines MUST fail. */
    expect(() => validateInstalledAssistOutput('smoke', 0, `${greenSmokeLine}${greenSmokeLine}`)).toThrow(/Expected exactly 1/)

    /* Cross-suite prefix contamination MUST fail (including separate --assist-qualify prefix). */
    expect(() => validateInstalledAssistOutput('smoke', 0, greenQualLine)).toThrow(/wrong suite summary prefix/)
    expect(() => validateInstalledAssistOutput('qualification', 0, greenSmokeLine)).toThrow(/wrong suite summary prefix/)
    expect(() => validateInstalledAssistOutput(
      'qualification',
      0,
      `macos-installed-assist-qualify: ${JSON.stringify(makeGreenSummary('qualification'))}\n`,
    )).toThrow(/Expected exactly 1/)

    /* Non-empty blockers MUST fail. */
    expect(() => validateInstalledAssistOutput('smoke', 0, `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify({ ...makeGreenSummary('smoke'), blockers: ['stale blocker'] })}\n`)).toThrow(/blockers/)
  })

  it('executes real Node fixture verifier scripts through runInstalledAssistGate and propagates nonzero exits even with green stdout', () => {
    const root = makeTempDir('assist-gate-subproc-')
    const app = createSyntheticApp(root, { includeAssist: true })
    const greenScript = join(root, 'fixture-green.mjs')
    const nonzeroWithGreenScript = join(root, 'fixture-nonzero-green.mjs')
    const audit25BadScript = join(root, 'fixture-audit25-bad.mjs')

    writeFileSync(greenScript, `
      const flag = process.argv[2]
      const mode = process.env.DSH_DESKTOP_BUILD_MODE
      const team = process.env.DSH_MAC_TEAM_ID ?? ''
      if (flag !== '--assist-smoke') process.exit(9)
      if (mode === 'public' && team !== 'SYNTH99999') process.exit(8)
      const summary = ${JSON.stringify(makeGreenSummary('smoke'))}
      process.stdout.write(${JSON.stringify(ASSIST_SMOKE_SUMMARY_PREFIX)} + JSON.stringify(summary) + '\\n')
    `)
    writeFileSync(nonzeroWithGreenScript, `
      const summary = ${JSON.stringify(makeGreenSummary('smoke'))}
      process.stdout.write(${JSON.stringify(ASSIST_SMOKE_SUMMARY_PREFIX)} + JSON.stringify(summary) + '\\n')
      process.exit(1)
    `)
    writeFileSync(audit25BadScript, `
      const summary = {
        ok: false,
        executed: ${String(ASSIST_SMOKE_REQUIRED_CASE_IDS.length)},
        passed: ${String(ASSIST_SMOKE_REQUIRED_CASE_IDS.length)},
        failed: 0,
        skipped: 6,
        requiredSkipped: 6,
        cases: ${JSON.stringify(makeCases(ASSIST_SMOKE_REQUIRED_CASE_IDS))},
      }
      process.stdout.write(${JSON.stringify(ASSIST_QUALIFICATION_SUMMARY_PREFIX)} + JSON.stringify(summary) + '\\n')
      process.exit(0)
    `)

    const okRes = runInstalledAssistGate({
      app,
      suite: 'smoke',
      mode: 'public',
      teamId: 'SYNTH99999',
      verifierScript: greenScript,
    })
    expect(okRes.qualifiedForP0).toBe(false)
    expect(okRes.passed).toBe(ASSIST_SMOKE_REQUIRED_CASE_IDS.length)

    expect(() => runInstalledAssistGate({
      app,
      suite: 'smoke',
      mode: 'public',
      verifierScript: greenScript,
    })).toThrow(/Team ID/i)

    expect(() => runInstalledAssistGate({
      app,
      suite: 'smoke',
      mode: 'internal',
      verifierScript: nonzeroWithGreenScript,
    })).toThrow(/nonzero status 1/)

    expect(() => runInstalledAssistGate({
      app,
      suite: 'qualification',
      mode: 'internal',
      verifierScript: audit25BadScript,
    })).toThrow(/ok=false/)
  })
})

describe('installed mode branching and mounted manifest checks', () => {
  it('branches excluded-baseline, download-prep, and bundled modes cleanly without running wrong verifiers', async () => {
    const root = makeTempDir('installed-branching-')
    const baselineApp = createSyntheticApp(root, { includeCua: false, includeAssist: false })
    const calls: string[][] = []
    const stubSpawn = (_cmd: string, args: readonly string[]) => {
      calls.push([...args])
      if (args.includes('--assist-smoke')) {
        return { status: 0, stdout: `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`, stderr: '' }
      }
      if (args.includes('--assist-only')) {
        return { status: 0, stdout: `${ASSIST_QUALIFICATION_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('qualification'))}\n`, stderr: '' }
      }
      return { status: 0, stdout: 'macos-installed-cua OK: {}\n', stderr: '' }
    }

    /* excluded-baseline: verifies absence ONLY, zero verifier subprocesses! */
    const baselineRes = await verifyInstalledMacosGates({
      app: baselineApp,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'excluded-baseline',
      runSpawn: stubSpawn,
    })
    expect(baselineRes.ok).toBe(true)
    expect(baselineRes.qualifiedForP0).toBe(false)
    expect(baselineRes.legacyCuaVerified).toBe(false)
    expect(baselineRes.assistSummary).toBeNull()
    expect(calls).toEqual([])

    /* excluded-baseline cannot claim P0 qualification. */
    await expect(verifyInstalledMacosGates({
      app: baselineApp,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'excluded-baseline',
      requireAssistQualification: true,
      runSpawn: stubSpawn,
    })).rejects.toThrow(/Full P0 assist qualification requires arm64/)

    /* download-prep: fails closed if neither cuaDriverArchive nor allowPinnedCuaDownload is supplied! */
    const dlApp = createSyntheticApp(makeTempDir('dl-prep-app-'), { includeCua: false, includeAssist: true })
    let offlineCalls = 0
    await expect(verifyInstalledMacosGates({
      app: dlApp,
      arch: 'arm64',
      mode: 'public',
      teamId: 'SYNTH12345',
      cuaMode: 'download-prep',
      runSpawn: stubSpawn,
      runDownloadPrepOffline: async () => { offlineCalls += 1 },
    })).rejects.toThrow(/requires explicit --cua-driver-archive <path> or --allow-pinned-cua-download/)
    expect(offlineCalls).toBe(1)
    expect(calls).toEqual([])

    /* download-prep arm64: offline startup BEFORE prep, verify root, --cua-asset-dir --offline, then --assist-smoke! */
    const events: string[] = []
    let capturedAssetRoot = ''
    const dlSpawn = (_cmd: string, args: readonly string[]) => {
      calls.push([...args])
      if (args.includes('--cua-asset-dir')) {
        events.push('qualify-cua')
        const idx = args.indexOf('--cua-asset-dir')
        const rootArg = idx !== -1 ? (args[idx + 1] ?? '') : ''
        return {
          status: 0,
          stdout: `macos-installed-cua OK: ${JSON.stringify({
            ok: true,
            offline: true,
            backend: 'cua-driver',
            assetDirectory: rootArg,
            resolvedBinaryPath: join(rootArg, 'cua-driver'),
            codesignTeamId: 'YCK386LBJ7',
            binarySha256: 'd'.repeat(64),
            priorSkillRemoved: true,
            userEditedSkillPreserved: true,
            toolCount: 56,
            contentionExitCode: 2,
            leaseReleasedOnClose: true,
          })}\n`,
          stderr: '',
        }
      }
      if (args.includes('--assist-smoke')) {
        events.push('assist-smoke')
        return { status: 0, stdout: `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`, stderr: '' }
      }
      return { status: 1, stdout: '', stderr: `unexpected args: ${args.join(' ')}` }
    }
    const fakeArchive = join(root, 'pinned-cua.tar.gz')
    writeFileSync(fakeArchive, 'synthetic')
    const makeStubPrepared = (appDataDirectory: string, arch: 'arm64' | 'x64') => {
      const assetRoot = join(appDataDirectory, 'runtimes', 'desktop-operation')
      return {
        ok: true as const,
        target: arch === 'x64' ? 'darwin-x64' as const : 'darwin-arm64' as const,
        arch,
        runtimeSupported: arch === 'arm64',
        sourceKind: 'offline-archive' as const,
        assetRoot,
        binaryPath: join(assetRoot, 'cua-driver'),
        archiveBytes: 10,
        archiveSha256: 'a'.repeat(64),
        universalBytes: 20,
        universalSha256: 'b'.repeat(64),
        universalCdHash: 'c'.repeat(40),
        binaryBytes: 15,
        binarySha256: 'd'.repeat(64),
        binaryCdHash: 'e'.repeat(40),
        teamId: 'YCK386LBJ7' as const,
      }
    }
    const dlRes = await verifyInstalledMacosGates({
      app: dlApp,
      arch: 'arm64',
      mode: 'public',
      teamId: 'SYNTH12345',
      cuaMode: 'download-prep',
      cuaDriverArchive: fakeArchive,
      runSpawn: dlSpawn,
      runDownloadPrepOffline: async () => { events.push('offline-startup') },
      runPrepareCuaDriver: async (input) => {
        events.push('prepare')
        expect(input.archivePath).toBe(fakeArchive)
        const res = makeStubPrepared(input.appDataDirectory, input.arch)
        capturedAssetRoot = res.assetRoot
        return res
      },
      runVerifyPreparedCuaRoot: async (assetRoot) => {
        events.push('verify-root')
        expect(assetRoot).toBe(capturedAssetRoot)
      },
    })
    expect(events).toEqual(['offline-startup', 'prepare', 'verify-root', 'qualify-cua', 'assist-smoke'])
    expect(dlRes.legacyCuaVerified).toBe(false)
    expect(dlRes.offlineAgentDesktopVerified).toBe(true)
    expect(dlRes.downloadPrepDriverStagedAndSigned).toBe(true)
    expect(dlRes.downloadPrepDriverQualified).toBe(true)
    expect(dlRes.downloadPrepDriverVerified).toBe(true)
    expect(dlRes.downloadPrepDriverArchLimit).toBeNull()
    expect(dlRes.qualifiedForP0).toBe(false)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('--cua-asset-dir')
    expect(calls[0]).toContain('--offline')
    expect(calls[1]).toContain('--assist-smoke')

    /* download-prep aborts before running --assist-smoke if preparation or post-prep Cua qualification fails! */
    calls.length = 0
    await expect(verifyInstalledMacosGates({
      app: dlApp,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'download-prep',
      cuaDriverArchive: fakeArchive,
      runSpawn: dlSpawn,
      runDownloadPrepOffline: async () => {},
      runPrepareCuaDriver: async () => { throw new Error('signature mismatch during prep') },
    })).rejects.toThrow(/signature mismatch during prep/)
    expect(calls).toEqual([])

    await expect(verifyInstalledMacosGates({
      app: dlApp,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'download-prep',
      cuaDriverArchive: fakeArchive,
      runSpawn: (_cmd, args) => {
        calls.push([...args])
        return { status: 1, stdout: '', stderr: 'post-prep driver failure' }
      },
      runDownloadPrepOffline: async () => {},
      runPrepareCuaDriver: async input => makeStubPrepared(input.appDataDirectory, input.arch),
      runVerifyPreparedCuaRoot: async () => {},
    })).rejects.toThrow(/nonzero status 1/)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('--cua-asset-dir')

    /* download-prep x64: stages + verifies signature, does NOT invoke runtime qualification, reports explicit arch limit. */
    calls.length = 0
    const dlX64 = await verifyInstalledMacosGates({
      app: dlApp,
      arch: 'x64',
      mode: 'internal',
      cuaMode: 'download-prep',
      cuaDriverArchive: fakeArchive,
      runSpawn: dlSpawn,
      runDownloadPrepOffline: async () => {},
      runPrepareCuaDriver: async input => makeStubPrepared(input.appDataDirectory, input.arch),
      runVerifyPreparedCuaRoot: async () => {},
    })
    expect(dlX64.downloadPrepDriverStagedAndSigned).toBe(true)
    expect(dlX64.downloadPrepDriverQualified).toBe(false)
    expect(dlX64.downloadPrepDriverVerified).toBe(false)
    expect(dlX64.downloadPrepDriverArchLimit).toContain('darwin-x64 is unsupported')
    expect(calls).toEqual([])

    /* Mode isolation: reject download-prep options on bundled / excluded-baseline and reject conflicting options. */
    const bundledApp = createSyntheticApp(makeTempDir('bundled-app-'), { includeCua: true, includeAssist: true })
    await expect(verifyInstalledMacosGates({
      app: bundledApp,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'bundled',
      cuaDriverArchive: fakeArchive,
      runSpawn: stubSpawn,
    })).rejects.toThrow(/valid only in download-prep mode/)
    await expect(verifyInstalledMacosGates({
      app: dlApp,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'download-prep',
      cuaDriverArchive: fakeArchive,
      allowPinnedCuaDownload: true,
      runSpawn: dlSpawn,
    })).rejects.toThrow(/not both/)

    /* Post-preparation Cua qualification parser rejects nonzero exit, wrong assetDirectory, missing offline=true, or wrong toolCount. */
    const expectedRoot = '/tmp/example/runtimes/desktop-operation'
    const expectedSha = 'd'.repeat(64)
    const validObj = {
      ok: true,
      offline: true,
      backend: 'cua-driver',
      assetDirectory: expectedRoot,
      resolvedBinaryPath: join(expectedRoot, 'cua-driver'),
      codesignTeamId: 'YCK386LBJ7',
      binarySha256: expectedSha,
      priorSkillRemoved: true,
      userEditedSkillPreserved: true,
      toolCount: 56,
      contentionExitCode: 2,
      leaseReleasedOnClose: true,
    }
    const validSummary = JSON.stringify(validObj)
    expect(validateInstalledDownloadPrepCuaOutput(0, `macos-installed-cua OK: ${validSummary}\n`, '', expectedRoot, expectedSha).ok).toBe(true)
    expect(() => validateInstalledDownloadPrepCuaOutput(
      0,
      `macos-installed-cua OK: ${JSON.stringify({ ...validObj, binarySha256: 'e'.repeat(64) })}\n`,
      '',
      expectedRoot,
      expectedSha,
    )).toThrow(/failed invariants/)
    expect(() => validateInstalledDownloadPrepCuaOutput(
      0,
      `macos-installed-cua OK: ${JSON.stringify({ ...validObj, codesignTeamId: 'WRONG12345' })}\n`,
      '',
      expectedRoot,
      expectedSha,
    )).toThrow(/failed invariants/)
    expect(() => validateInstalledDownloadPrepCuaOutput(
      1,
      `macos-installed-cua OK: ${validSummary}\n`,
      'boom',
      expectedRoot,
    )).toThrow(/nonzero status 1/)
    expect(() => validateInstalledDownloadPrepCuaOutput(
      0,
      `macos-installed-cua OK: ${JSON.stringify({ ...validObj, offline: false })}\n`,
      '',
      expectedRoot,
    )).toThrow(/failed invariants/)
    expect(() => validateInstalledDownloadPrepCuaOutput(
      0,
      `macos-installed-cua OK: ${JSON.stringify({ ...validObj, assetDirectory: '/tmp/other' })}\n`,
      '',
      expectedRoot,
    )).toThrow(/failed invariants/)
    expect(() => validateInstalledDownloadPrepCuaOutput(
      0,
      `macos-installed-cua OK: ${JSON.stringify({ ...validObj, resolvedBinaryPath: '/tmp/other/cua-driver' })}\n`,
      '',
      expectedRoot,
    )).toThrow(/failed invariants/)
    expect(() => validateInstalledDownloadPrepCuaOutput(
      0,
      `macos-installed-cua OK: ${JSON.stringify({ ...validObj, toolCount: 55 })}\n`,
      '',
      expectedRoot,
    )).toThrow(/failed invariants/)

    /* bundled arm64: runs legacy bundled Cua + --assist-smoke (or --assist-only when qualification is requested). */
    calls.length = 0
    const bundledSmoke = await verifyInstalledMacosGates({
      app: bundledApp,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'bundled',
      runSpawn: stubSpawn,
    })
    expect(bundledSmoke.legacyCuaVerified).toBe(true)
    expect(bundledSmoke.qualifiedForP0).toBe(false)
    expect(calls).toHaveLength(2)
    expect(calls[0]).not.toContain('--assist-smoke')
    expect(calls[1]).toContain('--assist-smoke')

    calls.length = 0
    const bundledQual = await verifyInstalledMacosGates({
      app: bundledApp,
      arch: 'arm64',
      mode: 'public',
      teamId: 'SYNTH12345',
      cuaMode: 'bundled',
      requireAssistQualification: true,
      runSpawn: stubSpawn,
    })
    expect(bundledQual.qualifiedForP0).toBe(true)
    expect(calls[1]).toContain('--assist-only')

    /* x64 bundled runs Cua only, never arm64 assist, and refuses P0 assist qualification. */
    calls.length = 0
    const x64Res = await verifyInstalledMacosGates({
      app: bundledApp,
      arch: 'x64',
      mode: 'internal',
      cuaMode: 'bundled',
      runSpawn: stubSpawn,
    })
    expect(x64Res.legacyCuaVerified).toBe(true)
    expect(x64Res.assistSummary).toBeNull()
    expect(calls).toHaveLength(1)
    await expect(verifyInstalledMacosGates({
      app: bundledApp,
      arch: 'x64',
      mode: 'internal',
      cuaMode: 'bundled',
      requireAssistQualification: true,
      runSpawn: stubSpawn,
    })).rejects.toThrow(/Full P0 assist qualification requires arm64/)
  })

  it('retains positive and negative stable artifact identity + checksum gates and refuses manifest mode downgrade', () => {
    const root = makeTempDir('mounted-manifest-')
    const app = join(root, 'octopus_DSH.app')
    const resources = join(app, 'Contents/Resources/resources')
    mkdirSync(resources, { recursive: true })
    const release = { version: '0.2.1-alpha.1', commit: 'a'.repeat(40) }
    const sourceState = { modifiedAtBuild: false, modifiedAtPackaging: false }
    writeFileSync(join(resources, 'build-info.json'), JSON.stringify({ release, sourceState, runtimeVersion: release.version }))
    const dmg = join(root, 'octopus_DSH-0.2.1-alpha.1-macos-arm64.dmg')
    writeFileSync(dmg, 'synthetic-dmg-bytes')

    const makeManifest = (mode: 'internal' | 'public', includeWorkflow = mode === 'public'): DesktopReleaseManifest => ({
      schemaVersion: 1,
      mode,
      repository: 'AlataChan/deepseek-harness',
      ref: 'refs/heads/release',
      sourceState,
      release,
      shellVersion: '0.2.1',
      target: 'macos-arm64',
      payloadSha256: payloadDigest(resources),
      artifact: artifactDigest(dmg),
      ...(includeWorkflow ? {
        workflow: {
          path: '.github/workflows/desktop-macos.yml',
          commit: release.commit,
          runId: 42,
          attempt: 1,
          artifactName: 'octopus_DSH_DMG-arm64-42-1',
        },
      } : {}),
    })

    const publicManifestPath = join(root, 'public.release.json')
    writeFileSync(publicManifestPath, JSON.stringify(makeManifest('public')))
    const publicMissingWorkflowPath = join(root, 'public-no-wf.release.json')
    writeFileSync(publicMissingWorkflowPath, JSON.stringify(makeManifest('public', false)))
    const internalManifestPath = join(root, 'internal.release.json')
    writeFileSync(internalManifestPath, JSON.stringify(makeManifest('internal')))

    let nativeChecked = false
    let bundleChecked = false
    const verified = verifyMountedManifest({
      manifestPath: publicManifestPath,
      dmgPath: dmg,
      appPath: app,
      mode: 'public',
      teamId: 'SYNTH12345',
      verifySignatures: (_m, _a, _p, env) => {
        expect(env?.DSH_MAC_TEAM_ID).toBe('SYNTH12345')
        nativeChecked = true
      },
      verifyBundleSignatures: (_p, m, t) => {
        expect(m).toBe('public')
        expect(t).toBe('SYNTH12345')
        bundleChecked = true
      },
    })
    expect(verified.mode).toBe('public')
    expect(nativeChecked).toBe(true)
    expect(bundleChecked).toBe(true)

    /* Public manifest missing CI workflow identity MUST be rejected. */
    expect(() => verifyMountedManifest({
      manifestPath: publicMissingWorkflowPath,
      dmgPath: dmg,
      appPath: app,
      mode: 'public',
      teamId: 'SYNTH12345',
      verifySignatures: () => {},
      verifyBundleSignatures: () => {},
    })).toThrow(/Public artifacts require CI identity/)

    /* Internal manifest MUST be rejected when public mounted mode is expected. */
    expect(() => verifyMountedManifest({
      manifestPath: internalManifestPath,
      dmgPath: dmg,
      appPath: app,
      mode: 'public',
      teamId: 'SYNTH12345',
      verifySignatures: () => {},
      verifyBundleSignatures: () => {},
    })).toThrow(/does not match expected mounted verification mode/)

    /* Tampered DMG bytes MUST fail checksum verification. */
    writeFileSync(dmg, 'tampered-dmg-bytes')
    expect(() => verifyMountedManifest({
      manifestPath: publicManifestPath,
      dmgPath: dmg,
      appPath: app,
      mode: 'public',
      teamId: 'SYNTH12345',
      verifySignatures: () => {},
      verifyBundleSignatures: () => {},
    })).toThrow(/Artifact or installed payload bytes differ/)
  })
})

describe('off-by-one 15 MB installer size delta limit and macOS workflow controls', () => {
  it('accepts delta === 15,000,000 B and rejects 15,000,001 B (off-by-one) both in API and CLI', () => {
    const root = makeTempDir('size-delta-boundary-')
    const dmg = join(root, 'candidate.dmg')
    const baseSize = 20_000_000
    writeFileSync(dmg, Buffer.alloc(baseSize))

    expect(MAX_CUA_INSTALLER_DELTA_BYTES).toBe(15_000_000)
    expect(verifyInstallerSizeDelta(dmg, baseSize - 14_999_999).ok).toBe(true)
    expect(verifyInstallerSizeDelta(dmg, baseSize - 15_000_000).ok).toBe(true)
    expect(verifyInstallerSizeDelta(dmg, baseSize - 15_000_001).ok).toBe(false)

    const hygieneCli = join(REPO_ROOT, 'scripts/verify-desktop-cua-hygiene.mjs')
    const exactOk = spawnSync(process.execPath, [hygieneCli, '--installer', dmg, '--baseline-bytes', String(baseSize - 15_000_000)], { encoding: 'utf8' })
    expect(exactOk.status, exactOk.stderr).toBe(0)

    const offByOneFail = spawnSync(process.execPath, [hygieneCli, '--installer', dmg, '--baseline-bytes', String(baseSize - 15_000_001)], { encoding: 'utf8' })
    expect(offByOneFail.status).not.toBe(0)
    expect(offByOneFail.stderr).toContain('exceeds 15000000 B')

    const missingBaselineFail = spawnSync(process.execPath, [hygieneCli, '--installer', dmg], { encoding: 'utf8' })
    expect(missingBaselineFail.status).not.toBe(0)
    expect(missingBaselineFail.stderr).toContain('--baseline-bytes')
  })

  it('wires .github/workflows/desktop-macos.yml with explicit mounted mode/team/cua gates and zero || true exit swallowing', () => {
    interface Step { name?: string; run?: string; if?: string }
    interface Workflow {
      on: { workflow_dispatch: { inputs: Record<string, { default?: unknown; options?: string[] }> } }
      jobs: { 'build-dmg': { steps: Step[] } }
    }
    const wf = yaml.load(readFileSync(join(REPO_ROOT, '.github/workflows/desktop-macos.yml'), 'utf8')) as Workflow
    expect(wf.on.workflow_dispatch.inputs.cua_mode?.options).toEqual(['bundled', 'download-prep', 'excluded-baseline'])
    expect(wf.on.workflow_dispatch.inputs.assist_qualification?.default).toBe(false)

    const steps = wf.jobs['build-dmg'].steps
    const imported = steps.findIndex(s => s.name === 'Import public Developer ID and notary credentials')
    const signed = steps.findIndex(s => s.run?.includes('--sign-prepared'))
    const cleaned = steps.findIndex(s => s.name === 'Remove public macOS signing keychain')
    const mounted = steps.findIndex(s => s.name === 'Verify mounted desktop bundle')

    expect(imported).toBeGreaterThan(-1)
    expect(signed).toBeGreaterThan(imported)
    expect(cleaned).toBeGreaterThan(signed)
    expect(mounted).toBeGreaterThan(cleaned)

    const mountedRun = steps[mounted]!.run!
    expect(mountedRun).not.toContain('|| true')
    expect(mountedRun).toContain('verify-desktop-macos-gates.ts verify-mounted-manifest')
    expect(mountedRun).toContain('--phase mounted')
    expect(mountedRun).toContain('--mode "$DSH_DESKTOP_BUILD_MODE"')
    expect(mountedRun).toContain('--cua-mode "$DSH_DESKTOP_CUA_MODE"')
    expect(mountedRun).toContain('verify-desktop-macos-gates.ts verify-installed')
    expect(mountedRun).toContain('--cua-driver-archive "$CUA_DRIVER_ARCHIVE"')
    expect(mountedRun).not.toContain('--assist-only "$installed/octopus_DSH.app" || true')
    expect(mountedRun).not.toContain('s.executed < 14')

    const prebuildTests = steps.find(s => s.run?.includes('scripts/verify-desktop-macos-gates.spec.ts'))
    expect(prebuildTests?.run).toContain('scripts/prepare-cua-driver-macos.spec.ts')
    expect(prebuildTests?.run).toContain('scripts/verify-desktop-operation-prepared-cua.spec.ts')
    expect(prebuildTests?.run).toContain('scripts/verify-macos-installer-delta.spec.ts')

    const fetchStep = steps.find(s => s.name === 'Fetch pinned desktop-operation archives')
    expect(fetchStep?.run).toContain('download-prep')

    const postFetchArchiveIdx = steps.findIndex(s => s.name === 'Verify pinned Cua Driver archive staging and Developer ID signature')
    const fetchIdx = steps.findIndex(s => s.name === 'Fetch pinned desktop-operation archives')
    expect(postFetchArchiveIdx).toBeGreaterThan(fetchIdx)
    expect(postFetchArchiveIdx).toBeLessThan(imported)
    expect(steps[postFetchArchiveIdx]?.run).toContain('scripts/prepare-cua-driver-macos.spec.ts')
    expect(steps[postFetchArchiveIdx]?.run).toContain('scripts/verify-desktop-operation-prepared-cua.spec.ts')

    /* Inherited startup side-effect guard: verifyDownloadPrepOfflineStartup must pass existing neutral process.execPath as argv[1]. */
    const gatesSrc = readFileSync(join(REPO_ROOT, 'scripts/verify-desktop-macos-gates.ts'), 'utf8')
    expect(gatesSrc).toContain("'--input-type=module', '-e', probeScript, process.execPath, flowsScript")
  })

  it.runIf(process.platform === 'darwin')('runs real verifyDownloadPrepOfflineStartup import from a fresh empty cwd for arm64 and x64 without triggering dsh-context CLI', async () => {
    const root = makeTempDir('dl-prep-offline-real-')
    const freshCwd = join(root, 'empty-cwd')
    mkdirSync(freshCwd, { recursive: true })
    const app = createSyntheticApp(root, { includeCua: false, includeAssist: true })
    const resources = join(app, 'Contents/Resources/resources')
    const pluginRoot = join(resources, 'profile-plugins')
    const dshContextDir = join(pluginRoot, 'dsh-context')
    const desktopOpDir = join(pluginRoot, '@deepseek-ai/dsh-experimental-desktop-operation')
    mkdirSync(join(dshContextDir, 'lib'), { recursive: true })
    mkdirSync(join(resources, 'harness/lib'), { recursive: true })
    writeFileSync(join(pluginRoot, 'plugins.json'), JSON.stringify({
      schemaVersion: 1,
      plugins: {
        'dsh-context': { version: '0.74.0', defaultEnabled: false },
      },
    }))
    writeFileSync(join(dshContextDir, 'package.json'), JSON.stringify({
      name: 'dsh-context',
      version: '0.74.0',
      exports: { './client': './lib/client.js' },
    }))
    writeFileSync(join(dshContextDir, 'lib/client.js'), 'export const ok = true\n')
    mkdirSync(join(desktopOpDir, 'lib'), { recursive: true })
    writeFileSync(join(desktopOpDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-experimental-desktop-operation',
      version: '0.2.1-alpha.1',
      main: 'lib/index.js',
      exports: { '.': './lib/index.js', './client': './lib/client.js' },
      dsh: { bundle: { patch: './cordis.patch.yml' }, client: { inject: [], platform: 'web' } },
    }))
    writeFileSync(join(desktopOpDir, 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(desktopOpDir, 'lib/index.js'), 'export const name = "desktop-operation"\n')
    writeFileSync(join(desktopOpDir, 'lib/client.js'), 'export default {}\n')
    writeFileSync(
      join(resources, 'node'),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
      { mode: 0o755 },
    )
    const companionStub = `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (frame) => process.stdout.write(JSON.stringify({ type: 'wire/message', encoded: JSON.stringify(frame) }) + '\\n')
rl.on('line', (line) => {
  let wire
  try { wire = JSON.parse(line) } catch { return }
  if (wire.type !== 'wire/message') return
  const frame = JSON.parse(wire.encoded)
  if (frame.type === 'control/hello') {
    send({ type: 'control/ready' })
  } else if (frame.type === 'control/shutdown') {
    rl.close()
    process.exit(0)
  } else if (frame.type === 'rpc/message' && frame.message?.type === 'client-request') {
    if (frame.message.method === 'agentPresets/list') {
      send({
        type: 'rpc/message',
        message: {
          type: 'server-response',
          rpcId: frame.message.rpcId,
          result: {
            ok: true,
            value: {
              presets: [
                { id: 'standard', isDefault: true },
                { id: 'desktop-operation', isDefault: false },
              ],
            },
          },
        },
      })
    }
  }
})
`
    writeFileSync(join(resources, 'harness/lib/desktop-companion.js'), companionStub)

    const prevCwd = process.cwd()
    process.chdir(freshCwd)
    try {
      await verifyDownloadPrepOfflineStartup(app, 'arm64')
      await verifyDownloadPrepOfflineStartup(app, 'x64')
    } finally {
      process.chdir(prevCwd)
    }
  })

  it.skipIf(process.platform === 'win32')('exercises verify-desktop-bundle.sh signature and assist/baseline shell branches with controlled fixture commands', () => {
    const bundleSrc = readFileSync(join(REPO_ROOT, 'scripts/verify-desktop-bundle.sh'), 'utf8')
    const sigStart = bundleSrc.indexOf('head_ "Checking code signature (phase=$VERIFY_PHASE, mode=$VERIFY_MODE)"')
    const sigEnd = bundleSrc.indexOf('# Public operations must pass against installed code', sigStart)
    const assistStart = bundleSrc.indexOf('# Octopus Desktop Assistance P0 native helper')
    const assistEnd = bundleSrc.indexOf('# ── Result', assistStart)
    expect(sigStart).toBeGreaterThan(0)
    expect(sigEnd).toBeGreaterThan(sigStart)
    expect(assistStart).toBeGreaterThan(0)
    expect(assistEnd).toBeGreaterThan(assistStart)

    const sigBranch = bundleSrc.slice(sigStart, sigEnd)
    const assistBranch = bundleSrc.slice(assistStart, assistEnd)

    const root = makeTempDir('bundle-branch-fixture-')
    const cleanBaseline = createSyntheticApp(join(root, 'clean'), { includeCua: false, includeAssist: false })
    const staleBaseline = createSyntheticApp(join(root, 'stale'), { includeCua: true, includeAssist: true })
    const mountedApp = createSyntheticApp(join(root, 'mounted'), { includeCua: true, includeAssist: true })
    const mountedRes = join(mountedApp, 'Contents/Resources/resources')
    const mountedHarness = join(mountedRes, 'harness')
    mkdirSync(join(mountedRes, 'assist/locales'), { recursive: true })
    writeFileSync(join(mountedRes, 'assist/locales/en.json'), '{}')
    writeFileSync(join(mountedRes, 'assist/locales/zh.json'), '{}')
    mkdirSync(join(mountedHarness, 'node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib'), { recursive: true })
    mkdirSync(join(mountedHarness, 'node_modules/@deepseek-ai/dsh-storage-sqlite'), { recursive: true })
    mkdirSync(join(mountedHarness, 'node_modules/@deepseek-ai/dsh-llm-deepseek'), { recursive: true })
    writeFileSync(join(mountedHarness, 'node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js'), 'export const a = 1\n')
    writeFileSync(join(mountedHarness, 'node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js'), 'export const b = 1\n')
    writeFileSync(
      join(mountedRes, 'node'),
      `#!/bin/sh
if [ "$1" = "-p" ]; then echo arm64; exit 0; fi
case "$*" in
  *verify-assist-installed-resolution.mjs*)
    if [ -n "\${TRACE:-}" ]; then printf 'res-node:%s\\n' "$*" >> "$TRACE"; fi
    exit 0
    ;;
esac
exec "${process.execPath}" "$@"
`,
      { mode: 0o755 },
    )
    writeFileSync(join(mountedApp, 'Contents/Helpers/octopus-assist-helper'), '#!/bin/sh\nif [ "$1" = "--self-test-capture-mask" ]; then echo \'{"ok":true}\'; exit 0; fi\nexit 1\n')
    chmodSync(join(mountedApp, 'Contents/Helpers/octopus-assist-helper'), 0o755)
    writeFileSync(join(mountedApp, 'Contents/Helpers/octopus-assist-diagnostic-fixture'), '#!/bin/sh\necho \'{"ok":true,"executed":2,"passed":2,"failed":0}\'\nexit 0\n')
    chmodSync(join(mountedApp, 'Contents/Helpers/octopus-assist-diagnostic-fixture'), 0o755)
    writeFileSync(join(cleanBaseline, 'Contents/Resources/resources/node'), '#!/bin/sh\necho arm64\n', { mode: 0o755 })
    writeFileSync(join(staleBaseline, 'Contents/Resources/resources/node'), '#!/bin/sh\necho arm64\n', { mode: 0o755 })

    /* 1. Mounted public branch forwards explicit public mode + Team ID to sign-desktop-macos.ts --verify-bundle and --verify-assist. */
    const pubTrace = join(root, 'pub.trace')
    writeFileSync(pubTrace, '')
    const pubRun = spawnSync('bash', ['-c', `
set -uo pipefail
PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); printf 'BAD:%s\\n' "$1" >&2; }
head_() { :; }
node() {
  printf 'node:%s\\n' "$*" >> "$TRACE"
  if [[ "$*" == *'sign-desktop-macos.ts --verify-bundle'* || "$*" == *'sign-desktop-macos.ts --verify-assist'* ]]; then
    return 0
  fi
  command node "$@"
}
${sigBranch}
${assistBranch}
exit "$FAIL"
`], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        REPO_ROOT,
        APP: mountedApp,
        RES: mountedRes,
        HARNESS: mountedHarness,
        VERIFY_PHASE: 'mounted',
        VERIFY_MODE: 'public',
        VERIFY_TEAM_ID: 'SYNTH77777',
        CUA_MODE: 'bundled',
        ASSIST_SIGNING_MODE: 'public-developer-id',
        TRACE: pubTrace,
      },
    })
    expect(pubRun.status, pubRun.stderr).toBe(0)
    const pubCalls = readFileSync(pubTrace, 'utf8')
    expect(pubCalls).toContain('sign-desktop-macos.ts --verify-bundle')
    expect(pubCalls).toContain('public SYNTH77777')
    expect(pubCalls).toContain('sign-desktop-macos.ts --verify-assist')
    expect(pubCalls).toContain('verify-assist-installed-resolution.mjs --app')

    /* 2. Excluded-baseline shell branch passes clean fixture and fails stale fixture (using real verify-desktop-macos-gates.ts). */
    const runBaseline = (targetApp: string) => spawnSync('bash', ['-c', `
set -uo pipefail
PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); printf 'BAD:%s\\n' "$1" >&2; }
head_() { :; }
${assistBranch}
exit "$FAIL"
`], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        REPO_ROOT,
        APP: targetApp,
        RES: join(targetApp, 'Contents/Resources/resources'),
        HARNESS: join(targetApp, 'Contents/Resources/resources/harness'),
        VERIFY_PHASE: 'mounted',
        VERIFY_MODE: 'internal',
        VERIFY_TEAM_ID: '',
        CUA_MODE: 'excluded-baseline',
        ASSIST_SIGNING_MODE: 'internal-adhoc',
      },
    })
    expect(runBaseline(cleanBaseline).status).toBe(0)
    const staleRun = runBaseline(staleBaseline)
    expect(staleRun.status).toBe(1)
    expect(staleRun.stderr).toContain('Stale Octopus assistance payload detected in excluded-baseline bundle')
  })
})

function makeMachOHeader(arch: 'arm64' | 'x86_64'): Buffer {
  const buf = Buffer.alloc(32)
  buf.writeUInt32BE(0xcffaedfe, 0)
  buf.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4)
  return buf
}

function createSyntheticReadinessApp(
  root: string,
  options: {
    readonly includeCua?: boolean
    readonly fixtureArch?: 'arm64' | 'x86_64'
    readonly fixtureExeBytes?: Buffer
  } = {},
): {
  readonly app: string
  readonly manifestPath: string
  readonly fixtureApp: string
  readonly fixtureExe: string
  readonly fixturePlist: string
  readonly fixtureSwift: string
} {
  const app = createSyntheticApp(root, { includeCua: options.includeCua ?? true, includeAssist: true })
  const res = join(app, 'Contents/Resources/resources')
  const assistDir = join(res, 'assist')
  const localesDir = join(assistDir, 'locales')
  const harnessLib = join(res, 'harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib')
  const fixtureDir = join(assistDir, 'fixture')
  const fixtureApp = join(fixtureDir, `${OPERATOR_READINESS_FIXTURE_NAME}.app`)
  const fixtureMacos = join(fixtureApp, 'Contents/MacOS')
  mkdirSync(localesDir, { recursive: true })
  mkdirSync(harnessLib, { recursive: true })
  mkdirSync(fixtureMacos, { recursive: true })

  const enPath = join(localesDir, 'en.json')
  const zhPath = join(localesDir, 'zh.json')
  const supPath = join(harnessLib, 'assist-supervisor.js')
  const wrkPath = join(harnessLib, 'assist-worker.js')
  const fixtureSwift = join(fixtureDir, 'two-window-fixture.swift')
  const fixtureExe = join(fixtureMacos, OPERATOR_READINESS_FIXTURE_NAME)
  const fixturePlist = join(fixtureApp, 'Contents/Info.plist')

  writeFileSync(enPath, '{"ok":"ok"}\n')
  writeFileSync(zhPath, '{"ok":"好"}\n')
  writeFileSync(supPath, 'export const sup = 1\n')
  writeFileSync(wrkPath, 'export const wrk = 1\n')
  writeFileSync(fixtureSwift, '// synthetic fixture source\n')
  writeFileSync(fixtureExe, options.fixtureExeBytes ?? makeMachOHeader(options.fixtureArch ?? 'arm64'))
  chmodSync(fixtureExe, 0o755)
  writeFileSync(
    fixturePlist,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      `  <key>CFBundleExecutable</key><string>${OPERATOR_READINESS_FIXTURE_NAME}</string>`,
      `  <key>CFBundleIdentifier</key><string>${OPERATOR_READINESS_FIXTURE_BUNDLE_ID}</string>`,
      `  <key>CFBundleName</key><string>${OPERATOR_READINESS_FIXTURE_NAME}</string>`,
      '  <key>CFBundlePackageType</key><string>APPL</string>',
      `  <key>CFBundleShortVersionString</key><string>${OPERATOR_READINESS_FIXTURE_VERSION}</string>`,
      `  <key>CFBundleVersion</key><string>${OPERATOR_READINESS_FIXTURE_VERSION}</string>`,
      '</dict></plist>',
      '',
    ].join('\n'),
  )

  const sha = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')
  const manifestPath = join(assistDir, 'manifest.json')
  writeFileSync(
    manifestPath,
    `${JSON.stringify({
      schemaVersion: 1,
      sealedDiagnosticProfile: OPERATOR_READINESS_PROFILE,
      sealedPolicy: {
        guideEnabled: true,
        editEnabled: true,
        imageAssistEnabled: false,
        editAllowlist: OPERATOR_READINESS_FIXTURE_CONTROL_IDS.map(controlIdentifier => ({
          bundleId: OPERATOR_READINESS_FIXTURE_BUNDLE_ID,
          signingTeam: 'adhoc',
          minVersion: OPERATOR_READINESS_FIXTURE_VERSION,
          maxVersion: OPERATOR_READINESS_FIXTURE_VERSION,
          controlRole: 'AXTextField',
          controlIdentifier,
        })),
        approvedRoutes: [{ ...OPERATOR_READINESS_APPROVED_ROUTE }],
      },
      files: {
        'locales/en.json': sha(enPath),
        'locales/zh.json': sha(zhPath),
        '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js': sha(supPath),
        '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js': sha(wrkPath),
        'fixture/two-window-fixture.swift': sha(fixtureSwift),
        'fixture/OctopusTwoWindowFixture.app/Contents/Info.plist': sha(fixturePlist),
        [OPERATOR_READINESS_FIXTURE_EXE_MANIFEST_KEY]: sha(fixtureExe),
      },
    }, null, 2)}\n`,
  )
  return { app, manifestPath, fixtureApp, fixtureExe, fixturePlist, fixtureSwift }
}

describe('local internal operator-readiness opt-in, fixture policy validation, and anti-promotion guards (audit28 + audit31)', () => {
  it('enforces explicit local internal prepare phase and rejects omitted phase, conflicting env, and ambiguous CLI flags', () => {
    expect(resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'bundled',
      operatorReadiness: true,
      env: {},
    })).toEqual({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'bundled',
      assistSigningMode: 'internal-adhoc',
      operatorReadiness: true,
    })

    expect(resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'download-prep',
      operatorReadiness: true,
      env: {},
    }).operatorReadiness).toBe(true)

    /* Audit31/audit34: omitted phase, mode, or cuaMode MUST fail even when set in env! */
    expect(() => resolveMacosVerificationContext({
      operatorReadiness: true,
      env: { DSH_DESKTOP_VERIFY_PHASE: 'prepare', DSH_DESKTOP_VERIFY_MODE: 'internal', DSH_DESKTOP_CUA_MODE: 'bundled' },
    })).toThrow(/explicit --phase prepare/)
    expect(() => resolveMacosVerificationContext({
      phase: 'prepare',
      operatorReadiness: true,
      env: { DSH_DESKTOP_VERIFY_MODE: 'internal', DSH_DESKTOP_CUA_MODE: 'bundled' },
    })).toThrow(/explicit --mode internal/)
    expect(() => resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      operatorReadiness: true,
      env: { DSH_DESKTOP_CUA_MODE: 'bundled' },
    })).toThrow(/explicit --cua-mode/)
    expect(() => resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'bundled',
      operatorReadiness: true,
      env: { DSH_DESKTOP_CUA_MODE: 'download-prep' },
    })).toThrow(/conflicts with DSH_DESKTOP_CUA_MODE=download-prep/)

    /* Ordinary non-operator CI resolution remains completely unchanged under CI/GITHUB_ACTIONS. */
    expect(resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'bundled',
      env: { CI: 'true', GITHUB_ACTIONS: 'true', DSH_DESKTOP_BUILD_MODE: 'public' },
    })).toEqual({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'bundled',
      assistSigningMode: 'internal-adhoc',
      operatorReadiness: false,
    })

    /* Conflicting release/public/CI/arch env vars MUST fail even with explicit prepare/internal. */
    for (const badEnv of [
      { DSH_DESKTOP_BUILD_MODE: 'public' },
      { DSH_RELEASE_OPERATION: 'release' },
      { DSH_DESKTOP_VERIFY_PHASE: 'mounted' },
      { DSH_BUILD_ARCH: 'x64' },
      { CI: 'true' },
      { GITHUB_ACTIONS: 'true' },
    ]) {
      expect(() => resolveMacosVerificationContext({
        phase: 'prepare',
        mode: 'internal',
        cuaMode: 'bundled',
        operatorReadiness: true,
        env: badEnv,
      })).toThrow(/conflicts|forbidden|strictly local/i)
    }

    expect(() => resolveMacosVerificationContext({
      phase: 'mounted',
      mode: 'internal',
      cuaMode: 'bundled',
      operatorReadiness: true,
      env: {},
    })).toThrow(/internal prepare-only/)

    expect(() => resolveMacosVerificationContext({
      phase: 'mounted',
      mode: 'public',
      teamId: 'SYNTH12345',
      cuaMode: 'bundled',
      operatorReadiness: true,
      env: {},
    })).toThrow(/internal prepare-only/)

    expect(() => resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      cuaMode: 'excluded-baseline',
      operatorReadiness: true,
      env: {},
    })).toThrow(/excluded-baseline/)

    /* Ambient env vars can never silently enable operatorReadiness. */
    expect(resolveMacosVerificationContext({
      phase: 'prepare',
      mode: 'internal',
      env: { ASSIST_OPERATOR_READINESS: '1', DSH_ASSIST_OPERATOR_READINESS: '1' },
    }).operatorReadiness).toBe(false)

    /* Audit31 cli.log regressions: CLI operator subcommands MUST reject omitted/conflicting/duplicate args. */
    const gatesScript = join(REPO_ROOT, 'scripts/verify-desktop-macos-gates.ts')
    const cliRoot = makeTempDir('op-cli-strict-')
    const cliApp = createSyntheticReadinessApp(cliRoot).app
    const cleanEnv = { PATH: process.env.PATH, HOME: cliRoot }
    for (const [args, extraEnv] of [
      [['resolve-context', '--assist-operator-readiness'], {}],
      [['resolve-context', '--assist-operator-readiness'], { DSH_DESKTOP_VERIFY_PHASE: 'prepare', DSH_DESKTOP_VERIFY_MODE: 'internal', DSH_DESKTOP_CUA_MODE: 'bundled' }],
      [['resolve-context', '--assist-operator-readiness', '--phase', 'prepare', '--mode', 'internal'], { DSH_DESKTOP_CUA_MODE: 'bundled' }],
      [['resolve-context', '--assist-operator-readiness', '--phase', 'prepare', '--mode', 'internal', '--cua-mode', 'bundled'], { DSH_DESKTOP_BUILD_MODE: 'public' }],
      [['verify-operator-readiness-bundle', cliApp, '--phase', 'mounted', '--mode', 'public'], {}],
      [['verify-operator-readiness-bundle', cliApp, '--phase', 'prepare', '--phase', 'mounted', '--mode', 'internal', '--arch', 'arm64', '--cua-mode', 'bundled'], {}],
      [['record-operator-readiness', cliApp, '--phase', 'mounted', '--mode', 'public'], { DSH_DESKTOP_BUILD_MODE: 'public', DSH_BUILD_ARCH: 'x64' }],
      [['verify-operator-readiness-receipt', cliApp, '--phase', 'mounted', '--mode', 'public', '--arch', 'x64', '--cua-mode', 'excluded-baseline'], {}],
    ] as const) {
      const res = spawnSync(process.execPath, ['--import', 'tsx/esm', gatesScript, ...args], {
        encoding: 'utf8',
        env: { ...cleanEnv, ...extraEnv },
      })
      expect(res.status, `expected refusal for ${args.join(' ')}`).not.toBe(0)
      expect(existsSync(`${cliApp}.operator-readiness.json`)).toBe(false)
    }
  })

  it('validates the exact 7-file readiness manifest schema and rejects policy widening, team substitution, or loopback routes', () => {
    const root = makeTempDir('readiness-manifest-schema-')
    const fixture = createSyntheticReadinessApp(root)
    const validObj = JSON.parse(readFileSync(fixture.manifestPath, 'utf8')) as Record<string, unknown>
    expect(Object.keys(validateReadinessManifestObject(validObj))).toHaveLength(7)

    /* Missing 7th fixture executable manifest entry MUST fail. */
    const missingExe = structuredClone(validObj) as { files: Record<string, string> }
    delete missingExe.files['fixture/OctopusTwoWindowFixture.app/Contents/MacOS/OctopusTwoWindowFixture']
    expect(() => validateReadinessManifestObject(missingExe)).toThrow(/missing required files entry/)

    /* Arbitrary fixture signing team substitution MUST fail. */
    const badTeam = structuredClone(validObj) as { sealedPolicy: { editAllowlist: Array<Record<string, unknown>> } }
    badTeam.sealedPolicy.editAllowlist[0]!.signingTeam = 'EXAMPLETEAM'
    expect(() => validateReadinessManifestObject(badTeam)).toThrow(/editAllowlist entry rejected/)

    /* Image assistance enabled MUST fail. */
    const badImage = structuredClone(validObj) as { sealedPolicy: Record<string, unknown> }
    badImage.sealedPolicy.imageAssistEnabled = true
    expect(() => validateReadinessManifestObject(badImage)).toThrow(/imageAssistEnabled=false/)

    /* Loopback HTTP route MUST fail. */
    const badRoute = structuredClone(validObj) as { sealedPolicy: { approvedRoutes: Array<Record<string, unknown>> } }
    badRoute.sealedPolicy.approvedRoutes[0]!.allowLoopbackHttp = true
    expect(() => validateReadinessManifestObject(badRoute)).toThrow(/canonical HTTPS DeepSeek route/)

    /* Extra control or wrong bundleId MUST fail. */
    const badBundle = structuredClone(validObj) as { sealedPolicy: { editAllowlist: Array<Record<string, unknown>> } }
    badBundle.sealedPolicy.editAllowlist[1]!.bundleId = 'com.apple.TextEdit'
    expect(() => validateReadinessManifestObject(badBundle)).toThrow(/editAllowlist entry rejected/)

    /* Missing fixture Info.plist manifest file entry MUST fail. */
    const missingFile = structuredClone(validObj) as { files: Record<string, string> }
    delete missingFile.files['fixture/OctopusTwoWindowFixture.app/Contents/Info.plist']
    expect(() => validateReadinessManifestObject(missingFile)).toThrow(/missing required files entry/)

    /* Unexpected top-level key MUST fail. */
    expect(() => validateReadinessManifestObject({ ...validObj, allowTestHarness: true })).toThrow(/unexpected top-level key/)
  })

  it('requires real 14-case smoke before receipt issuance and rejects x86_64, substituted executable, loose mode, symlink, and cuaMode drift', () => {
    const root = makeTempDir('readiness-bundle-verify-')
    const fixture = createSyntheticReadinessApp(root, { includeCua: true, fixtureArch: 'arm64' })
    const validCodesign = (_cmd: string, args: readonly string[]) => {
      const target = args.at(-1)
      const isApp = target === fixture.fixtureApp
      const cdhash = isApp ? 'a'.repeat(40) : 'b'.repeat(40)
      return {
        status: 0,
        stdout: '',
        stderr: [
          `Identifier=${OPERATOR_READINESS_FIXTURE_BUNDLE_ID}`,
          isApp ? 'Format=app bundle with Mach-O thin (arm64)' : 'Format=Mach-O thin (arm64)',
          'Signature=adhoc',
          'TeamIdentifier=not set',
          `CDHash=${cdhash}`,
        ].join('\n'),
      }
    }

    const greenSmokeRunner = (_cmd: string, args: readonly string[]) => {
      expect(args).toContain('--assist-smoke')
      return {
        status: 0,
        stdout: `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`,
        stderr: '',
      }
    }

    const verified = verifyOperatorReadinessBundle(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })
    expect(verified.ok).toBe(true)
    expect(verified.fixtureSigningTeam).toBe('adhoc')
    expect(verified.fixtureArch).toBe('arm64')
    expect(verified.fixtureExeSha256).toMatch(/^[0-9a-f]{64}$/)

    /* Audit31 finding 4: x86_64 Mach-O fixture inside arm64 carrier MUST be rejected! */
    const x64Fixture = createSyntheticReadinessApp(makeTempDir('readiness-x64-bin-'), {
      includeCua: true,
      fixtureArch: 'x86_64',
    })
    expect(readMachOArchitectures(x64Fixture.fixtureExe)).toEqual(['x86_64'])
    expect(() => verifyOperatorReadinessBundle(x64Fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })).toThrow(/single-slice arm64 Mach-O/)

    /* Audit31 finding 4: substituting a different arm64 binary with identical metadata MUST fail manifest SHA-256! */
    const origExe = readFileSync(fixture.fixtureExe)
    const differentArm64 = Buffer.concat([makeMachOHeader('arm64'), Buffer.from('different-arm64-code')])
    writeFileSync(fixture.fixtureExe, differentArm64)
    chmodSync(fixture.fixtureExe, 0o755)
    expect(() => verifyOperatorReadinessBundle(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })).toThrow(/SHA-256 mismatch/)
    writeFileSync(fixture.fixtureExe, origExe)
    chmodSync(fixture.fixtureExe, 0o755)

    /* Audit31 finding 1: failed smoke, nonzero exit with green stdout, or incomplete/skipped smoke MUST prevent receipt creation! */
    const receiptPath = `${fixture.app}.operator-readiness.json`
    for (const badSmoke of [
      () => ({ status: 1, stdout: `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`, stderr: 'failed' }),
      () => ({
        status: 0,
        stdout: `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify({
          ...makeGreenSummary('smoke'),
          ok: false,
          executed: 13,
          passed: 13,
          skipped: 1,
          requiredSkipped: 1,
          cases: makeCases(ASSIST_SMOKE_REQUIRED_CASE_IDS.slice(0, 13)),
        })}\n`,
        stderr: '',
      }),
    ]) {
      expect(() => recordOperatorReadinessReceipt(fixture.app, {
        phase: 'prepare',
        mode: 'internal',
        arch: 'arm64',
        cuaMode: 'bundled',
        env: {},
        runSpawn: validCodesign,
        runSmokeSpawn: badSmoke,
      })).toThrow(/nonzero status 1|ok=false/)
      expect(existsSync(receiptPath)).toBe(false)
    }

    /* Passing 14-case smoke records private 0o600 receipt with assistSmokeVerified=true and qualifiedForP0=false. */
    const { receipt } = recordOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })
    expect(existsSync(`${fixture.app}.prepared.json`)).toBe(false)
    expect(receipt.distributable).toBe(false)
    expect(receipt.promotableToDmg).toBe(false)
    expect(receipt.qualifiedForP0).toBe(false)
    expect(receipt.assistSmokeVerified).toBe(true)
    expect(receipt.assistSmokeCaseCount).toBe(ASSIST_SMOKE_REQUIRED_CASE_IDS.length)
    expect(verifyOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      expectedCuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })).toEqual(receipt)

    /* Audit31 finding 5: editing cuaMode from bundled to download-prep MUST fail! */
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, cuaMode: 'download-prep' }))
    if (process.platform !== 'win32') chmodSync(receiptPath, 0o600)
    expect(() => verifyOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      expectedCuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })).toThrow(/failed invariants/)
    expect(() => verifyOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      expectedCuaMode: 'download-prep',
      env: {},
      runSpawn: validCodesign,
    })).toThrow(/download-prep payload mismatch/)
    writeFileSync(receiptPath, JSON.stringify(receipt))

    /* Audit31 finding 5: mode 0644 receipt MUST fail verify, and re-recording MUST atomically restore 0600! */
    if (process.platform !== 'win32') {
      chmodSync(receiptPath, 0o644)
      expect(() => verifyOperatorReadinessReceipt(fixture.app, {
        phase: 'prepare',
        mode: 'internal',
        arch: 'arm64',
        expectedCuaMode: 'bundled',
        env: {},
        runSpawn: validCodesign,
      })).toThrow(/owner-only \(0600\)/)

      recordOperatorReadinessReceipt(fixture.app, {
        phase: 'prepare',
        mode: 'internal',
        arch: 'arm64',
        cuaMode: 'bundled',
        env: {},
        runSpawn: validCodesign,
        runSmokeSpawn: greenSmokeRunner,
      })
      expect(statSync(receiptPath).mode & 0o777).toBe(0o600)
    }

    /* Audit34 standalone caveat 1: success followed by failed rerun on exact SAME bytes MUST
       invalidate prior regular receipt so verifyOperatorReadinessReceipt cannot pass on old evidence,
       while preserving unrelated sibling files. */
    const unrelatedFile = join(root, 'unrelated-sibling.txt')
    writeFileSync(unrelatedFile, 'keep-me\n')
    expect(() => recordOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: () => ({ status: 1, stdout: `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`, stderr: 'rerun failed' }),
    })).toThrow(/nonzero status 1/)
    expect(existsSync(receiptPath)).toBe(false)
    expect(readFileSync(unrelatedFile, 'utf8')).toBe('keep-me\n')
    expect(() => verifyOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      expectedCuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })).toThrow(/ENOENT/)

    /* Re-record cleanly, then prove disallowed/invalid rerun context leaves existing receipt intact! */
    recordOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })
    expect(existsSync(receiptPath)).toBe(true)
    expect(() => recordOperatorReadinessReceipt(fixture.app, {
      phase: 'mounted',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })).toThrow(/internal prepare-only/)
    expect(existsSync(receiptPath)).toBe(true)
    expect(() => recordOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: { CI: 'true' },
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })).toThrow(/strictly local/)
    expect(existsSync(receiptPath)).toBe(true)

    /* Ordinary .prepared.json seal is preserved if direct record fails on promotable bundle. */
    rmSync(receiptPath)
    const ordinarySeal = `${fixture.app}.prepared.json`
    writeFileSync(ordinarySeal, '{"schemaVersion":2}\n', { mode: 0o600 })
    expect(() => recordOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })).toThrow(/promotable preparation seal/)
    expect(readFileSync(ordinarySeal, 'utf8')).toBe('{"schemaVersion":2}\n')
    rmSync(ordinarySeal)

    /* Non-regular directory at receipt path MUST be refused without deleting it. */
    mkdirSync(receiptPath)
    expect(() => recordOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })).toThrow(/non-regular or symlinked/)
    expect(statSync(receiptPath).isDirectory()).toBe(true)
    rmSync(receiptPath, { recursive: true, force: true })

    /* Symlinked parent directory MUST be refused without following or modifying targets. */
    const linkedParent = join(makeTempDir('symlink-parent-'), 'parent-link')
    symlinkSync(root, linkedParent)
    const appViaLinkedParent = join(linkedParent, 'octopus_DSH.app')
    expect(() => recordOperatorReadinessReceipt(appViaLinkedParent, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })).toThrow(/physical directory, not a symlink/)
    expect(() => verifyOperatorReadinessReceipt(appViaLinkedParent, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      expectedCuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })).toThrow(/physical directory, not a symlink/)

    /* Audit31 finding 5: symlinked receipt MUST fail both verify and record without unlinking link or target! */
    const realTarget = join(root, 'outside-receipt.json')
    writeFileSync(realTarget, JSON.stringify(receipt), { mode: 0o600 })
    symlinkSync(realTarget, receiptPath)
    expect(() => verifyOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      expectedCuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
    })).toThrow(/regular non-symlink file/)
    expect(() => recordOperatorReadinessReceipt(fixture.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
      runSpawn: validCodesign,
      runSmokeSpawn: greenSmokeRunner,
    })).toThrow(/symlinked operator-readiness receipt/)
    expect(existsSync(receiptPath)).toBe(true)
    expect(readFileSync(realTarget, 'utf8')).toBe(JSON.stringify(receipt))
    rmSync(receiptPath)
  })

  it.runIf(process.platform === 'darwin' && process.arch === 'arm64')('verifies real compiled and ad-hoc signed arm64 stub while rejecting real x86_64 and second arm64 stubs', () => {
    const root = makeTempDir('real-macho-stub-')
    const c1 = join(root, 'stub1.c')
    const c2 = join(root, 'stub2.c')
    writeFileSync(c1, 'int main(void) { return 0; }\n')
    writeFileSync(c2, 'int main(void) { return 7; }\n')
    const arm1 = join(root, 'arm1')
    const arm2 = join(root, 'arm2')
    const x64 = join(root, 'x64')
    expect(spawnSync('clang', ['-arch', 'arm64', c1, '-o', arm1], { encoding: 'utf8' }).status).toBe(0)
    expect(spawnSync('clang', ['-arch', 'arm64', c2, '-o', arm2], { encoding: 'utf8' }).status).toBe(0)
    expect(spawnSync('clang', ['-arch', 'x86_64', c1, '-o', x64], { encoding: 'utf8' }).status).toBe(0)

    const buildRealApp = (sub: string, binPath: string) => {
      const f = createSyntheticReadinessApp(join(root, sub), {
        includeCua: true,
        fixtureExeBytes: readFileSync(binPath),
      })
      expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', f.fixtureApp], { encoding: 'utf8' }).status).toBe(0)
      /* Update manifest 7th key to exact ad-hoc signed assembly executable bytes. */
      const m = JSON.parse(readFileSync(f.manifestPath, 'utf8')) as { files: Record<string, string> }
      m.files[OPERATOR_READINESS_FIXTURE_EXE_MANIFEST_KEY] = createHash('sha256').update(readFileSync(f.fixtureExe)).digest('hex')
      writeFileSync(f.manifestPath, `${JSON.stringify(m, null, 2)}\n`)
      return f
    }

    const validArm = buildRealApp('valid-arm', arm1)
    const verified = verifyOperatorReadinessBundle(validArm.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
    })
    expect(verified.fixtureArch).toBe('arm64')
    expect(verified.fixtureSigningTeam).toBe('adhoc')

    /* Substituting a second compiled & ad-hoc signed arm64 binary with identical Info.plist MUST fail manifest SHA-256! */
    const otherArm = buildRealApp('other-arm', arm2)
    writeFileSync(validArm.fixtureExe, readFileSync(otherArm.fixtureExe))
    chmodSync(validArm.fixtureExe, 0o755)
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', validArm.fixtureApp], { encoding: 'utf8' }).status).toBe(0)
    expect(() => verifyOperatorReadinessBundle(validArm.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
    })).toThrow(/SHA-256 mismatch/)

    /* Real compiled & ad-hoc signed x86_64 binary MUST fail exact arm64 architecture check! */
    const wrongArch = buildRealApp('wrong-x64', x64)
    expect(() => verifyOperatorReadinessBundle(wrongArch.app, {
      phase: 'prepare',
      mode: 'internal',
      arch: 'arm64',
      cuaMode: 'bundled',
      env: {},
    })).toThrow(/single-slice arm64 Mach-O/)
  })

  it('refuses operator-readiness apps in every standalone and aggregate qualification gate while keeping operator smoke available (audit31 finding 2)', async () => {
    const root = makeTempDir('op-never-qualified-')
    const readiness = createSyntheticReadinessApp(join(root, 'readiness'), { includeCua: true })
    const ordinary = createSyntheticApp(join(root, 'ordinary'), { includeCua: true, includeAssist: true })
    let spawnCount = 0
    const greenAllRunner = (_cmd: string, args: readonly string[]) => {
      spawnCount += 1
      if (args.includes('--assist-smoke')) {
        return { status: 0, stdout: `${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`, stderr: '' }
      }
      if (args.includes('--assist-only')) {
        return { status: 0, stdout: `${ASSIST_QUALIFICATION_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('qualification'))}\n`, stderr: '' }
      }
      return { status: 0, stdout: 'macos-installed-cua OK: {}\n', stderr: '' }
    }

    const receiptPath = `${readiness.app}.operator-readiness.json`
    writeFileSync(receiptPath, '{"readiness":"operator-readiness-v1"}\n', { mode: 0o600 })

    /* Test BOTH with receipt present AND with receipt removed (manifest intact). */
    for (const hasReceipt of [true, false]) {
      if (!hasReceipt && existsSync(receiptPath)) rmSync(receiptPath)
      spawnCount = 0
      expect(() => runInstalledAssistGate({
        app: readiness.app,
        suite: 'qualification',
        mode: 'internal',
        runSpawn: greenAllRunner,
      })).toThrow(/Refusing P0 qualification on an operator-readiness bundle/)
      expect(spawnCount).toBe(0)

      await expect(verifyInstalledMacosGates({
        app: readiness.app,
        arch: 'arm64',
        mode: 'internal',
        cuaMode: 'bundled',
        requireAssistQualification: true,
        runSpawn: greenAllRunner,
      })).rejects.toThrow(/refuses operator-readiness bundles/)
      expect(spawnCount).toBe(0)

      await expect(verifyInstalledMacosGates({
        app: readiness.app,
        arch: 'arm64',
        mode: 'public',
        teamId: 'SYNTH12345',
        cuaMode: 'bundled',
        requireAssistQualification: true,
        runSpawn: greenAllRunner,
      })).rejects.toThrow(/refuses operator-readiness bundles/)
      expect(spawnCount).toBe(0)

      /* Operator-only smoke remains available and NEVER qualifies P0. */
      const smoke = runInstalledAssistGate({
        app: readiness.app,
        suite: 'smoke',
        mode: 'internal',
        runSpawn: greenAllRunner,
      })
      expect(smoke.qualifiedForP0).toBe(false)
      expect(smoke.passed).toBe(ASSIST_SMOKE_REQUIRED_CASE_IDS.length)
    }

    /* Clean ordinary control still passes qualification gate. */
    const cleanQual = await verifyInstalledMacosGates({
      app: ordinary,
      arch: 'arm64',
      mode: 'internal',
      cuaMode: 'bundled',
      requireAssistQualification: true,
      runSpawn: greenAllRunner,
    })
    expect(cleanQual.qualifiedForP0).toBe(true)
  })

  it('rejects stray diagnostic manifests anywhere in app and stale receipts in excluded-baseline standalone checks (audit31 finding 5)', () => {
    const root = makeTempDir('ordinary-no-residue-')
    const cleanOrdinary = createSyntheticApp(join(root, 'ordinary'), { includeCua: true, includeAssist: true })
    expect(verifyNoOperatorReadinessResidue(cleanOrdinary)).toEqual({ ok: true, violations: [] })

    /* Stray old/assist/manifest.json with diagnostic policy MUST fail ordinary residue scan! */
    const strayDir = join(cleanOrdinary, 'Contents/Resources/resources/old/assist')
    mkdirSync(strayDir, { recursive: true })
    writeFileSync(join(strayDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      sealedDiagnosticProfile: OPERATOR_READINESS_PROFILE,
      files: {},
    }))
    const strayReport = verifyNoOperatorReadinessResidue(cleanOrdinary)
    expect(strayReport.ok).toBe(false)
    expect(strayReport.violations.some(v => v.includes('old/assist/manifest.json'))).toBe(true)
    rmSync(join(cleanOrdinary, 'Contents/Resources/resources/old'), { recursive: true, force: true })

    /* Standalone excluded-baseline absence check MUST reject stale .operator-readiness.json receipt! */
    const cleanBaseline = createSyntheticApp(join(root, 'baseline'), { includeCua: false, includeAssist: false })
    expect(verifyPayloadAbsence(cleanBaseline, 'excluded-baseline', 'arm64').ok).toBe(true)
    const staleReceipt = `${cleanBaseline}.operator-readiness.json`
    writeFileSync(staleReceipt, '{"readiness":"operator-readiness-v1"}\n', { mode: 0o600 })
    const baselineWithReceipt = verifyPayloadAbsence(cleanBaseline, 'excluded-baseline', 'arm64')
    expect(baselineWithReceipt.ok).toBe(false)
    expect(baselineWithReceipt.violations.some(v => v.includes('.operator-readiness.json'))).toBe(true)
    rmSync(staleReceipt)

    /* verifyMountedManifest MUST reject any mounted bundle with operator-readiness residue. */
    const readiness = createSyntheticReadinessApp(join(root, 'readiness'))
    const resources = join(readiness.app, 'Contents/Resources/resources')
    const release = { version: '0.2.1-alpha.1', commit: 'a'.repeat(40) }
    const sourceState = { modifiedAtBuild: false, modifiedAtPackaging: false }
    writeFileSync(join(resources, 'build-info.json'), JSON.stringify({ release, sourceState, runtimeVersion: release.version }))
    const dmg = join(root, 'octopus_DSH.dmg')
    writeFileSync(dmg, 'synthetic-dmg')
    const manifestPath = join(root, 'internal.release.json')
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      mode: 'internal',
      repository: 'AlataChan/deepseek-harness',
      ref: 'refs/heads/master',
      sourceState,
      release,
      shellVersion: '0.2.1',
      target: 'macos-arm64',
      payloadSha256: payloadDigest(resources),
      artifact: artifactDigest(dmg),
    }))
    expect(() => verifyMountedManifest({
      manifestPath,
      dmgPath: dmg,
      appPath: readiness.app,
      mode: 'internal',
      verifySignatures: () => {},
      verifyBundleSignatures: () => {},
    })).toThrow(/operator-readiness residue/)
  })

  it.skipIf(process.platform === 'win32')('verify-desktop-bundle.sh rejects invalid operator flags and never prints Safe to package for operator builds', () => {
    const root = makeTempDir('bundle-sh-op-readiness-')
    const app = createSyntheticApp(root)
    const cleanEnv = { PATH: process.env.PATH, HOME: root }
    for (const args of [
      ['--assist-operator-readiness', app],
      ['--phase', 'mounted', '--mode', 'internal', '--assist-operator-readiness', app],
      ['--phase', 'prepare', '--mode', 'public', '--assist-operator-readiness', app],
      ['--phase', 'prepare', '--phase', 'mounted', '--mode', 'internal', app],
      ['--phase', 'prepare', '--mode', 'internal', '--cua-mode', 'excluded-baseline', '--assist-operator-readiness', app],
    ]) {
      const res = spawnSync('bash', [join(REPO_ROOT, 'scripts/verify-desktop-bundle.sh'), ...args], {
        encoding: 'utf8',
        env: cleanEnv,
      })
      expect(res.status, `expected refusal for ${args.join(' ')}`).not.toBe(0)
    }

    /* Check the actual Result banner snippet in verify-desktop-bundle.sh for operator vs ordinary mode. */
    const bundleSrc = readFileSync(join(REPO_ROOT, 'scripts/verify-desktop-bundle.sh'), 'utf8')
    const resultSection = bundleSrc.slice(bundleSrc.indexOf('# ── Result'))
    const opBanner = spawnSync('bash', ['-c', `FAIL=0; PASS=10; OPERATOR_READINESS=true\n${resultSection}`], { encoding: 'utf8' })
    expect(opBanner.status).toBe(0)
    expect(opBanner.stdout).toContain('do not package or distribute')
    expect(opBanner.stdout).not.toContain('Safe to package')

    const normBanner = spawnSync('bash', ['-c', `FAIL=0; PASS=10; OPERATOR_READINESS=false\n${resultSection}`], { encoding: 'utf8' })
    expect(normBanner.status).toBe(0)
    expect(normBanner.stdout).toContain('Safe to package')
  })
})
