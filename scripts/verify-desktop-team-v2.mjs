#!/usr/bin/env node
/**
 * Semantic content-marker assertions for the five-package Team v2 closure
 * inside a built desktop `.app` bundle (seeded Client + embedded harness Host).
 *
 * Rejects stale Client bundles that omit the 31+ inlined Team Room WebP
 * sprites, character portraits, or ParticipantRoom bridge, and rejects stale
 * harness Host packages missing `teamMemberExecution` or
 * `registerInstitutionGovernance`.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Minimum inlined WebP data URLs required in `client-ui-agent-team/lib/client.js`. */
export const MIN_TEAM_ROOM_WEBP_INLINES = 31

/** Required semantic markers in `client-ui-agent-team/lib/client.js`. */
export const TEAM_CLIENT_MARKERS = Object.freeze([
  'data-room-character',
  'desktopIm/readParticipantRoom',
  'data-room-activity',
  'roomCharacterPortrait',
])

/** Required semantic markers in embedded harness Host packages. */
export const TEAM_HOST_CHECKS = Object.freeze([
  {
    packageName: '@deepseek-ai/dsh-experimental-agent-team',
    relFile: 'lib/index.js',
    markers: Object.freeze(['teamMemberExecution', 'startInstitutionTask', 'openInstitutionSquad']),
  },
  {
    packageName: '@deepseek-ai/dsh-experimental-assistant-registry',
    relFile: 'lib/index.js',
    markers: Object.freeze(['registerInstitutionGovernance', 'institution_squads_inspect']),
  },
])

/**
 * Count unique valid WebP data URLs inlined in a built Client bundle.
 * @param {string} source - Built JS source text.
 * @returns {{ total: number; unique: number; invalid: number }} WebP inline statistics.
 */
function countInlinedWebps(source) {
  const matches = source.match(/data:image\/webp;base64,[A-Za-z0-9+/=]+/gu) ?? []
  const unique = new Set(matches)
  let invalid = 0
  for (const dataUrl of unique) {
    const payload = dataUrl.slice('data:image/webp;base64,'.length)
    const bytes = Buffer.from(payload, 'base64')
    if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
      invalid += 1
    }
  }
  return { total: matches.length, unique: unique.size, invalid }
}

/**
 * Verify Team v2 Client and Host semantic markers inside a built desktop bundle.
 * @param {string} appPath - Path to `octopus_DSH.app` (macOS) or installed Windows directory.
 * @param {{ windows?: boolean }} [options] - Bundle layout options.
 * @returns {{ ok: boolean; webpCount: number; failures: string[] }} Structured verification result.
 */
export function verifyDesktopTeamV2Bundle(appPath, options = {}) {
  const resolvedApp = resolve(appPath)
  const resources = options.windows
    ? join(resolvedApp, 'resources')
    : join(resolvedApp, 'Contents', 'Resources', 'resources')
  const harness = join(resources, 'harness')
  const failures = []
  let webpCount = 0

  const teamClientTargets = [
    join(resources, 'profile-plugins', '@deepseek-ai', 'dsh-experimental-client-ui-agent-team', 'lib', 'client.js'),
  ]
  const runtimeTeamClient = join(harness, 'node_modules', '@deepseek-ai', 'dsh-experimental-client-ui-agent-team', 'lib', 'client.js')
  if (existsSync(runtimeTeamClient)) {
    teamClientTargets.push(runtimeTeamClient)
  }

  for (const clientFile of teamClientTargets) {
    if (!existsSync(clientFile)) {
      failures.push(`Missing packaged Team Client bundle: ${clientFile}`)
      continue
    }
    const content = readFileSync(clientFile, 'utf8')
    const stats = countInlinedWebps(content)
    webpCount = stats.unique
    if (stats.invalid > 0) {
      failures.push(`${clientFile}: contains ${stats.invalid} invalid inlined WebP data URL(s)`)
    }
    if (stats.unique < MIN_TEAM_ROOM_WEBP_INLINES) {
      failures.push(
        `${clientFile}: expected at least ${MIN_TEAM_ROOM_WEBP_INLINES} unique inlined WebP sprites, found ${stats.unique} (stale Team Room bundle — run pnpm run build before packaging)`,
      )
    }
    for (const marker of TEAM_CLIENT_MARKERS) {
      if (!content.includes(marker)) {
        failures.push(`${clientFile}: missing required Team v2 Client marker "${marker}"`)
      }
    }
  }

  for (const check of TEAM_HOST_CHECKS) {
    const hostFile = join(harness, 'node_modules', check.packageName, check.relFile)
    if (!existsSync(hostFile)) {
      failures.push(`Missing packaged harness Host file: ${hostFile}`)
      continue
    }
    const content = readFileSync(hostFile, 'utf8')
    for (const marker of check.markers) {
      if (!content.includes(marker)) {
        failures.push(`${hostFile}: missing required Team v2 Host marker "${marker}"`)
      }
    }
  }

  return {
    ok: failures.length === 0,
    webpCount,
    failures,
  }
}

/**
 * CLI entrypoint invoked by `scripts/verify-desktop-bundle.sh`.
 * @param {string[]} argv - Command-line arguments (`<app-dir> [--windows]`).
 * @returns {number} Exit code (`0` passed, `1` failed).
 */
function main(argv) {
  const appPath = argv[0]
  const windows = argv.includes('--windows')
  if (!appPath) {
    console.error('Usage: node scripts/verify-desktop-team-v2.mjs <app-directory> [--windows]')
    return 1
  }
  const result = verifyDesktopTeamV2Bundle(appPath, { windows })
  if (!result.ok) {
    console.error(`verify-desktop-team-v2: ${result.failures.length} Team v2 bundle check(s) failed:`)
    for (const failure of result.failures) {
      console.error(`  - ${failure}`)
    }
    return 1
  }
  console.log(
    `verify-desktop-team-v2: verified ${result.webpCount} inlined Team Room WebP sprites, Client markers (${TEAM_CLIENT_MARKERS.join(', ')}), and harness Host markers`,
  )
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
