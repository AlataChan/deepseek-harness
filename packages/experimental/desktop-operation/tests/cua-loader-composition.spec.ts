/**
 * Real Cordis Loader composition test for `desktop-operation` with `backend: 'cua-driver'`.
 * Boots a test-only `cordis.yml` through the real Loader, mounts `desktop-operation` vs `standard`,
 * asserts `mcp__cua-driver__*` tool discovery, `cua-driver` skill availability, absence of `agent-desktop`
 * skill leakage, and `standard` preset isolation.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Group from '@deepseek-ai/cordis-plugin-group'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountDirectoryFixture } from '@deepseek-ai/dsh-working-directory-testkit'
import { clearPermissionProbeCache } from '../src/index.ts'

const cuaFixturePath = fileURLToPath(new URL('./fixtures/cua-mcp-fixture.mjs', import.meta.url))
const supervisorTsPath = fileURLToPath(new URL('../src/supervisor.ts', import.meta.url))
const supervisorJsStubs: string[] = []
const tempDirs: string[] = []
const contexts: Context[] = []
let savedDshHome: string | undefined

afterEach(async () => {
  clearPermissionProbeCache()
  for (const ctx of contexts.splice(0)) {
    await ctx.fiber.dispose()
  }
  for (const stub of supervisorJsStubs.splice(0)) {
    await rm(stub, { force: true })
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
  if (savedDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedDshHome
})

describe('real Loader cordis.yml composition for desktop-operation cua-driver', () => {
  it('mounts cua-driver tools and skill on desktop-operation while keeping standard isolated', async () => {
    savedDshHome = process.env.DSH_HOME
    const root = await mkdtemp(join(tmpdir(), 'cua-real-loader-'))
    tempDirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const appData = join(root, 'app-data')
    const assetDir = join(root, 'assets')
    const workspace = join(root, 'workspace')
    await mkdir(dshHome, { recursive: true })
    await mkdir(appData, { recursive: true })
    await mkdir(assetDir, { recursive: true })
    await mkdir(workspace, { recursive: true })
    process.env.DSH_HOME = dshHome

    // Pre-seed a minimalist desktop-operation preset composition inside DSH_HOME so the Loader boots
    // real SkillRuntime + SkillFilesystem + ToolSkill + McpClient rows without unrelated shell/subagent plugins.
    const presetDir = join(dshHome, '.agent-presets', 'desktop-operation')
    await mkdir(join(presetDir, 'skills', 'agent-desktop'), { recursive: true })
    const legacySkillBytes = await import('node:fs/promises').then(fs =>
      fs.readFile(fileURLToPath(new URL('../native/skills/agent-desktop/SKILL.md', import.meta.url))),
    )
    await writeFile(join(presetDir, 'skills', 'agent-desktop', 'SKILL.md'), legacySkillBytes)
    await writeFile(
      join(presetDir, 'preset.yml'),
      'name: 桌面操作\ndescription: 在这台 Mac 上观察并操作桌面应用。同一时间只有一个桌面操作会话。\norder: 40\n',
    )
    await writeFile(
      join(presetDir, 'agent.cordis.yml'),
      [
        '- id: skill-filesystem',
        '  name: "@deepseek-ai/dsh-skill-filesystem"',
        '  config:',
        `    customSkillDirs: [${JSON.stringify(join(presetDir, 'skills'))}]`,
        '- id: tool-skill',
        '  name: "@deepseek-ai/dsh-tool-skill"',
        '- id: mcp-client',
        '  name: "@deepseek-ai/dsh-mcp-client"',
        '  config:',
        '    toolCallTimeoutMs: 30000',
        '',
      ].join('\n'),
    )

    // Create mock standalone cua-driver executable inside assetDir.
    const binName = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
    const mockCuaBin = join(assetDir, binName)
    await writeFile(
      mockCuaBin,
      `#!${process.execPath}\nawait import(${JSON.stringify(cuaFixturePath)});\n`,
      { mode: 0o755 },
    )
    await chmod(mockCuaBin, 0o755)

    // Provide temporary supervisor.js shim beside src/supervisor.ts when lib/ has not been built yet,
    // because plain `process.execPath` inside `desktopMcpLaunch` cannot execute `.ts` directly without tsx.
    const srcSupervisorJs = fileURLToPath(new URL('../src/supervisor.js', import.meta.url))
    const hadSupervisorJs = await import('node:fs/promises').then(fs =>
      fs.stat(srcSupervisorJs).then(() => true, () => false),
    )
    if (!hadSupervisorJs) {
      supervisorJsStubs.push(srcSupervisorJs)
      await writeFile(
        srcSupervisorJs,
        [
          'import { spawn } from \'node:child_process\'',
          `const child = spawn(process.execPath, ['--import', 'tsx/esm', ${JSON.stringify(supervisorTsPath)}, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env })`,
          'child.on(\'exit\', code => process.exit(code ?? 1))',
          '',
        ].join('\n'),
      )
    }

    const cordisYmlPath = join(root, 'cordis.yml')
    await writeFile(
      cordisYmlPath,
      [
        '- name: "@deepseek-ai/dsh-llm"',
        '- name: "@deepseek-ai/dsh-session"',
        '- name: "@deepseek-ai/dsh-session-projection"',
        '- name: "@deepseek-ai/dsh-system-prompt"',
        '  config:',
        '    personaPrefix: "You are Octopus."',
        '- name: "@deepseek-ai/dsh-tools"',
        '- name: "@deepseek-ai/dsh-skill"',
        '- name: "@deepseek-ai/dsh-agent"',
        '- name: "@deepseek-ai/dsh-agent-loop"',
        '  config:',
        '    agents: []',
        '- name: "@deepseek-ai/dsh-agent-preset-registry"',
        '  config:',
        '    default: standard',
        '- name: "@deepseek-ai/dsh-agent-preset"',
        '  config:',
        '    id: standard',
        '    name: Standard',
        '    listed: true',
        '    plugins:',
        '      - name: "@deepseek-ai/dsh-skill-filesystem"',
        '      - name: "@deepseek-ai/dsh-tool-skill"',
        '- name: "@deepseek-ai/dsh-experimental-desktop-operation"',
        '  config:',
        '    backend: cua-driver',
        `    appDataDirectory: ${JSON.stringify(appData)}`,
        `    assetDirectory: ${JSON.stringify(assetDir)}`,
        '    statusTimeoutMs: 5000',
        '',
      ].join('\n'),
    )

    const ctx = new Context()
    contexts.push(ctx)
    ctx.baseUrl = `${pathToFileURL(root).href}/`
    await mountDirectoryFixture(ctx, workspace)
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    ctx.loader.builtins.group = Group
    ctx.loader.internal = undefined

    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(cordisYmlPath).href } })
    await ctx.loader.await()

    // Unmodified legacy skills/agent-desktop/SKILL.md was refreshed away during startup!
    await expect(
      import('node:fs/promises').then(fs => fs.stat(join(presetDir, 'skills', 'agent-desktop', 'SKILL.md'))),
    ).rejects.toMatchObject({ code: 'ENOENT' })

    // Standard preset stays 100% isolated from Cua tools and skills.
    const standardAgent = await ctx.agents.create({
      sessionId: SessionId('loader-standard'),
      meta: { cwd: workspace },
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    // Pass isolated dshHome + agentsHome to standard's skill-filesystem so host ~/.agents skills don't appear.
    const standardSkills = await ctx.skills.list({ cwd: workspace, scope: standardAgent.agent })
    expect(standardSkills.some(skill => skill.name === 'cua-driver')).toBe(false)
    expect(standardSkills.some(skill => skill.name === 'agent-desktop')).toBe(false)
    const standardToolNames = ctx.tools.schemas(standardAgent.agent).map(item => item.name)
    expect(standardToolNames.some(name => name.startsWith('mcp__cua-driver__'))).toBe(false)

    if (process.platform === 'darwin' && process.arch === 'arm64') {
      const desktopAgent = await ctx.agents.create({
        sessionId: SessionId('loader-cua'),
        meta: { cwd: workspace },
        setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'desktop-operation') },
      })
      const cuaSchemas = ctx.tools.schemas(desktopAgent.agent)
      const cuaToolNames = cuaSchemas.map(item => item.name)
      expect(cuaToolNames).toEqual(
        expect.arrayContaining([
          'mcp__cua-driver__check_permissions',
          'mcp__cua-driver__get_window_state',
          'mcp__cua-driver__click_element',
          'mcp__cua-driver__verify_state',
          'skill',
        ]),
      )
      expect(cuaToolNames.some(name => name.startsWith('mcp__agent-desktop__'))).toBe(false)

      const desktopSkills = await ctx.skills.list({ cwd: workspace, scope: desktopAgent.agent })
      expect(desktopSkills.map(skill => skill.name)).toContain('cua-driver')
      expect(desktopSkills.map(skill => skill.name)).not.toContain('agent-desktop')

      // Execute skill('cua-driver') to prove full SKILL.md resolution through the real Loader composition!
      const loadedSkill = await ctx.tools.execute({
        name: 'skill',
        arguments: { name: 'cua-driver' },
        callId: ToolCallId('call-skill-cua'),
        agent: desktopAgent.agent,
        signal: new AbortController().signal,
      })
      expect(loadedSkill.isError).toBe(false)
      expect(JSON.stringify(loadedSkill)).toContain('get_window_state')
      expect(JSON.stringify(loadedSkill)).toContain('install_ffmpeg')

      await desktopAgent.dispose()
    }
    await standardAgent.dispose()
  }, 30_000)
})
