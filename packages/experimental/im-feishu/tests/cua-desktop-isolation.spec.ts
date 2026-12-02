/**
 * Local IM and cloud-release isolation checks for `desktop-operation` and `cua-driver`:
 * 1. Local IM admission (`TenantAgentSessionProvider`) rejects `desktop-operation` on configuration,
 *    resumed desktop-operation sessions, and `agentPresets.select(imAgent, 'desktop-operation')`.
 * 2. Cloud release capability classification rejects `desktop-operation`, `cua-driver`,
 *    `cua-driver-mcp`, `mcp__cua-driver__*`, and `mcp__cua-driver-mcp__*` as `LOCAL_DESKTOP_CONTROL`.
 */
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import { classifyLocalOnlyCapability } from '../src/cloud-release.ts'
import {
  DISALLOWED_IM_AGENT_PRESETS,
  ImDisallowedPresetError,
  isDisallowedImAgentPreset,
  TenantAgentSessionProvider,
  tenantConversationDomainSpec,
} from '../src/session-provider.ts'
import { parseOperatorId } from '../src/types.ts'

class StaticAdapter extends LlmAdapter {
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Cua & desktop-operation isolation across local IM and cloud release', () => {
  it('classifies Cua and desktop-operation capabilities as LOCAL_DESKTOP_CONTROL', () => {
    expect(DISALLOWED_IM_AGENT_PRESETS.has('desktop-operation')).toBe(true)
    expect(isDisallowedImAgentPreset('desktop-operation')).toBe(true)
    expect(isDisallowedImAgentPreset('standard')).toBe(false)
    expect(isDisallowedImAgentPreset(undefined)).toBe(false)

    for (const capability of [
      'desktop-operation',
      'cua-driver',
      'cua-driver-mcp',
      'mcp__cua-driver__get_window_state',
      'mcp__cua-driver__click_element',
      'mcp__cua-driver-mcp__screenshot',
      'mcp__agent-desktop__snapshot',
    ]) {
      expect(classifyLocalOnlyCapability(capability)).toMatchObject({
        code: 'LOCAL_DESKTOP_CONTROL',
      })
    }
  })

  it('rejects desktop-operation in TenantAgentSessionProvider admission, resume, and agentPresets.select', async () => {
    const rawDir = await mkdtemp(join(tmpdir(), 'im-cua-isolation-'))
    const tempDir = await realpath(rawDir)
    await chmod(tempDir, 0o700)

    const ctx = new Context()
    let sqlite: SqliteStorageBackend | undefined

    try {
      await ctx.plugin(Loader)
      ctx.loader.builtins.group = Group
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: join(tempDir, 'sessions'), compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
      await ctx.agentPresets.register({ id: 'standard', name: 'Standard', listed: true, plugins: [] })
      await ctx.agentPresets.register({ id: 'desktop-operation', name: '桌面操作', listed: true, plugins: [] })
      await ctx.plugin(Storage)

      sqlite = new SqliteStorageBackend({ path: join(tempDir, 'im.sqlite'), journalMode: 'wal' })
      ctx.storage.backend.register('sqlite', sqlite)

      const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
      const domain = await facility.open(tenantConversationDomainSpec)
      const table = domain.table('conversations')
      ctx.llm.registerAdapter(['fixture'], new StaticAdapter())

      // 1. Explicit agentPreset: 'desktop-operation' fails closed at construction.
      expect(
        () =>
          new TenantAgentSessionProvider(ctx, table, {
            cwd: tempDir,
            agentPreset: 'desktop-operation',
            maxReconciliationEvents: 100,
          }),
      ).toThrow(ImDisallowedPresetError)

      const provider = new TenantAgentSessionProvider(ctx, table, {
        cwd: tempDir,
        maxReconciliationEvents: 100,
      })
      const operator = parseOperatorId('desktop-operator')

      // 2. Normal IM conversation succeeds on standard/host agent, while selecting desktop-operation via agentPresets.select is rejected!
      const imAgent = await provider.getOrCreateAgent(
        'dm:assistant:alice',
        operator,
        new AbortController().signal,
      )
      await expect(ctx.agentPresets.select(imAgent, 'desktop-operation')).rejects.toThrow(
        ImDisallowedPresetError,
      )
      // Selecting 'standard' on the same blank IM session remains permitted.
      expect(await ctx.agentPresets.select(imAgent, 'standard')).toBe('standard')

      // 3. Direct non-IM desktop session CAN still select desktop-operation freely!
      const directDesktopHandle = await ctx.agents.create({
        sessionId: SessionId('direct-desktop-session'),
        meta: { cwd: tempDir },
      })
      expect(await ctx.agentPresets.select(directDesktopHandle.agent, 'desktop-operation')).toBe(
        'desktop-operation',
      )
      await ctx.sessions.flush(directDesktopHandle.agent.session)
      await directDesktopHandle.dispose()

      // 4. Attempting to adopt/resume a persisted desktop-operation session through IM fails closed!
      await expect(
        provider.getOrCreateAgent(
          'dm:assistant:hijack-attempt',
          operator,
          new AbortController().signal,
          SessionId('direct-desktop-session'),
        ),
      ).rejects.toThrow(ImDisallowedPresetError)

      await provider.dispose()
      await facility.closeAll()
    } finally {
      await sqlite?.close()
      await ctx.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
