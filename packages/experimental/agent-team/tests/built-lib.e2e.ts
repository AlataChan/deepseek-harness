/** Plain-Node and desktop-bundle artifact smoke for the built Team v2 closure. */

import { execFile, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const root = resolve(packageDir, '../../..')
const artifact = (path: string): string => join(root, path)
const artifactUrl = (path: string): string => pathToFileURL(artifact(path)).href

const BUILT_TEAM_V2_ARTIFACTS = [
  'packages/experimental/agent-team/lib/index.js',
  'packages/experimental/assistant-registry/lib/index.js',
  'packages/experimental/client-ui-agent-team/lib/client.js',
  'packages/experimental/client-ui-assistants/lib/client.js',
  'packages/experimental/desktop-ask-data/lib/client.js',
] as const

const requireBuilt = process.env.DSH_EXAMPLE_MODE === 'lib'
const requiredArtifacts = BUILT_TEAM_V2_ARTIFACTS.every(path => existsSync(artifact(path)))

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function stageRealBuiltApp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-team-v2-built-app-'))
  tempDirs.push(dir)
  const app = join(dir, 'octopus_DSH.app')
  const res = join(app, 'Contents', 'Resources', 'resources')

  mkdirSync(join(app, 'Contents', 'Resources'), { recursive: true })
  copyFileSync(
    artifact('apps/desktop/src-tauri/icons/icon.icns'),
    join(app, 'Contents', 'Resources', 'icon.icns'),
  )

  for (const name of ['client-ui-agent-team', 'client-ui-assistants', 'desktop-ask-data']) {
    const dest = join(res, 'profile-plugins', '@deepseek-ai', `dsh-experimental-${name}`, 'lib')
    mkdirSync(dest, { recursive: true })
    copyFileSync(artifact(`packages/experimental/${name}/lib/client.js`), join(dest, 'client.js'))
  }

  for (const name of ['agent-team', 'assistant-registry']) {
    const dest = join(res, 'harness', 'node_modules', '@deepseek-ai', `dsh-experimental-${name}`, 'lib')
    mkdirSync(dest, { recursive: true })
    copyFileSync(artifact(`packages/experimental/${name}/lib/index.js`), join(dest, 'index.js'))
  }

  return app
}

describe.skipIf(!requireBuilt && !requiredArtifacts)('Agent Teams built LIB service and desktop bundle artifacts', () => {
  it('loads the Host service under plain Node', async () => {
    const urls = {
      host: artifactUrl('packages/experimental/agent-team/lib/index.js'),
    }
    const script = `
      const host = await import(${JSON.stringify(urls.host)})
      console.log(JSON.stringify({
        className: host.default.name,
      }))
    `

    const result = await runPlainNode(script)
    expect(result.exitCode, `stderr:\n${result.stderr}`).toBe(0)
    const output = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as {
      className: string
    }
    expect(output).toEqual({
      className: 'TeamService',
    })
  })

  it('verifies real emitted Team v2 Client/Host bundles and rejects stale or stripped copies', () => {
    const app = stageRealBuiltApp()

    const teamPass = spawnSync(process.execPath, [artifact('scripts/verify-desktop-team-v2.mjs'), app], {
      encoding: 'utf8',
    })
    expect(teamPass.status, `stderr:\n${teamPass.stderr}`).toBe(0)
    expect(teamPass.stdout).toContain('verified 31 inlined Team Room WebP sprites')

    const brandPass = spawnSync(process.execPath, [artifact('scripts/verify-assistant-brand-assets.mjs'), app], {
      encoding: 'utf8',
    })
    expect(brandPass.status, `stderr:\n${brandPass.stderr}`).toBe(0)
    expect(brandPass.stdout).toContain('all nine embedded images match')

    const clientFile = join(
      app,
      'Contents/Resources/resources/profile-plugins/@deepseek-ai/dsh-experimental-client-ui-agent-team/lib/client.js',
    )
    const hostFile = join(
      app,
      'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/index.js',
    )
    writeFileSync(
      clientFile,
      readFileSync(clientFile, 'utf8').replaceAll('desktopIm/readParticipantRoom', 'desktopIm/removed'),
      'utf8',
    )
    writeFileSync(
      hostFile,
      readFileSync(hostFile, 'utf8').replaceAll('teamMemberExecution', 'oldProjection'),
      'utf8',
    )

    const teamFail = spawnSync(process.execPath, [artifact('scripts/verify-desktop-team-v2.mjs'), app], {
      encoding: 'utf8',
    })
    expect(teamFail.status).toBe(1)
    expect(teamFail.stderr).toContain('desktopIm/readParticipantRoom')
    expect(teamFail.stderr).toContain('teamMemberExecution')
  })

  it('verifies built repository workspace freshness against real emitted outputs', () => {
    const freshCli = spawnSync(
      process.execPath,
      [artifact('scripts/verify-desktop-workspace-freshness.mjs'), '--root', root],
      { encoding: 'utf8' },
    )
    expect(freshCli.status, `stderr:\n${freshCli.stderr}`).toBe(0)
    expect(freshCli.stdout).toContain('are fresh')
  })
})

function runPlainNode(script: string): Promise<{
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], {
      cwd: packageDir,
      encoding: 'utf8',
      timeout: 30_000,
    }, (error, stdout, stderr) => {
      resolveRun({
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : null,
        stdout,
        stderr,
      })
    })
  })
}
