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
