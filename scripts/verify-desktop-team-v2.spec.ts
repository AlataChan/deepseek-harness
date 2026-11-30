/**
 * Source-plane positive and negative unit tests for S1 Team v2 bundle checks
 * (`scripts/verify-desktop-team-v2.mjs`, `scripts/verify-assistant-brand-assets.mjs`)
 * and pre-seed workspace freshness gating (`scripts/verify-desktop-workspace-freshness.mjs`).
 *
 * Uses genuine source assets (`src/client/assets/*.webp`, `icon.icns`, `brand-marks.ts`)
 * and isolated temporary workspaces so it runs deterministically on an unbuilt
 * checkout without any `lib/` outputs. Post-build validation of real emitted
 * `lib/` bundles lives in `packages/experimental/agent-team/tests/built-lib.e2e.ts`.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { MIN_TEAM_ROOM_WEBP_INLINES, verifyDesktopTeamV2Bundle } from './verify-desktop-team-v2.mjs'
import { checkWorkspaceFreshness } from './verify-desktop-workspace-freshness.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tempDirs: string[] = []

const REFERENCED_TEAM_ROOM_ASSETS = [
  'team-room-background.webp',
  'team-room-table.webp',
  'team-room-daylight.webp',
  'team-room-coastal-empty.webp',
  'team-room-night.webp',
  'team-room-whale.webp',
  'team-room-host-coordinator-figure.webp',
  'team-room-side-suit.webp',
  'team-room-side-glasses.webp',
  'team-room-side-hat.webp',
  'team-room-side-host.webp',
  'team-room-rear-curl.webp',
  'team-room-rear-bob.webp',
  'team-room-rear-hat.webp',
  'team-room-rear-host.webp',
  'team-room-portrait-curl.webp',
  'team-room-portrait-bob.webp',
  'team-room-portrait-suit.webp',
  'team-room-portrait-glasses.webp',
  'team-room-portrait-hat.webp',
  'team-room-portrait-host.webp',
  'team-room-seated-curl.webp',
  'team-room-seated-bob.webp',
  'team-room-seated-suit.webp',
  'team-room-seated-glasses.webp',
  'team-room-seated-hat.webp',
  'team-room-seated-host.webp',
  'team-room-roundtable-curl.webp',
  'team-room-roundtable-bob.webp',
  'team-room-roundtable-suit.webp',
  'team-room-roundtable-glasses.webp',
] as const

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeWithTime(filePath: string, content: string, epochMs: number): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  const stamp = new Date(epochMs)
  utimesSync(filePath, stamp, stamp)
}

function readSourceWebpDataUrls(): string[] {
  const assetsDir = join(REPO_ROOT, 'packages/experimental/client-ui-agent-team/src/client/assets')
  return REFERENCED_TEAM_ROOM_ASSETS.map((file) => {
    const bytes = readFileSync(join(assetsDir, file))
    return `data:image/webp;base64,${bytes.toString('base64')}`
  })
}

/** Stage a synthetic `.app` populated strictly from checked-in source assets (no `lib/` required). */
function stageSourceFixtureApp(): string {
  const app = join(makeTempDir('dsh-team-v2-src-app-'), 'octopus_DSH.app')
  const res = join(app, 'Contents', 'Resources', 'resources')

  mkdirSync(join(app, 'Contents', 'Resources'), { recursive: true })
  copyFileSync(
    join(REPO_ROOT, 'apps/desktop/src-tauri/icons/icon.icns'),
    join(app, 'Contents', 'Resources', 'icon.icns'),
  )

  const webpUrls = readSourceWebpDataUrls()
  const teamClientDir = join(res, 'profile-plugins', '@deepseek-ai', 'dsh-experimental-client-ui-agent-team', 'lib')
  mkdirSync(teamClientDir, { recursive: true })
  writeFileSync(
    join(teamClientDir, 'client.js'),
    [
      ...webpUrls.map((url, idx) => `export const ASSET_${idx} = ${JSON.stringify(url)};`),
      'export const markers = ["data-room-character", "desktopIm/readParticipantRoom", "data-room-activity", "roomCharacterPortrait"];',
    ].join('\n'),
    'utf8',
  )

  const assistantClientDir = join(res, 'profile-plugins', '@deepseek-ai', 'dsh-experimental-client-ui-assistants', 'lib')
  mkdirSync(assistantClientDir, { recursive: true })
  writeFileSync(
    join(assistantClientDir, 'client.js'),
    [
      'export const markers = [',
      '  "assistants.selector", "selector-current-name", "data-assistant-selector",',
      '  "assistants.workspace-choice", "Assistant binding does not match the selected Session",',
      '  "avatarPeople", "roomCharacterPortrait", "data-team-badge",',
      '];',
    ].join('\n'),
    'utf8',
  )

  const askDataClientDir = join(res, 'profile-plugins', '@deepseek-ai', 'dsh-experimental-desktop-ask-data', 'lib')
  mkdirSync(askDataClientDir, { recursive: true })
  const brandMarksSource = readFileSync(
    join(REPO_ROOT, 'packages/experimental/desktop-ask-data/src/client/brand-marks.ts'),
    'utf8',
  )
  const brandUrls = brandMarksSource.match(/data:image\/webp;base64,[A-Za-z0-9+/=]+/gu) ?? []
  writeFileSync(
    join(askDataClientDir, 'client.js'),
    [
      ...brandUrls.map((url, idx) => `export const BRAND_${idx} = ${JSON.stringify(url)};`),
      'export const markers = ["desktop-brand-mark", "desktop-brand-notice", "brandMark", "settings.general.item"];',
    ].join('\n'),
    'utf8',
  )

  const agentTeamHostDir = join(res, 'harness', 'node_modules', '@deepseek-ai', 'dsh-experimental-agent-team', 'lib')
  mkdirSync(agentTeamHostDir, { recursive: true })
  writeFileSync(
    join(agentTeamHostDir, 'index.js'),
    'export const hostMarkers = ["teamMemberExecution", "startInstitutionTask", "openInstitutionSquad"];\n',
    'utf8',
  )

  const assistantHostDir = join(res, 'harness', 'node_modules', '@deepseek-ai', 'dsh-experimental-assistant-registry', 'lib')
  mkdirSync(assistantHostDir, { recursive: true })
  writeFileSync(
    join(assistantHostDir, 'index.js'),
    'export const hostMarkers = ["registerInstitutionGovernance", "institution_squads_inspect"];\n',
    'utf8',
  )

  return app
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('verify-desktop-team-v2 (source-plane fixtures)', () => {
  it('accepts a staged .app carrying all 31 real source WebP sprites, Client markers, Host markers, and brand assets', () => {
    const app = stageSourceFixtureApp()
    const result = verifyDesktopTeamV2Bundle(app)
    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.webpCount).toBe(MIN_TEAM_ROOM_WEBP_INLINES)

    const teamCli = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/verify-desktop-team-v2.mjs'), app], {
      encoding: 'utf8',
    })
    expect(teamCli.status).toBe(0)
    expect(teamCli.stdout).toContain(`verified ${result.webpCount} inlined Team Room WebP sprites`)

    const brandCli = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/verify-assistant-brand-assets.mjs'), app], {
      encoding: 'utf8',
    })
    expect(brandCli.status).toBe(0)
    expect(brandCli.stdout).toContain('all nine embedded images match')
  })

  it('rejects a stale Team Client bundle with fewer than 31 inlined WebP sprites', () => {
    const app = stageSourceFixtureApp()
    const clientFile = join(
      app,
      'Contents/Resources/resources/profile-plugins/@deepseek-ai/dsh-experimental-client-ui-agent-team/lib/client.js',
    )
    const firstFourWebps = readSourceWebpDataUrls().slice(0, 4)
    writeFileSync(
      clientFile,
      [
        ...firstFourWebps.map((url, idx) => `export const img${idx} = ${JSON.stringify(url)};`),
        'export const markers = ["data-room-character", "desktopIm/readParticipantRoom", "data-room-activity", "roomCharacterPortrait"];',
      ].join('\n'),
      'utf8',
    )

    const result = verifyDesktopTeamV2Bundle(app)
    expect(result.ok).toBe(false)
    expect(result.webpCount).toBe(4)
    expect(result.failures.some(msg => msg.includes('at least 31 unique inlined WebP sprites, found 4'))).toBe(true)

    const cli = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/verify-desktop-team-v2.mjs'), app], {
      encoding: 'utf8',
    })
    expect(cli.status).toBe(1)
    expect(cli.stderr).toContain('at least 31 unique inlined WebP sprites')
  })

  it('rejects invalid WebP payloads and missing Client character or participant markers', () => {
    const app = stageSourceFixtureApp()
    const clientFile = join(
      app,
      'Contents/Resources/resources/profile-plugins/@deepseek-ai/dsh-experimental-client-ui-agent-team/lib/client.js',
    )
    const corrupted = `${readFileSync(clientFile, 'utf8')
      .replaceAll('data-room-character', 'data-room-removed')
      .replaceAll('desktopIm/readParticipantRoom', 'desktopIm/removed')}\nexport const bad = "data:image/webp;base64,bm90LXdlYnA=";\n`
    writeFileSync(clientFile, corrupted, 'utf8')

    const result = verifyDesktopTeamV2Bundle(app)
    expect(result.ok).toBe(false)
    expect(result.failures.some(msg => msg.includes('invalid inlined WebP'))).toBe(true)
    expect(result.failures.some(msg => msg.includes('data-room-character'))).toBe(true)
    expect(result.failures.some(msg => msg.includes('desktopIm/readParticipantRoom'))).toBe(true)
  })

  it('rejects stale harness Host bundles missing teamMemberExecution or registerInstitutionGovernance', () => {
    const app = stageSourceFixtureApp()
    const agentTeamHost = join(
      app,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/index.js',
    )
    const assistantHost = join(
      app,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-assistant-registry/lib/index.js',
    )
    writeFileSync(agentTeamHost, readFileSync(agentTeamHost, 'utf8').replaceAll('teamMemberExecution', 'oldProjection'), 'utf8')
    writeFileSync(
      assistantHost,
      readFileSync(assistantHost, 'utf8').replaceAll('registerInstitutionGovernance', 'oldGovernance'),
      'utf8',
    )

    const result = verifyDesktopTeamV2Bundle(app)
    expect(result.ok).toBe(false)
    expect(result.failures.some(msg => msg.includes('teamMemberExecution'))).toBe(true)
    expect(result.failures.some(msg => msg.includes('registerInstitutionGovernance'))).toBe(true)
  })
})

