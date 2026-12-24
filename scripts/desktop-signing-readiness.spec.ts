/** Exercise the production phase branch without executing bundled code or using signing keys. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const script = readFileSync(new URL('./build-dmg.sh', import.meta.url), 'utf8')
const start = script.indexOf('info "Validating the $BUILD_MODE application before signing..."')
const end = script.indexOf('if [[ "$BUILD_MODE" == public ]]; then\n  node --import', start)

it.skipIf(process.platform === 'win32')('seals only after successful readiness and never runs readiness in the signing phase', () => {
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  const root = mkdtempSync(join(tmpdir(), 'desktop-readiness-phase-'))
  try {
    const invalidate = script.match(/if \[\[ "\$PHASE" != sign \]\]; then\n# Failed preparation[^\n]*\n(rm -f[^\n]+)/)?.[1]
    expect(invalidate).toBe('rm -f "${APP_BUNDLE}.prepared.json"')
    const branch = `if [[ "$PHASE" != sign ]]; then\n${invalidate}\nfi\n` + script.slice(start, end).replaceAll('/usr/bin/codesign', 'codesign_probe')
    for (const [phase, failReadiness] of [['prepare', false], ['prepare', true], ['sign', true], ['complete', false]] as const) {
      const trace = join(root, 'trace')
      const seal = `${root}/App.prepared.json`
      writeFileSync(trace, '')
      writeFileSync(seal, 'previous preparation seal')
      const result = spawnSync('bash', ['-c', `
set -euo pipefail
info() { :; }
ok() { :; }
fail() { exit 1; }
codesign_probe() { printf 'adhoc\\n' >> "$TRACE"; }
node() {
  if [[ "$*" == *'preparation.ts record'* ]]; then printf 'seal\\n' >> "$TRACE"; : > "$SEAL";
  elif [[ "$*" == *'preparation.ts verify'* ]]; then printf 'verify\\n' >> "$TRACE"; fi
}
bash() { printf 'readiness:%s\\n' "$*" >> "$TRACE"; [[ "$FAIL_READINESS" == false ]]; }
${branch}
`], { encoding: 'utf8', timeout: 5000, env: {
        PATH: process.env.PATH, HOME: root, REPO_ROOT: root, APP_BUNDLE: join(root, 'App'), RESOURCES: root,
        ARCH: 'arm64', BUILD_MODE: phase === 'complete' ? 'internal' : 'public', PHASE: phase, TRACE: trace, SEAL: seal, FAIL_READINESS: String(failReadiness),
      } })
      expect(result.error).toBeUndefined()
      const calls = readFileSync(trace, 'utf8').trim().split('\n')
      expect(result.status, result.stderr).toBe(failReadiness && phase === 'prepare' ? 1 : 0)
      expect(existsSync(seal)).toBe(phase === 'sign' || (phase === 'prepare' && !failReadiness))
      if (phase === 'sign') expect(calls).toEqual(['verify'])
      else {
        const readinessLine = calls.find(line => line.startsWith('readiness:'))
        expect(readinessLine).toBeDefined()
        expect(readinessLine).toContain('--phase prepare --mode internal')
      }
      if (phase === 'prepare' && !failReadiness) expect(calls.at(-1)).toBe('seal')
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('runs only static signing checks during public --sign-prepared without executing bundled code', () => {
  const pubStart = script.indexOf('if [[ "$BUILD_MODE" == public ]]; then\n  node --import')
  const pubEnd = script.indexOf('if ! /usr/bin/codesign --verify --deep --strict "$APP_BUNDLE"; then', pubStart)
  expect(pubStart).toBeGreaterThan(0)
  expect(pubEnd).toBeGreaterThan(pubStart)
  const pubBranch = script.slice(pubStart, pubEnd).replaceAll('/usr/bin/codesign', 'codesign_probe')
  const root = mkdtempSync(join(tmpdir(), 'desktop-public-static-sign-'))
  try {
    for (const cuaMode of ['bundled', 'download-prep', 'excluded-baseline'] as const) {
      const trace = join(root, `trace-${cuaMode}`)
      writeFileSync(trace, '')
      const result = spawnSync('bash', ['-c', `
set -euo pipefail
fail() { exit 1; }
codesign_probe() { printf 'codesign:%s\\n' "$*" >> "$TRACE"; }
node() { printf 'node:%s\\n' "$*" >> "$TRACE"; }
bash() { printf 'FORBIDDEN_BASH:%s\\n' "$*" >> "$TRACE"; exit 99; }
SIGN_ARGS=(--sign "Developer ID" --options runtime --timestamp)
${pubBranch}
`], { encoding: 'utf8', timeout: 5000, env: {
        PATH: process.env.PATH, HOME: root, REPO_ROOT: root, APP_BUNDLE: join(root, 'App'),
        ARCH: 'arm64', BUILD_MODE: 'public', CUA_MODE: cuaMode,
        DSH_MAC_SIGNING_IDENTITY: 'Developer ID', DSH_MAC_TEAM_ID: 'SYNTH12345', TRACE: trace,
      } })
      expect(result.status, result.stderr).toBe(0)
      const calls = readFileSync(trace, 'utf8').trim().split('\n')
      expect(calls.some(line => line.startsWith('FORBIDDEN_BASH:'))).toBe(false)
      expect(calls.some(line => line.includes('--verify-bundle') && line.includes('public SYNTH12345'))).toBe(true)
      expect(calls.some(line => line.includes('--verify-assist ') && !line.includes('--verify-assist-static'))).toBe(false)
      if (cuaMode === 'excluded-baseline') {
        expect(calls.some(line => line.includes('verify-payload-absence') && line.includes('excluded-baseline'))).toBe(true)
        expect(calls.some(line => line.includes('--verify-assist-static'))).toBe(false)
      } else {
        expect(calls.some(line => line.includes('--verify-assist-static') && line.includes('public SYNTH12345'))).toBe(true)
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('refuses the unphased public build before assembly or credential access', () => {
  const result = spawnSync('bash', ['scripts/build-dmg.sh'], {
    encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, DSH_DESKTOP_BUILD_MODE: 'public' },
  })
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain('Public builds require --prepare-only')
})

it.skipIf(process.platform === 'win32')('restricts --assist-operator-readiness strictly to local internal arm64 --prepare-only with assistance payload and rejects contradictory flags or CI/release env', () => {
  const disallowedCases: ReadonlyArray<{
    readonly args: readonly string[]
    readonly env?: Record<string, string>
    readonly pattern: RegExp
  }> = [
    { args: ['--arch', 'arm64', '--assist-operator-readiness'], pattern: /local internal arm64 --prepare-only/ },
    { args: ['--arch', 'arm64', '--sign-prepared', '--assist-operator-readiness'], pattern: /local internal arm64 --prepare-only/ },
    { args: ['--arch', 'arm64', '--sign-prepared', '--prepare-only', '--assist-operator-readiness'], pattern: /Conflicting or duplicate phase flags/ },
    { args: ['--arch', 'arm64', '--prepare-only', '--assist-operator-readiness'], env: { DSH_DESKTOP_BUILD_MODE: 'public' }, pattern: /local internal arm64 --prepare-only/ },
    { args: ['--arch', 'x64', '--prepare-only', '--assist-operator-readiness'], pattern: /local internal arm64 --prepare-only/ },
    { args: ['--arch', 'arm64', '--prepare-only', '--cua-mode', 'excluded-baseline', '--assist-operator-readiness'], pattern: /local internal arm64 --prepare-only/ },
    { args: ['--arch', 'arm64', '--prepare-only', '--assist-operator-readiness'], env: { CI: 'true', GITHUB_ACTIONS: 'true', DSH_RELEASE_OPERATION: 'release' }, pattern: /conflicting CI or release environment/ },
    { args: ['--arch', 'arm64', '--prepare-only', '--assist-operator-readiness'], env: { DSH_BUILD_ARCH: 'x64' }, pattern: /conflicting CI or release environment/ },
  ]
  for (const testCase of disallowedCases) {
    const result = spawnSync('bash', ['scripts/build-dmg.sh', ...testCase.args], {
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env.PATH, ...(testCase.env ?? {}) },
    })
    expect(result.status, `expected refusal for ${testCase.args.join(' ')}`).not.toBe(0)
    expect(result.stderr).toMatch(testCase.pattern)
  }
})

it.skipIf(process.platform === 'win32')('records non-promotable operator-readiness receipt with explicit flags, runs assist-smoke on ordinary prepare, and blocks --sign-prepared before credential preflight', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-op-readiness-phase-'))
  try {
    const branch = script.slice(start, end).replaceAll('/usr/bin/codesign', 'codesign_probe')

    /* 1. Operator readiness prepare branch passes explicit phase/mode/arch/cua-mode to
       record-operator-readiness, writes no .prepared.json, and exits before DMG. */
    const opTrace = join(root, 'op.trace')
    const preparedSeal = `${root}/App.prepared.json`
    writeFileSync(opTrace, '')
    writeFileSync(preparedSeal, 'stale seal')
    const opRes = spawnSync('bash', ['-c', `
set -euo pipefail
info() { :; }
ok() { :; }
fail() { printf 'FAIL:%s\\n' "$1" >&2; exit 1; }
codesign_probe() { printf 'codesign\\n' >> "$TRACE"; }
node() { printf 'node:%s\\n' "$*" >> "$TRACE"; }
bash() { printf 'verify-bundle:%s\\n' "$*" >> "$TRACE"; }
${branch}
printf 'REACHED_DMG\\n' >> "$TRACE"
`], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        REPO_ROOT: root,
        APP_BUNDLE: join(root, 'App'),
        RESOURCES: root,
        ARCH: 'arm64',
        BUILD_MODE: 'internal',
        CUA_MODE: 'bundled',
        PHASE: 'prepare',
        ASSIST_OPERATOR_READINESS: '1',
        TRACE: opTrace,
      },
    })
    expect(opRes.status, opRes.stderr).toBe(0)
    expect(existsSync(preparedSeal)).toBe(false)
    const opCalls = readFileSync(opTrace, 'utf8')
    expect(opCalls).toContain('verify-bundle:')
    expect(opCalls).toContain('--assist-operator-readiness')
    expect(opCalls).toContain('record-operator-readiness')
    expect(opCalls).toContain('--phase prepare --mode internal --arch arm64 --cua-mode bundled')
    expect(opCalls).not.toContain('desktop-macos-preparation.ts record')
    expect(opCalls).not.toContain('REACHED_DMG')

    /* 2. Ordinary arm64 prepare invokes 14-case assist-smoke BEFORE recording .prepared.json, and aborts without sealing if smoke fails. */
    const normTrace = join(root, 'norm.trace')
    writeFileSync(normTrace, '')
    const normFailSmoke = spawnSync('bash', ['-c', `
set -euo pipefail
info() { :; }
ok() { :; }
fail() { printf 'FAIL:%s\\n' "$1" >&2; exit 1; }
codesign_probe() { :; }
node() {
  printf 'node:%s\\n' "$*" >> "$TRACE"
  if [[ "$*" == *'assist-smoke'* ]]; then return 1; fi
}
bash() { printf 'verify-bundle:%s\\n' "$*" >> "$TRACE"; }
${branch}
`], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        REPO_ROOT: root,
        APP_BUNDLE: join(root, 'App'),
        RESOURCES: root,
        ARCH: 'arm64',
        BUILD_MODE: 'internal',
        CUA_MODE: 'bundled',
        PHASE: 'prepare',
        ASSIST_OPERATOR_READINESS: '0',
        TRACE: normTrace,
      },
    })
    expect(normFailSmoke.status).not.toBe(0)
    expect(normFailSmoke.stderr).toContain('14-case desktop-assist smoke failed')
    const normCalls = readFileSync(normTrace, 'utf8')
    expect(normCalls).toContain('verify-desktop-macos-gates.ts assist-smoke')
    expect(normCalls).not.toContain('desktop-macos-preparation.ts record')

    /* 3. Public --sign-prepared checks verify-no-operator-readiness-residue BEFORE
       credential preflight (zero keychain probe on operator app). */
    expect(script.indexOf('verify-no-operator-readiness-residue')).toBeLessThan(
      script.indexOf('verify-desktop-release.ts" preflight'),
    )

    /* 4. Re-running --sign-prepared WITHOUT --assist-operator-readiness MUST run
       verify-no-operator-readiness-residue and refuse promotion. */
    const signTrace = join(root, 'sign.trace')
    writeFileSync(signTrace, '')
    const signRes = spawnSync('bash', ['-c', `
set -euo pipefail
info() { :; }
ok() { :; }
fail() { printf 'FAIL:%s\\n' "$1" >&2; exit 1; }
codesign_probe() { :; }
node() {
  printf 'node:%s\\n' "$*" >> "$TRACE"
  if [[ "$*" == *'verify-no-operator-readiness-residue'* ]]; then return 1; fi
}
${branch}
`], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        REPO_ROOT: root,
        APP_BUNDLE: join(root, 'App'),
        RESOURCES: root,
        ARCH: 'arm64',
        BUILD_MODE: 'public',
        PHASE: 'sign',
        ASSIST_OPERATOR_READINESS: '0',
        TRACE: signTrace,
      },
    })
    expect(signRes.status).not.toBe(0)
    expect(signRes.stderr).toContain('Refusing to sign or promote an operator-readiness bundle')
    const signCalls = readFileSync(signTrace, 'utf8')
    expect(signCalls).toContain('verify-no-operator-readiness-residue')
    expect(signCalls).not.toContain('desktop-macos-preparation.ts verify')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('passes --readiness-diagnostic-sealed-policy only when --assist-operator-readiness is enabled and never --allow-test-harness', () => {
  const helperStart = script.indexOf('if [[ "$ARCH" == arm64 && "$CUA_MODE" != excluded-baseline ]]; then')
  const helperEnd = script.indexOf('if [[ "$ARCH" == arm64 ]]; then', helperStart)
  expect(helperStart).toBeGreaterThan(0)
  expect(helperEnd).toBeGreaterThan(helperStart)
  const helperBranch = script.slice(helperStart, helperEnd)
  expect(helperBranch).toContain('--readiness-diagnostic-sealed-policy --fixture-signing-team adhoc')
  expect(helperBranch).not.toContain('--allow-test-harness')
})

