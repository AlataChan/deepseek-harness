/**
 * End-to-end Milestone A -> B vertical slice through DesktopIm Host Remotes,
 * real persisted AssistantCatalog entities, and the real Linux im-runtime
 * Admin TLS 1.3 server (zero live IM or model network calls).
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { connect as connectTcp, createServer as createTcpServer, type Socket } from 'node:net'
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
import { defineTool } from '@deepseek-ai/dsh-tools'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { AssistantCatalog } from '@deepseek-ai/dsh-experimental-assistant-registry'
import * as runtimePlugin from '@deepseek-ai/dsh-experimental-im-feishu/runtime'
import * as ingressPlugin from '@deepseek-ai/dsh-experimental-im-feishu/ingress'
import {
  encodeOperatorBindingKey,
  initAdminRegister,
  RemoteResidentAdminClient,
  ResidentAdminClientError,
  STANDING_TEAM_DEFINITIONS,
  TenantIpcClient,
  type VerifiedPerson,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import type { DesktopImTransportDependencies } from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DesktopIm, { type ImSnapshot } from '../src/index.ts'
import type {
  CloudActivateResult,
  CloudFirstAdminBeginResult,
  CloudGroupBindingBeginResult,
  CloudGroupBindingConfirmResult,
  CloudInspectResult,
  CloudOrgConnectionSummary,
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

class RecordingCloudAdapter extends LlmAdapter {
  constructor(private readonly prompts: string[]) { super() }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const text = options.messages.flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : []))).join('\n')
    this.prompts.push(text)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'CLOUD_E2E_GROUP_RESULT' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'CLOUD_E2E_GROUP_RESULT' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface FakeFeishuTransportObserver {
  readonly startedAppIds: string[]
  readonly activeDispatchers: Map<string, (data: unknown) => Promise<unknown>>
}

function fakeFeishuTransportDeps(observer?: FakeFeishuTransportObserver): DesktopImTransportDependencies {
  return {
    feishu: {
      clientFactory: {
        createEventDispatcher(config) {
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
          observer?.activeDispatchers.set(config.appId, data => dispatcher.invoke(data))
          return dispatcher
        },
        createWSClient(config) {
          let connected = false
          return {
            start: () => {
              connected = true
              observer?.startedAppIds.push(config.appId)
              return Promise.resolve()
            },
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

function registerPilotStubTools(ctx: Context, includeStandingTeam = false): void {
  const toolNames = includeStandingTeam
    ? [
      'ask_user_question', 'read', 'write', 'edit',
      'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
      'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
    ]
    : ['ask_user_question', 'read', 'write', 'edit']
  for (const name of toolNames) {
    if (ctx.tools.get(name) === undefined) {
      ctx.tools.register(defineTool({
        name,
        description: `Pilot test stub for ${name}`,
        parameters: { file_path: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
        execute: () => Promise.resolve(`${name.toUpperCase()}_OK`),
      }))
    }
  }
  if (includeStandingTeam) {
    ctx.provide('agentTeams' as never, {
      provisionReservedRoster: () => Promise.resolve({ teamName: 'document', seats: [] }),
    } as never)
  }
}

const V2_ADMIN_MEMBER_ID = 'mem-publish-admin'
const V2_ADMIN_SSH_PRINCIPAL = 'publish-admin-ssh'

async function initPublishRegister(root: string, tenantId: string, projectCode: string): Promise<string> {
  const registerPath = join(root, `admin-register-${tenantId}.json`)
  await initAdminRegister({
    registerPath,
    tenantId,
    organizationName: `Org ${tenantId}`,
    hostActor: 'it:test',
    firstAdmin: {
      memberId: V2_ADMIN_MEMBER_ID,
      displayName: 'Publish Test Admin',
      sshPrincipal: V2_ADMIN_SSH_PRINCIPAL,
      authorizedProjects: [projectCode],
    },
  })
  return registerPath
}

function createV2PublishInvoke(
  getDesktop: () => Awaited<ReturnType<typeof bootDesktopWithCatalog>>,
  getLinuxCtx: () => Context,
  config: {
    readonly endpointUrl: string
    readonly caCertPem: string
    readonly serverCertSha256: string
    readonly tenantId: string
  },
) {
  let adminSessionToken: string | undefined
  const client = new RemoteResidentAdminClient({
    endpointUrl: config.endpointUrl,
    caCertPem: config.caCertPem,
    serverCertSha256: config.serverCertSha256,
  })
  const rawInvoke = <T>(method: string, args: Record<string, unknown> = {}): Promise<T> =>
    getDesktop().ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as Promise<T>

  const wrapAdmin = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      if (error instanceof RemoteError) throw error
      if (error instanceof ResidentAdminClientError) {
        throw new RemoteError('desktopIm/cloud-admin-rejected', `${error.code}: ${error.message}`, {
          code: error.code,
          statusCode: error.statusCode,
        })
      }
      throw new RemoteError(
        'desktopIm/cloud-admin-rejected',
        error instanceof Error ? error.message : 'Admin call failed',
        { code: 'TRANSPORT_ERROR', statusCode: 0 },
      )
    }
  }

  const enrollSshAdmin = async (label = 'V2 Admin Mac'): Promise<CloudOrgConnectionSummary> => {
    const begun = await rawInvoke<CloudFirstAdminBeginResult>('beginFirstAdminCloudEnrollment', {
      input: {
        endpointUrl: config.endpointUrl,
        caCertPem: config.caCertPem,
        serverCertSha256: config.serverCertSha256,
        memberId: V2_ADMIN_MEMBER_ID,
        deviceLabel: label,
      },
    })
    await getLinuxCtx().get('imCloudDeployment')!.verifySshChallenge({
      tenantId: config.tenantId,
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: V2_ADMIN_MEMBER_ID,
      deviceId: begun.deviceId,
      publicKeyFingerprint: begun.publicKeyFingerprint,
      verifiedSshPrincipal: V2_ADMIN_SSH_PRINCIPAL,
      sshKeyKind: 'admin_personal',
    })
    const completed = await client.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: begun.signatureBase64,
    })
    adminSessionToken = completed.adminSession.sessionToken
    return rawInvoke<CloudOrgConnectionSummary>('saveEnrolledFirstAdminDevice', {
      input: {
        enrollmentId: begun.enrollmentId,
        tenantId: completed.tenantId,
        organizationName: completed.organizationName,
        member: completed.member,
        device: completed.device,
        deviceToken: completed.deviceToken,
        capabilities: completed.capabilities,
      },
    })
  }

  const requireSession = (): string => {
    if (!adminSessionToken) throw new RemoteError('desktopIm/cloud-not-enrolled', 'Enroll SSH admin first', {})
    return adminSessionToken
  }

  const prepareClaimForTransition = async (targetRevisionId: string, enableIngress?: boolean): Promise<void> => {
    if (enableIngress === false) return
    const tok = requireSession()
    const snap = await wrapAdmin(() => client.inspect(tok))
    const activeRev = snap.revisions.find(r => r.revisionId === snap.active.activeRevisionId)
    const targetRev = snap.revisions.find(r => r.revisionId === targetRevisionId)
    const proj = targetRev?.projectCode ?? activeRev?.projectCode
    const activeRoutes = snap.routes.filter(r => r.enabled && r.disabledAt === null && (!proj || r.projectCode === proj))
    const willEnable = enableIngress === true
      || activeRev?.ingressEnabled === true
      || snap.feishuListener.ingressEnabled === true
      || activeRoutes.length > 0
      || snap.active.pendingActivation?.enableIngress === true
    if (!willEnable) return
    if (snap.feishuListener.verification !== 'verified') {
      throw new RemoteError('desktopIm/cloud-ownership-active', 'Ingress unreachable', {})
    }
    const apps = new Set<string>()
    if (snap.feishuListener.configuredAppId) apps.add(snap.feishuListener.configuredAppId)
    for (const r of activeRoutes) apps.add(r.appId)
    if (snap.active.pendingActivation?.resumeFeishuAppId) apps.add(snap.active.pendingActivation.resumeFeishuAppId)
    for (const appId of apps) {
      await rawInvoke('prepareLocalFeishuForCloudClaim', { appId })
    }
  }

  const invoke = async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
    switch (method) {
      case 'stageCloudRelease': {
        const tok = requireSession()
        const input = args.input as Record<string, unknown>
        const pre = await rawInvoke<CloudPreflightResult>('preflightCloudRelease', {
          input: Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'uploadRequestId')),
        })
        const wsDir = input.workspaceDir as string
        const fileMap = new Map<string, Buffer>()
        for (const f of pre.manifest.files) {
          fileMap.set(f.relativePath, await readFile(join(wsDir, f.relativePath)))
        }
        const uploadRequestId = (input.uploadRequestId as string | undefined) ?? `stage-${Date.now()}`
        const staged = await wrapAdmin(() => client.stageRevision(tok, {
          uploadRequestId,
          manifest: pre.manifest,
          files: fileMap,
        }))
        return { uploadRequestId, ...staged } as T
      }
      case 'activateCloudRelease': {
        const tok = requireSession()
        const input = args.input as {
          activationRequestId?: string
          revisionId: string
          expectedActiveRevisionId: string
          enableIngress?: boolean
        }
        await prepareClaimForTransition(input.revisionId, input.enableIngress)
        return wrapAdmin(() => client.activateRevision(tok, {
          activationRequestId: input.activationRequestId ?? `act-${Date.now()}`,
          revisionId: input.revisionId,
          expectedActiveRevisionId: input.expectedActiveRevisionId,
          ...(input.enableIngress !== undefined ? { enableIngress: input.enableIngress } : {}),
        })) as Promise<T>
      }
      case 'rollbackCloudRelease': {
        const tok = requireSession()
        const input = args.input as {
          rollbackRequestId?: string
          targetRevisionId: string
          expectedActiveRevisionId: string
          enableIngress?: boolean
        }
        await prepareClaimForTransition(input.targetRevisionId, input.enableIngress)
        return wrapAdmin(() => client.rollbackRevision(tok, {
          rollbackRequestId: input.rollbackRequestId ?? `rb-${Date.now()}`,
          targetRevisionId: input.targetRevisionId,
          expectedActiveRevisionId: input.expectedActiveRevisionId,
          ...(input.enableIngress !== undefined ? { enableIngress: input.enableIngress } : {}),
        })) as Promise<T>
      }
      case 'inspectResidentService': {
        const tok = requireSession()
        return wrapAdmin(() => client.inspect(tok)) as Promise<T>
      }
      case 'beginResidentGroupBinding': {
        const tok = requireSession()
        const input = args.input as {
          appId: string
          projectCode: string
          targetRevisionId: string
          authorizedSender: VerifiedPerson
          ttlMs?: number
        }
        await rawInvoke('prepareLocalFeishuForCloudClaim', { appId: input.appId })
        return wrapAdmin(() => client.beginGroupBinding(tok, input)) as Promise<T>
      }
      case 'getResidentGroupBindingStatus': {
        const tok = requireSession()
        return wrapAdmin(() => client.getGroupBindingStatus(tok, args.challengeId as string)) as Promise<T>
      }
      case 'confirmResidentGroupBinding': {
        const tok = requireSession()
        const input = args.input as {
          challengeId: string
          appId: string
          botOpenId: string
          recipientPolicy: 'dm_only' | 'group_notice_and_dm' | 'approved_snapshot_to_group'
          groupReadable: boolean
          approvers: readonly VerifiedPerson[]
        }
        await rawInvoke('prepareLocalFeishuForCloudClaim', { appId: input.appId })
        return wrapAdmin(() => client.confirmGroupBinding(tok, {
          challengeId: input.challengeId,
          botOpenId: input.botOpenId,
          recipientPolicy: input.recipientPolicy,
          groupReadable: input.groupReadable,
          approvers: input.approvers,
        })) as Promise<T>
      }
      case 'releaseCloudFeishuOwnership': {
        const tok = requireSession()
        const appId = args.appId as string
        const releaseRequestId = (args.releaseRequestId as string | undefined) ?? `rel-${Date.now()}`
        const snap = await wrapAdmin(() => client.inspect(tok))
        const released = await wrapAdmin(() => client.releaseFeishuApp(tok, {
          releaseRequestId,
          appId,
          expectedActiveRevisionId: snap.active.activeRevisionId,
        }))
        const status = await rawInvoke<ResidentAdminStatus>('recordCloudFeishuReleaseVerified', {
          appId,
          releaseProof: {
            released: true,
            listenerStopped: true,
            releasedAt: released.releasedAt,
          },
        })
        return {
          released: true,
          appId,
          listenerStopped: true,
          releasedAt: released.releasedAt,
          status,
          idempotentReplay: released.idempotentReplay,
        } as T
      }
      default:
        return rawInvoke<T>(method, args)
    }
  }

  return { invoke, rawInvoke, enrollSshAdmin, client, getSessionToken: () => requireSession() }
}

async function bootDesktopWithCatalog(
  paths: {
    readonly settingsDir: string
    readonly credentialsPath: string
    readonly sessionsRoot: string
    readonly storagesRoot: string
  },
  observer?: FakeFeishuTransportObserver,
) {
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
    transportDependencies: fakeFeishuTransportDeps(observer),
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


    // Boot real Linux im-runtime Cordis plugin with separate Admin TLS 1.3 listener and ingress route IPC coordinator.
    const linuxCtx = new Context()
    await mountAgentLoopTestDependencies(linuxCtx)
    registerPilotStubTools(linuxCtx, true)
    linuxCtx.llm.registerAdapter(['deepseek-official'], new RecordingCloudAdapter(cloudObservedPrompts))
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
        adminRegisterPath: await initPublishRegister(root, 'tenant-org-1', 'proj-ngo-1'),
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

    const v2 = createV2PublishInvoke(
      () => desktop,
      () => linuxCtx,
      { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, tenantId: 'tenant-org-1' },
    )
    const invoke = v2.invoke

    // Verify real publish candidate discovery.
    const candidates = await invoke<PublishCandidate[]>('listPublishCandidates')
    expect(candidates.some(c => c.kind === 'employee' && c.id === employee.id && c.seats[0]?.hasLocalOnlyCapabilities)).toBe(true)
    expect(candidates.some(c => c.kind === 'standing_team' && c.id === docTeam.id && c.rosterSupported)).toBe(true)
    expect(candidates.some(c => c.kind === 'standing_team' && c.id === customTeam.id && !c.rosterSupported)).toBe(true)

    // Configure pinned Linux endpoint, probe capabilities, verify legacy bootstrap token cannot administer,
    // and enroll v2 SSH-verified first admin keeping AdminSession out of credentials.yaml!
    await invoke<ResidentAdminStatus>('configureResidentAdmin', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 },
    })
    const probed = await invoke<{ protocolVersion: number; status: ResidentAdminStatus }>('probeResidentAdmin')
    expect(probed.protocolVersion).toBe(1)
    expect(probed.status.capabilities?.tenantId).toBe('tenant-org-1')

    const legacyEnrolled = await invoke<ResidentAdminStatus>('enrollResidentAdmin', {
      input: { bootstrapSecret: 'org-pilot-bootstrap-secret-123456', label: 'Legacy Pilot' },
    })
    expect(legacyEnrolled.enrolled).toBe(true)
    await expect(v2.rawInvoke('activateCloudRelease', {
      input: { revisionId: 'rev-0', expectedActiveRevisionId: 'rev-0', enableIngress: false },
    })).rejects.toThrow(/LEGACY_TOKEN_PRIVILEGES_DISABLED/)

    const orgStatus = await v2.enrollSshAdmin('Pilot Mac')
    expect(orgStatus.connected).toBe(true)
    expect(orgStatus.role).toBe('admin')
    expect(JSON.stringify(orgStatus)).not.toContain('dsh-admsess.')

    // Verify secret isolation: member device token is in credentials.yaml, NEVER AdminSession (`dsh-admsess.`)!
    const credsText = await readFile(desktopPaths.credentialsPath, 'utf8')
    expect(credsText).toContain('OCTOPUS_IM_CLOUD_ORG_DEVICE_TOKEN')
    expect(credsText).not.toContain('dsh-admsess.')
    const persistedAdminJson = await readFile(join(desktopPaths.settingsDir, 'resident-admin.json'), 'utf8')
    expect(persistedAdminJson).not.toContain('dsh-adm.')
    expect(persistedAdminJson).not.toContain('dsh-admsess.')
    expect(persistedAdminJson).not.toContain('dsh-dev.')
    expect(persistedAdminJson).not.toContain('org-pilot-bootstrap-secret')

    // Close and reopen Desktop -> org device connection persists cleanly without re-entering secrets!
    await desktop.dispose()
    desktop = await bootDesktopWithCatalog(desktopPaths)
    const reopenedStatus = await invoke<CloudOrgConnectionSummary>('getCloudOrgConnectionStatus')
    expect(reopenedStatus.connected).toBe(true)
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

    const dmPrompts: string[] = []
    const dmRegisterPath = await initPublishRegister(root, 'tenant-dm-only', 'proj-dm-only')
    const bootLinuxRuntime = async (port = 0) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      registerPilotStubTools(ctx)
      ctx.llm.registerAdapter(['deepseek-official'], new RecordingCloudAdapter(dmPrompts))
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
          adminRegisterPath: dmRegisterPath,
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

    const v2 = createV2PublishInvoke(
      () => desktop,
      () => linuxCtx,
      { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, tenantId: 'tenant-dm-only' },
    )
    const invoke = v2.invoke

    const emp = await desktop.catalog.createProfile({
      name: 'DM 专属助理',
      responsibility: '处理私聊问题',
      instructions: '简明回答私聊提问。',
      defaultModel: ROUTE,
      capabilities: { allowedTools: ['read'] },
    })

    // Configure & enroll v2 SSH admin with Linux resident service, stage rev-1.
    await v2.enrollSshAdmin('DM-Only Desktop')
    await invoke<CloudStageResult>('stageCloudRelease', {
      input: {
        uploadRequestId: 'dm-only-stage-1',
        sourceKind: 'employee',
        sourceId: emp.id,
        workspaceDir: '',
        selectedRelativePaths: [],
        reviewedFiles: [],
        guidelinesFile: '',
        projectCode: 'proj-dm-only',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-dm-only',
        desiredAudience: {
          dmMode: 'verified_grant_only',
          groupReadable: false,
          groupDeliveryPolicy: 'dm_only',
          readers: [{ ...DM_OWNER, label: 'DM Owner' }],
        },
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

    await expect(cloudDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-prompt-only', event_type: 'im.message.receive_v1', create_time: String(Date.now()),
        app_id: DM_OWNER.appId, tenant_key: DM_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: DM_OWNER.value } },
        message: {
          message_id: 'om_prompt_only', chat_id: DM_CHAT_ID, chat_type: 'p2p', message_type: 'text',
          content: JSON.stringify({ text: '请简要归纳。' }),
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    await vi.waitFor(async () => {
      await linuxIngressCtx.imIngress.dispatchPending()
      expect(dmPrompts[0]).toContain('简明回答私聊提问。')
    })
    expect(dmPrompts[0]).toContain('请简要归纳。')
    expect(dmPrompts[0]).toContain('readable-files:none')
    expect(dmPrompts[0]).not.toContain('DM-only guidelines')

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
        desiredAudience: {
          dmMode: 'verified_grant_only',
          groupReadable: false,
          groupDeliveryPolicy: 'dm_only',
          readers: [{ ...DM_OWNER, label: 'DM Owner' }],
        },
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
    const directReleased = await v2.client.releaseFeishuApp(v2.getSessionToken(), {
      releaseRequestId: 'dm-only-crash-release-2',
      appId: DM_OWNER.appId,
      expectedActiveRevisionId: 'rev-2',
    })
    expect(cloudWsState).toBe('idle')

    // Restart Desktop -> local stays blocked fail-closed until verified server release clears the stale local hold!
    await desktop.dispose()
    desktop = await bootDesktopWithCatalog(desktopPaths)
    const statusAfterRestart = await invoke<ResidentAdminStatus>('getResidentAdminStatus')
    expect(statusAfterRestart.localFeishuEnabled).toBe(false)
    expect(statusAfterRestart.transferredApps[DM_OWNER.appId]).toBeDefined()
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await invoke('recordCloudFeishuReleaseVerified', {
      appId: DM_OWNER.appId,
      releaseProof: { released: true, listenerStopped: true, releasedAt: directReleased.releasedAt },
    })
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).resolves.toMatchObject({
      channel: 'feishu',
      enabled: true,
    })
    const statusAfterRecover = await invoke<ResidentAdminStatus>('getResidentAdminStatus')
    expect(statusAfterRecover.transferredApps[DM_OWNER.appId]).toBeUndefined()
  }, 35_000)

  it('records durable transfer hold on first bind with local bot OFF and on release -> begin rebind -> confirm, refusing local enable/pair/test while cloud listens and across Desktop restart until verified release', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-rebind-hold-')))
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
    await writeFile(join(workspaceDir, 'guidelines.md'), '# Rebind guidelines\n')

    const cert = await generateCert(root)
    const BIND_OWNER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_rebind_hold_app', tenantId: 'org_rebind_hold', family: 'open_id', value: 'ou_rebind_owner',
    }
    const BIND_GROUP_CHAT_ID = 'oc_rebind_group_1'
    const BIND_BOT_OPEN_ID = 'ou_rebind_bot'

    let cloudWsState: 'connected' | 'idle' = 'idle'
    let cloudWsStarts = 0
    let cloudWsCloses = 0
    const cloudDispatcher = new EventDispatcher({})

    const linuxIngressCtx = new Context()
    await linuxIngressCtx.plugin(Storage)
    linuxIngressCtx.provide('appExit', () => { throw new Error('Unexpected rebind ingress exit') })
    linuxIngressCtx.provide('appReady', { onReady: () => () => undefined })
    await ingressPlugin.apply(linuxIngressCtx, {
      stateDirectory: linuxIngressDir,
      dispatchIntervalMs: 60_000,
      channel: { kind: 'feishu', appId: BIND_OWNER.appId, appSecret: 'rebind-cloud-secret', botOpenId: BIND_BOT_OPEN_ID },
      tenants: {
        'tenant-rebind': {
          socketPath: linuxTenantSocket,
          routeIpcSocketPath: linuxRouteSocket,
          defaultOperatorId: 'op-rebind',
        },
      },
      operatorBindings: [{
        bindingKey: encodeOperatorBindingKey('feishu', BIND_OWNER.appId, BIND_OWNER.tenantId, 'oc_rebind_dm', BIND_OWNER.value),
        operatorId: 'op-rebind',
        provider: 'feishu',
        appId: BIND_OWNER.appId,
        tenantId: BIND_OWNER.tenantId,
        chatId: 'oc_rebind_dm',
        senderId: BIND_OWNER.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        targetTenantId: 'tenant-rebind',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'rebind-ingress',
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
        fetchFn: async () => new Response(JSON.stringify({ code: 0, msg: 'ok', data: { items: [] } }), { status: 200 }),
      },
    })

    const linuxCtx = new Context()
    await mountAgentLoopTestDependencies(linuxCtx)
    registerPilotStubTools(linuxCtx)
    await linuxCtx.plugin(JsonlSessionPersistence, { root: linuxSessionsDir, compression: 'none' })
    await linuxCtx.plugin(AgentLoop, { agents: [] })
    await linuxCtx.plugin(Storage)
    await linuxCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-rebind',
      operatorIds: ['op-rebind'],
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
        adminRegisterPath: await initPublishRegister(root, 'tenant-rebind', 'proj-rebind'),
        bootstrapSecret: 'rebind-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-rebind'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-rebind'],
        ingressRouteSocketPath: linuxRouteSocket,
      },
    })

    const adminPort = linuxCtx.get('imAdminTlsAddress')!.port
    const endpointUrl = `https://127.0.0.1:${adminPort}`

    let desktop = await bootDesktopWithCatalog(desktopPaths)
    cleanups.push(async () => {
      await desktop.dispose().catch(() => undefined)
      await linuxIngressCtx.fiber.dispose().catch(() => undefined)
      await linuxCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const v2 = createV2PublishInvoke(
      () => desktop,
      () => linuxCtx,
      { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, tenantId: 'tenant-rebind' },
    )
    const invoke = v2.invoke

    const emp = await desktop.catalog.createProfile({
      name: '群绑定专员',
      responsibility: '处理群内汇报',
      instructions: '先阅读 guidelines.md 再回复。',
      defaultModel: ROUTE,
      capabilities: { allowedTools: ['read'] },
    })

    await v2.enrollSshAdmin('Rebind Desktop')

    const stageInput = (uploadRequestId: string) => ({
      uploadRequestId,
      sourceKind: 'employee' as const,
      sourceId: emp.id,
      workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-rebind',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-rebind',
      desiredAudience: {
        dmMode: 'verified_grant_only' as const,
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group' as const,
        approvers: [{ ...BIND_OWNER, label: 'Owner' }],
        readers: [{ ...BIND_OWNER, label: 'Owner' }],
      },
    })

    await invoke<CloudStageResult>('stageCloudRelease', { input: stageInput('rebind-stage-1') })
    await invoke<CloudActivateResult>('activateCloudRelease', {
      input: { activationRequestId: 'rebind-act-1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: false },
    })

    // Save local Desktop Feishu configured OFF (never enabled, never called transferLocalFeishuOwnership).
    const savedLocal = await invoke<{ enabled: boolean; phase: string }>('save', {
      channel: 'feishu',
      config: {
        appId: BIND_OWNER.appId,
        tenantId: BIND_OWNER.tenantId,
        chatId: 'oc_rebind_dm',
        senderId: BIND_OWNER.value,
        cwd: workspaceDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      },
      secret: 'local-rebind-secret',
    })
    expect(savedLocal.enabled).toBe(false)
    expect(savedLocal.phase).toBe('off')
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[BIND_OWNER.appId]).toBeUndefined()

    // 1. First bind of configured-but-OFF App ID: beginResidentGroupBinding records durable hold immediately!
    const firstBind = await invoke<CloudGroupBindingBeginResult>('beginResidentGroupBinding', {
      input: {
        appId: BIND_OWNER.appId,
        projectCode: 'proj-rebind',
        targetRevisionId: 'rev-1',
        authorizedSender: BIND_OWNER,
      },
    })
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[BIND_OWNER.appId]).toBeDefined()

    // While cloud listens in pairing-only mode (before confirmation), local enable/pair/test MUST ALL be refused!
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: BIND_OWNER.appId, secret: '' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('test', { channel: 'feishu' })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // Capture & confirm first bind -> local enable & pair remain refused after confirmation!
    await expect(cloudDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-first-bind-cap', event_type: 'im.message.receive_v1',
        create_time: String(Date.now()), app_id: BIND_OWNER.appId, tenant_key: BIND_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: BIND_OWNER.value } },
        message: {
          message_id: 'om-first-bind-cap', chat_id: BIND_GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ${firstBind.code}` }),
          mentions: [{ key: '@_user_1', id: { open_id: BIND_BOT_OPEN_ID }, name: 'RebindBot' }],
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    await invoke<CloudGroupBindingConfirmResult>('confirmResidentGroupBinding', {
      input: {
        challengeId: firstBind.challenge.challengeId,
        appId: BIND_OWNER.appId,
        botOpenId: BIND_BOT_OPEN_ID,
        recipientPolicy: 'approved_snapshot_to_group',
        groupReadable: true,
        approvers: [{ ...BIND_OWNER, label: 'Owner' }],
      },
    })
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: BIND_OWNER.appId, secret: '' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // 2. Stage & activate rev-2, release back to Desktop (clears transferredApps[X]), then begin rebind with local bot OFF!
    await invoke<CloudStageResult>('stageCloudRelease', { input: stageInput('rebind-stage-2') })
    await invoke<CloudActivateResult>('activateCloudRelease', {
      input: { activationRequestId: 'rebind-act-2', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1' },
    })
    const released1 = await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: BIND_OWNER.appId,
      releaseRequestId: 'rebind-release-1',
    })
    expect(released1.released).toBe(true)
    expect(released1.listenerStopped).toBe(true)
    expect(released1.status.transferredApps[BIND_OWNER.appId]).toBeUndefined()
    expect(cloudWsCloses).toBeGreaterThanOrEqual(1)
    expect(cloudWsState).toBe('idle')

    const startsBeforeRebind = cloudWsStarts
    const rebind = await invoke<CloudGroupBindingBeginResult>('beginResidentGroupBinding', {
      input: {
        appId: BIND_OWNER.appId,
        projectCode: 'proj-rebind',
        targetRevisionId: 'rev-2',
        authorizedSender: BIND_OWNER,
      },
    })
    expect(cloudWsStarts).toBe(startsBeforeRebind + 1)
    expect(cloudWsState).toBe('connected')
    const inspectDuringRebind = await invoke<CloudInspectResult>('inspectResidentService')
    expect(inspectDuringRebind.feishuListener.listenerState).toBe('active')
    expect(inspectDuringRebind.feishuListener.releasedApps[BIND_OWNER.appId]).toBeUndefined()
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[BIND_OWNER.appId]).toBeDefined()

    // While cloud listens for the rebind challenge, local enable & pair MUST be refused!
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: BIND_OWNER.appId, secret: '' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // Durable across Desktop restart while rebind challenge is still pending!
    await desktop.dispose()
    desktop = await bootDesktopWithCatalog(desktopPaths)
    const statusAfterRestart = await invoke<ResidentAdminStatus>('getResidentAdminStatus')
    expect(statusAfterRestart.localFeishuEnabled).toBe(false)
    expect(statusAfterRestart.transferredApps[BIND_OWNER.appId]).toBeDefined()
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: BIND_OWNER.appId, secret: '' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // Confirm rebind -> local enable & pair remain refused after confirmation!
    await expect(cloudDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-rebind-cap', event_type: 'im.message.receive_v1',
        create_time: String(Date.now()), app_id: BIND_OWNER.appId, tenant_key: BIND_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: BIND_OWNER.value } },
        message: {
          message_id: 'om-rebind-cap', chat_id: BIND_GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ${rebind.code}` }),
          mentions: [{ key: '@_user_1', id: { open_id: BIND_BOT_OPEN_ID }, name: 'RebindBot' }],
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    await invoke<CloudGroupBindingConfirmResult>('confirmResidentGroupBinding', {
      input: {
        challengeId: rebind.challenge.challengeId,
        appId: BIND_OWNER.appId,
        botOpenId: BIND_BOT_OPEN_ID,
        recipientPolicy: 'approved_snapshot_to_group',
        groupReadable: true,
        approvers: [{ ...BIND_OWNER, label: 'Owner' }],
      },
    })
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: BIND_OWNER.appId, secret: '' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // Usable verified release returns ownership cleanly so local Desktop can enable without split-brain!
    const released2 = await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: BIND_OWNER.appId,
      releaseRequestId: 'rebind-release-2',
    })
    expect(released2.released).toBe(true)
    expect(released2.listenerStopped).toBe(true)
    expect(released2.status.transferredApps[BIND_OWNER.appId]).toBeUndefined()
    expect(cloudWsState).toBe('idle')
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).resolves.toMatchObject({
      channel: 'feishu',
      enabled: true,
      phase: 'connected',
    })
  }, 40_000)

  it('claims cloud ownership on activation/rollback when local bot is OFF, holds durably across ambiguous responses and restart until verified release, and preserves offline local-first startup for unrelated bots', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-claim-ambiguous-')))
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
    await writeFile(join(workspaceDir, 'guidelines.md'), '# Activation claim guidelines\n')

    const cert = await generateCert(root)
    const CLAIM_OWNER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_claim_act_app', tenantId: 'org_claim_act', family: 'open_id', value: 'ou_claim_owner',
    }
    const UNRELATED_APP_ID = 'cli_unrelated_offline_bot'

    let cloudWsState: 'connected' | 'idle' = 'idle'
    let cloudWsStarts = 0
    const onCloudWsResumeListeners = new Set<() => void>()
    const cloudDispatcher = new EventDispatcher({})

    const linuxIngressCtx = new Context()
    await linuxIngressCtx.plugin(Storage)
    linuxIngressCtx.provide('appExit', () => { throw new Error('Unexpected claim ingress exit') })
    linuxIngressCtx.provide('appReady', { onReady: () => () => undefined })
    await ingressPlugin.apply(linuxIngressCtx, {
      stateDirectory: linuxIngressDir,
      dispatchIntervalMs: 60_000,
      channel: { kind: 'feishu', appId: CLAIM_OWNER.appId, appSecret: 'claim-cloud-secret' },
      tenants: {
        'tenant-claim': {
          socketPath: linuxTenantSocket,
          routeIpcSocketPath: linuxRouteSocket,
          defaultOperatorId: 'op-claim',
        },
      },
      operatorBindings: [{
        bindingKey: encodeOperatorBindingKey('feishu', CLAIM_OWNER.appId, CLAIM_OWNER.tenantId, 'oc_claim_dm', CLAIM_OWNER.value),
        operatorId: 'op-claim',
        provider: 'feishu',
        appId: CLAIM_OWNER.appId,
        tenantId: CLAIM_OWNER.tenantId,
        chatId: 'oc_claim_dm',
        senderId: CLAIM_OWNER.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        targetTenantId: 'tenant-claim',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'claim-ingress',
        targetTenantId,
        workspaceId: linuxCwd,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => ({
            start: () => {
              cloudWsStarts++
              cloudWsState = 'connected'
              for (const fn of onCloudWsResumeListeners) fn()
              return Promise.resolve()
            },
            close: () => {
              cloudWsState = 'idle'
            },
            getConnectionStatus: () => ({ state: cloudWsState }),
          }),
          createEventDispatcher: () => cloudDispatcher,
        },
        fetchFn: async () => new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }), { status: 200 }),
      },
    })

    const linuxCtx = new Context()
    await mountAgentLoopTestDependencies(linuxCtx)
    registerPilotStubTools(linuxCtx)
    await linuxCtx.plugin(JsonlSessionPersistence, { root: linuxSessionsDir, compression: 'none' })
    await linuxCtx.plugin(AgentLoop, { agents: [] })
    await linuxCtx.plugin(Storage)
    await linuxCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-claim',
      operatorIds: ['op-claim'],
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
        adminRegisterPath: await initPublishRegister(root, 'tenant-claim', 'proj-claim'),
        bootstrapSecret: 'claim-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-claim'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-claim'],
        ingressRouteSocketPath: linuxRouteSocket,
      },
    })

    const adminPort = linuxCtx.get('imAdminTlsAddress')!.port
    // Raw TCP pass-through preserves real TLS 1.3 leaf cert pinning while letting us drop the response
    // right after Linux resumes the cloud WebSocket listener (simulating a true ambiguous response).
    let dropResponseAfterResume = false
    const activeProxySockets = new Set<Socket>()
    const tcpProxy = createTcpServer((clientSocket) => {
      activeProxySockets.add(clientSocket)
      const upstream = connectTcp({ host: '127.0.0.1', port: adminPort })
      activeProxySockets.add(upstream)
      const onResume = () => {
        if (!dropResponseAfterResume) return
        dropResponseAfterResume = false
        clientSocket.destroy()
      }
      onCloudWsResumeListeners.add(onResume)
      clientSocket.pipe(upstream)
      upstream.on('data', (chunk) => {
        if (!clientSocket.destroyed) clientSocket.write(chunk)
      })
      const cleanupSockets = () => {
        onCloudWsResumeListeners.delete(onResume)
        activeProxySockets.delete(clientSocket)
        activeProxySockets.delete(upstream)
      }
      clientSocket.on('close', () => { cleanupSockets(); upstream.destroy() })
      upstream.on('close', () => { cleanupSockets(); clientSocket.destroy() })
      clientSocket.on('error', () => { cleanupSockets(); upstream.destroy() })
      upstream.on('error', () => { cleanupSockets(); clientSocket.destroy() })
    })
    await new Promise<void>((resolve, reject) => {
      tcpProxy.once('error', reject)
      tcpProxy.listen(0, '127.0.0.1', () => { resolve() })
    })
    const proxyAddr = tcpProxy.address()
    if (!proxyAddr || typeof proxyAddr === 'string') throw new Error('Expected TCP proxy port')
    const endpointUrl = `https://127.0.0.1:${proxyAddr.port}`

    let desktop = await bootDesktopWithCatalog(desktopPaths)
    cleanups.push(async () => {
      for (const sock of activeProxySockets) sock.destroy()
      await new Promise<void>(resolve => tcpProxy.close(() => { resolve() }))
      await desktop.dispose().catch(() => undefined)
      await linuxIngressCtx.fiber.dispose().catch(() => undefined)
      await linuxCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const v2 = createV2PublishInvoke(
      () => desktop,
      () => linuxCtx,
      { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, tenantId: 'tenant-claim' },
    )
    const invoke = v2.invoke

    const emp = await desktop.catalog.createProfile({
      name: '激活托管专员',
      responsibility: '处理云端私聊任务',
      instructions: '先阅读 guidelines.md 再回复。',
      defaultModel: ROUTE,
      capabilities: { allowedTools: ['read'] },
    })

    await v2.enrollSshAdmin('Claim Desktop')

    const stagePayload = (uploadRequestId: string) => ({
      uploadRequestId,
      sourceKind: 'employee' as const,
      sourceId: emp.id,
      workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-claim',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-claim',
      desiredAudience: { dmMode: 'verified_grant_only' as const, groupReadable: false, groupDeliveryPolicy: 'dm_only' as const },
    })
    await invoke<CloudStageResult>('stageCloudRelease', { input: stagePayload('claim-stage-1') })
    await invoke<CloudStageResult>('stageCloudRelease', { input: stagePayload('claim-stage-2') })
    await invoke<CloudActivateResult>('activateCloudRelease', {
      input: { activationRequestId: 'claim-act-1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: false },
    })

    // 1. Local bot ON blocks activateCloudRelease(enableIngress: true) before cloud admission starts!
    await invoke('save', {
      channel: 'feishu',
      config: {
        appId: CLAIM_OWNER.appId,
        tenantId: CLAIM_OWNER.tenantId,
        chatId: 'oc_claim_dm',
        senderId: CLAIM_OWNER.value,
        cwd: workspaceDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      },
      secret: 'local-claim-secret',
    })
    await invoke('setEnabled', { channel: 'feishu', enabled: true })
    await expect(invoke('activateCloudRelease', {
      input: { activationRequestId: 'claim-act-2-blocked', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: true },
    })).rejects.toMatchObject({ code: 'desktopIm/cloud-ownership-active' })

    // 2. With local bot OFF (and NO transferLocalFeishuOwnership), activateCloudRelease(enableIngress: true)
    //    records durable hold and blocks subsequent local enable & pair!
    await invoke('setEnabled', { channel: 'feishu', enabled: false })
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[CLAIM_OWNER.appId]).toBeUndefined()

    await invoke<CloudActivateResult>('activateCloudRelease', {
      input: { activationRequestId: 'claim-act-2', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: true },
    })
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[CLAIM_OWNER.appId]).toBeDefined()
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: CLAIM_OWNER.appId, secret: '' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // 3. Release -> rollbackCloudRelease(enableIngress: true) with local bot OFF re-records durable hold & resumes cloud WS!
    const relAfterAct = await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: CLAIM_OWNER.appId,
      releaseRequestId: 'claim-rel-1',
    })
    expect(relAfterAct.listenerStopped).toBe(true)
    expect(relAfterAct.status.transferredApps[CLAIM_OWNER.appId]).toBeUndefined()
    expect(cloudWsState).toBe('idle')

    const startsBeforeRb = cloudWsStarts
    await invoke<CloudActivateResult>('rollbackCloudRelease', {
      input: { rollbackRequestId: 'claim-rb-1', targetRevisionId: 'rev-1', expectedActiveRevisionId: 'rev-2', enableIngress: true },
    })
    expect(cloudWsStarts).toBe(startsBeforeRb + 1)
    expect(cloudWsState).toBe('connected')
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[CLAIM_OWNER.appId]).toBeDefined()
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // 4. Release -> ambiguous transport response AFTER cloud resumed listener on beginResidentGroupBinding:
    //    durable hold survives the dropped response and Desktop restart until verified release!
    await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: CLAIM_OWNER.appId,
      releaseRequestId: 'claim-rel-2',
    })
    expect(cloudWsState).toBe('idle')
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[CLAIM_OWNER.appId]).toBeUndefined()

    const startsBeforeAmbiguous = cloudWsStarts
    dropResponseAfterResume = true
    await expect(invoke('beginResidentGroupBinding', {
      input: {
        appId: CLAIM_OWNER.appId,
        projectCode: 'proj-claim',
        targetRevisionId: 'rev-1',
        authorizedSender: CLAIM_OWNER,
      },
    })).rejects.toMatchObject({ code: 'desktopIm/cloud-admin-rejected' })
    // Server DID resume the cloud listener before the socket dropped; Desktop MUST still hold the App ID durably!
    expect(cloudWsStarts).toBe(startsBeforeAmbiguous + 1)
    expect(cloudWsState).toBe('connected')
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[CLAIM_OWNER.appId]).toBeDefined()

    // Restart Desktop -> hold persists; local enable & pair remain refused!
    await desktop.dispose()
    desktop = await bootDesktopWithCatalog(desktopPaths)
    expect((await invoke<ResidentAdminStatus>('getResidentAdminStatus')).transferredApps[CLAIM_OWNER.appId]).toBeDefined()
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: CLAIM_OWNER.appId, secret: '' },
    })).rejects.toMatchObject({
      code: 'desktopIm/cloud-ownership-active',
    })

    // Verified release stops the resumed cloud listener cleanly and allows local enable!
    const relAfterAmbiguous = await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: CLAIM_OWNER.appId,
      releaseRequestId: 'claim-rel-3',
    })
    expect(relAfterAmbiguous.listenerStopped).toBe(true)
    expect(relAfterAmbiguous.status.transferredApps[CLAIM_OWNER.appId]).toBeUndefined()
    expect(cloudWsState).toBe('idle')
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).resolves.toMatchObject({
      channel: 'feishu',
      enabled: true,
      phase: 'connected',
    })

    // 5. Ordinary offline local-first startup for an UNRELATED local bot while CLAIM_OWNER.appId stays held
    //    and the Linux resident service is completely unreachable!
    await invoke('transferLocalFeishuOwnership', { appId: CLAIM_OWNER.appId })
    for (const sock of activeProxySockets) sock.destroy()
    await new Promise<void>(resolve => tcpProxy.close(() => { resolve() }))
    await linuxCtx.fiber.dispose()

    // Held cloud App ID fails closed offline...
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: CLAIM_OWNER.appId, secret: 'local-claim-secret' },
    })).rejects.toMatchObject({ code: 'desktopIm/cloud-ownership-active' })

    // ...while an UNRELATED local Feishu bot pairs, enables, and auto-connects on restart completely offline!
    await invoke('save', {
      channel: 'feishu',
      config: {
        appId: UNRELATED_APP_ID,
        tenantId: 'org_unrelated',
        chatId: 'oc_unrelated_dm',
        senderId: 'ou_unrelated_user',
        cwd: workspaceDir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      },
      secret: 'unrelated-local-secret',
    })
    await expect(invoke('beginPairing', {
      channel: 'feishu',
      input: { appId: UNRELATED_APP_ID, secret: '' },
    })).resolves.toMatchObject({ channel: 'feishu', pairing: { appId: UNRELATED_APP_ID, status: 'listening' } })
    await invoke('cancelPairing', { channel: 'feishu' })
    await expect(invoke('setEnabled', { channel: 'feishu', enabled: true })).resolves.toMatchObject({
      channel: 'feishu',
      enabled: true,
      phase: 'connected',
    })

    await desktop.dispose()
    desktop = await bootDesktopWithCatalog(desktopPaths)
    const offlineSnapshots = await invoke<Array<{ channel: string; enabled: boolean; phase: string; config: { appId: string } | null }>>('list')
    const offlineFeishu = offlineSnapshots.find(row => row.channel === 'feishu')
    expect(offlineFeishu).toMatchObject({
      channel: 'feishu',
      enabled: true,
      phase: 'connected',
      config: { appId: UNRELATED_APP_ID },
    })
  }, 45_000)

  it('serializes save and confirmPairing atomically with Feishu listener authorization across both orderings for enable and test, and preserves offline disabled saves', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-atomic-app-id-')))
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
    const workspaceDir = join(root, 'workspace')
    const linuxTenantSocket = join(root, 'tenant.sock')
    const linuxRouteSocket = join(root, 'route.sock')
    await Promise.all([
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
    await writeFile(join(workspaceDir, 'guidelines.md'), '# Atomic ownership guidelines\n')

    const cert = await generateCert(root)
    const BIND_OWNER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_atomic_owner_app', tenantId: 'org_atomic_owner', family: 'open_id', value: 'ou_atomic_owner',
    }
    const UNRELATED_APP_ID = 'cli_atomic_unrelated_app'
    const PAIRED_APP_ID = 'cli_atomic_paired_app'
    const OFFLINE_PAIRED_APP_ID = 'cli_atomic_offline_paired_app'
    const BIND_BOT_OPEN_ID = 'ou_atomic_bot'

    let cloudWsState: 'connected' | 'idle' = 'idle'
    const cloudDispatcher = new EventDispatcher({})

    const linuxIngressCtx = new Context()
    await linuxIngressCtx.plugin(Storage)
    linuxIngressCtx.provide('appExit', () => { throw new Error('Unexpected atomic ingress exit') })
    linuxIngressCtx.provide('appReady', { onReady: () => () => undefined })
    await ingressPlugin.apply(linuxIngressCtx, {
      stateDirectory: linuxIngressDir,
      dispatchIntervalMs: 60_000,
      channel: { kind: 'feishu', appId: BIND_OWNER.appId, appSecret: 'atomic-cloud-secret', botOpenId: BIND_BOT_OPEN_ID },
      tenants: {
        'tenant-atomic': {
          socketPath: linuxTenantSocket,
          routeIpcSocketPath: linuxRouteSocket,
          defaultOperatorId: 'op-atomic',
        },
      },
      operatorBindings: [{
        bindingKey: encodeOperatorBindingKey('feishu', BIND_OWNER.appId, BIND_OWNER.tenantId, 'oc_atomic_dm', BIND_OWNER.value),
        operatorId: 'op-atomic',
        provider: 'feishu',
        appId: BIND_OWNER.appId,
        tenantId: BIND_OWNER.tenantId,
        chatId: 'oc_atomic_dm',
        senderId: BIND_OWNER.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        targetTenantId: 'tenant-atomic',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'atomic-ingress',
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
              cloudWsState = 'idle'
            },
            getConnectionStatus: () => ({ state: cloudWsState }),
          }),
          createEventDispatcher: () => cloudDispatcher,
        },
        fetchFn: async () => new Response(JSON.stringify({ code: 0, msg: 'ok', data: { items: [] } }), { status: 200 }),
      },
    })

    const linuxCtx = new Context()
    await mountAgentLoopTestDependencies(linuxCtx)
    registerPilotStubTools(linuxCtx)
    await linuxCtx.plugin(JsonlSessionPersistence, { root: linuxSessionsDir, compression: 'none' })
    await linuxCtx.plugin(AgentLoop, { agents: [] })
    await linuxCtx.plugin(Storage)
    await linuxCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-atomic',
      operatorIds: ['op-atomic'],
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
        adminRegisterPath: await initPublishRegister(root, 'tenant-atomic', 'proj-atomic'),
        bootstrapSecret: 'atomic-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-atomic'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-atomic'],
        ingressRouteSocketPath: linuxRouteSocket,
      },
    })

    const adminPort = linuxCtx.get('imAdminTlsAddress')!.port
    const endpointUrl = `https://127.0.0.1:${adminPort}`

    const observer: FakeFeishuTransportObserver = {
      startedAppIds: [],
      activeDispatchers: new Map(),
    }
    const desktop = await bootDesktopWithCatalog(desktopPaths, observer)
    let linuxDisposed = false
    cleanups.push(async () => {
      await desktop.dispose().catch(() => undefined)
      if (!linuxDisposed) {
        await linuxIngressCtx.fiber.dispose().catch(() => undefined)
        await linuxCtx.fiber.dispose().catch(() => undefined)
      }
      await rm(root, { recursive: true, force: true })
    })

    const v2 = createV2PublishInvoke(
      () => desktop,
      () => linuxCtx,
      { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, tenantId: 'tenant-atomic' },
    )
    const invoke = v2.invoke

    const readFeishu = async (): Promise<ImSnapshot> => {
      const rows = await invoke<ImSnapshot[]>('list')
      return rows.find(row => row.channel === 'feishu')!
    }

    const saveConfig = (appId: string) => ({
      appId,
      tenantId: appId === BIND_OWNER.appId ? BIND_OWNER.tenantId : `org_${appId}`,
      chatId: appId === BIND_OWNER.appId ? 'oc_atomic_dm' : `oc_${appId}_dm`,
      senderId: appId === BIND_OWNER.appId ? BIND_OWNER.value : `ou_${appId}_user`,
      cwd: workspaceDir,
      provider: ROUTE.provider,
      model: ROUTE.model,
    })

    const startAndMatchLocalPairing = async (appId: string, secret: string, messageId: string): Promise<string> => {
      const started = await invoke<ImSnapshot>('beginPairing', {
        channel: 'feishu',
        input: { appId, secret },
      })
      const attemptId = started.pairing?.attemptId
      const code = started.pairing?.code
      expect(started.pairing?.status).toBe('listening')
      expect(attemptId).toBeTruthy()
      expect(code).toBeTruthy()
      const dispatcher = observer.activeDispatchers.get(appId)
      expect(dispatcher).toBeDefined()
      await dispatcher!({
        schema: '2.0',
        header: {
          event_id: `evt-${messageId}`,
          event_type: 'im.message.receive_v1',
          create_time: String(Date.now()),
          app_id: appId,
          tenant_key: appId === BIND_OWNER.appId ? BIND_OWNER.tenantId : `org_${appId}`,
        },
        event: {
          sender: {
            sender_type: 'user',
            sender_id: { open_id: appId === BIND_OWNER.appId ? BIND_OWNER.value : `ou_${appId}_user` },
          },
          message: {
            message_id: messageId,
            chat_id: appId === BIND_OWNER.appId ? 'oc_atomic_dm' : `oc_${appId}_dm`,
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: code }),
          },
        },
      })
      const matched = await readFeishu()
      expect(matched.pairing?.status).toBe('matched')
      expect(matched.pairing?.detected?.appId).toBe(appId)
      return attemptId!
    }

    const emp = await desktop.catalog.createProfile({
      name: '原子所有权测试员',
      responsibility: '核验本地与云端 App ID 原子互斥',
      instructions: '先阅读 guidelines.md 再回复。',
      defaultModel: ROUTE,
      capabilities: { allowedTools: ['read'] },
    })

    await v2.enrollSshAdmin('Atomic Desktop')
    await invoke<CloudStageResult>('stageCloudRelease', {
      input: {
        uploadRequestId: 'atomic-stage-1',
        sourceKind: 'employee',
        sourceId: emp.id,
        workspaceDir,
        selectedRelativePaths: ['guidelines.md'],
        groupReadablePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-atomic',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-atomic',
        desiredAudience: {
          dmMode: 'verified_grant_only',
          groupReadable: true,
          groupDeliveryPolicy: 'approved_snapshot_to_group',
          approvers: [{ ...BIND_OWNER, label: 'Owner' }],
          readers: [{ ...BIND_OWNER, label: 'Owner' }],
        },
      },
    })
    await invoke<CloudActivateResult>('activateCloudRelease', {
      input: { activationRequestId: 'atomic-act-1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: false },
    })

    // First bind claims BIND_OWNER.appId on cloud and brings the cloud WS online.
    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(BIND_OWNER.appId),
      secret: 'initial-local-bind-secret',
    })
    await invoke<CloudGroupBindingBeginResult>('beginResidentGroupBinding', {
      input: {
        appId: BIND_OWNER.appId,
        projectCode: 'proj-atomic',
        targetRevisionId: 'rev-1',
        authorizedSender: BIND_OWNER,
      },
    })
    expect(cloudWsState).toBe('connected')

    // 1. save(BIND_OWNER) + setEnabled(true) racing from unrelated OFF: Ordering A ([save, setEnabled]).
    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-1',
    })
    observer.startedAppIds.length = 0
    const [saveThenEnableSave, saveThenEnableRun] = await Promise.allSettled([
      invoke<ImSnapshot>('save', {
        channel: 'feishu',
        config: saveConfig(BIND_OWNER.appId),
        secret: 'fresh-synth-secret-a1',
      }),
      invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: true }),
    ])
    expect(saveThenEnableSave).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(saveThenEnableRun).toMatchObject({
      status: 'rejected',
      reason: { code: 'desktopIm/cloud-ownership-active' },
    })
    expect(cloudWsState).toBe('connected')
    expect(observer.startedAppIds).toEqual([])
    expect(await readFeishu()).toMatchObject({ enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } })

    // 2. setEnabled(true) + save(BIND_OWNER) racing from unrelated OFF: Ordering B ([setEnabled, save]).
    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-2',
    })
    observer.startedAppIds.length = 0
    const [enableThenSaveRun, enableThenSaveSave] = await Promise.allSettled([
      invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: true }),
      invoke<ImSnapshot>('save', {
        channel: 'feishu',
        config: saveConfig(BIND_OWNER.appId),
        secret: 'fresh-synth-secret-b1',
      }),
    ])
    expect(enableThenSaveRun).toMatchObject({
      status: 'fulfilled',
      value: { enabled: true, phase: 'connected', config: { appId: UNRELATED_APP_ID } },
    })
    expect(enableThenSaveSave).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(cloudWsState).toBe('connected')
    expect(observer.startedAppIds).toEqual([UNRELATED_APP_ID])
    expect(await readFeishu()).toMatchObject({ enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } })

    // 3. save(BIND_OWNER) + test() probe racing from unrelated OFF: both orderings.
    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-3',
    })
    observer.startedAppIds.length = 0
    const [saveThenTestSave, saveThenTestRun] = await Promise.allSettled([
      invoke<ImSnapshot>('save', {
        channel: 'feishu',
        config: saveConfig(BIND_OWNER.appId),
        secret: 'fresh-synth-secret-p1',
      }),
      invoke<ImSnapshot>('test', { channel: 'feishu' }),
    ])
    expect(saveThenTestSave).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(saveThenTestRun).toMatchObject({
      status: 'rejected',
      reason: { code: 'desktopIm/cloud-ownership-active' },
    })
    expect(cloudWsState).toBe('connected')
    expect(observer.startedAppIds).toEqual([])

    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-4',
    })
    observer.startedAppIds.length = 0
    const [testThenSaveRun, testThenSaveSave] = await Promise.allSettled([
      invoke<ImSnapshot>('test', { channel: 'feishu' }),
      invoke<ImSnapshot>('save', {
        channel: 'feishu',
        config: saveConfig(BIND_OWNER.appId),
        secret: 'fresh-synth-secret-p2',
      }),
    ])
    expect(testThenSaveRun).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: UNRELATED_APP_ID } },
    })
    expect(testThenSaveSave).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(cloudWsState).toBe('connected')
    expect(observer.startedAppIds).toEqual([UNRELATED_APP_ID])

    // 4. confirmPairing atomicity with setEnabled(true) and test() across both orderings.
    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-5',
    })
    const pairAttempt1 = await startAndMatchLocalPairing(PAIRED_APP_ID, 'paired-secret-1', 'om-pair-1')
    observer.startedAppIds.length = 0
    const [confirmThenEnableConfirm, confirmThenEnableRun] = await Promise.allSettled([
      invoke<ImSnapshot>('confirmPairing', {
        channel: 'feishu',
        input: { attemptId: pairAttempt1, cwd: workspaceDir, provider: ROUTE.provider, model: ROUTE.model },
      }),
      invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: true }),
    ])
    expect(confirmThenEnableConfirm).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: PAIRED_APP_ID } },
    })
    expect(confirmThenEnableRun).toMatchObject({
      status: 'fulfilled',
      value: { enabled: true, phase: 'connected', config: { appId: PAIRED_APP_ID } },
    })
    expect(observer.startedAppIds).toEqual([PAIRED_APP_ID])
    await invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: false })

    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-6',
    })
    const pairAttempt2 = await startAndMatchLocalPairing(PAIRED_APP_ID, 'paired-secret-2', 'om-pair-2')
    observer.startedAppIds.length = 0
    const [enableThenConfirmRun, enableThenConfirmConfirm] = await Promise.allSettled([
      invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: true }),
      invoke<ImSnapshot>('confirmPairing', {
        channel: 'feishu',
        input: { attemptId: pairAttempt2, cwd: workspaceDir, provider: ROUTE.provider, model: ROUTE.model },
      }),
    ])
    expect(enableThenConfirmRun).toMatchObject({
      status: 'fulfilled',
      value: { enabled: true, phase: 'connected', config: { appId: UNRELATED_APP_ID } },
    })
    expect(enableThenConfirmConfirm.status).toBe('rejected')
    expect(observer.startedAppIds).toEqual([UNRELATED_APP_ID])
    await invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: false })

    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-7',
    })
    const pairAttempt3 = await startAndMatchLocalPairing(PAIRED_APP_ID, 'paired-secret-3', 'om-pair-3')
    observer.startedAppIds.length = 0
    const [confirmThenTestConfirm, confirmThenTestRun] = await Promise.allSettled([
      invoke<ImSnapshot>('confirmPairing', {
        channel: 'feishu',
        input: { attemptId: pairAttempt3, cwd: workspaceDir, provider: ROUTE.provider, model: ROUTE.model },
      }),
      invoke<ImSnapshot>('test', { channel: 'feishu' }),
    ])
    expect(confirmThenTestConfirm).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: PAIRED_APP_ID } },
    })
    expect(confirmThenTestRun).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: PAIRED_APP_ID } },
    })
    expect(observer.startedAppIds).toEqual([PAIRED_APP_ID])

    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-8',
    })
    const pairAttempt4 = await startAndMatchLocalPairing(PAIRED_APP_ID, 'paired-secret-4', 'om-pair-4')
    observer.startedAppIds.length = 0
    const [testThenConfirmRun, testThenConfirmConfirm] = await Promise.allSettled([
      invoke<ImSnapshot>('test', { channel: 'feishu' }),
      invoke<ImSnapshot>('confirmPairing', {
        channel: 'feishu',
        input: { attemptId: pairAttempt4, cwd: workspaceDir, provider: ROUTE.provider, model: ROUTE.model },
      }),
    ])
    expect(testThenConfirmRun).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: UNRELATED_APP_ID } },
    })
    expect(testThenConfirmConfirm).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: PAIRED_APP_ID } },
    })
    expect(observer.startedAppIds).toEqual([UNRELATED_APP_ID])

    // 5. Release BIND_OWNER, match local pairing for BIND_OWNER, then race confirmPairing + cloud bind + setEnabled(true).
    await invoke<CloudReleaseOwnershipResult>('releaseCloudFeishuOwnership', {
      appId: BIND_OWNER.appId,
      releaseRequestId: 'atomic-release-1',
    })
    expect(cloudWsState).toBe('idle')
    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'unrelated-secret-9',
    })
    const bindOwnerPairAttempt = await startAndMatchLocalPairing(BIND_OWNER.appId, 'paired-bind-owner-secret', 'om-pair-bind')
    observer.startedAppIds.length = 0
    const [confirmBindOwner, cloudRebind, enableAfterConfirmAndBind] = await Promise.allSettled([
      invoke<ImSnapshot>('confirmPairing', {
        channel: 'feishu',
        input: { attemptId: bindOwnerPairAttempt, cwd: workspaceDir, provider: ROUTE.provider, model: ROUTE.model },
      }),
      invoke<CloudGroupBindingBeginResult>('beginResidentGroupBinding', {
        input: {
          appId: BIND_OWNER.appId,
          projectCode: 'proj-atomic',
          targetRevisionId: 'rev-1',
          authorizedSender: BIND_OWNER,
        },
      }),
      invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: true }),
    ])
    expect(confirmBindOwner).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(cloudRebind.status).toBe('fulfilled')
    expect(enableAfterConfirmAndBind).toMatchObject({
      status: 'rejected',
      reason: { code: 'desktopIm/cloud-ownership-active' },
    })
    expect(cloudWsState).toBe('connected')
    expect(observer.startedAppIds).toEqual([])
    expect(await readFeishu()).toMatchObject({ enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } })

    // 6. Take cloud completely offline: disabled save and confirmPairing still succeed while enable/test fail closed.
    await linuxIngressCtx.fiber.dispose()
    await linuxCtx.fiber.dispose()
    linuxDisposed = true

    const offlineUnrelatedSave = await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'offline-unrelated-secret',
    })
    expect(offlineUnrelatedSave).toMatchObject({ enabled: false, phase: 'off', config: { appId: UNRELATED_APP_ID } })

    observer.startedAppIds.length = 0
    const [offlineSaveBindOwner, offlineEnableBindOwner] = await Promise.allSettled([
      invoke<ImSnapshot>('save', {
        channel: 'feishu',
        config: saveConfig(BIND_OWNER.appId),
        secret: 'offline-bind-owner-secret-1',
      }),
      invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: true }),
    ])
    expect(offlineSaveBindOwner).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(offlineEnableBindOwner).toMatchObject({
      status: 'rejected',
      reason: { code: 'desktopIm/cloud-ownership-active' },
    })
    expect(observer.startedAppIds).toEqual([])

    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'offline-unrelated-secret-2',
    })
    observer.startedAppIds.length = 0
    const [offlineSaveBindOwner2, offlineTestBindOwner] = await Promise.allSettled([
      invoke<ImSnapshot>('save', {
        channel: 'feishu',
        config: saveConfig(BIND_OWNER.appId),
        secret: 'offline-bind-owner-secret-2',
      }),
      invoke<ImSnapshot>('test', { channel: 'feishu' }),
    ])
    expect(offlineSaveBindOwner2).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(offlineTestBindOwner).toMatchObject({
      status: 'rejected',
      reason: { code: 'desktopIm/cloud-ownership-active' },
    })
    expect(observer.startedAppIds).toEqual([])

    await invoke<ImSnapshot>('save', {
      channel: 'feishu',
      config: saveConfig(UNRELATED_APP_ID),
      secret: 'offline-unrelated-secret-3',
    })
    observer.startedAppIds.length = 0
    const [offlineEnableThenSaveRun, offlineEnableThenSaveSave] = await Promise.allSettled([
      invoke<ImSnapshot>('setEnabled', { channel: 'feishu', enabled: true }),
      invoke<ImSnapshot>('save', {
        channel: 'feishu',
        config: saveConfig(BIND_OWNER.appId),
        secret: 'offline-bind-owner-secret-3',
      }),
    ])
    expect(offlineEnableThenSaveRun).toMatchObject({
      status: 'fulfilled',
      value: { enabled: true, phase: 'connected', config: { appId: UNRELATED_APP_ID } },
    })
    expect(offlineEnableThenSaveSave).toMatchObject({
      status: 'fulfilled',
      value: { enabled: false, phase: 'off', config: { appId: BIND_OWNER.appId } },
    })
    expect(observer.startedAppIds).toEqual([UNRELATED_APP_ID])

    const offlinePairAttempt = await startAndMatchLocalPairing(OFFLINE_PAIRED_APP_ID, 'offline-paired-secret', 'om-pair-offline')
    const offlineConfirm = await invoke<ImSnapshot>('confirmPairing', {
      channel: 'feishu',
      input: { attemptId: offlinePairAttempt, cwd: workspaceDir, provider: ROUTE.provider, model: ROUTE.model },
    })
    expect(offlineConfirm).toMatchObject({ enabled: false, phase: 'off', config: { appId: OFFLINE_PAIRED_APP_ID } })
  })
})
