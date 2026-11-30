import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  SUPPORTED_STANDING_TEAM_IDS,
  defaultStandingTeamNames,
  isSupportedStandingTeamId,
  standingTeamSeats,
  validateSeatRoutesForTeam,
} from '../src/dispatch-target.ts'
import { runtimePluginConfigSchema } from '../src/runtime-plugin.ts'
import { TeamExecution, teamDomainSpec } from '../src/team-execution.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const OWNER: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_alt_roster',
  tenantId: 'tenant_alt',
  family: 'open_id',
  value: 'ou_owner_alt',
}

const ROUTE = { provider: 'mock', model: 'mock-model' }

const DOCUMENT_SEAT_ROUTES = {
  archivist: ROUTE,
  drafter: ROUTE,
  'metric-checker': ROUTE,
  reviewer: ROUTE,
}

const CASE_SEAT_ROUTES = {
  notetaker: ROUTE,
  redactor: ROUTE,
  'case-writer': ROUTE,
  librarian: ROUTE,
}

const COMMS_SEAT_ROUTES = {
  sourcer: ROUTE,
  outliner: ROUTE,
  copywriter: ROUTE,
  'compliance-reviewer': ROUTE,
}

function baseRuntimeConfig(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'tenant-alt',
    operatorIds: ['op-1'],
    cwd: '/tmp/alt-ws',
    stateDirectory: '/tmp/alt-state',
    inProcess: true,
    assistant: {
      assistantId: 'assistant-alt',
      chatId: 'oc_dm_owner_alt',
      projectCode: 'proj-alt',
      person: OWNER,
    },
    project: {
      projectCode: 'proj-alt',
      sourcePath: '/tmp/alt-source',
      publishRoot: '/tmp/alt-publish',
      owners: [OWNER],
      readers: [],
      guidelinesFile: 'guidelines.md',
    },
    ...overrides,
  }
}

