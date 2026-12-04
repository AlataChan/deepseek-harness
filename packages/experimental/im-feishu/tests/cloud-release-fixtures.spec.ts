/**
 * Milestone A paired valid and invalid fixtures across Desktop derivation
 * and independent Linux validation: protocol negotiation, seat mapping,
 * local-only tools, model credentials, group audience, and snapshot files.
 */

import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CLOUD_PUBLISH_PROTOCOL_VERSION,
  CLOUD_RELEASE_MANIFEST_VERSION,
  cloudReleaseManifestSchema,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  detectForbiddenManifestFields,
  negotiateCloudPublishProtocol,
  validateCloudReleaseManifest,
  type AuthoredEmployeeProfileLike,
  type AuthoredStandingTeamLike,
  type AuthoredTeamSeatLike,
} from '../src/cloud-release.ts'
import { resolvePublishedSeatAllowedTools } from '../src/cloud-deployment-store.ts'
import { PRIVATE_PILOT_TOOLS } from '../src/task-tool-gate.ts'
import { STANDING_TEAM_DEFINITIONS, SUPPORTED_STANDING_TEAM_IDS } from '../src/dispatch-target.ts'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cloud-release-'))
  tempDirs.push(dir)
  await writeFile(join(dir, 'guidelines.md'), '# Guidelines\nFollow project standards.\n')
  await mkdir(join(dir, 'materials'), { recursive: true })
  await writeFile(join(dir, 'materials', 'brief.md'), 'Project brief content.\n')
  return dir
}

function makeInventory(overrides?: Partial<Parameters<typeof createLinuxCapabilityInventory>[0]>) {
  return createLinuxCapabilityInventory({
    tenantId: 'tenant-a',
    authorizedProjects: ['proj-alpha'],
    availableModelRoutes: [
      { provider: 'deepseek-official', model: 'deepseek-chat' },
      { provider: 'deepseek-official', model: 'deepseek-reasoner' },
    ],
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    installedSkills: [{ id: 'office-report', version: '1.2.0' }],
    ...overrides,
  })
}

const VALID_EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-analyst',
  name: '资料分析员',
  responsibility: '整理项目周报与核对指标',
  instructions: '先阅读 guidelines.md，再根据核对要点输出报告。',
  revision: 3,
  defaultModel: { provider: 'deepseek-official', model: 'deepseek-chat' },
  capabilities: {
    allowedTools: ['read', 'write', 'edit', 'ask_user_question'],
  },
}

const APPROVER = {
  provider: 'feishu' as const,
  appId: 'cli_pilot_1',
  tenantId: 'org_tenant_1',
  family: 'open_id' as const,
  value: 'ou_approver_1',
  label: '项目负责人',
}