describe('verify-desktop-workspace-freshness (source-plane fixtures)', () => {
  it('passes a cold CI multi-face workspace resolved from desktop-profile-plugins.json', () => {
    const root = makeTempDir('dsh-fresh-cold-')
    const t0 = 1_700_000_000_000
    const tClient = t0 + 25_000

    writeWithTime(
      join(root, 'scripts/desktop-profile-plugins.json'),
      JSON.stringify({
        profile: 'desktop',
        shippedBundles: ['@deepseek-ai/dsh-base'],
        plugins: [
          {
            name: '@deepseek-ai/dsh-experimental-dual-face',
            version: '0.2.1-alpha.1',
            source: 'workspace',
            path: 'packages/experimental/dual-face',
          },
        ],
      }),
      t0,
    )

    const pkgDir = join(root, 'packages/experimental/dual-face')
    writeWithTime(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-experimental-dual-face',
        main: 'lib/index.js',
        exports: {
          '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
          './client': { types: './lib/types/client/index.d.ts', default: './lib/client.js' },
        },
      }),
      t0,
    )
    writeWithTime(join(pkgDir, 'src/index.ts'), 'export const host = 1\n', t0)
    writeWithTime(join(pkgDir, 'src/shared.ts'), 'export const shared = 1\n', t0)
    writeWithTime(join(pkgDir, 'src/client/index.tsx'), 'export const client = 1\n', t0)
    writeWithTime(join(pkgDir, 'src/client/assets/sprite.webp'), 'RIFFxxxxWEBP', t0)
    // Same-tick cold checkout + Host build:
    writeWithTime(join(pkgDir, 'lib/index.js'), 'export const host = 1;\n', t0)
    // Client phase runs later and re-emits shared lib/types/shared.js before Client tsdown writes lib/client.js:
    writeWithTime(join(pkgDir, 'lib/types/shared.js'), 'export const shared = 1;\n', tClient)
    writeWithTime(join(pkgDir, 'lib/types/client/index.js'), 'export const client = 1;\n', tClient)
    writeWithTime(join(pkgDir, 'lib/client.js'), 'export const client = 1;\n', tClient)

    const result = checkWorkspaceFreshness({ repoRoot: root })
    expect(result.failures).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.checkedPackages).toBe(1)

    const cli = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts/verify-desktop-workspace-freshness.mjs'), '--root', root],
      { encoding: 'utf8' },
    )
    expect(cli.status).toBe(0)
    expect(cli.stdout).toContain('are fresh')
  })

  it('fails when a Client source file, sprite asset, or lib/types/client emit is newer than lib/client.js', () => {
    const root = makeTempDir('dsh-fresh-stale-client-')
    const pkgDir = join(root, 'packages/experimental/team-ui')
    const t0 = 1_700_000_000_000

    writeWithTime(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-experimental-team-ui',
        main: 'lib/index.js',
        exports: {
          '.': { default: './lib/index.js' },
          './client': { default: './lib/client.js' },
        },
      }),
      t0,
    )
    writeWithTime(join(pkgDir, 'src/index.ts'), 'export const host = 1\n', t0)
    writeWithTime(join(pkgDir, 'src/client/ParticipantRoom.tsx'), 'export const room = 1\n', t0)
    writeWithTime(join(pkgDir, 'src/client/assets/team-room-daylight.webp'), 'RIFFxxxxWEBP', t0)
    writeWithTime(join(pkgDir, 'lib/index.js'), 'export const host = 1;\n', t0)
    writeWithTime(join(pkgDir, 'lib/client.js'), 'export const room = 1;\n', t0)

    // Case 1: tsc -b tsconfig.client.json updated lib/types/client without re-running tsdown:
    writeWithTime(join(pkgDir, 'lib/types/client/ParticipantRoom.js'), 'export const room = 2;\n', t0 + 5_000)
    const staleTypes = checkWorkspaceFreshness({ repoRoot: root, packages: ['packages/experimental/team-ui'] })
    expect(staleTypes.ok).toBe(false)
    expect(staleTypes.failures[0]).toContain('stale Client output lib/client.js')
    expect(staleTypes.failures[0]).toContain('Client type emit')

    // Reset lib/client.js to be fresh, then edit a WebP asset:
    writeWithTime(join(pkgDir, 'lib/client.js'), 'export const room = 2;\n', t0 + 10_000)
    writeWithTime(join(pkgDir, 'src/client/assets/team-room-daylight.webp'), 'RIFFyyyyWEBP', t0 + 15_000)
    const staleAsset = checkWorkspaceFreshness({ repoRoot: root, packages: ['packages/experimental/team-ui'] })
    expect(staleAsset.ok).toBe(false)
    expect(staleAsset.failures[0]).toContain('team-room-daylight.webp')

    const cli = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts/verify-desktop-workspace-freshness.mjs'), '--root', root, '--package', 'packages/experimental/team-ui'],
      { encoding: 'utf8' },
    )
    expect(cli.status).toBe(1)
    expect(cli.stderr).toContain('team-room-daylight.webp')
  })

  it('fails when Host source is newer than lib/index.js or a declared output is missing', () => {
    const root = makeTempDir('dsh-fresh-stale-host-')
    const pkgDir = join(root, 'packages/experimental/host-only')
    const t0 = 1_700_000_000_000

    writeWithTime(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-experimental-host-only',
        main: 'lib/index.js',
        exports: {
          '.': { default: './lib/index.js' },
          './typert': { default: './lib/typert.host.js' },
        },
      }),
      t0,
    )
    writeWithTime(join(pkgDir, 'src/member-execution.ts'), 'export const v = 2\n', t0 + 5_000)
    writeWithTime(join(pkgDir, 'lib/index.js'), 'export const v = 1;\n', t0)

    const result = checkWorkspaceFreshness({ repoRoot: root, packages: ['packages/experimental/host-only'] })
    expect(result.ok).toBe(false)
    expect(result.failures.some(msg => msg.includes('stale Host output lib/index.js'))).toBe(true)
    expect(result.failures.some(msg => msg.includes('missing built Host output lib/typert.host.js'))).toBe(true)
  })

  it('allows incremental tsc -b untouched lib/types/*.js emits while rejecting stale ones', () => {
    const root = makeTempDir('dsh-fresh-incremental-')
    const pkgDir = join(root, 'packages/experimental/agent-team')
    const t0 = 1_700_000_000_000
    const tEdit = t0 + 20_000

    writeWithTime(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-experimental-agent-team',
        main: 'lib/index.js',
        exports: {
          '.': { default: './lib/index.js' },
          './types': { default: './lib/types/types.js' },
        },
      }),
      t0,
    )
    writeWithTime(join(pkgDir, 'src/types.ts'), 'export type A = 1\n', t0)
    writeWithTime(join(pkgDir, 'lib/types/types.js'), 'export {};\n', t0)
    // Edit src/index.ts and rebuild lib/index.js; incremental tsc -b leaves lib/types/types.js at t0.
    writeWithTime(join(pkgDir, 'src/index.ts'), 'export const v = 2\n', tEdit)
    writeWithTime(join(pkgDir, 'lib/index.js'), 'export const v = 2;\n', tEdit)

    const freshIncremental = checkWorkspaceFreshness({ repoRoot: root, packages: ['packages/experimental/agent-team'] })
    expect(freshIncremental.failures).toEqual([])
    expect(freshIncremental.ok).toBe(true)

    // Now edit src/types.ts without updating lib/types/types.js — must fail loud.
    writeWithTime(join(pkgDir, 'src/types.ts'), 'export type A = 2\n', tEdit + 5_000)
    const staleTypeEmit = checkWorkspaceFreshness({ repoRoot: root, packages: ['packages/experimental/agent-team'] })
    expect(staleTypeEmit.ok).toBe(false)
    expect(staleTypeEmit.failures.some(msg => msg.includes('stale Host type emit output lib/types/types.js'))).toBe(true)
  })
})