describe('standing-team roster catalog, config validation, and alternate roster execution', () => {
  it('supports document, case, and comms rosters and rejects missing or cross-roster seats', () => {
    expect(SUPPORTED_STANDING_TEAM_IDS).toEqual(['document', 'case', 'comms'])
    expect(isSupportedStandingTeamId('case')).toBe(true)
    expect(isSupportedStandingTeamId('comms')).toBe(true)
    expect(isSupportedStandingTeamId('finance')).toBe(false)
    expect(defaultStandingTeamNames('case')).toEqual(['案例组', 'Case squad'])
    expect(standingTeamSeats('case')).toEqual(['notetaker', 'redactor', 'case-writer', 'librarian'])

    expect(validateSeatRoutesForTeam('document', DOCUMENT_SEAT_ROUTES)).toEqual({ ok: true })
    expect(validateSeatRoutesForTeam('case', CASE_SEAT_ROUTES)).toEqual({ ok: true })
    expect(validateSeatRoutesForTeam('comms', COMMS_SEAT_ROUTES)).toEqual({ ok: true })

    // Missing seat must fail (never fabricate seats)
    const missingSeat = validateSeatRoutesForTeam('case', {
      notetaker: ROUTE,
      redactor: ROUTE,
      'case-writer': ROUTE,
    })
    expect(missingSeat.ok).toBe(false)

    // Cross-roster seats must fail
    const wrongSeats = validateSeatRoutesForTeam('case', DOCUMENT_SEAT_ROUTES)
    expect(wrongSeats.ok).toBe(false)
  })

  it('accepts legacy document configs and authorized alternate rosters, while rejecting unauthorized or fabricated targets', () => {
    // Legacy config omitting team.teamId defaults to 'document'
    const legacy = runtimePluginConfigSchema.parse(baseRuntimeConfig({
      team: {
        workspaceId: '/tmp/alt-ws',
        groupChatId: 'oc_group_alt',
        leadRoute: ROUTE,
        seatRoutes: DOCUMENT_SEAT_ROUTES,
      },
      groupToDm: {
        enabled: true,
        groupChatId: 'oc_group_alt',
        target: { kind: 'standing_team', teamId: 'document', workspaceId: '/tmp/alt-ws' },
      },
    }))
    expect(legacy.team?.teamId).toBe('document')

    // Alternate authorized roster ('case') with exact 'case' seats passes for both groupToDm and scheduledDispatches
    const caseParsed = runtimePluginConfigSchema.parse(baseRuntimeConfig({
      team: {
        teamId: 'case',
        displayName: '案例研究组',
        aliases: ['Case research'],
        workspaceId: '/tmp/alt-ws',
        groupChatId: 'oc_group_case',
        leadRoute: ROUTE,
        seatRoutes: CASE_SEAT_ROUTES,
      },
      groupToDm: {
        enabled: true,
        groupChatId: 'oc_group_case',
        target: { kind: 'standing_team', teamId: 'case', workspaceId: '/tmp/alt-ws' },
      },
      scheduledDispatches: {
        enabled: true,
        rules: [{
          dispatchId: 'case-weekly',
          title: 'Case weekly synthesis',
          target: { kind: 'standing_team', teamId: 'case', workspaceId: '/tmp/alt-ws' },
          recipient: OWNER,
          dmChatId: 'oc_dm_owner_alt',
          prompt: 'Weekly case synthesis',
          timing: { kind: 'every', every_seconds: 60 },
        }],
      },
    }))
    expect(caseParsed.team?.teamId).toBe('case')

    // Reject alternate teamId given legacy document seats (no seat fabrication)
    expect(() => runtimePluginConfigSchema.parse(baseRuntimeConfig({
      team: {
        teamId: 'case',
        workspaceId: '/tmp/alt-ws',
        groupChatId: 'oc_group_case',
        leadRoute: ROUTE,
        seatRoutes: DOCUMENT_SEAT_ROUTES,
      },
    }))).toThrow(/seatRoutes mismatch/)

    // Reject unsupported teamId
    expect(() => runtimePluginConfigSchema.parse(baseRuntimeConfig({
      team: {
        teamId: 'finance',
        workspaceId: '/tmp/alt-ws',
        groupChatId: 'oc_group_fin',
        leadRoute: ROUTE,
        seatRoutes: CASE_SEAT_ROUTES,
      },
    }))).toThrow()

    // Reject unauthorized target mismatch (team configured as 'document', groupToDm targets 'case')
    expect(() => runtimePluginConfigSchema.parse(baseRuntimeConfig({
      team: {
        teamId: 'document',
        workspaceId: '/tmp/alt-ws',
        groupChatId: 'oc_group_alt',
        leadRoute: ROUTE,
        seatRoutes: DOCUMENT_SEAT_ROUTES,
      },
      groupToDm: {
        enabled: true,
        groupChatId: 'oc_group_alt',
        target: { kind: 'standing_team', teamId: 'case', workspaceId: '/tmp/alt-ws' },
      },
    }))).toThrow(/matching configured team\.teamId/)

    // Reject unauthorized scheduled target mismatch (team configured as 'case', schedule targets 'comms')
    expect(() => runtimePluginConfigSchema.parse(baseRuntimeConfig({
      team: {
        teamId: 'case',
        workspaceId: '/tmp/alt-ws',
        groupChatId: 'oc_group_case',
        leadRoute: ROUTE,
        seatRoutes: CASE_SEAT_ROUTES,
      },
      scheduledDispatches: {
        enabled: true,
        rules: [{
          dispatchId: 'bad-comms',
          title: 'Unauthorized comms',
          target: { kind: 'standing_team', teamId: 'comms', workspaceId: '/tmp/alt-ws' },
          recipient: OWNER,
          dmChatId: 'oc_dm_owner_alt',
          prompt: 'Unauthorized roster',
          timing: { kind: 'every', every_seconds: 60 },
        }],
      },
    }))).toThrow(/configured standing team/)
  })

  it('provisions and renders TeamExecution cleanly for an alternate roster (case) and rejects foreign seat names', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-alt-team-')))
    tempDirs.push(root)
    const snapshotDir = join(root, 'snapshot-v1')
    const publishRoot = join(root, 'publish')
    await mkdir(snapshotDir, { recursive: true })
    await mkdir(publishRoot, { recursive: true })
    await writeFile(join(snapshotDir, 'guidelines.md'), '# Case Guidelines\n- Redact PII.\n', 'utf8')
    await writeFile(join(snapshotDir, 'manifest.json'), JSON.stringify({
      version: 'v1', projectCode: 'proj-case', guidelines: 'guidelines.md', groupReadable: true,
    }), 'utf8')

    const ctx = new Context()
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(root, 'team.sqlite'), journalMode: 'wal' })
    const unregister = ctx.storage.backend.register('sqlite:alt-team', sqlite)
    try {
      const facility = new DomainFacility(ctx, { backend: 'sqlite:alt-team', routes: {} })
      const domain = await facility.open(teamDomainSpec)
      const execution = new TeamExecution(
        domain,
        {
          projectCode: 'proj-case',
          sourcePath: snapshotDir,
          publishRoot,
          owners: [OWNER],
          readers: [],
          guidelinesFile: 'guidelines.md',
          groupReadable: true,
        },
        {
          teamId: 'case',
          displayName: '案例研究组',
          aliases: ['Field Case Desk'],
          workspaceId: root,
          groupChatId: 'oc_group_case',
          leadRoute: ROUTE,
          seatRoutes: CASE_SEAT_ROUTES,
          boundDm: { personKey: personKey(OWNER), chatId: 'oc_dm_owner_alt' },
          participantChats: [],
        },
        async () => undefined,
        () => [personKey(OWNER)],
        async () => ({ version: 'v1', path: snapshotDir }),
        60_000,
      )

      expect(execution.teamId).toBe('case')
      expect(execution.routeDescriptor()).toEqual({
        teamId: 'case',
        names: ['案例组', 'Case squad', '案例研究组', 'Field Case Desk'],
      })

      const reserved = await execution.reserve({
        deliveryKey: 'del-case-1',
        requestId: 'req-case-1',
        prompt: '整理田野访谈案例',
        person: OWNER,
        audience: 'private',
        audienceChatId: 'oc_dm_owner_alt',
      })
      expect(reserved.task.teamId).toBe('case')
      const text = execution.modelText(reserved.task, '整理田野访谈案例', '# Case Guidelines')
      expect(text).toContain('roster:case')
      expect(text).toContain('notetaker mock/mock-model')
      expect(text).toContain('librarian mock/mock-model')
      expect(text).not.toContain('roster:document')

      // Foreign seat ('archivist') returned by provisioner MUST be rejected
      await expect(execution.provision('del-case-1', {
        createLead: async () => undefined,
        spawnSeats: async () => [{ name: 'archivist', sessionId: 'sess-wrong' }],
      })).rejects.toThrow(/unknown seat/)

      // Exact 'case' seats provision to ready
      const provisioned = await execution.provision('del-case-1', {
        createLead: async () => undefined,
        spawnSeats: async (_leadId, seats) => seats.map(seat => ({ name: seat.name, sessionId: `sess-${seat.name}` })),
      })
      expect(provisioned.provisionStep).toBe('ready')
      expect(Object.keys(provisioned.seatSessions).sort()).toEqual(['case-writer', 'librarian', 'notetaker', 'redactor'])
      expect(execution.bySession('sess-redactor')?.taskId).toBe(provisioned.taskId)
    } finally {
      await sqlite.close()
      unregister()
      await ctx.fiber.dispose()
    }
  })
})