it.skipIf(process.platform === 'win32')('defaults ASSIST_PILOT_POLICY=1 only for local one-shot arm64 internal product builds', () => {
  const sliceStart = script.indexOf('set -euo pipefail')
  const sliceEnd = script.indexOf('node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-release.ts" config-preflight')
  expect(sliceStart).toBeGreaterThan(0)
  expect(sliceEnd).toBeGreaterThan(sliceStart)
  const headerSlice = `${script.slice(sliceStart, sliceEnd)}\nprintf 'ASSIST_PILOT_POLICY=%s\\nDMG_OUTPUT=%s\\n' "$ASSIST_PILOT_POLICY" "$DMG_OUTPUT"\n`

  const runHeader = (args: readonly string[], env: Record<string, string> = {}) => spawnSync(
    'bash',
    ['-c', headerSlice, 'scripts/build-dmg.sh', ...args],
    { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, ...env } },
  )

  const localDefault = runHeader([])
  expect(localDefault.status, localDefault.stderr).toBe(0)
  expect(localDefault.stdout).toContain('ASSIST_PILOT_POLICY=1\n')
  expect(localDefault.stdout).toMatch(/DMG_OUTPUT=.*\/dist\/octopus_DSH\.dmg\n/)

  const defaultOffCases: ReadonlyArray<{
    readonly label: string
    readonly args: readonly string[]
    readonly env?: Record<string, string>
  }> = [
    { label: 'explicit 0', args: [], env: { OCTOPUS_ASSIST_PILOT_POLICY: '0' } },
    { label: 'CI=true', args: [], env: { CI: 'true' } },
    { label: 'GITHUB_ACTIONS=true', args: [], env: { GITHUB_ACTIONS: 'true' } },
    { label: 'DSH_RELEASE_OPERATION', args: [], env: { DSH_RELEASE_OPERATION: 'release' } },
    { label: '--prepare-only', args: ['--prepare-only'] },
    { label: '--sign-prepared', args: ['--sign-prepared'] },
    { label: '--arch x64', args: ['--arch', 'x64'] },
    { label: 'excluded-baseline', args: ['--cua-mode', 'excluded-baseline'] },
    { label: 'operator-readiness', args: ['--prepare-only', '--assist-operator-readiness'] },
    { label: 'public prepare-only', args: ['--prepare-only'], env: { DSH_DESKTOP_BUILD_MODE: 'public' } },
  ]
  for (const testCase of defaultOffCases) {
    const res = runHeader(testCase.args, testCase.env)
    expect(res.status, `${testCase.label}: ${res.stderr}`).toBe(0)
    expect(res.stdout, testCase.label).toContain('ASSIST_PILOT_POLICY=0\n')
  }

  const invalidCases: ReadonlyArray<{
    readonly label: string
    readonly args: readonly string[]
    readonly env: Record<string, string>
    readonly pattern: RegExp
  }> = [
    {
      label: 'explicit 1 on x64',
      args: ['--arch', 'x64'],
      env: { OCTOPUS_ASSIST_PILOT_POLICY: '1' },
      pattern: /OCTOPUS_ASSIST_PILOT_POLICY=1 is permitted only for local internal arm64 builds/,
    },
    {
      label: 'explicit 1 on excluded-baseline',
      args: ['--cua-mode', 'excluded-baseline'],
      env: { OCTOPUS_ASSIST_PILOT_POLICY: '1' },
      pattern: /OCTOPUS_ASSIST_PILOT_POLICY=1 is permitted only for local internal arm64 builds/,
    },
    {
      label: 'explicit 1 with operator-readiness',
      args: ['--prepare-only', '--assist-operator-readiness'],
      env: { OCTOPUS_ASSIST_PILOT_POLICY: '1' },
      pattern: /cannot be combined with --assist-operator-readiness/,
    },
    {
      label: 'invalid value',
      args: [],
      env: { OCTOPUS_ASSIST_PILOT_POLICY: 'invalid' },
      pattern: /Invalid OCTOPUS_ASSIST_PILOT_POLICY/,
    },
  ]
  for (const testCase of invalidCases) {
    const res = runHeader(testCase.args, testCase.env)
    expect(res.status, testCase.label).not.toBe(0)
    expect(res.stderr, testCase.label).toMatch(testCase.pattern)
  }
})
