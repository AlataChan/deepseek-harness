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
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { EventDispatcher } from '@larksuiteoapi/node-sdk'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { AssistantCatalog } from '@deepseek-ai/dsh-experimental-assistant-registry'
import * as runtimePlugin from '@deepseek-ai/dsh-experimental-im-feishu/runtime'
import * as ingressPlugin from '@deepseek-ai/dsh-experimental-im-feishu/ingress'
import {
  encodeOperatorBindingKey,
  RemoteResidentAdminClient,
  STANDING_TEAM_DEFINITIONS,
  TenantIpcClient,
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
  CloudReleaseOwnershipResult,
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
      fetchFn: () => Promise.resolve(new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake-token', expire: 3600 }), { status: 200 })),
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
    const linuxIngressDir = join(root, 'linux-ingress')
    const linuxSessionsDir = join(root, 'linux-sessions')
    const linuxCwd = join(root, 'linux-cwd')
    const workspaceDir = join(root, 'authored-workspace')
    const outsideDir = join(root, 'outside')
    const linuxTenantSocket = join(root, 'linux-tenant.sock')
    const linuxRouteSocket = join(root, 'linux-route.sock')
    const CLOUD_BOT_OPEN_ID = 'ou_cloud_bot_1'
    const CLOUD_GROUP_CHAT_ID = 'oc_cloud_group_99'
    const OWNER_DM_CHAT_ID = 'oc_cloud_dm_owner'
    await Promise.all([
      mkdir(desktopPaths.storagesRoot, { recursive: true }),
      mkdir(linuxStateDir, { recursive: true, mode: 0o700 }),
      mkdir(linuxIngressDir, { recursive: true, mode: 0o700 }),
      mkdir(linuxSessionsDir, { recursive: true }),
      mkdir(linuxCwd, { recursive: true }),
      mkdir(workspaceDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ])
    await chmod(linuxStateDir, 0o700)
    await chmod(linuxIngressDir, 0o700)
    await chmod(linuxCwd, 0o700)
    await chmod(workspaceDir, 0o700)
    await writeFile(join(workspaceDir, 'guidelines.md'), '# Project Guidelines\nAlways verify facts.\n')
    await writeFile(join(workspaceDir, 'metrics.md'), 'Q4 target metrics.\n')
    await writeFile(join(outsideDir, 'secret.txt'), 'never leak\n')
    await symlink(join(outsideDir, 'secret.txt'), join(workspaceDir, 'escape-link.md'))

    const cert = await generateCert(root)

    // Synthetic Feishu transport + HTTP API for Linux im-ingress (zero live platform calls).
    const cloudSentMessages: Array<{
      readonly chatId: string
      readonly text: string
      readonly uuid?: string | undefined
      readonly messageId: string
    }> = []
    const cloudSentCards: Array<{ readonly chatId: string; readonly card: Record<string, unknown>; readonly messageId: string }> = []
    let cloudMembershipFetches = 0
    const cloudDispatcher = new EventDispatcher({})
    const cloudFeishuFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'cloud-tok', expire: 3600 }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${CLOUD_GROUP_CHAT_ID}/members/is_in_chat`)) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { is_in_chat: true } }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${CLOUD_GROUP_CHAT_ID}/members`)) {
        cloudMembershipFetches += 1
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: [{ member_id_type: 'open_id', member_id: OWNER.value, tenant_key: OWNER.tenantId }],
            has_more: false,
            member_total: 1,
          },
        }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${CLOUD_GROUP_CHAT_ID}`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { bot_count: '1', external: false, tenant_key: OWNER.tenantId },
        }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${OWNER_DM_CHAT_ID}/members`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: [{ member_id_type: 'open_id', member_id: OWNER.value, tenant_key: OWNER.tenantId }],
            has_more: false,
            member_total: 1,
          },
        }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${OWNER_DM_CHAT_ID}`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { chat_mode: 'p2p', chat_type: 'private', tenant_key: OWNER.tenantId },
        }), { status: 200 }))
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        const body = typeof init?.body === 'string'
          ? JSON.parse(init.body) as { receive_id?: string; msg_type?: string; content?: string; uuid?: string }
          : {}
        if (body.msg_type === 'interactive') {
          const messageId = `om_cloud_card_${cloudSentCards.length + 1}`
          const parsedCard = typeof body.content === 'string' ? JSON.parse(body.content) as Record<string, unknown> : {}
          cloudSentCards.push({ chatId: body.receive_id ?? '', card: parsedCard, messageId })
          return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: messageId } }), { status: 200 }))
        }
        const messageId = `om_cloud_${cloudSentMessages.length + 1}`
        const parsedContent = typeof body.content === 'string' ? JSON.parse(body.content) as { text?: string } : {}
        cloudSentMessages.push({ chatId: body.receive_id ?? '', text: parsedContent.text ?? '', uuid: body.uuid, messageId })
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: messageId } }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }), { status: 200 }))
    }

    // Boot real Linux im-ingress Cordis plugin (owns IngressRouteIpcServer + IngressDeploymentRouteStore + FeishuTransport).
    const linuxIngressCtx = new Context()
    await linuxIngressCtx.plugin(Storage)
    linuxIngressCtx.provide('appExit', () => { throw new Error('Unexpected cloud ingress exit') })
    linuxIngressCtx.provide('appReady', { onReady: () => () => undefined })
    let cloudWsCloses = 0
    let cloudWsState: 'connected' | 'idle' = 'idle'
    await ingressPlugin.apply(linuxIngressCtx, {
      stateDirectory: linuxIngressDir,
      dispatchIntervalMs: 50,
      channel: {
        kind: 'feishu',
        appId: OWNER.appId,
        appSecret: 'cloud-fixture-secret',
        botOpenId: CLOUD_BOT_OPEN_ID,
      },
      tenants: {
        'tenant-org-1': {
          socketPath: linuxTenantSocket,
          routeIpcSocketPath: linuxRouteSocket,
          defaultOperatorId: 'op-org-1',
        },
      },
      operatorBindings: [{
        provider: 'feishu',
        appId: OWNER.appId,
        tenantId: OWNER.tenantId,
        chatId: OWNER_DM_CHAT_ID,
        senderId: OWNER.value,
        senderFamily: 'open_id',
        bindingKey: encodeOperatorBindingKey('feishu', OWNER.appId, OWNER.tenantId, OWNER_DM_CHAT_ID, OWNER.value),
        operatorId: 'op-org-1',
        targetTenantId: 'tenant-org-1',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'cloud-e2e-ingress',
        targetTenantId,
        workspaceId: linuxCwd,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => ({
            start: () => {
              cloudWsState = 'connected'
              return Promise.resolve()
            },
            close: () => {
              cloudWsCloses++
              cloudWsState = 'idle'
            },
            getConnectionStatus: () => ({ state: cloudWsState }),
          }),
          createEventDispatcher: () => cloudDispatcher,
        },
        fetchFn: cloudFeishuFetch,
      },
    })

    const cloudObservedPrompts: string[] = []
    class CloudRuntimeAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const text = options.messages.flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : []))).join('\n')
        cloudObservedPrompts.push(text)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'CLOUD_E2E_GROUP_RESULT' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'CLOUD_E2E_GROUP_RESULT' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    // Boot real Linux im-runtime Cordis plugin with separate Admin TLS 1.3 listener and ingress route IPC coordinator.
    const linuxCtx = new Context()
    await mountAgentLoopTestDependencies(linuxCtx)
    linuxCtx.llm.registerAdapter(['deepseek-official'], new CloudRuntimeAdapter())
    await linuxCtx.plugin(JsonlSessionPersistence, { root: linuxSessionsDir, compression: 'none' })
    await linuxCtx.plugin(AgentLoop, { agents: [] })
    await linuxCtx.plugin(Storage)
    await linuxCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-org-1',
      operatorIds: ['op-org-1'],
      stateDirectory: linuxStateDir,
      cwd: linuxCwd,
      socketPath: linuxTenantSocket,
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
        ingressRouteSocketPath: linuxRouteSocket,
      },
    })

    const adminAddr = linuxCtx.get('imAdminTlsAddress')
    expect(adminAddr).toBeDefined()
    const endpointUrl = `https://${adminAddr!.host}:${adminAddr!.port}`

    let desktop = await bootDesktopWithCatalog(desktopPaths)
    cleanups.push(async () => {
      await desktop.dispose()
      await linuxIngressCtx.fiber.dispose()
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
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-ngo-1',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-org1',
      stripLocalOnlyCapabilities: true,
      desiredAudience: {
        dmMode: 'verified_grant_only' as const,
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group' as const,
        approvers: [{ ...OWNER, label: 'Pilot Owner' }],
        readers: [{ ...OWNER, label: 'Pilot Owner' }],
      },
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

    // Feed a RAW Feishu wire `im.message.receive_v1` event through real EventDispatcher -> FeishuTransport
    // -> normalizeFeishuMessage -> IngressService -> TenantIpcClient -> TenantIpcServer -> CloudDeploymentStore!
    // (Never calls linuxDeploymentStore.consumeGroupBindingChallenge directly!)
    await expect(cloudDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-cloud-bind-1',
        event_type: 'im.message.receive_v1',
        create_time: String(Date.now()),
        app_id: OWNER.appId,
        tenant_key: OWNER.tenantId,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: OWNER.value },
        },
        message: {
          message_id: 'om_cloud_bind_1',
          chat_id: CLOUD_GROUP_CHAT_ID,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ${startedBind.code}` }),
          mentions: [{ key: '@_user_1', id: { open_id: CLOUD_BOT_OPEN_ID }, name: 'CloudBot' }],
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })

    const polled = await invoke<{ status: string; capturedChatId: string | null }>('getResidentGroupBindingStatus', {
      challengeId: startedBind.challenge.challengeId,
    })
    expect(polled.status).toBe('captured')
    expect(polled.capturedChatId).toBe(CLOUD_GROUP_CHAT_ID)

    const confirmed = await invoke<CloudGroupBindingConfirmResult>('confirmResidentGroupBinding', {
      input: {
        challengeId: startedBind.challenge.challengeId,
        appId: OWNER.appId,
        botOpenId: CLOUD_BOT_OPEN_ID,
        recipientPolicy: 'approved_snapshot_to_group',
        groupReadable: true,
        approvers: [{ ...OWNER, label: 'Pilot Owner' }],
      },
    })
    expect(confirmed.route.chatId).toBe(CLOUD_GROUP_CHAT_ID)
    expect(confirmed.route.enabled).toBe(true)

    // Listener ownership fail-closed guard: local Desktop MUST NOT re-enable the transferred App ID while cloud owns it!
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toThrow(/transferred to cloud|cloud/i)

    // Exercise live membership refresh + real raw Feishu group delivery through shipped im-ingress -> im-runtime!
    await linuxIngressCtx.imIngress.syncGroupAudience()
    expect(cloudMembershipFetches).toBeGreaterThanOrEqual(1)
    await expect(cloudDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-cloud-group-task-1',
        event_type: 'im.message.receive_v1',
        create_time: String(Date.now()),
        app_id: OWNER.appId,
        tenant_key: OWNER.tenantId,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: OWNER.value },
        },
        message: {
          message_id: 'om_cloud_task_1',
          chat_id: CLOUD_GROUP_CHAT_ID,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 生成本周项目汇报' }),
          mentions: [{ key: '@_user_1', id: { open_id: CLOUD_BOT_OPEN_ID }, name: 'CloudBot' }],
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })

    for (let i = 0; i < 80; i++) {
      await linuxIngressCtx.imIngress.dispatchPending()
      if (cloudSentMessages.length > 0) break
      await delay(25)
    }
    expect(cloudObservedPrompts.length).toBeGreaterThanOrEqual(1)
    expect(cloudObservedPrompts[0]).toContain('先阅读 guidelines.md，再核对 metrics.md 输出汇报。')
    expect(cloudObservedPrompts[0]).toContain('Always verify facts.')
    // Raw model output goes ONLY to the verified requester DM; ZERO messages reach the group before explicit manager approval!
    expect(cloudSentMessages.some(m => m.chatId === OWNER_DM_CHAT_ID && m.text.includes('CLOUD_E2E_GROUP_RESULT'))).toBe(true)
    expect(cloudSentMessages.filter(m => m.chatId === CLOUD_GROUP_CHAT_ID)).toHaveLength(0)

    // Explicit version/digest-specific manager approval releases ONLY the authorized immutable bytes to the group!
    const cloudTaskId = linuxCtx.get('imCloudDeployment')?.listPinnedDeliveries().find(p => p.taskId !== undefined)?.taskId
    expect(cloudTaskId).toBeDefined()
    await expect(cloudDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-cloud-pub-req-1',
        event_type: 'im.message.receive_v1',
        create_time: String(Date.now()),
        app_id: OWNER.appId,
        tenant_key: OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: OWNER.value } },
        message: {
          message_id: 'om_cloud_pub_req_1',
          chat_id: OWNER_DM_CHAT_ID,
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: `im-op:publish ${cloudTaskId} ${CLOUD_GROUP_CHAT_ID}` }),
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    for (let i = 0; i < 40; i++) {
      await linuxIngressCtx.imIngress.dispatchPending()
      await linuxIngressCtx.imIngress.pollPublications()
      if (cloudSentCards.length > 0) break
      await delay(25)
    }
    expect(cloudSentCards).toHaveLength(1)
    expect(cloudSentCards[0]!.chatId).toBe(OWNER_DM_CHAT_ID)
    expect(cloudSentMessages.filter(m => m.chatId === CLOUD_GROUP_CHAT_ID)).toHaveLength(0)

    const cardBody = cloudSentCards[0]!.card.body as { elements: Array<Record<string, unknown>> }
    const approveBtn = cardBody.elements.find(el => el.tag === 'button' && ((el.behaviors as Array<{ value: Record<string, unknown> }>)[0]?.value?.decision === 'approve'))
    const approveValue = ((approveBtn?.behaviors as Array<{ value: Record<string, unknown> }>)[0]?.value) ?? {}
    await cloudDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-cloud-pub-approve-1',
        event_type: 'card.action.trigger',
        app_id: OWNER.appId,
        tenant_key: OWNER.tenantId,
        token: 'tok_verified',
      },
      event: {
        operator: { operator_id: { open_id: OWNER.value }, tenant_key: OWNER.tenantId },
        context: { open_message_id: cloudSentCards[0]!.messageId, open_chat_id: OWNER_DM_CHAT_ID },
        action: { tag: 'button', value: approveValue },
      },
    })
    await linuxIngressCtx.imIngress.pollPublications()
    const publishedGroupMessages = cloudSentMessages.filter(m => m.chatId === CLOUD_GROUP_CHAT_ID)
    expect(publishedGroupMessages).toHaveLength(1)
    expect(publishedGroupMessages[0]!.text).toBe('CLOUD_E2E_GROUP_RESULT')
    expect(publishedGroupMessages[0]!.uuid).toMatch(/^pub_/)

    const finalInspect = await invoke<CloudInspectResult>('inspectResidentService')
    expect(finalInspect.active.activeRevisionId).toBe('rev-1')
    expect(finalInspect.routes).toHaveLength(1)
    expect(finalInspect.routes[0]?.chatId).toBe(CLOUD_GROUP_CHAT_ID)
    expect(finalInspect.feishuListener).toMatchObject({
      verification: 'verified',
      configuredAppId: OWNER.appId,
      listenerState: 'active',
      ingressEnabled: true,
    })

    // Republish rev-2 WITHOUT passing enableIngress (matching ResidentPublishPanel) -> preserves group & DM admission!
    const repubAct = await invoke<CloudActivateResult>('activateCloudRelease', {
      input: {
        activationRequestId: 'desktop-repub-preserve-1',
        revisionId: 'rev-2',
        expectedActiveRevisionId: 'rev-1',
      },
    })
    expect(repubAct.revision.ingressEnabled).toBe(true)
    const afterRepubInspect = await invoke<CloudInspectResult>('inspectResidentService')
    expect(afterRepubInspect.feishuListener.ingressEnabled).toBe(true)
    expect(afterRepubInspect.routes[0]?.enabled).toBe(true)
    expect(afterRepubInspect.routes[0]?.revisionId).toBe('rev-2')
    expect(afterRepubInspect.routes[0]?.generation).toBe(repubAct.active.generation)

    // Usable cloud shutdown & server-confirmed Feishu App-ID release back to Desktop!
    const released = await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: OWNER.appId,
      releaseRequestId: 'desktop-release-group-1',
    })
    expect(released.released).toBe(true)
    expect(released.listenerStopped).toBe(true)
    expect(released.status.transferredApps[OWNER.appId]).toBeUndefined()
    expect(cloudWsCloses).toBeGreaterThanOrEqual(1)
    expect(cloudWsState).toBe('idle')

    const afterReleaseInspect = await invoke<CloudInspectResult>('inspectResidentService')
    expect(afterReleaseInspect.feishuListener).toMatchObject({
      verification: 'verified',
      configuredAppId: OWNER.appId,
      listenerState: 'stopped',
      ingressEnabled: false,
    })
    expect(afterReleaseInspect.routes[0]?.enabled).toBe(false)
    expect(afterReleaseInspect.routes[0]?.disabledAt).not.toBeNull()

    // Now local Desktop Feishu listener re-enables cleanly without split-brain!
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).resolves.toMatchObject({
      channel: 'feishu',
      enabled: true,
    })
  }, 30_000)

  it('enforces fail-closed Desktop transfer hold for DM-only cloud ownership (zero group routes/challenges), stays blocked when cloud is unreachable, releases only on server-confirmed listener stop, and recovers across Desktop restart', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-dm-only-')))
    const desktopPaths = {
      settingsDir: join(root, 'desktop-im'),
      credentialsPath: join(root, 'desktop-credentials.yaml'),
      sessionsRoot: join(root, 'desktop-sessions'),
      storagesRoot: join(root, 'desktop-storages'),
    }
    const linuxStateDir = join(root, 'linux-state')
    const linuxIngressDir = join(root, 'linux-ingress')
    const linuxSessionsDir = join(root, 'linux-sessions')
    const linuxCwd = join(root, 'linux-cwd')
    const linuxTenantSocket = join(root, 'tenant.sock')
    const linuxRouteSocket = join(root, 'route.sock')
    const workspaceDir = join(root, 'project-ws')
    await Promise.all([
      mkdir(desktopPaths.settingsDir, { recursive: true, mode: 0o700 }),
      mkdir(desktopPaths.sessionsRoot, { recursive: true }),
      mkdir(desktopPaths.storagesRoot, { recursive: true }),
      mkdir(linuxStateDir, { recursive: true, mode: 0o700 }),
      mkdir(linuxIngressDir, { recursive: true, mode: 0o700 }),
      mkdir(linuxSessionsDir, { recursive: true }),
      mkdir(linuxCwd, { recursive: true, mode: 0o700 }),
      mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(linuxStateDir, 0o700)
    await chmod(linuxIngressDir, 0o700)
    await chmod(linuxCwd, 0o700)
    await writeFile(join(workspaceDir, 'guidelines.md'), '# DM-only guidelines\n')

    const cert = await generateCert(root)
    const DM_OWNER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_dm_only_app', tenantId: 'org_dm_only', family: 'open_id', value: 'ou_dm_owner',
    }
    const DM_CHAT_ID = 'oc_dm_only_p2p'

    let cloudWsState: 'connected' | 'idle' = 'idle'
    let cloudWsStarts = 0
    let cloudWsCloses = 0
    const cloudDispatcher = new EventDispatcher({})

    const linuxIngressCtx = new Context()
    await linuxIngressCtx.plugin(Storage)
    linuxIngressCtx.provide('appExit', () => { throw new Error('Unexpected DM-only ingress exit') })
    linuxIngressCtx.provide('appReady', { onReady: () => () => undefined })
    await ingressPlugin.apply(linuxIngressCtx, {
      stateDirectory: linuxIngressDir,
      dispatchIntervalMs: 60_000,
      channel: {
        kind: 'feishu',
        appId: DM_OWNER.appId,
        appSecret: 'dm-only-secret',
      },
      tenants: {
        'tenant-dm-only': {
          socketPath: linuxTenantSocket,
          routeIpcSocketPath: linuxRouteSocket,
          defaultOperatorId: 'op-dm-only',
        },
      },
      operatorBindings: [{
        bindingKey: encodeOperatorBindingKey('feishu', DM_OWNER.appId, DM_OWNER.tenantId, DM_CHAT_ID, DM_OWNER.value),
        operatorId: 'op-dm-only',
        provider: 'feishu',
        appId: DM_OWNER.appId,
        tenantId: DM_OWNER.tenantId,
        chatId: DM_CHAT_ID,
        senderId: DM_OWNER.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        targetTenantId: 'tenant-dm-only',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'dm-only-ingress',
        targetTenantId,
        workspaceId: linuxCwd,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => ({
            start: () => {
              cloudWsStarts++
              cloudWsState = 'connected'
              return Promise.resolve()
            },
            close: () => {
              cloudWsCloses++
              cloudWsState = 'idle'
            },
            getConnectionStatus: () => ({ state: cloudWsState }),
          }),
          createEventDispatcher: () => cloudDispatcher,
        },
        fetchFn: async () => new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }), { status: 200 }),
      },
    })

    const bootLinuxRuntime = async (port = 0) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: linuxSessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant-dm-only',
        operatorIds: ['op-dm-only'],
        stateDirectory: linuxStateDir,
        cwd: linuxCwd,
        socketPath: linuxTenantSocket,
        resident: true,
        modelSelection: ROUTE,
        adminTls: {
          host: '127.0.0.1',
          port,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          bootstrapSecret: 'dm-only-bootstrap-secret-123456',
          bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          authorizedProjects: ['proj-dm-only'],
          availableModelRoutes: [ROUTE],
          provisionedModelCredentialRefs: ['cred-dm-only'],
          ingressRouteSocketPath: linuxRouteSocket,
        },
      })
      return ctx
    }

    let linuxCtx = await bootLinuxRuntime(0)
    const adminPort = linuxCtx.get('imAdminTlsAddress')!.port
    const endpointUrl = `https://127.0.0.1:${adminPort}`

    let desktop = await bootDesktopWithCatalog(desktopPaths)
    cleanups.push(async () => {
      await desktop.dispose().catch(() => undefined)
      await linuxIngressCtx.fiber.dispose().catch(() => undefined)
      await linuxCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const invoke = <T>(method: string, args: Record<string, unknown> = {}) =>
      desktop.ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as Promise<T>

    const emp = await desktop.catalog.createProfile({
      name: 'DM 专属助理',
      responsibility: '处理私聊问题',
      instructions: '根据 guidelines.md 回答私聊提问。',
      defaultModel: ROUTE,
      capabilities: { allowedTools: ['read'] },
    })

    // Configure & enroll Desktop with Linux resident service, stage rev-1.
    await invoke('configureResidentAdmin', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 },
    })
    await invoke('enrollResidentAdmin', {
      input: { bootstrapSecret: 'dm-only-bootstrap-secret-123456', label: 'DM-Only Desktop' },
    })
    await invoke<CloudStageResult>('stageCloudRelease', {
      input: {
        uploadRequestId: 'dm-only-stage-1',
        sourceKind: 'employee',
        sourceId: emp.id,
        workspaceDir,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-dm-only',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-dm-only',
        desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only' },
      },
    })

    // Enable local Desktop Feishu on DM_OWNER.appId, transfer ownership to cloud, and enable DM-only cloud admission (NO group route!).
    await invoke('save', {
      channel: 'feishu',
      config: {
        appId: DM_OWNER.appId,
        tenantId: DM_OWNER.tenantId,
        chatId: DM_CHAT_ID,
        senderId: DM_OWNER.value,
        cwd: workspaceDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      },
      secret: 'local-dm-only-secret',
    })
    await invoke('setEnabled', { channel: 'feishu', enabled: true })
    const afterTransfer = await invoke<ResidentAdminStatus>('transferLocalFeishuOwnership', { appId: DM_OWNER.appId })
    expect(afterTransfer.localFeishuEnabled).toBe(false)
    expect(afterTransfer.transferredApps[DM_OWNER.appId]?.localStoppedConfirmedAt).toBeTruthy()

    await invoke<CloudActivateResult>('activateCloudRelease', {
      input: {
        activationRequestId: 'dm-only-act-1',
        revisionId: 'rev-1',
        expectedActiveRevisionId: 'rev-0',
        enableIngress: true,
      },
    })

    // Confirm ZERO group routes & ZERO active challenges, yet cloud is listening for DMs!
    const dmOnlyInspect = await invoke<CloudInspectResult>('inspectResidentService')
    expect(dmOnlyInspect.routes).toHaveLength(0)
    expect(dmOnlyInspect.activeChallenges).toHaveLength(0)
    expect(dmOnlyInspect.feishuListener).toMatchObject({
      verification: 'verified',
      configuredAppId: DM_OWNER.appId,
      listenerState: 'active',
      ingressEnabled: true,
    })

    // Local Desktop MUST stay blocked for BOTH setEnabled AND beginPairing despite empty routes/activeChallenges!
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: DM_OWNER.appId, secret: 'local-dm-only-secret' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // Unreachable cloud: release fails AND transfer hold remains intact (never clears on network outage!).
    await linuxCtx.fiber.dispose()
    await expect(invoke('releaseCloudFeishuOwnership', { appId: DM_OWNER.appId })).rejects.toThrow()
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    const statusWhileOffline = await invoke<ResidentAdminStatus>('getResidentAdminStatus')
    expect(statusWhileOffline.transferredApps[DM_OWNER.appId]).toBeDefined()

    // Bring Linux runtime back on the same port -> call real public Desktop releaseCloudFeishuOwnership -> server stops WS!
    linuxCtx = await bootLinuxRuntime(adminPort)
    const releasedDm = await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: DM_OWNER.appId,
      releaseRequestId: 'dm-only-release-1',
    })
    expect(releasedDm.released).toBe(true)
    expect(releasedDm.listenerStopped).toBe(true)
    expect(releasedDm.status.transferredApps[DM_OWNER.appId]).toBeUndefined()
    expect(cloudWsCloses).toBeGreaterThanOrEqual(1)
    expect(cloudWsState).toBe('idle')

    // Local Desktop now re-enables cleanly!
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).resolves.toMatchObject({
      channel: 'feishu',
      enabled: true,
    })

    // Crash/restart recovery test: transfer back to cloud, re-enable DM ingress, release directly on server
    // (simulating Desktop crashing before clearing resident-admin.json), restart Desktop -> assertLocalListenerAllowed
    // verifies durable server release and clears the stale local hold cleanly!
    await invoke('transferLocalFeishuOwnership', { appId: DM_OWNER.appId })
    const startsBeforeResume = cloudWsStarts
    await invoke<CloudStageResult>('stageCloudRelease', {
      input: {
        uploadRequestId: 'dm-only-stage-2',
        sourceKind: 'employee',
        sourceId: emp.id,
        workspaceDir,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-dm-only',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-dm-only',
        desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only' },
      },
    })
    await invoke<CloudActivateResult>('activateCloudRelease', {
      input: {
        activationRequestId: 'dm-only-act-2',
        revisionId: 'rev-2',
        expectedActiveRevisionId: 'rev-1',
        enableIngress: true,
      },
    })
    expect(cloudWsStarts).toBe(startsBeforeResume + 1)
    expect(cloudWsState).toBe('connected')

    // Release on server out-of-band (leaving Desktop's resident-admin.json with transferredApps still populated).
    const secondaryBootstrap = 'dm-only-recovery-bootstrap-123456'
    await linuxCtx.get('imCloudDeployment')!.reissueBootstrapSecret(
      secondaryBootstrap,
      new Date(Date.now() + 60_000).toISOString(),
      ['proj-dm-only'],
    )
    const directClient = new RemoteResidentAdminClient({
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const directEnrolled = await directClient.enroll({ bootstrapSecret: secondaryBootstrap })
    await directClient.releaseFeishuApp(directEnrolled.adminToken, {
      releaseRequestId: 'dm-only-crash-release-2',
      appId: DM_OWNER.appId,
      expectedActiveRevisionId: 'rev-2',
    })
    expect(cloudWsState).toBe('idle')

    // Restart Desktop -> local stays off until explicitly enabled, then recovers cleanly via live server confirmation!
    await desktop.dispose()
    desktop = await bootDesktopWithCatalog(desktopPaths)
    const statusAfterRestart = await invoke<ResidentAdminStatus>('getResidentAdminStatus')
    expect(statusAfterRestart.localFeishuEnabled).toBe(false)
    expect(statusAfterRestart.transferredApps[DM_OWNER.appId]).toBeDefined()
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).resolves.toMatchObject({
      channel: 'feishu',
      enabled: true,
    })
    const statusAfterRecover = await invoke<ResidentAdminStatus>('getResidentAdminStatus')
    expect(statusAfterRecover.transferredApps[DM_OWNER.appId]).toBeUndefined()
  }, 35_000)
})
