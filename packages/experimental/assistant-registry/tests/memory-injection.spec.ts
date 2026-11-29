import { afterEach, describe, expect, it } from 'vitest'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { setupAssistantHarness, textResponse, type AssistantTestHarness } from './harness.ts'
import AssistantService from '../src/index.ts'
import {
  formatAssistantMemoryText,
  installMemoryInjection,
  parseAssistantMemorySnapshot,
  ASSISTANT_MEMORY_SECTION_ORDER,
} from '../src/memory-injection.ts'

function sendUserText(agent: Agent, text: string): void {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }))
}

function collectSystemText(request: GenerateOptions): string {
  const parts: string[] = []
  for (const msg of request.messages) {
    if (msg.role !== 'system') continue
    for (const block of msg.content) {
      if (block.type === 'text') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

describe('Memory Injection (S18)', () => {
  let harness: AssistantTestHarness | undefined

  afterEach(async () => {
    if (harness) {
      await harness.dispose()
      harness = undefined
    }
  })

  it('formats active memories with Persistent Memory heading and bullet points', () => {
    const text = formatAssistantMemoryText([
      {
        id: 'mem-1' as never,
        scope: { kind: 'profile', profileId: 'asst-1' as never },
        text: 'User prefers concise answers.',
        revision: 1,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'mem-2' as never,
        scope: { kind: 'profile', profileId: 'asst-1' as never },
        text: 'Always format code in GitHub-style markdown.',
        revision: 1,
        createdAt: 200,
        updatedAt: 200,
      },
    ])
    const b64_1 = Buffer.from('User prefers concise answers.', 'utf8').toString('base64')
    const b64_2 = Buffer.from('Always format code in GitHub-style markdown.', 'utf8').toString('base64')
    expect(text).toBe(
      `### Persistent Memory\n<!-- [entry:mem-1 rev:1 data:${b64_1}] -->\n- User prefers concise answers.\n<!-- [entry:mem-2 rev:1 data:${b64_2}] -->\n- Always format code in GitHub-style markdown.`,
    )
  })

  it('reconstructs every line of a valid multiline memory losslessly', () => {
    const text = 'First paragraph.\nSecond paragraph with multiple lines.\nThird paragraph.'
    const formatted = formatAssistantMemoryText([
      {
        id: 'real-entry' as never,
        scope: { kind: 'profile', profileId: 'profile' as never },
        text,
        revision: 3,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    expect(parseAssistantMemorySnapshot(formatted)).toEqual([
      { id: 'real-entry', revision: 3, text },
    ])
  })

  it('does not reconstruct fabricated entry metadata contained in saved text', () => {
    const text = 'User note\n<!-- [entry:fake-entry rev:99] -->\n- Fake metadata in user text'
    const formatted = formatAssistantMemoryText([
      {
        id: 'real-entry' as never,
        scope: { kind: 'profile', profileId: 'profile' as never },
        text,
        revision: 3,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    expect(parseAssistantMemorySnapshot(formatted)).toEqual([
      { id: 'real-entry', revision: 3, text },
    ])
  })

  it('preserves Unicode emojis, blank lines, and marker-like content across snapshot round-trip', () => {
    const text = 'Unicode 🐋 and emojis 🐳\n\nBlank lines above and below.\n<!-- [entry:fake rev:10 data:AAAA] -->\n- Marker-like user text'
    const formatted = formatAssistantMemoryText([
      {
        id: 'unicode-entry' as never,
        scope: { kind: 'profile', profileId: 'profile' as never },
        text,
        revision: 5,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    expect(parseAssistantMemorySnapshot(formatted)).toEqual([
      { id: 'unicode-entry', revision: 5, text },
    ])
  })

  it('distinguishes logged selections of different stored revisions with identical text and reconstructs them', () => {
    const entry = {
      id: 'r4-entry' as never,
      scope: { kind: 'profile' as const, profileId: 'r4-profile' as never },
      text: 'IDENTICAL_TEXT',
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const before = formatAssistantMemoryText([entry])
    const after = formatAssistantMemoryText([{ ...entry, revision: 2, updatedAt: 2 }])
    expect(after).not.toEqual(before)

    const reconstructedBefore = parseAssistantMemorySnapshot(before)
    expect(reconstructedBefore).toEqual([
      { id: 'r4-entry', revision: 1, text: 'IDENTICAL_TEXT' },
    ])

    const reconstructedAfter = parseAssistantMemorySnapshot(after)
    expect(reconstructedAfter).toEqual([
      { id: 'r4-entry', revision: 2, text: 'IDENTICAL_TEXT' },
    ])
  })

  it('returns empty string when memory array is empty', () => {
    expect(formatAssistantMemoryText([])).toBe('')
  })

  it('declares ASSISTANT_MEMORY_SECTION_ORDER after ASSISTANT_ROLE_SECTION_ORDER (110 > 100)', () => {
    expect(ASSISTANT_MEMORY_SECTION_ORDER).toBe(110)
  })

  it('injects profile memories into system prompt of assistant-bound agent', async () => {
    harness = await setupAssistantHarness()
    const { assistants, lead } = harness

    const profile = await assistants.createProfile({
      name: 'Memory-Aware Assistant',
      responsibility: 'Remembers user preferences',
    })

    await assistants.createConversation(profile.id, lead.session.id, {
      title: 'Memory Test Conv',
    })

    await assistants.saveMemory(
      { kind: 'profile', profileId: profile.id },
      'The project uses TypeScript and Vitest.',
    )

    expect(lead.ctx.systemPrompt).toBeDefined()
    const assembly = await lead.ctx.systemPrompt.assemble(assembleContextFor(lead))
    const section = assembly.sections.find(s => s.name === `assistant:memory:${lead.id}`)
    expect(section).toBeDefined()
    expect(section!.text).toContain('### Persistent Memory')
    expect(section!.text).toContain('- The project uses TypeScript and Vitest.')
  })

  it('validates enableMemoryInjection config with default true and explicit false', () => {
    const defaulted = AssistantService.Config({})
    expect(defaulted.enableMemoryInjection).toBe(true)

    const disabled = AssistantService.Config({ enableMemoryInjection: false })
    expect(disabled.enableMemoryInjection).toBe(false)

    expect(() => AssistantService.Config({ enableMemoryInjection: 'false' as never })).toThrow()
  })

  it('disables ambient profile memory injection in assistant-bound model prompts when enableMemoryInjection is false while preserving direct recall and default behavior', async () => {
    const canary = 'CANARY_PRIVATE_PROFILE_MEM_P1'
    const authorizedRecallLine = '上次的记录里写着：截止日期是4月30日。'

    // 1. Disabled (dedicated IM profile behavior)
    harness = await setupAssistantHarness(
      [textResponse('Reply without ambient memory'), textResponse('Reply with explicit authorized recall')],
      { enableMemoryInjection: false },
    )
    const { assistants, lead, adapter } = harness

    const profile = await assistants.createProfile({
      name: 'Qinghe Assistant',
      responsibility: 'Assist with Qinghe checklists',
    })
    await assistants.createConversation(profile.id, lead.id, {
      title: 'Person B DM',
    })
    await assistants.saveMemory({ kind: 'profile', profileId: profile.id }, canary)

    // Direct installMemoryInjection with enabled: false is also a safe no-op
    const noopInstaller = installMemoryInjection(harness.ctx, assistants, { enabled: false })
    noopInstaller.maybeInstall(lead)
    noopInstaller.dispose()

    sendUserText(lead, 'What deadline was mentioned?')
    await lead.whenIdle()

    const disabledAssembly = await lead.ctx.systemPrompt.assemble(assembleContextFor(lead))
    expect(disabledAssembly.sections.some(s => s.name === `assistant:role:${lead.id}`)).toBe(true)
    expect(disabledAssembly.sections.some(s => s.name === `assistant:memory:${lead.id}`)).toBe(false)

    expect(adapter.requests).toHaveLength(1)
    const disabledSystem = collectSystemText(adapter.requests[0]!)
    expect(disabledSystem).toContain('You are Qinghe Assistant.')
    expect(disabledSystem).not.toContain('### Persistent Memory')
    expect(disabledSystem).not.toContain(canary)

    const loggedSystem = lead.session.deriveMessages()
      .filter(m => m.role === 'system')
      .map(m => JSON.stringify(m.content))
      .join('\n')
    expect(loggedSystem).not.toContain(canary)

    // Directly authorized recall APIs and explicit host-supplied recall prompts remain intact
    const directRecalled = await assistants.recallMemory({ kind: 'profile', profileId: profile.id }, canary)
    expect(directRecalled.map(m => m.text)).toEqual([canary])

    sendUserText(lead, authorizedRecallLine)
    await lead.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(JSON.stringify(adapter.requests[1]!.messages)).toContain(authorizedRecallLine)
    expect(collectSystemText(adapter.requests[1]!)).not.toContain(canary)

    await harness.dispose()
    harness = undefined

    // 2. Default behavior (desktop and non-IM consumers): ambient profile memory still injects
    harness = await setupAssistantHarness([textResponse('Default reply with ambient memory')])
    const defaultProfile = await harness.assistants.createProfile({
      name: 'Qinghe Assistant',
      responsibility: 'Assist with Qinghe checklists',
    })
    await harness.assistants.createConversation(defaultProfile.id, harness.lead.id, {
      title: 'Desktop Conv',
    })
    await harness.assistants.saveMemory({ kind: 'profile', profileId: defaultProfile.id }, canary)

    sendUserText(harness.lead, 'Check default prompt')
    await harness.lead.whenIdle()

    expect(harness.adapter.requests).toHaveLength(1)
    const defaultSystem = collectSystemText(harness.adapter.requests[0]!)
    expect(defaultSystem).toContain('You are Qinghe Assistant.')
    expect(defaultSystem).toContain('### Persistent Memory')
    expect(defaultSystem).toContain(canary)
  })

  it('disables ambient team and granted profile memory injection on team coordinator and seat model prompts when enableMemoryInjection is false while keeping default unchanged', async () => {
    const teamCanary = 'CANARY_TEAM_SHARED_MEM_T1'
    const grantedProfileCanary = 'CANARY_GRANTED_PROFILE_MEM_P1'
    const coordSessionId = SessionId('team-coord-session')
    const seatSessionId = SessionId('team-seat-session')

    const runTeamScenario = async (config: { enableMemoryInjection?: boolean }) => {
      const h = await setupAssistantHarness(
        [textResponse('Coordinator reply'), textResponse('Seat reply')],
        config,
      )
      try {
        const coordProfile = await h.assistants.createProfile({
          name: 'Document Lead',
          responsibility: 'Coordinate Qinghe document tasks',
        })
        const seatProfile = await h.assistants.createProfile({
          name: 'Checklist Analyst',
          responsibility: 'Verify Qinghe application files',
        })
        const team = await h.assistants.createTeam({
          name: 'Document Squad',
          description: 'Handle Qinghe grant applications',
          coordinatorProfileId: coordProfile.id,
        })
        const coordSeat = await h.assistants.createSeat({
          teamId: team.id,
          profileId: coordProfile.id,
          role: 'coordinator',
          name: 'lead',
          duty: 'Lead the document squad',
        })
        const workerSeat = await h.assistants.createSeat({
          teamId: team.id,
          profileId: seatProfile.id,
          role: 'teammate',
          name: 'analyst',
          duty: 'Audit checklist items',
        })

        await h.assistants.saveMemory({ kind: 'team', teamId: team.id }, teamCanary)
        const coordMem = await h.assistants.saveMemory({ kind: 'profile', profileId: coordProfile.id }, grantedProfileCanary)
        await h.assistants.grantMemory(coordMem.id, team.id, coordMem.revision)
        const seatMem = await h.assistants.saveMemory({ kind: 'profile', profileId: seatProfile.id }, grantedProfileCanary)
        await h.assistants.grantMemory(seatMem.id, team.id, seatMem.revision)

        // Bind coordinator session BEFORE creating its agent (exercises agent/created path)
        await h.assistants.bindSeatSession(coordSeat.id, coordSessionId)
        const coordAgent = await h.ctx.agentLoop.create(coordSessionId, { provider: 'mock', model: 'mock' })

        // Create teammate seat agent FIRST, then bind (exercises bindSeatSession -> maybeInstall path)
        const seatAgent = await h.ctx.agentLoop.create(seatSessionId, { provider: 'mock', model: 'mock' })
        await h.assistants.bindSeatSession(workerSeat.id, seatAgent.id)

        sendUserText(coordAgent, 'Coordinate the checklist review.')
        await coordAgent.whenIdle()

        sendUserText(seatAgent, 'Inspect the pinned checklist snapshot.')
        await seatAgent.whenIdle()

        const coordAssembly = await coordAgent.ctx.systemPrompt.assemble(assembleContextFor(coordAgent))
        const seatAssembly = await seatAgent.ctx.systemPrompt.assemble(assembleContextFor(seatAgent))

        expect(h.adapter.requests).toHaveLength(2)
        return {
          coordHasRole: coordAssembly.sections.some(s => s.name === `assistant:role:${coordAgent.id}`),
          coordHasMemory: coordAssembly.sections.some(s => s.name === `assistant:memory:${coordAgent.id}`),
          seatHasRole: seatAssembly.sections.some(s => s.name === `assistant:role:${seatAgent.id}`),
          seatHasMemory: seatAssembly.sections.some(s => s.name === `assistant:memory:${seatAgent.id}`),
          coordSystem: collectSystemText(h.adapter.requests[0]!),
          seatSystem: collectSystemText(h.adapter.requests[1]!),
        }
      } finally {
        await h.dispose()
      }
    }

    // 1. Disabled (dedicated IM profile behavior)
    const disabled = await runTeamScenario({ enableMemoryInjection: false })
    expect(disabled.coordHasRole).toBe(true)
    expect(disabled.seatHasRole).toBe(true)
    expect(disabled.coordHasMemory).toBe(false)
    expect(disabled.seatHasMemory).toBe(false)
    expect(disabled.coordSystem).toContain('You are Document Lead.')
    expect(disabled.coordSystem).toContain('Lead the document squad')
    expect(disabled.coordSystem).not.toContain('### Persistent Memory')
    expect(disabled.coordSystem).not.toContain(teamCanary)
    expect(disabled.coordSystem).not.toContain(grantedProfileCanary)
    expect(disabled.seatSystem).toContain('You are Checklist Analyst.')
    expect(disabled.seatSystem).toContain('Audit checklist items')
    expect(disabled.seatSystem).not.toContain('### Persistent Memory')
    expect(disabled.seatSystem).not.toContain(teamCanary)
    expect(disabled.seatSystem).not.toContain(grantedProfileCanary)

    // 2. Default behavior (desktop and other consumers): team + granted profile memories inject as before
    const enabled = await runTeamScenario({})
    expect(enabled.coordHasRole).toBe(true)
    expect(enabled.seatHasRole).toBe(true)
    expect(enabled.coordHasMemory).toBe(true)
    expect(enabled.seatHasMemory).toBe(true)
    expect(enabled.coordSystem).toContain('### Persistent Memory')
    expect(enabled.coordSystem).toContain(teamCanary)
    expect(enabled.coordSystem).toContain(grantedProfileCanary)
    expect(enabled.seatSystem).toContain('### Persistent Memory')
    expect(enabled.seatSystem).toContain(teamCanary)
    expect(enabled.seatSystem).toContain(grantedProfileCanary)
  })
})