describe('desktop packaging script wiring', () => {
  it('runs pre-seed freshness check before harness assembly and plugin seeding in build-dmg.sh', () => {
    const script = readFileSync(join(REPO_ROOT, 'scripts/build-dmg.sh'), 'utf8')
    const freshIdx = script.indexOf('scripts/verify-desktop-workspace-freshness.mjs')
    const collectIdx = script.indexOf('scripts/collect-runtime-deps.mjs')
    const seedIdx = script.indexOf('scripts/seed-desktop-profile-plugin.mjs')
    expect(freshIdx).toBeGreaterThan(-1)
    expect(collectIdx).toBeGreaterThan(freshIdx)
    expect(seedIdx).toBeGreaterThan(freshIdx)
  })

  it('invokes verify-desktop-team-v2.mjs and Team v2 portrait checks in verify-desktop-bundle.sh', () => {
    const script = readFileSync(join(REPO_ROOT, 'scripts/verify-desktop-bundle.sh'), 'utf8')
    expect(script).toContain('scripts/verify-desktop-team-v2.mjs')
    expect(script).toContain('scripts/verify-assistant-brand-assets.mjs')
    expect(script).toContain('avatarPeople')
    expect(script).toContain('roomCharacterPortrait')
    expect(script).not.toContain('sea-seal-apricot')
  })
})
