/**
 * End-to-end Milestone A -> B vertical slice through DesktopIm Host Remotes,
 * real persisted AssistantCatalog entities, and the real Linux im-runtime
 * Admin TLS 1.3 server (zero live IM or model network calls).
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { AssistantCatalog } from '@deepseek-ai/dsh-experimental-assistant-registry'
import * as runtimePlugin from '@deepseek-ai/dsh-experimental-im-feishu/runtime'
import {
  STANDING_TEAM_DEFINITIONS,
  type VerifiedPerson,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import type { DesktopImTransportDependencies } from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { afterEach, describe, expect, it } from 'vitest'
import DesktopIm from '../src/index.ts'
import type {
  CloudActivateResult,
  CloudGroupBindingBeginResult,
  CloudGroupBindingConfirmResult,
  CloudInspectResult,
  CloudPreflightResult,
  CloudStageResult,
  PublishCandidate,
  ResidentAdminStatus,
} from '../src/cloud-publish-schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }
const OWNER: VerifiedPerson = {
  provider: 'feishu', appId: 'cli_cloud_pilot', tenantId: 'org_pilot_1', family: 'open_id', value: 'ou_pilot_owner',
}

class KeylessFixtureAdapter extends LlmAdapter {
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('Preflight and cloud publishing must not invoke local model streams')
  }
}

function fakeFeishuTransportDeps(): DesktopImTransportDependencies {
  let connected = false
  return {
    feishu: {
      clientFactory: {
        createEventDispatcher() {
          const handlers: Record<string, (data: unknown) => Promise<unknown>> = {}
          const dispatcher = {
            register(map: Record<string, (data: unknown) => Promise<unknown>>) {
              Object.assign(handlers, map)
              return dispatcher
            },
            invoke(data: unknown) {
              const fn = handlers['im.message.receive_v1']
              return fn ? fn(data) : Promise.resolve(undefined)
            },
          }
          return dispatcher
        },
        createWSClient() {
          return {
            start: () => { connected = true; return Promise.resolve() },
            close: () => { connected = false },
            getConnectionStatus: () => ({ state: connected ? ('connected' as const) : ('idle' as const) }),
          }
        },
      },
      httpFetch: () => Promise.resolve(new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake-token', expire: 3600 }), { status: 200 })),
    },
  }
}

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function bootDesktopWithCatalog(paths: {
  readonly settingsDir: string
  readonly credentialsPath: string
  readonly sessionsRoot: string
  readonly storagesRoot: string
}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter(['deepseek-official'], new KeylessFixtureAdapter())
  await ctx.plugin(JsonlSessionPersistence, { root: paths.sessionsRoot, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: paths.storagesRoot })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  const catalog = await AssistantCatalog.open(ctx, { lockPath: join(paths.storagesRoot, 'assistants.lock') })
  ctx.provide('assistants', {
    listProfiles: (includeArchived = false) => Promise.resolve(catalog.listProfiles(includeArchived)),
    getProfile: (id: string) => Promise.resolve(catalog.getProfile(id as never)),
    listTeams: (includeArchived = false) => Promise.resolve(catalog.listTeams({ includeArchived })),
    getTeam: (id: string) => Promise.resolve(catalog.getTeam(id as never)),
    listSeats: (teamId: string) => Promise.resolve(catalog.listSeats(teamId as never)),
  })
  await ctx.plugin(CredentialsLocal, { path: paths.credentialsPath })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService, {})
  new DesktopIm(ctx, DesktopIm.Config({ settingsDirectory: paths.settingsDir }), {
    transportDependencies: fakeFeishuTransportDeps(),
  })
  return {
    ctx,
    catalog,
    async dispose() {
      await ctx.fiber.dispose()
      await catalog.close()
    },
  }
}

describe('DesktopIm end-to-end cloud publishing vertical slice (real AssistantCatalog + Linux im-runtime Admin TLS 1.3)', () => {
  it('enrolls with pinned Linux im-runtime, preflights & validates real authored employee and supported document team, rejects Cua/custom roster/symlinks, stages/activates/rolls back, and enforces local Feishu listener transfer before group binding', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-e2e-cloud-publish-')))
    const desktopPaths = {
      settingsDir: join(root, 'desktop-settings'),
      credentialsPath: join(root, 'desktop-credentials.yaml'),
      sessionsRoot: join(root, 'desktop-sessions'),
      storagesRoot: join(root, 'desktop-storages'),
    }
    const linuxStateDir = join(root, 'linux-state')
    const linuxSessionsDir = join(root, 'linux-sessions')
    const linuxCwd = join(root, 'linux-cwd')
    const workspaceDir = join(root, 'authored-workspace')
    const outsideDir = join(root, 'outside')
    await Promise.all([
      mkdir(desktopPaths.storagesRoot, { recursive: true }),
      mkdir(linuxStateDir, { recursive: true, mode: 0o700 }),
      mkdir(linuxSessionsDir, { recursive: true }),
      mkdir(linuxCwd, { recursive: true }),
      mkdir(workspaceDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ])
    await chmod(linuxStateDir, 0o700)
    await chmod(linuxCwd, 0o700)
    await chmod(workspaceDir, 0o700)
    await writeFile(join(workspaceDir, 'guidelines.md'), '# Project Guidelines\nAlways verify facts.\n')
    await writeFile(join(workspaceDir, 'metrics.md'), 'Q4 target metrics.\n')
    await writeFile(join(outsideDir, 'secret.txt'), 'never leak\n')
    await symlink(join(outsideDir, 'secret.txt'), join(workspaceDir, 'escape-link.md'))

    const cert = await generateCert(root)

    // Boot real Linux im-runtime Cordis plugin with separate Admin TLS 1.3 listener.
    const linuxCtx = new Context()
    await mountAgentLoopTestDependencies(linuxCtx)
    linuxCtx.llm.registerAdapter(['deepseek-official'], new KeylessFixtureAdapter())
    await linuxCtx.plugin(JsonlSessionPersistence, { root: linuxSessionsDir, compression: 'none' })
    await linuxCtx.plugin(AgentLoop, { agents: [] })
    await linuxCtx.plugin(Storage)
    await linuxCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-org-1',
      operatorIds: ['op-org-1'],
      stateDirectory: linuxStateDir,
      cwd: linuxCwd,
      socketPath: join(root, 'linux-tenant.sock'),
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        bootstrapSecret: 'org-pilot-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-ngo-1'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-org1'],
      },
    })

    const adminAddr = linuxCtx.get('imAdminTlsAddress')
    expect(adminAddr).toBeDefined()
    const endpointUrl = `https://${adminAddr!.host}:${adminAddr!.port}`

    let desktop = await bootDesktopWithCatalog(desktopPaths)
    cleanups.push(async () => {
      await desktop.dispose()
      await linuxCtx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    // Author REAL local entities in AssistantCatalog:
    // 1. Employee with local-only Cua tool & terminal enabled
    const employee = await desktop.catalog.createProfile({
      name: '现场汇报专员',
      responsibility: '根据项目规范撰写周期汇报',
      instructions: '先阅读 guidelines.md，再核对 metrics.md 输出汇报。',
      defaultModel: ROUTE,
      capabilities: {
        allowedTools: ['read', 'write', 'edit', 'ask_user_question', 'mcp__cua-driver__click'],
        allowTerminal: true,
      },
    })

    // 2. Supported 'document' standing team with exact required seats
    const docLead = await desktop.catalog.createProfile({
      name: '文书组长',
      responsibility: '统筹文书起草与复核',
      defaultModel: ROUTE,
    })
    const docTeam = await desktop.catalog.createTeam({
      name: '公益项目文书组',
      description: '负责项目周期文书与指标复核',
      coordinatorProfileId: docLead.id,
      sharedWorkspaceId: 'ws-ngo-doc',
      templateOrigin: 'document',
    })
    await desktop.catalog.createSeat({
      teamId: docTeam.id, profileId: docLead.id, role: 'coordinator', name: 'lead', duty: '统筹文书质量',
    })
    for (const seatName of STANDING_TEAM_DEFINITIONS.document.seats) {
      const seatProfile = await desktop.catalog.createProfile({
        name: seatName, responsibility: `文书组 ${seatName}`, defaultModel: ROUTE,
      })
      await desktop.catalog.createSeat({
        teamId: docTeam.id, profileId: seatProfile.id, role: 'teammate', name: seatName, duty: `承担 ${seatName} 职责`,
      })
    }

    // 3. Unsupported custom 'blank' team
    const customTeam = await desktop.catalog.createTeam({
      name: '自定义自由小组',
      description: '不受 Linux 常驻服务支持的自定义编制',
      coordinatorProfileId: docLead.id,
      templateOrigin: 'blank',
    })
    await desktop.catalog.createSeat({
      teamId: customTeam.id, profileId: docLead.id, role: 'coordinator', name: 'lead', duty: '自定义统筹',
    })

    const invoke = <T>(method: string, args: Record<string, unknown> = {}) =>
      desktop.ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as Promise<T>

    // Verify real publish candidate discovery.
    const candidates = await invoke<PublishCandidate[]>('listPublishCandidates')
    expect(candidates.some(c => c.kind === 'employee' && c.id === employee.id && c.seats[0]?.hasLocalOnlyCapabilities)).toBe(true)
    expect(candidates.some(c => c.kind === 'standing_team' && c.id === docTeam.id && c.rosterSupported)).toBe(true)
    expect(candidates.some(c => c.kind === 'standing_team' && c.id === customTeam.id && !c.rosterSupported)).toBe(true)

    // Configure pinned Linux endpoint, probe capabilities, and enroll admin credential.
    await invoke<ResidentAdminStatus>('configureResidentAdmin', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 },
    })
    const probed = await invoke<{ protocolVersion: number; status: ResidentAdminStatus }>('probeResidentAdmin')
    expect(probed.protocolVersion).toBe(1)
    expect(probed.status.capabilities?.tenantId).toBe('tenant-org-1')

    const enrolledStatus = await invoke<ResidentAdminStatus>('enrollResidentAdmin', {
      input: { bootstrapSecret: 'org-pilot-bootstrap-secret-123456', label: 'Pilot Mac' },
    })
    expect(enrolledStatus.enrolled).toBe(true)
    expect(enrolledStatus.tokenId).toBeTruthy()
    expect(JSON.stringify(enrolledStatus)).not.toContain('dsh-adm.')

    // Verify secret isolation: admin bearer credential is ONLY in credentials.yaml, never resident-admin.json!
    expect(await readFile(desktopPaths.credentialsPath, 'utf8')).toContain('OCTOPUS_IM_RESIDENT_ADMIN_TOKEN')
    const persistedAdminJson = await readFile(join(desktopPaths.settingsDir, 'resident-admin.json'), 'utf8')
    expect(persistedAdminJson).not.toContain('dsh-adm.')
    expect(persistedAdminJson).not.toContain('org-pilot-bootstrap-secret')

    // Close and reopen Desktop -> enrollment persists cleanly without re-entering bootstrap secret!
    await desktop.dispose()
    desktop = await bootDesktopWithCatalog(desktopPaths)
    const reopenedStatus = await invoke<ResidentAdminStatus>('getResidentAdminStatus')
    expect(reopenedStatus.enrolled).toBe(true)
    expect(reopenedStatus.tenantId).toBe('tenant-org-1')

    // Preflight employee with Cua + terminal + symlink -> rejected on Desktop AND rejected independently on Linux!
    const preflightBad = await invoke<CloudPreflightResult>('preflightCloudRelease', {
      input: {
        sourceKind: 'employee',
        sourceId: employee.id,
        workspaceDir,
        selectedRelativePaths: ['guidelines.md', 'escape-link.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-ngo-1',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-org1',
      },
    })
    expect(preflightBad.validation.ok).toBe(false)
    expect(preflightBad.validation.issues.some(i => i.code === 'LOCAL_DESKTOP_CONTROL')).toBe(true)
    expect(preflightBad.validation.issues.some(i => i.code === 'LOCAL_TERMINAL_DISALLOWED')).toBe(true)
    expect(preflightBad.validation.issues.some(i => i.code === 'FILE_SYMLINK_REJECTED')).toBe(true)

    const linuxBad = await invoke<{ linuxValidation: { ok: boolean; issues: { code: string }[] } }>('validateCloudReleaseOnServer', {
      input: {
        sourceKind: 'employee',
        sourceId: employee.id,
        workspaceDir,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-ngo-1',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-org1',
      },
    })
    expect(linuxBad.linuxValidation.ok).toBe(false)
    expect(linuxBad.linuxValidation.issues.some(i => i.code === 'LOCAL_DESKTOP_CONTROL')).toBe(true)

    // Remediate employee (strip local-only Cua + terminal, drop symlink) -> Desktop preflight & Linux validation PASS!
    const remediatedInput = {
      sourceKind: 'employee' as const,
      sourceId: employee.id,
      workspaceDir,
      selectedRelativePaths: ['guidelines.md', 'metrics.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-ngo-1',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-org1',
      stripLocalOnlyCapabilities: true,
    }
    const preflightOk = await invoke<CloudPreflightResult>('preflightCloudRelease', { input: remediatedInput })
    expect(preflightOk.validation.ok).toBe(true)
    expect(preflightOk.remediatedItems.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(preflightOk.manifest)).not.toContain(workspaceDir)

    const linuxOk = await invoke<{ linuxValidation: { ok: boolean; manifestDigest: string } }>('validateCloudReleaseOnServer', {
      input: remediatedInput,
    })
    expect(linuxOk.linuxValidation.ok).toBe(true)
    expect(linuxOk.linuxValidation.manifestDigest).toBe(preflightOk.validation.manifestDigest)

    // Stage -> CAS Activate employee revision rev-1!
    const stagedEmp = await invoke<CloudStageResult>('stageCloudRelease', {
      input: { ...remediatedInput, uploadRequestId: 'desktop-stage-emp-1' },
    })
    expect(stagedEmp.revision.revisionId).toBe('rev-1')
    expect(stagedEmp.revision.ingressEnabled).toBe(false)

    const activatedEmp = await invoke<CloudActivateResult>('activateCloudRelease', {
      input: {
        activationRequestId: 'desktop-act-emp-1',
        revisionId: 'rev-1',
        expectedActiveRevisionId: 'rev-0',
        enableIngress: false,
      },
    })
    expect(activatedEmp.active.activeRevisionId).toBe('rev-1')
    expect(activatedEmp.active.generation).toBe(1)

    // Unsupported custom team is rejected on BOTH Desktop preflight and Linux validation.
    const customCheck = await invoke<{ desktopPreflight: { ok: boolean; issues: { code: string }[] }; linuxValidation: { ok: boolean; issues: { code: string }[] } }>('validateCloudReleaseOnServer', {
      input: {
        sourceKind: 'standing_team',
        sourceId: customTeam.id,
        workspaceDir,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-ngo-1',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-org1',
      },
    })
    expect(customCheck.desktopPreflight.ok).toBe(false)
    expect(customCheck.desktopPreflight.issues.some(i => i.code === 'UNSUPPORTED_ROSTER')).toBe(true)
    expect(customCheck.linuxValidation.ok).toBe(false)
    expect(customCheck.linuxValidation.issues.some(i => i.code === 'UNSUPPORTED_ROSTER')).toBe(true)

    // Supported 'document' standing team passes Desktop preflight & Linux validation, stages as rev-2, activates, and rolls back!
    const docInput = {
      sourceKind: 'standing_team' as const,
      sourceId: docTeam.id,
      workspaceDir,
      selectedRelativePaths: ['guidelines.md', 'metrics.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-ngo-1',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-org1',
      desiredAudience: {
        dmMode: 'verified_grant_only' as const,
        groupReadable: true,
        groupDeliveryPolicy: 'group_notice_and_dm' as const,
      },
    }
    const stagedTeam = await invoke<CloudStageResult>('stageCloudRelease', {
      input: { ...docInput, uploadRequestId: 'desktop-stage-team-2' },
    })
    expect(stagedTeam.revision.revisionId).toBe('rev-2')
    const activatedTeam = await invoke<CloudActivateResult>('activateCloudRelease', {
      input: {
        activationRequestId: 'desktop-act-team-2',
        revisionId: 'rev-2',
        expectedActiveRevisionId: 'rev-1',
        enableIngress: false,
      },
    })
    expect(activatedTeam.active.activeRevisionId).toBe('rev-2')

    const rolledBack = await invoke<CloudActivateResult>('rollbackCloudRelease', {
      input: {
        rollbackRequestId: 'desktop-rb-1',
        targetRevisionId: 'rev-1',
        expectedActiveRevisionId: 'rev-2',
      },
    })
    expect(rolledBack.active.activeRevisionId).toBe('rev-1')

    // Local Feishu listener ownership guard: enable local Feishu on OWNER.appId, verify cloud binding is blocked,
    // transfer ownership cleanly, then run guided Feishu group binding end-to-end!
    await invoke('save', {
      channel: 'feishu',
      config: {
        appId: OWNER.appId,
        tenantId: OWNER.tenantId,
        chatId: 'oc_local_dm',
        senderId: OWNER.value,
        cwd: workspaceDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      },
      secret: 'local-app-secret-for-transfer-test',
    })
    await invoke('setEnabled', { channel: 'feishu', enabled: true })

    await expect(invoke('beginResidentGroupBinding', {
      input: {
        appId: OWNER.appId,
        projectCode: 'proj-ngo-1',
        targetRevisionId: 'rev-1',
        authorizedSender: OWNER,
      },
    })).rejects.toThrow(/owned by the local desktop listener/i)

    const afterTransfer = await invoke<ResidentAdminStatus>('transferLocalFeishuOwnership', { appId: OWNER.appId })
    expect(afterTransfer.localFeishuEnabled).toBe(false)
    expect(afterTransfer.transferredApps[OWNER.appId]?.localStoppedConfirmedAt).toBeTruthy()

    // Now guided Feishu group binding succeeds!
    const startedBind = await invoke<CloudGroupBindingBeginResult>('beginResidentGroupBinding', {
      input: {
        appId: OWNER.appId,
        projectCode: 'proj-ngo-1',
        targetRevisionId: 'rev-1',
        authorizedSender: OWNER,
      },
    })
    expect(startedBind.code).toMatch(/^OCTOPUS-GRP-/)

    // Simulate Linux cloud ingress capturing the authenticated Feishu group @bot + code event.
    const linuxDeploymentStore = linuxCtx.get('imCloudDeployment')
    expect(linuxDeploymentStore).toBeDefined()
    const captured = await linuxDeploymentStore!.consumeGroupBindingChallenge({
      appId: OWNER.appId,
      tenantId: OWNER.tenantId,
      chatId: 'oc_cloud_group_99',
      chatType: 'group',
      sender: OWNER,
      botMentioned: true,
      text: `@_bot ${startedBind.code}`,
      eventId: 'evt-cloud-bind-1',
    })
    expect(captured.matched).toBe(true)

    const polled = await invoke<{ status: string; capturedChatId: string | null }>('getResidentGroupBindingStatus', {
      challengeId: startedBind.challenge.challengeId,
    })
    expect(polled.status).toBe('captured')
    expect(polled.capturedChatId).toBe('oc_cloud_group_99')

    const confirmed = await invoke<CloudGroupBindingConfirmResult>('confirmResidentGroupBinding', {
      input: {
        challengeId: startedBind.challenge.challengeId,
        appId: OWNER.appId,
        botOpenId: 'ou_cloud_bot_1',
        recipientPolicy: 'group_notice_and_dm',
        groupReadable: false,
        approvers: [{ ...OWNER, label: 'Pilot Owner' }],
      },
    })
    expect(confirmed.route.chatId).toBe('oc_cloud_group_99')
    expect(confirmed.route.enabled).toBe(true)

    const finalInspect = await invoke<CloudInspectResult>('inspectResidentService')
    expect(finalInspect.active.activeRevisionId).toBe('rev-1')
    expect(finalInspect.routes).toHaveLength(1)
    expect(finalInspect.routes[0]?.chatId).toBe('oc_cloud_group_99')
  }, 25_000)
})