describe('Milestone A · paired Desktop-to-Linux release specification fixtures', () => {
  it('negotiates mutually supported protocol versions and rejects incompatible versions', () => {
    expect(negotiateCloudPublishProtocol([1], [1, 2])).toEqual({ ok: true, protocolVersion: 1 })
    const failed = negotiateCloudPublishProtocol([2], [1])
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.code).toBe('UNSUPPORTED_PROTOCOL')
      expect(failed.remediation).toContain('Upgrade')
    }
  })

  it('derives a portable manifest from a real locally authored employee and validates identically on Linux', async () => {
    const workspace = await makeWorkspace()
    const inventory = makeInventory()

    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: VALID_EMPLOYEE },
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      projectTitle: 'Alpha Pilot',
      workspaceDir: workspace,
      selectedRelativePaths: ['guidelines.md', 'materials/brief.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      extraRequiredSkills: [{ id: 'office-report', version: '1.2.0' }],
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group',
        desiredGroupLabel: '项目核心群',
        approvers: [APPROVER],
        readers: [APPROVER],
      },
      inventory,
    })

    // Portable manifest contains zero local absolute paths, zero secrets, and zero conversation history.
    const serialized = JSON.stringify(derived.manifest)
    expect(serialized).not.toContain(workspace)
    expect(detectForbiddenManifestFields(derived.manifest)).toEqual([])
    expect(derived.manifest.manifestVersion).toBe(1)
    expect(derived.manifest.protocolVersion).toBe(CLOUD_PUBLISH_PROTOCOL_VERSION)
    expect(derived.manifest.dispatchTarget).toEqual({ kind: 'agent', assistantId: 'emp-analyst' })
    expect(derived.validation.ok).toBe(true)
    expect(derived.validation.checkedBy).toBe('desktop-preflight')
    expect(derived.validation.includedFiles).toHaveLength(2)

    // Independent Linux validation over the exact serialized payload + staged buffers passes identically.
    const wireManifest = cloudReleaseManifestSchema.parse(JSON.parse(serialized))
    const linuxReport = validateCloudReleaseManifest(wireManifest, {
      checkedBy: 'linux-runtime',
      inventory,
      stagedFiles: derived.files,
    })
    expect(linuxReport.ok).toBe(true)
    expect(linuxReport.checkedBy).toBe('linux-runtime')
    expect(linuxReport.manifestDigest).toBe(derived.validation.manifestDigest)
    expect(linuxReport.resolvedDispatchTarget).toEqual({ kind: 'agent', assistantId: 'emp-analyst' })
  })

  it('publishes instructions alone with v2 and supplies private derived instructions to v1 servers', async () => {
    const inventory = makeInventory()
    const profile = { ...VALID_EMPLOYEE, instructions: 'Answer the question concisely.' }
    const input = {
      source: { kind: 'employee' as const, profile },
      tenantId: 'tenant-a', projectCode: 'proj-alpha',
      workspaceDir: '/nonexistent/not-accessed', selectedRelativePaths: [], guidelinesFile: '',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod', inventory,
    }
    const release = await deriveCloudReleaseFromLocalAuthoring(input)
    expect(release.validation.ok).toBe(true)
    expect(release.manifest).toMatchObject({ manifestVersion: CLOUD_RELEASE_MANIFEST_VERSION, files: [], guidelinesFile: '' })
    expect(release.files.size).toBe(0)
    const options = { checkedBy: 'linux-runtime' as const, inventory, stagedFiles: release.files }
    expect(validateCloudReleaseManifest(release.manifest, options).ok).toBe(true)
    for (const policy of [{ groupReadable: true }, { groupDeliveryPolicy: 'approved_snapshot_to_group' as const }]) {
      const unsafe = { ...release.manifest, desiredAudience: { ...release.manifest.desiredAudience, ...policy } }
      expect(validateCloudReleaseManifest(unsafe, options).issues).toContainEqual(expect.objectContaining({ code: 'GROUP_READABLE_GUIDELINES_REQUIRED' }))
    }
    expect(validateCloudReleaseManifest({ ...release.manifest, manifestVersion: 1 }, options).ok).toBe(false)
    const oldInventory = { ...inventory, manifestVersions: [1] }
    const compatible = await deriveCloudReleaseFromLocalAuthoring({ ...input, inventory: oldInventory })
    expect(compatible.validation.ok).toBe(true)
    expect(compatible.manifest.manifestVersion).toBe(1)
    expect([...compatible.files.keys()]).toEqual([compatible.manifest.guidelinesFile])
    expect(compatible.files.get(compatible.manifest.guidelinesFile)?.toString()).toContain(profile.instructions)
    expect(compatible.manifest.files[0]?.groupReadable).toBe(false)
    const oldLinux = validateCloudReleaseManifest(compatible.manifest, {
      ...options, inventory: oldInventory, stagedFiles: compatible.files,
    })
    expect(oldLinux.ok).toBe(true)
    const trimmed = await deriveCloudReleaseFromLocalAuthoring({
      ...input, inventory: oldInventory, stripLocalOnlyCapabilities: true,
      source: { kind: 'employee', profile: { ...profile, capabilities: { allowedTools: ['desktop-operation'] } } },
    })
    expect(trimmed.validation.ok).toBe(true)
    expect(trimmed.manifest.seats[0]).toMatchObject({ requiredTools: [], disallowedTools: [...PRIVATE_PILOT_TOOLS] })
    expect([...resolvePublishedSeatAllowedTools(trimmed.manifest.seats[0]!, 'private')]).toEqual([])
  })

  it('derives and validates every supported standing-team roster (document, case, comms) with exact seat mappings', async () => {
    const workspace = await makeWorkspace()
    const inventory = makeInventory()

    for (const squadId of SUPPORTED_STANDING_TEAM_IDS) {
      const def = STANDING_TEAM_DEFINITIONS[squadId]
      const coordProfile: AuthoredEmployeeProfileLike = {
        id: `coord-${squadId}`,
        name: `${def.displayName}组长`,
        responsibility: '统筹协作与质量审核',
        revision: 2,
        defaultModel: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
      }
      const memberProfiles: AuthoredEmployeeProfileLike[] = def.seats.map(seatName => ({
        id: `prof-${squadId}-${seatName}`,
        name: seatName,
        responsibility: `${def.displayName} ${seatName} 席位`,
        revision: 1,
        defaultModel: { provider: 'deepseek-official', model: 'deepseek-chat' },
      }))
      const team: AuthoredStandingTeamLike = {
        id: `team-${squadId}`,
        name: def.displayName,
        description: `${def.displayNameEn} standing roster`,
        coordinatorProfileId: coordProfile.id,
        sharedWorkspaceId: `ws-${squadId}`,
        templateOrigin: squadId,
        revision: 4,
      }
      const seats: AuthoredTeamSeatLike[] = [
        {
          id: `seat-${squadId}-coord`,
          teamId: team.id,
          profileId: coordProfile.id,
          role: 'coordinator',
          name: 'lead',
          duty: '协调分工',
          routeMode: 'profile',
        },
        ...def.seats.map(seatName => ({
          id: `seat-${squadId}-${seatName}`,
          teamId: team.id,
          profileId: `prof-${squadId}-${seatName}`,
          role: 'teammate' as const,
          name: seatName,
          duty: `承担 ${seatName} 职责`,
          routeMode: 'profile' as const,
        })),
      ]

      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'standing_team',
          team,
          seats,
          profiles: [coordProfile, ...memberProfiles],
        },
        tenantId: 'tenant-a',
        projectCode: 'proj-alpha',
        workspaceDir: workspace,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
        defaultModelCredentialRef: 'cred-deepseek-prod',
        inventory,
      })

      expect(derived.validation.ok).toBe(true)
      expect(derived.manifest.dispatchTarget).toEqual({
        kind: 'standing_team',
        teamId: squadId,
        workspaceId: `ws-${squadId}`,
      })
      const linuxReport = validateCloudReleaseManifest(derived.manifest, {
        checkedBy: 'linux-runtime',
        inventory,
        stagedFiles: derived.files,
      })
      expect(linuxReport.ok).toBe(true)
      expect(linuxReport.seatSummaries).toHaveLength(def.seats.length + 1)
    }
  })

  it('rejects Cua, local browser, local data sources, FFmpeg, shell, local paths, and unrecognized skills on BOTH Desktop and Linux, and allows author remediation', async () => {
    const workspace = await makeWorkspace()
    const inventory = makeInventory()

    const localHeavyEmployee: AuthoredEmployeeProfileLike = {
      ...VALID_EMPLOYEE,
      id: 'emp-local-only',
      defaultModel: { provider: 'local-ollama', model: 'llama-local' },
      capabilities: {
        allowedTools: [
          'read',
          'mcp__cua-driver__click',
          'agent-desktop',
          'desktop-browser',
          'desktop-ask-data',
          'ffmpeg',
          'bash',
        ],
        allowTerminal: true,
        allowedPaths: ['/Users/alice/Private/data.xlsx'],
      },
    }

    const rejected = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: localHeavyEmployee },
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      workspaceDir: workspace,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'local-ollama', model: 'llama-local' },
      defaultModelCredentialRef: 'cred-unprovisioned',
      extraRequiredSkills: [
        { id: 'cua-driver', version: '0.28.0' },
        { id: 'unknown-exec-skill', version: '1.0.0' },
        { id: 'office-report', version: '9.9.9' },
      ],
      inventory,
    })

    expect(rejected.validation.ok).toBe(false)
    const desktopCodes = new Set(rejected.validation.issues.map(i => i.code))
    expect(desktopCodes.has('LOCAL_DESKTOP_CONTROL')).toBe(true)
    expect(desktopCodes.has('LOCAL_BROWSER_CONTROL')).toBe(true)
    expect(desktopCodes.has('LOCAL_DATA_SOURCE')).toBe(true)
    expect(desktopCodes.has('LOCAL_MEDIA_RUNTIME')).toBe(true)
    expect(desktopCodes.has('DISALLOWED_TOOL')).toBe(true)
    expect(desktopCodes.has('LOCAL_TERMINAL_DISALLOWED')).toBe(true)
    expect(desktopCodes.has('LOCAL_PATH_REJECTED')).toBe(true)
    expect(desktopCodes.has('UNRECOGNIZED_SKILL')).toBe(true)
    expect(desktopCodes.has('INCOMPATIBLE_SKILL_VERSION')).toBe(true)
    expect(desktopCodes.has('MODEL_ROUTE_UNAVAILABLE')).toBe(true)
    expect(desktopCodes.has('MODEL_CREDENTIAL_REF_MISSING')).toBe(true)

    // Linux independently rejects the exact same manifest with the same security findings.
    const linuxRejected = validateCloudReleaseManifest(rejected.manifest, {
      checkedBy: 'linux-runtime',
      inventory,
      stagedFiles: rejected.files,
    })
    expect(linuxRejected.ok).toBe(false)
    const linuxCodes = new Set(linuxRejected.issues.map(i => i.code))
    expect(linuxCodes.has('LOCAL_DESKTOP_CONTROL')).toBe(true)
    expect(linuxCodes.has('LOCAL_MEDIA_RUNTIME')).toBe(true)
    expect(linuxCodes.has('LOCAL_DATA_SOURCE')).toBe(true)
    expect(linuxCodes.has('UNRECOGNIZED_SKILL')).toBe(true)

    // Author chooses replacement model route, valid credential ref, supported skill pin, and strips local-only tools.
    const remediated = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: localHeavyEmployee },
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      workspaceDir: workspace,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      extraRequiredSkills: [{ id: 'office-report', version: '1.2.0' }],
      stripLocalOnlyCapabilities: true,
      seatOverrides: {
        lead: {
          modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
        },
      },
      inventory,
    })

    expect(remediated.validation.ok).toBe(true)
    expect(remediated.remediatedItems.length).toBeGreaterThanOrEqual(7)
    const linuxRemediated = validateCloudReleaseManifest(remediated.manifest, {
      checkedBy: 'linux-runtime',
      inventory,
      stagedFiles: remediated.files,
    })
    expect(linuxRemediated.ok).toBe(true)
  })

  it('rejects unsupported custom standing-team rosters and mismatched seat sets with actionable errors', async () => {
    const workspace = await makeWorkspace()
    const inventory = makeInventory()

    const coord: AuthoredEmployeeProfileLike = {
      id: 'p-coord', name: '组长', responsibility: '协调', revision: 1,
      defaultModel: { provider: 'deepseek-official', model: 'deepseek-chat' },
    }
    const customMember: AuthoredEmployeeProfileLike = {
      id: 'p-custom', name: 'custom-seat', responsibility: '自定义席位', revision: 1,
      defaultModel: { provider: 'deepseek-official', model: 'deepseek-chat' },
    }
    const customTeam: AuthoredStandingTeamLike = {
      id: 'team-custom-1',
      name: '自定义研究班',
      coordinatorProfileId: coord.id,
      templateOrigin: 'blank',
      revision: 1,
    }
    const derivedCustom = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'standing_team',
        team: customTeam,
        seats: [
          { id: 's-lead', teamId: customTeam.id, profileId: coord.id, role: 'coordinator', name: 'lead', duty: '协调' },
          { id: 's-1', teamId: customTeam.id, profileId: customMember.id, role: 'teammate', name: 'custom-seat', duty: '研究' },
        ],
        profiles: [coord, customMember],
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      workspaceDir: workspace,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory,
    })

    expect(derivedCustom.validation.ok).toBe(false)
    expect(derivedCustom.validation.issues.some(i => i.code === 'UNSUPPORTED_ROSTER')).toBe(true)
    const linuxCustom = validateCloudReleaseManifest(derivedCustom.manifest, {
      checkedBy: 'linux-runtime',
      inventory,
      stagedFiles: derivedCustom.files,
    })
    expect(linuxCustom.ok).toBe(false)
    expect(linuxCustom.issues.some(i => i.code === 'UNSUPPORTED_ROSTER')).toBe(true)

    // Supported 'document' roster missing required seats is also rejected cleanly.
    const partialDocTeam: AuthoredStandingTeamLike = { ...customTeam, id: 'team-doc-partial', templateOrigin: 'document' }
    const derivedPartial = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'standing_team',
        team: partialDocTeam,
        seats: [
          { id: 's-lead', teamId: partialDocTeam.id, profileId: coord.id, role: 'coordinator', name: 'lead', duty: '协调' },
          { id: 's-arch', teamId: partialDocTeam.id, profileId: customMember.id, role: 'teammate', name: 'archivist', duty: '档案' },
        ],
        profiles: [coord, customMember],
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      workspaceDir: workspace,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory,
    })
    expect(derivedPartial.validation.ok).toBe(false)
    expect(derivedPartial.validation.issues.some(i => i.code === 'SEAT_ROSTER_MISMATCH')).toBe(true)
  })

  it('rejects escaping paths, symlinks, tampered digests, embedded raw API keys, forbidden fields, and invalid group audience', async () => {
    const workspace = await makeWorkspace()
    const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-outside-'))
    tempDirs.push(outsideDir)
    const secretFile = join(outsideDir, 'secret.txt')
    await writeFile(secretFile, 'do not leak\n')
    await symlink(secretFile, join(workspace, 'linked.md'))

    const inventory = makeInventory({ limits: { maxFileBytes: 1024, maxTotalBytes: 2048, maxFiles: 2, maxPromptChars: 4096 } })

    const badFiles = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: VALID_EMPLOYEE },
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      workspaceDir: workspace,
      selectedRelativePaths: ['../outside.md', '/etc/passwd', 'linked.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'sk-live-secret-api-key-1234567890',
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group',
        approvers: [],
      },
      inventory,
    })

    expect(badFiles.validation.ok).toBe(false)
    const codes = new Set(badFiles.validation.issues.map(i => i.code))
    expect(codes.has('FILE_PATH_INVALID')).toBe(true)
    expect(codes.has('FILE_SYMLINK_REJECTED')).toBe(true)
    expect(codes.has('GUIDELINES_FILE_MISSING')).toBe(true)
    expect(codes.has('EMBEDDED_SECRET_REJECTED')).toBe(true)
    expect(codes.has('APPROVER_REQUIRED_FOR_GROUP_PUBLISH')).toBe(true)

    // Detect forbidden secret / history / cwd keys on untrusted raw JSON.
    const forbidden = detectForbiddenManifestFields({
      manifestVersion: 1,
      appSecret: 'leaked',
      conversationHistory: [{ role: 'user', content: 'private' }],
      nested: { cwd: '/Users/alice/project' },
    })
    expect(forbidden.map(f => f.key)).toEqual(['appSecret', 'conversationHistory', 'cwd'])

    // Linux independently rejects tampered staged bytes even when manifest metadata looks valid.
    const validDerived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: VALID_EMPLOYEE },
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      workspaceDir: workspace,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory,
    })
    expect(validDerived.validation.ok).toBe(true)
    const tamperedBuffers = new Map<string, Buffer>([
      ['guidelines.md', Buffer.from('TAMPERED CONTENT\n', 'utf8')],
    ])
    const linuxTampered = validateCloudReleaseManifest(validDerived.manifest, {
      checkedBy: 'linux-runtime',
      inventory,
      stagedFiles: tamperedBuffers,
    })
    expect(linuxTampered.ok).toBe(false)
    expect(linuxTampered.issues.some(i => i.code === 'FILE_DIGEST_MISMATCH')).toBe(true)
  })
})
