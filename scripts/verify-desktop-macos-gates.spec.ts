/**
 * Offline fixture tests for `scripts/verify-desktop-macos-gates.ts`, macOS workflow branching,
 * signing phase/mode isolation, excluded-baseline/download-prep payload absence, strict
 * `--assist-smoke` vs `--assist-only` summary gates, and off-by-one 15 MB installer size delta limits.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  assertAssistP0Qualified,
  resolveMacosVerificationContext,
  runInstalledAssistGate,
  validateInstalledAssistOutput,
  verifyInstalledMacosGates,
  verifyMountedManifest,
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
    expect(verifyPayloadAbsence(cleanApp, 'excluded-baseline', 'arm64')).toEqual({
      ok: true,
      cuaMode: 'excluded-baseline',
      arch: 'arm64',
      violations: [],
    })

    const staleCua = join(cleanApp, 'Contents/Resources/resources/profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native/cua-driver')
    writeFileSync(staleCua, 'stale')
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
  it('accepts valid 14-case smoke output (non-qualifying) and 20-case full qualification output', () => {
    const smokeOut = `boot logs\n${ASSIST_SMOKE_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('smoke'))}\n`
    const smoke = validateInstalledAssistOutput('smoke', 0, smokeOut)
    expect(smoke.ok).toBe(true)
    expect(smoke.suite).toBe('smoke')
    expect(smoke.qualifiedForP0).toBe(false)
    expect(smoke.executed).toBe(14)
    expect(smoke.passed).toBe(14)
    expect(() => { assertAssistP0Qualified(smoke) }).toThrow(/cannot qualify desktop assistance for P0/i)

    const qualOut = `${ASSIST_QUALIFICATION_SUMMARY_PREFIX}${JSON.stringify(makeGreenSummary('qualification'))}\n`
    const qual = validateInstalledAssistOutput('qualification', 0, qualOut)
    expect(qual.ok).toBe(true)
    expect(qual.suite).toBe('qualification')
    expect(qual.qualifiedForP0).toBe(true)
    expect(qual.executed).toBe(20)
    expect(qual.passed).toBe(20)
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
      executed: 14,
      passed: 14,
      failed: 0,
      skipped: 6,
      requiredSkipped: 6,
      cases: [
        ...makeCases(ASSIST_SMOKE_REQUIRED_CASE_IDS),
        ...ASSIST_QUALIFICATION_REQUIRED_CASE_IDS.slice(14).map(id => ({ id, required: true, status: 'skipped' })),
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
    const countsOnly = { ok: true, executed: 14, passed: 14, failed: 0, skipped: 0, requiredSkipped: 0 }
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

    /* Cross-suite prefix contamination MUST fail. */
    expect(() => validateInstalledAssistOutput('smoke', 0, greenQualLine)).toThrow(/wrong suite summary prefix/)
    expect(() => validateInstalledAssistOutput('qualification', 0, greenSmokeLine)).toThrow(/wrong suite summary prefix/)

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
        executed: 14,
        passed: 14,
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
    expect(okRes.passed).toBe(14)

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

    /* download-prep: runs absence + offline agent-desktop startup + --assist-smoke on arm64, NEVER legacy bundled Cua! */
    const dlApp = createSyntheticApp(makeTempDir('dl-prep-app-'), { includeCua: false, includeAssist: true })
    let offlineCalls = 0
    const dlRes = await verifyInstalledMacosGates({
      app: dlApp,
      arch: 'arm64',
      mode: 'public',
      teamId: 'SYNTH12345',
      cuaMode: 'download-prep',
      runSpawn: stubSpawn,
      runDownloadPrepOffline: async () => { offlineCalls += 1 },
    })
    expect(offlineCalls).toBe(1)
    expect(dlRes.legacyCuaVerified).toBe(false)
    expect(dlRes.offlineAgentDesktopVerified).toBe(true)
    expect(dlRes.downloadPrepDriverVerified).toBe(false)
    expect(dlRes.qualifiedForP0).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('--assist-smoke')

    /* bundled arm64: runs legacy bundled Cua + --assist-smoke (or --assist-only when qualification is requested). */
    calls.length = 0
    const bundledApp = createSyntheticApp(makeTempDir('bundled-app-'), { includeCua: true, includeAssist: true })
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
    expect(mountedRun).not.toContain('--assist-only "$installed/octopus_DSH.app" || true')
    expect(mountedRun).not.toContain('s.executed < 14')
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
    writeFileSync(join(mountedRes, 'node'), `#!/bin/sh\nif [ "$1" = "-p" ]; then echo arm64; exit 0; fi\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 })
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
